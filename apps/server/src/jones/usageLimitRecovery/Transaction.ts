import type { CommandId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import {
  latestExecutedRun,
  latestRootProviderFailureItem,
  usageLimitRecoveryResetAt,
} from "@t3tools/shared/orchestrationV2ThreadError";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { PendingOrchestrationEffectV2 } from "../../orchestration-v2/EffectOutbox.ts";
import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { makeRuntimeStopMethods } from "../runtime/RuntimeStopSqlite.ts";
import { makeUsageLimitRecoveryStore } from "./Store.ts";
import { usageLimitSettlementBlockerMessage } from "../orchestration/SelfSettlement.ts";

export const autoSettlementRecoveryReason = usageLimitSettlementBlockerMessage;

export class UsageLimitRecoveryStartupError extends Schema.TaggedError<UsageLimitRecoveryStartupError>()(
  "UsageLimitRecoveryStartupError",
  { cause: Schema.Defect() },
) {}

export interface UsageLimitClaim {
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly generation: number;
  readonly kind: "deadline" | "manual" | "failover";
}

interface RecoveryCommand {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly acceptedAt: DateTime.Utc;
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
}

const commandGeneration = (commandId: CommandId) => /:generation:(\d+)$/.exec(commandId)?.[1];

export function makeUsageLimitRecoveryTransaction(
  sql: SqlClient.SqlClient,
  projections: Pick<
    ProjectionStoreV2Shape,
    "getRun" | "getThreadRecords" | "hasRunInterruptRequest"
  >,
) {
  const tables = makeJonesTablePresence(sql);
  const store = makeUsageLimitRecoveryStore(sql, tables);
  const stops = makeRuntimeStopMethods(sql, tables);
  const stopped = Effect.fn("UsageLimitRecovery.sourceStopped")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    return (
      (yield* stops.hasRunFence(threadId, runId)) ||
      (yield* stops.hasAttributedRunStop(threadId, runId)) ||
      (yield* projections.hasRunInterruptRequest(threadId, runId))
    );
  });

  const recordFailure = Effect.fn("UsageLimitRecovery.recordTerminalFailure")(function* (
    run: OrchestrationV2Run,
  ) {
    const { id: runId, threadId, activeAttemptId: attemptId, rootNodeId } = run;
    if (run.status !== "failed" || attemptId === null || rootNodeId === null) return;
    const records = yield* projections.getThreadRecords(
      threadId,
      ["attempts", "turnItems", "providerThreads"],
      {
        attemptIds: [attemptId],
        turnItemTypes: ["error"],
        turnItemRunIds: [runId],
        ...(run.providerThreadId === null ? {} : { providerThreadIds: [run.providerThreadId] }),
      },
    );
    const attempt = records.attempts.find((row) => row.id === attemptId);
    const error = latestRootProviderFailureItem(run, records.turnItems);
    if (
      records.thread.deletedAt !== null ||
      attempt?.status !== "failed" ||
      attempt.runId !== runId ||
      attempt.rootNodeId !== rootNodeId ||
      attempt.providerInstanceId !== run.providerInstanceId ||
      error?.failure.class !== "usage_limit" ||
      (error.providerThreadId !== null && error.providerThreadId !== attempt.providerThreadId) ||
      (error.providerTurnId !== null && error.providerTurnId !== attempt.providerTurnId)
    )
      return;
    const providerThread = records.providerThreads.find(
      (row) => row.id === attempt.providerThreadId,
    );
    const observedAt = run.completedAt ?? error.updatedAt;
    const predecessor = yield* store.getForSuccessor(threadId, runId);
    const resetAt = error.failure.resetAt ?? null;
    const repeatedWindow =
      predecessor != null &&
      predecessor.providerInstanceId === run.providerInstanceId &&
      (resetAt === null ||
        (predecessor.resetAt !== null && Date.parse(resetAt) <= Date.parse(predecessor.resetAt)));
    const stopTime = (yield* stopped(threadId, runId)) ? observedAt : predecessor?.stoppedAt;
    const inserted = yield* store.recordFailure({
      threadId,
      runId,
      attemptId,
      rootNodeId,
      evidenceId: error.id,
      providerInstanceId: run.providerInstanceId,
      providerSessionId: providerThread?.providerSessionId ?? null,
      providerThreadId: attempt.providerThreadId,
      providerTurnId: attempt.providerTurnId,
      nativeThreadId: attempt.nativeThreadId ?? null,
      driverKind: providerThread?.driver ?? null,
      model: run.modelSelection.model,
      projectId: records.thread.projectId,
      worktreePath: records.thread.worktreePath,
      branch: records.thread.branch,
      observedAt,
      resetAt,
      resetProvenance: error.failure.resetAt == null ? null : "provider_failure",
      failureCode: error.failure.code,
      initialReason: repeatedWindow ? "same_window" : "auto_resume_disabled",
      ...(stopTime == null ? {} : { stoppedAt: stopTime }),
    });
    if (inserted && predecessor != null) {
      yield* store.resolve({
        ...predecessor,
        state: "superseded",
        evidenceId: error.id,
        reason: "successor_exhausted",
        at: observedAt,
      });
    }
    if (!inserted && resetAt !== null) {
      const original = yield* store.getForRun(threadId, runId, attemptId);
      if (original != null && original.resetAt === null && original.reason === "unknown_reset")
        yield* store.observeReset({
          ...original,
          observedAt: error.updatedAt,
          evidenceId: error.id,
          resetAt,
          resetProvenance: "provider_failure",
          at: yield* DateTime.now,
        });
    }
  });

  const claim = Effect.fn("UsageLimitRecovery.claimSuccessor")(function* (
    basis: UsageLimitClaim,
    input: RecoveryCommand,
  ) {
    const successor = input.events.find(
      (event) => event.type === "run.created" && event.threadId === input.threadId,
    );
    if (
      successor?.type !== "run.created" ||
      (successor.payload.status !== "starting" && successor.payload.status !== "preparing") ||
      !input.effects.some(
        (effect) =>
          effect.request.type === "provider-turn.start" &&
          effect.request.runId === successor.payload.id,
      )
    )
      return false;
    const current = yield* store.getForRun(input.threadId, basis.runId, basis.attemptId);
    if (current?.generation !== basis.generation || current.successorRunId !== null) return false;
    const scheduled = commandGeneration(input.commandId);
    if (
      basis.kind === "deadline" &&
      scheduled !== undefined &&
      Number(scheduled) !== basis.generation
    )
      return false;
    if (basis.kind !== "manual" && current.stoppedAt !== null) return false;
    const live = yield* projections.getThreadRecords(
      input.threadId,
      ["runs", "runtimeRequests", "providerThreads", "attempts"],
      {
        runStatuses: ["preparing", "starting", "running", "waiting"],
        includeLatestExecutedRun: true,
        attemptIds: [basis.attemptId],
        runtimeRequestStatuses: ["pending"],
        ...(current.providerThreadId == null
          ? {}
          : { providerThreadIds: [current.providerThreadId] }),
      },
    );
    const source = latestExecutedRun(live.runs);
    const attempt = live.attempts.find((row) => row.id === basis.attemptId);
    if (
      source?.id !== basis.runId ||
      source.status !== "failed" ||
      source.activeAttemptId !== basis.attemptId ||
      attempt?.status !== "failed" ||
      attempt.providerTurnId !== current.providerTurnId ||
      live.thread.archivedAt !== null ||
      live.thread.deletedAt !== null ||
      live.runtimeRequests.some((request) => request.status === "pending")
    )
      return false;
    const provider = live.providerThreads.find((row) => row.id === current.providerThreadId);
    if (
      basis.kind !== "manual" &&
      (provider?.goal?.status === "paused" ||
        (attempt.startedModes !== undefined &&
          (attempt.startedModes.runtimeMode !== live.thread.runtimeMode ||
            attempt.startedModes.interactionMode !== live.thread.interactionMode)) ||
        (basis.kind === "failover" && current.reason === "disarmed"))
    )
      return false;
    if (
      basis.kind !== "manual" &&
      current.projectId !== null &&
      (current.projectId !== live.thread.projectId ||
        current.worktreePath !== live.thread.worktreePath ||
        current.branch !== live.thread.branch)
    ) {
      yield* store.hold({ ...current, at: input.acceptedAt, reason: "workspace_changed" });
      return false;
    }
    const now = DateTime.toEpochMillis(input.acceptedAt);
    if (
      basis.kind === "deadline" &&
      (current.state !== "waiting_reset" ||
        current.nextEligibleAt === null ||
        Date.parse(current.nextEligibleAt) > now ||
        live.thread.settledOverride === "settled" ||
        (live.thread.snoozedUntil != null &&
          DateTime.toEpochMillis(live.thread.snoozedUntil) > now) ||
        live.thread.providerInstanceId !== source.providerInstanceId ||
        (current.nativeThreadId !== null &&
          provider?.nativeThreadRef?.nativeId !== current.nativeThreadId) ||
        successor.payload.providerInstanceId !== source.providerInstanceId)
    )
      return false;
    return yield* store.admit({
      ...basis,
      threadId: input.threadId,
      successorRunId: successor.payload.id,
      commandId: input.commandId,
      at: DateTime.formatIso(input.acceptedAt),
      allowEarlyAdmission: basis.kind !== "deadline",
      allowStoppedManual: basis.kind === "manual",
    });
  });

  // The server's retry time when `runId` is a continuation refused without a later reset,
  // within the bounded backoff; null otherwise.
  const refusedContinuationRetry = Effect.fn("UsageLimitRecovery.refusedContinuationRetry")(
    function* (threadId: ThreadId, runId: RunId) {
      const run = yield* projections.getRun(threadId, runId);
      if (run == null || run.usageLimitContinuationOfRunId === undefined) return null;
      const runs: Array<OrchestrationV2Run> = [run];
      for (let current = run; runs.length <= 3;) {
        const sourceRunId = current.usageLimitContinuationOfRunId;
        if (sourceRunId === undefined) break;
        const source = yield* projections.getRun(threadId, sourceRunId);
        if (source == null) break;
        runs.push(source);
        current = source;
      }
      const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["error"],
        turnItemRunIds: runs.map((candidate) => candidate.id),
      });
      return usageLimitRecoveryResetAt(run, runs, turnItems);
    },
  );

  const applyChoice = Effect.fn("UsageLimitRecovery.applyChoice")(function* (
    input: RecoveryCommand,
  ) {
    const event = input.events.find(
      (candidate) =>
        candidate.type === "thread.metadata-updated" && candidate.threadId === input.threadId,
    );
    if (event?.type !== "thread.metadata-updated") return true;
    const recovery = event.payload.limitRecovery;
    const row =
      recovery == null
        ? yield* store.getOpenForThread(input.threadId)
        : yield* store.getForRun(input.threadId, recovery.runId);
    if (row == null || row.successorRunId !== null) return true;
    const scheduled = commandGeneration(input.commandId);
    if (
      input.commandId.startsWith("limit-arm:") &&
      scheduled !== undefined &&
      Number(scheduled) !== row.generation
    )
      return false;
    const basis = {
      threadId: input.threadId,
      runId: row.runId,
      attemptId: row.attemptId,
      generation: row.generation,
      at: DateTime.formatIso(input.acceptedAt),
    };
    const explicit = !input.commandId.startsWith("limit-arm:");
    if (recovery?.autoResume && Date.parse(recovery.resetAt) === Date.parse(row.resetAt ?? ""))
      yield* store.arm({ ...basis, nextEligibleAt: recovery.resetAt, explicit });
    else if (
      recovery?.autoResume &&
      (yield* refusedContinuationRetry(input.threadId, row.runId)) === recovery.resetAt
    )
      yield* store.arm({
        ...basis,
        nextEligibleAt: recovery.resetAt,
        explicit,
        refusedRetry: true,
      });
    else
      yield* store.hold({
        ...basis,
        reason: input.commandId.startsWith("limit-arm:") ? "auto_resume_disabled" : "disarmed",
      });
    return true;
  });

  /**
   * Closes every open recovery the thread has worked past: its latest executed run completed, and a
   * provider took that run's prompt. Reads only stored state, so repeating it is harmless.
   */
  const closeOvertaken = Effect.fn("UsageLimitRecovery.closeOvertaken")(function* (
    threadId: ThreadId,
  ) {
    const open = yield* store.listOpenForThread(threadId);
    if (open.length === 0) return;
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
      includeLatestExecutedRun: true,
    });
    const latest = latestExecutedRun(runs);
    if (latest?.status !== "completed" || latest.activeAttemptId === null) return;
    // Provider sign-out completes its run without a provider turn, so the limit still stands.
    const { providerTurns } = yield* projections.getThreadRecords(threadId, ["providerTurns"], {
      providerTurnAttemptIds: [latest.activeAttemptId],
    });
    const turn = providerTurns.find(
      (row) => row.runAttemptId === latest.activeAttemptId && row.promptDropped !== true,
    );
    if (turn === undefined) return;
    const at = yield* DateTime.now;
    for (const row of open) {
      // The run's own recovery closes through observeSuccessor, after its checkpoint.
      if (row.runId === latest.id || row.successorRunId === latest.id) continue;
      // An admitted resume that has not ended is still due.
      if (runs.some((run) => run.id === row.successorRunId && run.id !== latest.id)) continue;
      // Work on another account leaves messages queued for the limited one waiting for its reset.
      if (
        latest.providerInstanceId !== row.providerInstanceId &&
        row.resetAt !== null &&
        Date.parse(row.resetAt) > DateTime.toEpochMillis(at) &&
        runs.some(
          (run) => run.status === "queued" && run.providerInstanceId === row.providerInstanceId,
        )
      )
        continue;
      yield* store.resolve({
        ...row,
        state: "superseded",
        evidenceId: turn.id,
        reason: "later_run_completed",
        at,
      });
    }
  });

  const observeSuccessor = Effect.fn("UsageLimitRecovery.observeSuccessor")(function* (
    threadId: ThreadId,
    runId: RunId,
    finalized: boolean,
  ) {
    const obligation = yield* store.getForSuccessor(threadId, runId);
    if (obligation == null || (!finalized && obligation.reason === "checkpoint_unconfirmed"))
      return;
    // A Stop or goal pause holds the successor's start. It cannot hold one that finished anyway.
    const paused = obligation.stoppedAt !== null || obligation.reason === "goal_paused";
    if (paused && !finalized) return;
    const run = yield* projections.getRun(threadId, runId);
    if (run?.activeAttemptId == null || (paused && run.status !== "completed")) return;
    const { attempts, providerTurns } = yield* projections.getThreadRecords(
      threadId,
      ["attempts", "providerTurns"],
      { attemptIds: [run.activeAttemptId], providerTurnAttemptIds: [run.activeAttemptId] },
    );
    const attempt = attempts.find((row) => row.id === run.activeAttemptId);
    const turn = providerTurns.find(
      (row) =>
        row.id === attempt?.providerTurnId &&
        row.runAttemptId === attempt.id &&
        row.nativeTurnRef !== null &&
        row.promptDropped !== true,
    );
    const at = yield* DateTime.now;
    if (paused) {
      if (turn?.status === "completed" && attempt?.status === "completed")
        yield* store.resolve({
          ...obligation,
          state: "superseded",
          evidenceId: turn.id,
          reason: "successor_completed",
          at,
        });
      return;
    }
    if (turn === undefined || attempt === undefined) {
      if (run.status === "failed" || run.status === "cancelled" || run.status === "interrupted")
        yield* store.hold({ ...obligation, reason: "successor_outcome_unconfirmed", at });
      return;
    }
    if (run.status === "failed" || run.status === "cancelled" || run.status === "interrupted") {
      yield* store.hold({ ...obligation, reason: "successor_ended", at });
      return;
    }
    yield* store.observeSuccessor({
      ...obligation,
      successorRunId: runId,
      successorAttemptId: attempt.id,
      evidenceId: turn.id,
      at,
    });
    if (
      finalized &&
      run.status === "completed" &&
      attempt.status === "completed" &&
      turn.status === "completed"
    )
      yield* store.resolve({
        ...obligation,
        successorRunId: runId,
        state: "resolved",
        evidenceId: turn.id,
        at,
      });
  });

  const startBlocker = Effect.fn("UsageLimitRecovery.startBlocker")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const owner = yield* store.getForSuccessor(threadId, runId);
    if (owner == null) return null;
    if (owner.stoppedAt !== null) return "stopped";
    if (owner.reason === "goal_paused") return "goal_paused";
    return null;
  });

  const applyGoalObservation = Effect.fnUntraced(function* (
    event: Extract<OrchestrationV2DomainEvent, { type: "provider-thread.updated" }>,
  ) {
    const row = yield* store.getOpenForThread(event.threadId);
    if (row == null || row.providerThreadId !== event.payload.id || row.stoppedAt !== null) return;
    if (event.payload.goal?.status === "paused") {
      if (row.state !== "continuing")
        yield* store.hold({ ...row, reason: "goal_paused", at: event.occurredAt });
      return;
    }
    if (
      row.reason !== "goal_paused" ||
      row.successorRunId !== null ||
      row.resetAt === null ||
      event.payload.goal?.status !== "active"
    )
      return;
    const { thread } = yield* projections.getThreadRecords(event.threadId, []);
    if (thread.limitRecovery?.autoResume && thread.limitRecovery.runId === row.runId)
      yield* store.arm({ ...row, nextEligibleAt: row.resetAt, at: event.occurredAt });
    else yield* store.hold({ ...row, reason: "auto_resume_disabled", at: event.occurredAt });
  });

  // EventSink calls this after projecting the batch and before publishing it.
  const events = Effect.fnUntraced(function* (stored: ReadonlyArray<OrchestrationV2StoredEvent>) {
    const failed = new Map<RunId, ThreadId>();
    const successors = new Map<RunId, ThreadId>();
    const ended = new Set<ThreadId>();
    for (const { event } of stored) {
      if (event.type === "run.updated" && event.payload.status === "failed")
        failed.set(event.payload.id, event.threadId);
      // A cancelled queued message or resume can be the last thing that kept a recovery open.
      if (
        event.type === "run.updated" &&
        (event.payload.status === "completed" || event.payload.status === "cancelled")
      )
        ended.add(event.threadId);
      if (
        event.type === "turn-item.updated" &&
        event.payload.type === "error" &&
        event.payload.status === "failed" &&
        event.payload.failure.class === "usage_limit" &&
        event.payload.runId !== null
      )
        failed.set(event.payload.runId, event.threadId);
      if (
        (event.type === "run-attempt.updated" && event.payload.providerTurnId !== null) ||
        (event.type === "run.updated" &&
          (event.payload.status === "failed" ||
            event.payload.status === "cancelled" ||
            event.payload.status === "interrupted"))
      )
        successors.set(
          event.type === "run.updated" ? event.payload.id : event.payload.runId,
          event.threadId,
        );
    }
    if (
      failed.size === 0 &&
      successors.size === 0 &&
      ended.size === 0 &&
      !stored.some(
        ({ event }) => event.type === "provider-thread.updated" && event.payload.goal != null,
      )
    )
      return;
    if (!(yield* tables("jones_usage_limit_recoveries"))) return;
    for (const [runId, threadId] of failed) {
      const run = yield* projections.getRun(threadId, runId);
      if (run !== undefined) yield* recordFailure(run);
    }
    for (const { event } of stored) {
      if (event.type === "provider-thread.updated" && event.payload.goal != null)
        yield* applyGoalObservation(event);
    }
    for (const [runId, threadId] of successors) yield* observeSuccessor(threadId, runId, false);
    for (const threadId of ended) yield* closeOvertaken(threadId);
  });

  /** One unreadable thread keeps its records; it must not stop the server from starting. */
  const keepStarting = (threadId: ThreadId, message: string) =>
    Effect.catchCause((cause: Cause.Cause<unknown>) =>
      Effect.logWarning(message, { threadId, cause }),
    );

  const recover = Effect.fn("UsageLimitRecovery.reconstructLegacy")(function* () {
    // Seed only the latest executed failure of a live thread. The partial error index
    // bounds this one-time scan to threads that contain normalized exhaustion evidence.
    const candidates = yield* sql<{ thread_id: ThreadId; run_id: RunId | null }>`
      SELECT t.thread_id, (
        SELECT r.run_id FROM orchestration_v2_projection_runs r
        WHERE r.thread_id = t.thread_id AND r.status <> 'queued'
          AND NOT (r.status = 'cancelled' AND CASE WHEN json_valid(r.payload_json)
            THEN json_extract(r.payload_json, '$.startedAt') IS NULL ELSE 0 END)
        ORDER BY r.completed_at IS NULL DESC, r.completed_at DESC, r.ordinal DESC, r.run_id DESC
        LIMIT 1
      ) AS run_id
      FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
        AND CASE WHEN json_valid(t.payload_json)
          THEN json_extract(t.payload_json, '$.settledOverride') END IS NOT 'settled'
        AND t.thread_id IN (
          SELECT item.thread_id FROM orchestration_v2_projection_turn_items item
          WHERE item.type = 'error' AND item.status = 'failed'
            AND CASE WHEN json_valid(item.payload_json) THEN
              json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
            ELSE 0 END
        )
    `;
    for (const { thread_id: threadId, run_id: runId } of candidates) {
      if (runId === null) continue;
      const restore = Effect.gen(function* () {
        const run = yield* projections.getRun(threadId, runId);
        if (run?.status !== "failed") return;
        yield* recordFailure(run);
        const thread = (yield* projections.getThreadRecords(threadId, [])).thread;
        const row = yield* store.getForRun(threadId, runId);
        const recovery = thread.limitRecovery;
        if (
          row == null ||
          row.successorRunId !== null ||
          row.stoppedAt !== null ||
          recovery?.runId !== runId ||
          Date.parse(recovery.resetAt) !== Date.parse(row.resetAt ?? "")
        )
          return;
        const basis = {
          threadId,
          runId,
          attemptId: row.attemptId,
          generation: row.generation,
          at: DateTime.formatIso(yield* DateTime.now),
        };
        if (recovery.autoResume) yield* store.arm({ ...basis, nextEligibleAt: recovery.resetAt });
        else yield* store.hold({ ...basis, reason: "disarmed" });
      });
      yield* sql.withTransaction(restore).pipe(
        keepStarting(threadId, "A usage limit from an earlier build was not restored"),
      );
    }
  });
  /** Startup repair for recoveries an earlier build left open behind a later completed run. */
  const recoverOvertaken = Effect.fn("UsageLimitRecovery.recoverOvertaken")(function* () {
    for (const threadId of yield* store.listOpenThreads())
      yield* sql.withTransaction(closeOvertaken(threadId)).pipe(
        keepStarting(threadId, "Usage-limit recovery behind a later run remains open"),
      );
  });
  return {
    events,
    recover,
    recoverOvertaken,
    claim,
    keepStarting,
    applyChoice,
    observeSuccessor,
    startBlocker,
    store,
    available: tables("jones_usage_limit_recoveries"),
  };
}
