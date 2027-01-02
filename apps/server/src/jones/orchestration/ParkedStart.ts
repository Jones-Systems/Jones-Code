import type {
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  parseStartHold,
  type StartBlocker,
  type StartHoldReason,
} from "@t3tools/contracts/jones/queuedRunHold";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Latch from "effect/Latch";
import * as Schema from "effect/Schema";
import { CONTINUE_MESSAGE_PREFIX } from "../codexFailover/MessageAccountChoice.ts";
import { ConversationWorkspaceError } from "../conversationWorkspace/ConversationPolicy.ts";
import { isWriterRetirementWaitExpired } from "../providerRetirement/admissionWait.ts";
import { findTransferRefusal } from "../providerRetirement/transferPreflight.ts";
import { executionProjection } from "../threadConfiguration/executionSelection.ts";
import { WorkspaceRecoveryProviderBusyError } from "../threadConfiguration/prepareExecutionSession.ts";
import * as WaitingWake from "../workspaceRecreation/WaitingWake.ts";
import type { QueueHold } from "./QueueHold.ts";

/**
 * A start refused before anything reached its agent goes back to the queue, held, and starts once
 * what refused it clears. Callers may park only where no session was opened for the run: a missing
 * `startedAt` is no proof that nothing was sent.
 */

/**
 * Whether no try of a start can have reached the agent. One proof covers every pass of the start,
 * and is withdrawn for good before a session opens.
 */
export interface UnsentProof {
  proven: boolean;
}

/** Automatic starts end this long after the first refusal; the message then waits for Resume. */
const START_WAIT_LIMIT_MS = 30 * 60_000;
const RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];
const PARK_COMMAND_PREFIX = "command:start-wait:";
/** Blockers the server can read again without starting anything. */
const READABLE: ReadonlySet<StartBlocker> = new Set(["restart", "background", "subagents", "exit"]);

const isConversationWorkspaceError = Schema.is(ConversationWorkspaceError);
const isProviderBusy = Schema.is(WorkspaceRecoveryProviderBusyError);

/** Only a person can settle a held goal, so nothing retries it. */
export const startHoldReason = (blocker: StartBlocker): StartHoldReason =>
  `${blocker === "goal" ? "start_held" : "start_wait"}:${blocker}`;

/** What a failure before the session opened waits for, if it is one that can clear. */
export function startBlocker(failure: unknown): StartBlocker | undefined {
  const cause =
    typeof failure === "object" && failure !== null && "cause" in failure
      ? failure.cause
      : undefined;
  if (isWriterRetirementWaitExpired(failure) || isWriterRetirementWaitExpired(cause))
    return "writer";
  if (isProviderBusy(failure)) return "background";
  if (isConversationWorkspaceError(failure) && failure.reason === "shared_directory_busy")
    return "shared_folder";
  switch (findTransferRefusal(failure)?.reason) {
    case "work_may_continue":
      return "subagents";
    case "exit_unprovable":
      return "exit";
    default:
      return undefined;
  }
}

/**
 * Whether a refused start may wait. A child's parent and a schedule hear of the failure instead,
 * and continuations, delegated results and notices have their own recovery. A later attempt may follow one that reached the agent.
 */
export const mayPark = (input: {
  readonly thread: Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom">;
  readonly message: Pick<
    OrchestrationV2ConversationMessage,
    | "id"
    | "creationSource"
    | "scheduledTaskId"
    | "idleCompaction"
    | "delegatedCompletion"
    | "notification"
  >;
  readonly run: OrchestrationV2Run;
  readonly attempt: Pick<OrchestrationV2RunAttempt, "reason" | "startedAt" | "providerTurnId">;
}) =>
  input.thread.lineage.relationshipToParent !== "subagent" &&
  input.thread.delegatedFrom == null &&
  input.run.delegatedTaskId === undefined &&
  input.message.scheduledTaskId === undefined &&
  input.message.idleCompaction === undefined &&
  input.message.delegatedCompletion === undefined &&
  input.message.notification === undefined &&
  input.message.creationSource !== "provider" &&
  !input.message.id.startsWith(CONTINUE_MESSAGE_PREFIX) &&
  input.run.restartContinuationOfRunId === undefined &&
  input.run.manualContinuationOfRunId === undefined &&
  input.run.usageLimitContinuationOfRunId === undefined &&
  input.run.startedAt === null &&
  input.attempt.reason === "initial" &&
  input.attempt.startedAt === null &&
  input.attempt.providerTurnId === null;

