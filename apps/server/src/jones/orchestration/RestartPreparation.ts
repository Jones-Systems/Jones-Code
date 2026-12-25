import { Quiescence } from "@t3tools/shared/Quiescence";
import {
  EventId,
  type ProviderSessionId,
  type ProviderThreadId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import {
  OrchestrationV2ProviderRef,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { runtimeBinding } from "@t3tools/provider-core/server/ProviderAdapter";
import type {
  CapturedRuntimeStop,
  CapturedRuntimeRetirement,
  ProviderAdapterError,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type * as SqlError from "effect/sql/SqlError";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import type { ProviderTurnControlError } from "../../orchestration-v2/ProviderTurnControlService.ts";
import type {
  ProviderTurnStartError,
  ProviderTurnStartRunStateMissingError,
} from "../../orchestration-v2/ProviderTurnStartService.ts";
import type { ProviderSessionManagerV2Error } from "../../orchestration-v2/ProviderSessionManager.ts";
import { findSteerFailure } from "./LateSteer.ts";
import * as RestartHoldStore from "./RestartHoldStore.ts";

type RestartStartError = ProviderTurnStartError | ProviderTurnStartRunStateMissingError;

export const RESTART_TERMINAL_TIMEOUT_MS = 30_000;
/** How long one start waits for a receipt captured after its hold. Expiry keeps the hold. */
const LATE_RECEIPT_WAIT = "1 second";

export class RestartPreparationError extends Schema.TaggedError<RestartPreparationError>()(
  "RestartPreparationError",
  {
    threadId: ThreadId,
    stage: Schema.Literals(["interrupt", "terminal", "detach", "admission"]),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Provider restart preparation failed during ${this.stage}; the restart will not be replayed.`;
  }
}

export class RestartThreadHeld extends Schema.TaggedError<RestartThreadHeld>()(
  "RestartThreadHeld",
  { threadId: ThreadId, stage: Schema.Literals(["interrupt", "detach"]) },
) {
  override get message() {
    return this.stage === "interrupt"
      ? "The previous provider turn has an unresolved restart interrupt. Wait for its terminal evidence or stop that exact runtime before starting more work."
      : "The previous provider runtime has an unresolved restart retirement. Wait for its exact retirement or stop that runtime before starting more work.";
  }
}
const isRestartPreparationError = Schema.is(RestartPreparationError);
const isRestartThreadHeld = Schema.is(RestartThreadHeld);
const sameBinding = Schema.toEquivalence(ProviderRuntimeBinding);
const sameNativeRef = Schema.toEquivalence(OrchestrationV2ProviderRef);
/** The signals on which `runMain` shuts the server down. */
const STOP_SIGNALS = ["SIGTERM", "SIGINT"] as const;

export function findRestartPreparationFailure(
  value: unknown,
): RestartPreparationError | RestartThreadHeld | undefined {
  const pending = [value];
  const seen = new Set<unknown>();
  for (let remaining = 64; pending.length > 0 && remaining > 0; remaining -= 1) {
    const current = pending.pop();
    if (isRestartPreparationError(current) || isRestartThreadHeld(current)) return current;
    if (typeof current !== "object" || current === null || seen.has(current)) continue;
    seen.add(current);
    if (Cause.isCause(current)) {
      for (const reason of current.reasons) {
        if (reason._tag === "Fail") pending.push(reason.error);
        if (reason._tag === "Die") pending.push(reason.defect);
      }
    }
    if ("cause" in current) pending.push(current.cause);
  }
}

type RestartEffect = EffectOutbox.OrchestrationEffectV2 & {
  readonly request: Extract<
    EffectOutbox.OrchestrationEffectV2["request"],
    { type: "provider-turn.restart" }
  >;
};
type OldTarget = Pick<RestartEffect, "threadId"> &
  Pick<RestartEffect["request"], "providerThreadId" | "providerTurnId" | "interruptedAttemptId">;
/** `holdId` changes whenever the hold does, so a person can only release the one they were shown. */
export interface RestartHoldReference {
  readonly holdId: string;
  readonly stage: "interrupt" | "detach";
}
export interface ReleasedRestartHold {
  /** The previous agent's session, if this server process opened it. */
  readonly providerSessionId: ProviderSessionId | undefined;
}
export const UNPROVEN_START_NOTICE =
  "You chose to start without proof that the previous agent stopped. If it is still running, both agents can change the same files.";
export type RestartPreparationWriteError =
  | ProjectionStore.ProjectionStoreV2Error
  | EventSink.EventSinkV2Error;

export const awaitRestartTerminal = Effect.fn("RestartPreparation.awaitRestartTerminal")(
  function* (input: {
    readonly target: OldTarget;
    readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
    readonly sink: EventSink.EventSinkV2["Service"];
  }) {
    const { target, projections, sink } = input;
    const read = projections
      .getProviderControlContext(target.threadId, {
        providerThreadId: target.providerThreadId,
        providerTurnId: target.providerTurnId,
        attemptId: target.interruptedAttemptId,
      })
      .pipe(
        Effect.map(
          ({ providerTurn, attempt }) =>
            providerTurn?.id === target.providerTurnId &&
            providerTurn.runAttemptId === target.interruptedAttemptId &&
            providerTurn.status !== "running" &&
            attempt?.id === target.interruptedAttemptId &&
            attempt.status !== "running",
        ),
      );
    // The cursor precedes the first read; EventSink subscribes before replaying it.
    // The second read also covers a terminal committed while observation starts.
    const afterSequence = yield* sink.latestSequence({ threadId: target.threadId });
    if (yield* read) return;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const observation = yield* sink
          .stream({ threadId: target.threadId, afterSequence, eventType: "provider-turn.updated" })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-turn.updated" &&
                stored.event.payload.id === target.providerTurnId,
            ),
            Stream.mapEffect(() => read),
            Stream.filter(Boolean),
            Stream.runHead,
            Effect.flatMap((terminal) => (Option.isSome(terminal) ? Effect.void : Effect.never)),
            Effect.forkScoped,
          );
        if (yield* read) return;
        // Parked on the provider's terminal, as upstream's restart wait records it.
        yield* (yield* Quiescence).waiting(Fiber.join(observation));
      }),
    );
  },
  (effect, input) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(RESTART_TERMINAL_TIMEOUT_MS),
        orElse: () =>
          Effect.fail(
            new RestartPreparationError({
              threadId: input.target.threadId,
              stage: "terminal",
              cause: "The captured old provider turn has no persisted terminal evidence.",
            }),
          ),
      }),
    ),
);

export class RestartPreparation extends Context.Service<
  RestartPreparation,
  {
    readonly run: (input: {
      readonly effect: RestartEffect;
      readonly interrupt: Effect.Effect<void, ProviderTurnControlError | RestartPreparationError>;
      readonly detach: Effect.Effect<void, ProviderSessionManagerV2Error | RestartPreparationError>;
      readonly start: Effect.Effect<void, RestartStartError>;
      readonly captureStop?: (
        providerThread: OrchestrationV2ProviderThread,
      ) => Effect.Effect<
        CapturedRuntimeStop | null,
        ProviderAdapterError | ProviderSessionManagerV2Error
      >;
      readonly captureRetirement?: (
        binding: ProviderRuntimeBinding,
      ) => Effect.Effect<CapturedRuntimeRetirement | null, ProviderSessionManagerV2Error>;
      /** True only when the session manager proves that exact runtime generation ended. */
      readonly proveWriterEnded?: (runtimeGeneration: string | undefined) => Effect.Effect<boolean>;
    }) => Effect.Effect<
      void,
      | RestartPreparationError
      | RestartThreadHeld
      | RestartStartError
      | ProjectionStore.ProjectionStoreV2Error
      | EventStore.EventStoreV2Error
    >;
    readonly assertThreadOpen: (
      threadId: ThreadId,
    ) => Effect.Effect<void, RestartThreadHeld | ProjectionStore.ProjectionStoreV2Error>;
    /** Looks for the exact proof again, then names the hold that is left, if any. */
    readonly readHold: (
      threadId: ThreadId,
    ) => Effect.Effect<RestartHoldReference | null, ProjectionStore.ProjectionStoreV2Error>;
    /**
     * Opens the thread on a person's word. It records their choice and a visible notice, never a
     * Stop. Null when `holdId` is no longer the hold that blocks the thread.
     */
    readonly releaseWithoutProof: (input: {
      readonly threadId: ThreadId;
      readonly holdId: string;
      readonly refusedRun: Pick<OrchestrationV2Run, "id" | "rootNodeId" | "providerInstanceId">;
      readonly releasedBy: RestartHoldStore.RestartHoldReleaser;
      /**
       * Takes away what the previous agent could still do for this thread. It runs once the
       * release is recorded and before the thread opens, so no start can come first.
       */
      readonly cutOff: (providerSessionId: ProviderSessionId) => Effect.Effect<void>;
    }) => Effect.Effect<
      ReleasedRestartHold | null,
      ProjectionStore.ProjectionStoreV2Error | EventSink.EventSinkV2Error
    >;
    /** Conversations a person released, which this thread must not use again. */
    readonly releasedProviderThreads: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlySet<ProviderThreadId>, SqlError.SqlError>;
    readonly captureHeldRuntimeStop: (
      threadId: ThreadId,
    ) => Effect.Effect<CapturedRuntimeStop | null>;
    readonly resolveAfterTeardown: (binding: ProviderRuntimeBinding) => Effect.Effect<void>;
    readonly recordSteerFailure: (
      effect: EffectOutbox.OrchestrationEffectV2,
      cause: unknown,
    ) => Effect.Effect<void, RestartPreparationWriteError>;
  }
>()("t3/jones/orchestration/RestartPreparation") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const events = yield* EventStore.EventStoreV2;
  const store = yield* RestartHoldStore.make;
  const scope = yield* Effect.scope;
  type Hold = {
    readonly target: OldTarget;
    readonly binding: ProviderRuntimeBinding | undefined;
    readonly capture: CapturedRuntimeStop | null;
    readonly stage: "interrupt" | "detach";
    readonly heldAt: string;
    /** Absent once restored: the session belonged to the previous server process. */
    readonly providerSessionId?: ProviderSessionId;
    readonly readRetirement: Effect.Effect<CapturedRuntimeRetirement | null>;
    readonly writerEnded: Effect.Effect<boolean>;
    /** Taken over from a previous server process, so nothing here can observe its runtime. */
    readonly restored?: true;
    /** Set before the observer starts, so concurrent callers share one. */
    observed?: true;
    observer?: Fiber.Fiber<unknown>;
  };
  const holds = new Map<string, Hold>();
  const isCurrent = (id: string, hold: Hold) => holds.get(id) === hold;
  // The only way a hold leaves the map, so its observer cannot outlive it.
  const release = Effect.fn("RestartPreparation.release")(
    function* (id: string, hold: Hold) {
      const current = isCurrent(id, hold);
      if (current) holds.delete(id);
      hold.observer?.interruptUnsafe();
      // A row left behind holds the thread again after a restart; it never opens one.
      if (current)
        yield* store
          .remove(id)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not remove a cleared restart hold", { id, cause }),
            ),
          );
    },
    (effect) => Effect.uninterruptible(effect),
  );
  // Outlives the caller but not the hold. Only an exact receipt clears the hold, whenever it arrives.
  const observeRetirement = Effect.fn("RestartPreparation.observeRetirement")(
    function* (id: string, hold: Hold, retirement: CapturedRuntimeRetirement) {
      if (hold.observed || !isCurrent(id, hold)) return;
      hold.observed = true;
      const observer = yield* Effect.gen(function* () {
        const observation = yield* retirement.awaitRetired.pipe(Effect.forkChild);
        const result = yield* Fiber.await(observation);
        return Exit.isFailure(result) ? yield* Effect.fail(result.cause) : result.value;
      }).pipe(
        // oxlint-disable-next-line t3code/no-unbounded-retry -- legacy Jones retry is bounded by the hold's lifetime
        Effect.retry({ schedule: Schedule.spaced("1 second") }),
        Effect.tap((receipt) =>
          hold.binding !== undefined && sameBinding(hold.binding, receipt.binding)
            ? release(id, hold)
            : Effect.void,
        ),
        Effect.ignoreCause,
        Effect.forkIn(scope, { uninterruptible: false }),
      );
      hold.observer = observer;
      // The hold can be released while the observer is being forked.
      if (!isCurrent(id, hold)) observer.interruptUnsafe();
      return observer;
    },
    // A caller interrupted here must not leave an observer the hold does not know about.
    (effect) => Effect.uninterruptible(effect),
  );
  // Three proofs about the held runtime free it here: a recorded Stop, its adapter's proof that the
  // generation closed, or a retirement receipt. A closed session alone is none of them. A captured
  // retirement can stay pending for good, and resolveAfterTeardown reports only a Stop that finishes
  // later, so each start reads all three, whatever the hold captured.
  const clearIfRuntimeEnded = Effect.fn("RestartPreparation.clearIfRuntimeEnded")(function* (
    id: string,
    hold: Hold,
  ) {
    const stopped =
      hold.binding !== undefined &&
      (yield* sink.hasStoppedRuntime(hold.binding).pipe(Effect.orElseSucceed(() => false)));
    if (stopped || (yield* hold.writerEnded)) return yield* release(id, hold);
    if (hold.observed) return;
    const retirement = yield* hold.readRetirement;
    if (retirement === null) return;
    const observer = yield* observeRetirement(id, hold, retirement);
    if (observer !== undefined)
      yield* Fiber.await(observer).pipe(Effect.timeoutOption(LATE_RECEIPT_WAIT));
  });
  const readTurnStatus = Effect.fn("RestartPreparation.readTurnStatus")(function* (
    target: RestartHoldStore.SavedRestartHold["target"],
  ) {
    const { providerTurn } = yield* projections.getProviderControlContext(target.threadId, {
      providerThreadId: target.providerThreadId,
      providerTurnId: target.providerTurnId,
      attemptId: target.interruptedAttemptId,
    });
    return providerTurn?.id === target.providerTurnId &&
      providerTurn.runAttemptId === target.interruptedAttemptId
      ? providerTurn.status
      : undefined;
  });
  // This service is built before recovery and every start, so a saved hold is back before either.
  yield* Effect.gen(function* () {
    for (const saved of yield* store.list()) {
      const { restoredBefore, effectId, target, binding, stage, heldAt } = saved;
      if (stage === "interrupt" && !restoredBefore) {
        // The process that set the hold may have recorded the turn's own ending after the last
        // start it refused. "cancelled" is what its shutdown writes without hearing from the turn.
        const status = yield* readTurnStatus(target).pipe(Effect.orElseSucceed(() => undefined));
        if (status === "completed" || status === "interrupted" || status === "failed") {
          yield* store.remove(effectId);
          continue;
        }
      }
      yield* store.markRestored(effectId);
      holds.set(effectId, {
        target,
        binding,
        capture: null,
        stage,
        heldAt,
        readRetirement: Effect.succeed(null),
        writerEnded: Effect.succeed(false),
        restored: true,
      });
    }
  }).pipe(Effect.orDie);
  // Prepended, so it is set before the shutdown interrupts any restart.
  let stopping = false;
  const onStop = () => {
    stopping = true;
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      for (const signal of STOP_SIGNALS) process.prependListener(signal, onStop);
    }),
    () =>
      Effect.sync(() => {
        for (const signal of STOP_SIGNALS) process.off(signal, onStop);
      }),
  );
  // Proof that a runtime ended lives in this process only, so read it before the rows outlive it.
  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      Array.from(holds),
      ([id, hold]) => Effect.when(release(id, hold), hold.writerEnded),
      { discard: true },
    ),
  );
  const assertThreadOpen = Effect.fn("RestartPreparation.assertThreadOpen")(function* (
    threadId: ThreadId,
  ) {
    for (const [id, hold] of holds) {
      if (hold.target.threadId !== threadId) continue;
      // After a server restart, recovery closes leftover turns itself, so their status proves nothing.
      if (hold.stage === "interrupt" && hold.restored === undefined) {
        const status = yield* readTurnStatus(hold.target);
        if (status !== undefined && status !== "running") {
          yield* release(id, hold);
          continue;
        }
      }
      yield* clearIfRuntimeEnded(id, hold);
      if (!isCurrent(id, hold)) continue;
      return yield* new RestartThreadHeld({ threadId, stage: hold.stage });
    }
  });
  const holdIdOf = (effectId: string, hold: Hold) => `${effectId}@${hold.heldAt}`;
  const readHold = Effect.fn("RestartPreparation.readHold")(function* (threadId: ThreadId) {
    const open = yield* assertThreadOpen(threadId).pipe(
      Effect.as(true),
      Effect.catchTags({ RestartThreadHeld: () => Effect.succeed(false) }),
    );
    // The first one left is the one that refused, and the only one a person is asked about.
    const held = open
      ? undefined
      : Array.from(holds).find(([, hold]) => hold.target.threadId === threadId);
    return held === undefined ? null : { holdId: holdIdOf(...held), stage: held[1].stage };
  });
  const releaseWithoutProof = Effect.fn("RestartPreparation.releaseWithoutProof")(
    function* (input: Parameters<RestartPreparation["Service"]["releaseWithoutProof"]>[0]) {
      const { threadId, holdId, refusedRun, releasedBy, cutOff } = input;
      if ((yield* readHold(threadId))?.holdId !== holdId) return null;
      const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunId: refusedRun.id,
      });
      const entry = Array.from(holds).find((held) => holdIdOf(...held) === holdId);
      if (entry === undefined) return null;
      const [effectId, hold] = entry;
      const { target, binding, stage, heldAt } = hold;
      const now = yield* DateTime.now;
      const noticeId = `restart-hold-release:${holdId}`;
      yield* sink.write({
        // The record, the end of the saved hold and the visible notice commit together.
        onlyIf: store
          .recordRelease(
            { effectId, target, binding, stage, heldAt },
            { refusedRunId: refusedRun.id, releasedAt: DateTime.formatIso(now), releasedBy },
          )
          .pipe(Effect.as(true), Effect.orDie),
        events: [
          {
            id: EventId.make(noticeId),
            type: "turn-item.updated",
            threadId,
            runId: refusedRun.id,
            ...(refusedRun.rootNodeId === null ? {} : { nodeId: refusedRun.rootNodeId }),
            providerInstanceId: refusedRun.providerInstanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(noticeId),
              threadId,
              runId: refusedRun.id,
              nodeId: refusedRun.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: Math.max(0, ...turnItems.map((item) => item.ordinal)) + 1,
              type: "system_notice",
              level: "warning",
              title: null,
              message: UNPROVEN_START_NOTICE,
              status: "completed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      if (hold.providerSessionId !== undefined) yield* cutOff(hold.providerSessionId);
      yield* release(effectId, hold);
      return { providerSessionId: hold.providerSessionId };
    },
    (effect) => Effect.uninterruptible(effect),
  );
  return RestartPreparation.of({
    assertThreadOpen,
    readHold,
    releaseWithoutProof,
    releasedProviderThreads: store.released,
    captureHeldRuntimeStop: Effect.fn("RestartPreparation.captureHeldRuntimeStop")(function* (
      threadId: ThreadId,
    ) {
      const targets = Array.from(holds.values()).filter(
        (hold) => hold.target.threadId === threadId,
      );
      const capture = targets.length === 1 ? targets[0]!.capture : null;
      if (capture === null) return null;
      if (capture.retirement !== undefined && (yield* capture.retirement.started)) return capture;
      return (yield* capture.isCurrent) ? capture : null;
    }),
    resolveAfterTeardown: Effect.fn("RestartPreparation.resolveAfterTeardown")(function* (binding) {
      for (const [id, hold] of holds) {
        if (
          hold.binding !== undefined &&
          Object.entries(hold.binding).every(
            ([key, value]) => binding[key as keyof ProviderRuntimeBinding] === value,
          )
        )
          yield* release(id, hold);
      }
    }),
    run: Effect.fn("RestartPreparation.run")(function* ({
      effect,
      interrupt,
      detach,
      start,
      captureStop,
      captureRetirement,
      proveWriterEnded,
    }: Parameters<RestartPreparation["Service"]["run"]>[0]) {
      const { request, threadId } = effect;
      const committed = yield* events
        .readByCommandId({ commandId: effect.commandId })
        .pipe(Stream.runCollect);
      const runEvent = committed.find(
        ({ event }) => event.type === "run.updated" && event.payload.id === request.runId,
      )?.event;
      const attemptEvent = committed.find(
        ({ event }) =>
          event.type === "run-attempt.created" && event.payload.runId === request.runId,
      )?.event;
      const nodeEvent = committed.find(
        ({ event }) =>
          runEvent?.type === "run.updated" &&
          event.type === "node.updated" &&
          event.payload.runId === request.runId &&
          event.payload.id === runEvent.payload.rootNodeId &&
          event.payload.parentNodeId === null,
      )?.event;
      if (
        runEvent?.type !== "run.updated" ||
        attemptEvent?.type !== "run-attempt.created" ||
        nodeEvent?.type !== "node.updated" ||
        runEvent.threadId !== threadId ||
        runEvent.payload.activeAttemptId !== attemptEvent.payload.id ||
        attemptEvent.payload.id === request.interruptedAttemptId ||
        runEvent.payload.rootNodeId !== nodeEvent.payload.id ||
        attemptEvent.payload.rootNodeId !== nodeEvent.payload.id
      ) {
        return yield* new RestartPreparationError({
          threadId,
          stage: "admission",
          cause: "The recorded restart successor is unavailable.",
        });
      }
      const run = runEvent.payload;
      const attempt = attemptEvent.payload;
      const node = nodeEvent.payload;
      const current = yield* projections.getThreadRecords(threadId, ["runs"], {
        runIds: [run.id],
      });
      if (
        !current.runs.some(
          (row) =>
            row.id === run.id && row.status === "starting" && row.activeAttemptId === attempt.id,
        )
      )
        return;
      const old = yield* projections.getProviderControlContext(threadId, {
        providerThreadId: request.providerThreadId,
        providerTurnId: request.providerTurnId,
        attemptId: request.interruptedAttemptId,
      });
      const replacement = request.sessionTransition;
      const separateAccount =
        replacement?.type === "replace" && run.providerThreadId !== request.providerThreadId;
      const destination = separateAccount
        ? committed.find(
            ({ event }) =>
              event.type === "provider-thread.updated" && event.payload.id === run.providerThreadId,
          )?.event
        : undefined;
      const oldThread =
        old.providerThread !== undefined && old.attempt !== undefined
          ? {
              ...old.providerThread,
              providerSessionId: request.providerSessionId,
              providerInstanceId: old.attempt.providerInstanceId,
            }
          : undefined;
      if (
        separateAccount &&
        (destination?.type !== "provider-thread.updated" ||
          old.providerThread === undefined ||
          old.attempt?.providerThreadId !== request.providerThreadId ||
          old.attempt.runId !== request.runId ||
          old.providerThread.providerSessionId !== request.providerSessionId ||
          old.providerThread.providerInstanceId !== old.attempt.providerInstanceId ||
          destination.threadId !== threadId ||
          destination.payload.appThreadId !== threadId ||
          destination.payload.id !== attempt.providerThreadId ||
          destination.payload.id !== node.providerThreadId ||
          destination.payload.driver !== old.providerThread.driver ||
          destination.payload.providerSessionId !== replacement.replacementProviderSessionId ||
          destination.payload.providerInstanceId !== run.providerInstanceId ||
          destination.payload.providerInstanceId === old.providerThread.providerInstanceId ||
          destination.payload.runtimeIdentity !== undefined ||
          destination.payload.nativeThreadRef === null ||
          old.providerThread.nativeThreadRef === null ||
          !sameNativeRef(destination.payload.nativeThreadRef, old.providerThread.nativeThreadRef))
      )
        return yield* new RestartPreparationError({
          threadId,
          stage: "admission",
          cause: "The recorded account restart does not match its source and destination.",
        });
      const generation = oldThread?.runtimeIdentity?.runtimeGeneration;
      const binding =
        oldThread === undefined
          ? undefined
          : generation !== undefined
            ? runtimeBinding(oldThread, generation)
            : separateAccount
              ? ((yield* sink
                  .readStoppedRuntime(oldThread)
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new RestartPreparationError({ threadId, stage: "admission", cause }),
                    ),
                  )) ?? undefined)
              : undefined;
      const candidate =
        captureStop !== undefined && oldThread !== undefined
          ? yield* captureStop(oldThread).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(
                      Cause.fromReasons<never>(cause.reasons.filter(Cause.isInterruptReason)),
                    )
                  : Effect.succeed(null),
              ),
            )
          : null;
      const capture =
        candidate !== null && binding !== undefined && sameBinding(binding, candidate.binding)
          ? candidate
          : null;
      const readRetirement =
        captureRetirement === undefined || binding === undefined
          ? Effect.succeed(null)
          : captureRetirement(binding).pipe(
              Effect.map((retirement) =>
                retirement !== null && sameBinding(binding, retirement.binding) ? retirement : null,
              ),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(
                      Cause.fromReasons<never>(cause.reasons.filter(Cause.isInterruptReason)),
                    )
                  : Effect.succeed(null),
              ),
            );
      let retirement: CapturedRuntimeRetirement | null = null;
      let stage: "interrupt" | "detach" | "admission" = "admission";
      const preparation = Effect.gen(function* () {
        yield* assertThreadOpen(threadId);
        stage = "interrupt";
        yield* interrupt;
        stage = "detach";
        retirement = yield* readRetirement;
        yield* detach.pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause);
              retirement ??= yield* readRetirement;
              if (retirement === null || binding === undefined)
                return yield* Effect.failCause(cause);
              // Detach's short caller deadline does not cancel its captured worker.
              // Await that worker's proof once; never dispatch retirement again.
              const receipt = yield* retirement.awaitRetired.pipe(
                Effect.timeout("2 minutes"),
                Effect.catchCause((observationCause) =>
                  Cause.hasInterruptsOnly(observationCause)
                    ? Effect.failCause(
                        Cause.fromReasons<never>(
                          observationCause.reasons.filter(Cause.isInterruptReason),
                        ),
                      )
                    : Effect.failCause(cause),
                ),
              );
              if (!sameBinding(binding, receipt.binding)) return yield* Effect.failCause(cause);
            }),
          ),
        );
        if (destination?.type === "provider-thread.updated" && oldThread !== undefined) {
          retirement ??= yield* readRetirement;
          const receipt =
            retirement === null
              ? null
              : yield* retirement.awaitRetired.pipe(Effect.timeout("2 minutes"));
          if (
            binding === undefined ||
            (receipt === null
              ? !(yield* sink.hasStoppedRuntime(binding))
              : !sameBinding(binding, receipt.binding))
          )
            return yield* new RestartPreparationError({
              threadId,
              stage: "detach",
              cause: "The original account writer has no exact retirement proof.",
            });

          stage = "admission";
          const recorded = destination.payload;
          const fresh = yield* projections.getThreadRecords(
            threadId,
            ["runs", "providerThreads", "providerSessions"],
            { runIds: [run.id] },
          );
          const currentRun = fresh.runs.find((row) => row.id === run.id);
          if (currentRun?.activeAttemptId !== attempt.id || currentRun.status !== "starting")
            return false;
          const current = fresh.providerThreads.find((row) => row.id === recorded.id);
          const activeId = fresh.thread.activeProviderThreadId;
          if (
            currentRun.providerThreadId !== recorded.id ||
            currentRun.providerInstanceId !== recorded.providerInstanceId ||
            current === undefined ||
            current.appThreadId !== recorded.appThreadId ||
            current.driver !== recorded.driver ||
            current.providerInstanceId !== recorded.providerInstanceId ||
            current.providerSessionId !== recorded.providerSessionId ||
            current.runtimeIdentity !== undefined ||
            current.nativeThreadRef === null ||
            recorded.nativeThreadRef === null ||
            !sameNativeRef(current.nativeThreadRef, recorded.nativeThreadRef) ||
            (activeId !== current.id && activeId !== oldThread.id)
          )
            return yield* new RestartPreparationError({
              threadId,
              stage: "admission",
              cause: "The recorded account restart no longer owns its destination.",
            });

          // An update from the interrupted writer may have briefly become the active row.
          // Its captured attachment is fenced now, so restore the current attempt's destination.
          const occurredAt = yield* DateTime.now;
          const successorEvents: Array<OrchestrationV2DomainEvent> = [];
          if (fresh.providerSessions.some((session) => session.id === request.providerSessionId))
            successorEvents.push({
              id: EventId.make(`${effect.id}:preparation:source-detached`),
              type: "provider-session.detached",
              threadId,
              runId: run.id,
              driver: oldThread.driver,
              providerInstanceId: oldThread.providerInstanceId,
              occurredAt,
              payload: {
                providerSessionId: request.providerSessionId,
                detachedAt: occurredAt,
                reason: "Account switch retired the previous writer.",
              },
            });
          if (activeId !== current.id)
            successorEvents.push({
              id: EventId.make(`${effect.id}:preparation:destination`),
              type: "provider-thread.updated",
              threadId,
              runId: run.id,
              driver: current.driver,
              providerInstanceId: current.providerInstanceId,
              occurredAt,
              payload: current,
            });
          if (successorEvents.length > 0) {
            const activation = yield* sink.writeIfRunCurrent({
              threadId,
              runId: run.id,
              activeAttemptId: attempt.id,
              expectedStatus: "starting",
              ...(activeId === current.id
                ? {}
                : {
                    runtimeIdentityBoundary: {
                      expectedGeneration: null,
                      expectedProviderThreadIdentity: current,
                    },
                  }),
              events: successorEvents,
            });
            if (!activation.committed)
              return yield* new RestartPreparationError({
                threadId,
                stage: "admission",
                cause: "The account restart changed before the destination could be activated.",
              });
          }
        }
        return true;
      });
      const result = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const result = yield* Effect.exit(restore(preparation));
          if (Exit.isSuccess(result)) return result;
          // Hold before publishing failure: queued work may react to that commit.
          if (stage !== "admission") {
            if (stage === "detach" && retirement === null)
              retirement = yield* readRetirement.pipe(
                Effect.catchCause(() => Effect.succeed(null)),
              );
            const hold: Hold = {
              target: { threadId, ...request },
              binding,
              capture,
              stage,
              heldAt: DateTime.formatIso(yield* DateTime.now),
              providerSessionId: request.providerSessionId,
              readRetirement,
              writerEnded: proveWriterEnded?.(binding?.runtimeGeneration) ?? Effect.succeed(false),
            };
            const replaced = holds.get(effect.id);
            if (replaced !== undefined) yield* release(effect.id, replaced);
            holds.set(effect.id, hold);
            // Nothing failed when only a shutdown cut the restart short. The old turn then ends like
            // every other turn this server was running, and none of those holds its thread.
            const onlyShutDown =
              stopping && replaced === undefined && Cause.hasInterruptsOnly(result.cause);
            // Saved before the failure is published, so no restart can fall between the two.
            if (!onlyShutDown)
              yield* store
                .save({ ...hold, effectId: effect.id })
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.logError(
                      "Could not save a restart hold; a server restart will forget it",
                      { threadId, cause },
                    ),
                  ),
                );
            // Keep the original observer after detach returns; missing manager state is never retirement proof.
            if (stage === "detach" && retirement !== null)
              yield* observeRetirement(effect.id, hold, retirement);
          }
          const reportedStage = findRestartPreparationFailure(result.cause)?.stage ?? stage;
          const terminalReason = sink.supersededTerminalTrace?.read({ threadId, ...request });
          const now = yield* DateTime.now;
          const eventBase = {
            threadId,
            runId: run.id,
            nodeId: node.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
          };
          const failure = {
            class: "provider_error" as const,
            message:
              reportedStage === "terminal"
                ? "Restart preparation failed during terminal. Durable terminal confirmation for the previous provider turn is unavailable. The replacement was not started."
                : `Restart preparation failed during ${reportedStage}. The replacement was not started. Stop the previous runtime before trying again.`,
            code:
              reportedStage === "terminal"
                ? `restart_terminal_unpersisted_${terminalReason ?? "none_observed"}`
                : null,
            retryable: false,
          };
          const failureEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
            {
              ...eventBase,
              id: EventId.make(`${effect.id}:preparation:item`),
              type: "turn-item.updated",
              payload: {
                id: TurnItemId.make(`${effect.id}:preparation`),
                threadId,
                runId: run.id,
                nodeId: node.id,
                providerThreadId: attempt.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 0,
                type: "error",
                title: "Provider restart could not finish",
                failure,
                status: "failed",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
            {
              ...eventBase,
              id: EventId.make(`${effect.id}:preparation:run`),
              type: "run.updated",
              payload: { ...run, status: "failed", completedAt: now },
            },
            {
              ...eventBase,
              id: EventId.make(`${effect.id}:preparation:attempt`),
              type: "run-attempt.updated",
              payload: { ...attempt, status: "failed", completedAt: now },
            },
            {
              ...eventBase,
              id: EventId.make(`${effect.id}:preparation:node`),
              type: "node.updated",
              payload: { ...node, status: "failed", completedAt: now },
            },
          ];
          yield* sink
            .writeIfRunCurrent({
              threadId,
              runId: run.id,
              activeAttemptId: attempt.id,
              expectedStatus: "starting",
              events: failureEvents,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.fail(new RestartPreparationError({ threadId, stage: reportedStage, cause })),
              ),
            );
          return result;
        }),
      );
      if (Exit.isFailure(result))
        return yield* new RestartPreparationError({
          threadId,
          stage: findRestartPreparationFailure(result.cause)?.stage ?? stage,
          cause: result.cause,
        });
      if (result.value) yield* start;
    }),
    recordSteerFailure: Effect.fn("RestartPreparation.recordSteerFailure")(function* (
      effect: EffectOutbox.OrchestrationEffectV2,
      cause: unknown,
    ) {
      if (
        effect.request.type !== "provider-turn.steer" &&
        effect.request.type !== "provider-turn.steer-batch"
      )
        return;
      const failure = findSteerFailure(cause);
      if (failure === undefined) return;
      const context = yield* projections.getProviderControlContext(effect.threadId, effect.request);
      if (context.run === undefined || context.providerTurn === undefined) return;
      const now = yield* DateTime.now;
      const id = TurnItemId.make(`${effect.id}:control-failure`);
      const existing = yield* projections.getTurnItem({ threadId: effect.threadId, itemId: id });
      if (existing !== null) return;
      const unknown = failure._tag === "SteerOutcomeUnknown";
      yield* sink.write({
        events: [
          {
            id: EventId.make(`${effect.id}:control-failure`),
            type: "turn-item.updated",
            threadId: effect.threadId,
            runId: context.run.id,
            nodeId: context.providerTurn.nodeId,
            occurredAt: now,
            payload: {
              id,
              threadId: effect.threadId,
              runId: context.run.id,
              nodeId: context.providerTurn.nodeId,
              providerThreadId: effect.request.providerThreadId,
              providerTurnId: effect.request.providerTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              type: "error",
              title: "Steering message not confirmed",
              failure: {
                class: "provider_error",
                message: unknown
                  ? "The provider did not acknowledge this steering message in time. Delivery is unknown; it will not be sent again. New work on this provider account is held until the request is reconciled or its runtime is stopped."
                  : "This steering message was not sent because provider control admission was unavailable. It will not be retried automatically.",
                code: null,
                retryable: false,
              },
              status: "failed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
    }),
  });
});

export const layer = Layer.effect(RestartPreparation, make);