/** False when a Stop or another writer reached the run first; nothing is written then. */
export const park = <E>(input: {
  readonly write: Parameters<typeof WaitingWake.park<E>>[0]["eventSink"]["writeIfRunCurrent"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly run: OrchestrationV2Run;
  readonly attemptId: RunAttemptId;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly blocker: StartBlocker;
}) =>
  Effect.flatMap(DateTime.now, (now) =>
    WaitingWake.park<E>({
      eventSink: { writeIfRunCurrent: input.write },
      idAllocator: input.idAllocator,
      run: input.run,
      attemptId: input.attemptId,
      turnItems: input.turnItems,
      now,
      hold: { reason: startHoldReason(input.blocker), commandPrefix: PARK_COMMAND_PREFIX },
    }),
  );

/** A run that just went back to the queue because its start was refused. */
export const isParked = (stored: OrchestrationV2StoredEvent) =>
  stored.event.type === "run.updated" &&
  stored.event.payload.status === "queued" &&
  String(stored.commandId).startsWith(PARK_COMMAND_PREFIX);

/**
 * The waiting run a new message queues behind, so messages keep their order. A message for another
 * provider starts instead, and ends the wait. Continuations and schedules have their own order.
 */
export const runToFollow = (
  held: ReadonlyArray<OrchestrationV2Run>,
  holds: ReadonlyMap<RunId, QueueHold>,
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
) =>
  command.scheduledTaskId !== undefined ||
  command.creationSource === "provider" ||
  command.restartContinuationOfRunId !== undefined ||
  command.manualContinuationOfRunId !== undefined ||
  command.usageLimitContinuationOfRunId !== undefined
    ? undefined
    : held.find(
        (run) =>
          parseStartHold(holds.get(run.id)?.reason)?.waits === true &&
          (command.modelSelection === undefined ||
            command.modelSelection.instanceId === run.providerInstanceId),
      );

/**
 * Whether all held work only follows a start that waits. No Stop, restart or failure holds the
 * queue then, so a steer that returns late needs no hold of its own.
 */
export const holdsOnlyBehindWait = (
  held: ReadonlyArray<OrchestrationV2Run>,
  holds: ReadonlyMap<RunId, QueueHold>,
) => {
  const waits = held.filter((run) => parseStartHold(holds.get(run.id)?.reason)?.waits === true);
  return (
    waits.length > 0 &&
    held.every((run) => waits.includes(run) || holds.get(run.id)?.reason === "inherited")
  );
};

/** Whether an event may show that the previous provider's work or session ended. */
export const mayFreeSource = (event: OrchestrationV2DomainEvent) =>
  event.type === "provider-thread.updated" ||
  event.type === "provider-session.detached" ||
  (event.type === "provider-session.updated" &&
    (event.payload.status === "stopped" || event.payload.status === "error")) ||
  (event.type === "subagent.updated" && !isOrchestrationV2WorkActive(event.payload.status));

/** The live sessions a switch would take the thread from: the current one, and other providers'. */
export function sourceSessions(
  run: OrchestrationV2Run,
  records: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "providerThreads" | "providerSessions"
  >,
) {
  const replaced = executionProjection({
    ...records,
    runs: records.runs.filter((candidate) => candidate.id !== run.id),
  }).thread.activeProviderThreadId;
  const current = records.providerThreads.find((candidate) => candidate.id === replaced);
  return records.providerSessions.filter(
    (session) =>
      session.status !== "stopped" &&
      session.status !== "error" &&
      (session.id === current?.providerSessionId ||
        session.providerInstanceId !== run.providerInstanceId),
  );
}

/**
 * History an earlier, refused start of this run prepared and never delivered: the one that still
 * fits, and the ones a new start replaces. Another thread's history (a fork, a merge-back) is
 * prepared once, so it is in neither.
 */
export function preparedHistory(
  projection: Pick<OrchestrationV2ThreadProjection, "contextHandoffs" | "providerThreads">,
  start: {
    readonly runId: RunId;
    readonly toProviderThreadId: ProviderThreadId;
    readonly coveredTo: number;
    readonly full: boolean;
  },
) {
  const ownThreads = new Set(projection.providerThreads.map((candidate) => candidate.id));
  const undelivered = projection.contextHandoffs.filter(
    (candidate) =>
      candidate.targetRunId === start.runId &&
      candidate.status === "ready" &&
      candidate.delivery === undefined &&
      (candidate.fromProviderThreadIds.length === 0
        ? candidate.strategy === "manual_context"
        : candidate.fromProviderThreadIds.every((id) => ownThreads.has(id))),
  );
  const handoff = undelivered.find(
    (candidate) =>
      candidate.toProviderThreadId === start.toProviderThreadId &&
      candidate.coveredRunOrdinals.to === start.coveredTo &&
      (candidate.strategy !== "delta_since_target_last_seen") === start.full,
  );
  return { handoff, stale: undelivered.filter((candidate) => candidate !== handoff) };
}

export interface ParkedQueue {
  readonly thread: Pick<OrchestrationV2AppThread, "archivedAt" | "deletedAt" | "modelSelection">;
  /** Queued and active runs. */
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly holds: ReadonlyMap<RunId, QueueHold>;
  /** When the parked message last changed. An edit ends the wait. */
  readonly messageUpdatedAt: number | undefined;
}

interface Wait {
  readonly runId: RunId;
  readonly blocker: StartBlocker;
  readonly since: number;
  messageUpdatedAt: number | undefined;
  readonly selectedInstanceId: ProviderInstanceId;
  attempts: number;
  /** The start under way is this wait's own, so a new refusal continues the same 30 minutes. */
  starting: boolean;
}

/** Something a wait had to read or write failed. The message stays held. */
export class StartWaitError extends Schema.TaggedError<StartWaitError>()("StartWaitError", {
  cause: Schema.Defect(),
}) {}
export const waitError = Effect.mapError((cause: unknown) => new StartWaitError({ cause }));

export interface StartWaits {
  /** Follows a run that was just parked. The caller holds the thread lock. */
  readonly begin: (threadId: ThreadId, runId: RunId) => Effect.Effect<void, StartWaitError>;
  /** Checks a wait now instead of at its next delay. Synchronous and cheap without one. */
  readonly recheck: (threadId: ThreadId, blockers: ReadonlyArray<StartBlocker>) => void;
  /**
   * Runs work that may move waiting messages to another account. A move gives its message a new
   * version, which is not an edit, so the wait goes on. The caller holds the thread lock.
   */
  readonly keepThroughMove: <A, E, R>(
    threadId: ThreadId,
    move: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

/**
 * The waits of this server process. All state is in memory: the stored hold alone never starts
 * anything, so a restart leaves each message for the user.
 */
export const makeStartWaits = Effect.fn("ParkedStart.makeStartWaits")(function* (ports: {
  readonly withLock: (
    threadId: ThreadId,
    work: Effect.Effect<void, StartWaitError>,
  ) => Effect.Effect<void, StartWaitError>;
  readonly read: (threadId: ThreadId, runId: RunId) => Effect.Effect<ParkedQueue, StartWaitError>;
  readonly hold: (
    runs: ReadonlyArray<OrchestrationV2Run>,
    reason: StartHoldReason,
  ) => Effect.Effect<void, StartWaitError>;
  /** Whether a readable blocker has cleared. */
  readonly cleared: (
    run: OrchestrationV2Run,
    blocker: StartBlocker,
  ) => Effect.Effect<boolean, StartWaitError>;
  /** Releases these runs and starts the first. */
  readonly start: (runs: ReadonlyArray<OrchestrationV2Run>) => Effect.Effect<void, StartWaitError>;
}) {
  const waits = new Map<ThreadId, Wait>();
  const wakes = new Map<ThreadId, Latch.Latch>();
  const fibers = yield* FiberSet.make<void, never>();
  // The caller's context can hold an open transaction or a command's services.
  const fork = yield* FiberSet.runtime(fibers)();

  const parkedRun = (queue: ParkedQueue, runId: RunId) => {
    const run = queue.runs.find((candidate) => candidate.id === runId);
    const hold = parseStartHold(queue.holds.get(runId)?.reason);
    return run?.status === "queued" && run.queueHeld === true && hold !== undefined
      ? { run, hold }
      : undefined;
  };
  const isActive = (queue: ParkedQueue) => queue.runs.some((run) => run.status !== "queued");

  const attempt = Effect.fn("ParkedStart.attempt")(function* (threadId: ThreadId) {
    const wait = waits.get(threadId);
    if (wait === undefined || wait.starting) return;
    const queue = yield* ports.read(threadId, wait.runId);
    const parked = parkedRun(queue, wait.runId);
    // Resume, Stop, cancel and delete all end the hold this wait belongs to.
    if (parked === undefined || !parked.hold.waits || queue.thread.deletedAt !== null) {
      waits.delete(threadId);
      return;
    }
    const waiting = queue.runs.filter(
      (run) => queue.holds.get(run.id)?.reason === startHoldReason(wait.blocker),
    );
    const selected = queue.thread.modelSelection.instanceId;
    if (
      queue.thread.archivedAt !== null ||
      // The user has since picked another provider; starting this would switch the thread back.
      (selected !== wait.selectedInstanceId && selected !== parked.run.providerInstanceId) ||
      queue.messageUpdatedAt !== wait.messageUpdatedAt ||
      (yield* Clock.currentTimeMillis) - wait.since >= START_WAIT_LIMIT_MS
    ) {
      yield* ports.hold(waiting, `start_held:${wait.blocker}`);
      waits.delete(threadId);
      return;
    }
    if (isActive(queue)) return;
    if (READABLE.has(wait.blocker) && !(yield* ports.cleared(parked.run, wait.blocker))) return;
    // Messages sent during the wait were held behind it. Every other hold keeps its work, and keeps
    // what was sent while it was there.
    const parkedAt = DateTime.toEpochMillis(queue.holds.get(wait.runId)!.heldAt);
    const sentBehind = (run: OrchestrationV2Run) => {
      const hold = queue.holds.get(run.id);
      return hold?.reason === "inherited" && DateTime.toEpochMillis(hold.heldAt) >= parkedAt;
    };
    const held = queue.runs.filter((run) => run.queueHeld === true);
    const released = held.every((run) => waiting.includes(run) || sentBehind(run)) ? held : waiting;
    wait.starting = true;
    yield* ports
      .start([parked.run, ...released.filter((run) => run.id !== wait.runId)])
      .pipe(Effect.onError(() => Effect.sync(() => void (wait.starting = false))));
  });

  const loop = Effect.fn("ParkedStart.loop")(function* (threadId: ThreadId, wake: Latch.Latch) {
    for (;;) {
      const wait = waits.get(threadId);
      // Nothing yields between this check and the delete, so a new wait always gets a loop.
      if (wait === undefined || wait.starting) {
        wakes.delete(threadId);
        return;
      }
      // What held the start may have cleared before this wait was recorded.
      const delay =
        wait.attempts === 0 && READABLE.has(wait.blocker)
          ? 0
          : RETRY_DELAYS_MS[
              Math.min(
                wait.attempts - (READABLE.has(wait.blocker) ? 1 : 0),
                RETRY_DELAYS_MS.length - 1,
              )
            ]!;
      yield* wake.await.pipe(Effect.timeoutOption(delay));
      yield* wake.close;
      wait.attempts += 1;
      yield* ports.withLock(threadId, attempt(threadId)).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("Could not retry a refused start", { threadId, cause });
            if ((yield* Clock.currentTimeMillis) - wait.since >= START_WAIT_LIMIT_MS)
              if (waits.get(threadId) === wait) waits.delete(threadId);
          }),
        ),
      );
    }
  });

  const begin = Effect.fn("ParkedStart.begin")(function* (threadId: ThreadId, runId: RunId) {
    const queue = yield* ports.read(threadId, runId);
    const parked = parkedRun(queue, runId);
    if (parked === undefined) return;
    const reason = startHoldReason(parked.hold.blocker);
    const behind = queue.runs.filter((run) => run.status === "queued" && run.queueHeld !== true);
    if (behind.length > 0 && !isActive(queue)) yield* ports.hold(behind, reason);
    if (!parked.hold.waits) return;
    const previous = waits.get(threadId);
    // Only the newest refused start waits. An older one, and what waits with it, needs Resume.
    if (previous !== undefined && previous.runId !== runId && parkedRun(queue, previous.runId)) {
      const replaced = queue.runs.filter(
        (run) =>
          run.id !== runId &&
          run.queueHeld === true &&
          parseStartHold(queue.holds.get(run.id)?.reason)?.waits === true,
      );
      yield* ports.hold(replaced, `start_held:${previous.blocker}`);
    }
    const continues =
      previous?.runId === runId &&
      previous.starting &&
      previous.messageUpdatedAt === queue.messageUpdatedAt;
    waits.set(threadId, {
      runId,
      blocker: parked.hold.blocker,
      since: continues ? previous.since : yield* Clock.currentTimeMillis,
      messageUpdatedAt: queue.messageUpdatedAt,
      selectedInstanceId: queue.thread.modelSelection.instanceId,
      attempts: continues ? previous.attempts : 0,
      starting: false,
    });
    if (wakes.has(threadId)) return;
    const wake = Latch.makeUnsafe();
    wakes.set(threadId, wake);
    fork(loop(threadId, wake));
  });

  const messageVersion = (threadId: ThreadId, wait: Wait) =>
    ports.read(threadId, wait.runId).pipe(
      Effect.map((queue) => queue.messageUpdatedAt),
      // An unknown version ends the wait, and the message then needs Resume.
      Effect.orElseSucceed(() => undefined),
    );
  const keepThroughMove = Effect.fn("ParkedStart.keepThroughMove")(function* <A, E, R>(
    threadId: ThreadId,
    move: Effect.Effect<A, E, R>,
  ) {
    const wait = waits.get(threadId);
    if (wait === undefined) return yield* move;
    const before = yield* messageVersion(threadId, wait);
    const result = yield* move;
    // An edit made before the move still ends the wait.
    if (before !== undefined && before === wait.messageUpdatedAt)
      wait.messageUpdatedAt = (yield* messageVersion(threadId, wait)) ?? before;
    return result;
  });

  return {
    begin,
    keepThroughMove,
    recheck: (threadId, blockers) => {
      const wait = waits.get(threadId);
      if (wait !== undefined && blockers.includes(wait.blocker)) wakes.get(threadId)?.openUnsafe();
    },
  } satisfies StartWaits;
});
