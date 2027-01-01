import { makeJonesTablePresence } from "../jones/persistence/JonesTablePresence.ts";
import * as DeletionWriterFence from "../jones/cleanup/DeletionWriterFence.ts";
import type * as SqlError from "effect/sql/SqlError";
import {
  makeStartCapacityQueue,
  type StartCapacityHold,
} from "../jones/hostAdmission/StartCapacityQueue.ts";
import type { NativeCreationExecutionReferenceV2 } from "../jones/nativeCreation/NativeCreationExecutionTypes.ts";
import { confirmedNativeCompletion } from "../jones/nativeCreation/NativeEffectCompletion.ts";
import { sameOperationRequest } from "../jones/workspaceLifecycle/NativeOperation.ts";
import {
  pendingSteerBatchRestoration,
  makeDiscardedSteerBatchStore,
  pendingSteerRefusals,
  processLossCancellation,
  recordedSteerBatchRestoration,
  endedTurnCancellation,
  restoreSteerBatchAfterProcessLoss,
  restoreSteerBatchRetry,
  unresolvedSteerBatch,
} from "../jones/orchestration/SteerRecovery.ts";
import {
  admitsPendingContinuationStart,
  admitsRecoveryStartClaim,
  pendingRecoveryStartSettlement,
  pendingRecoveryStartSettlementRow,
  recoveryStartParentAllowed,
  recoveryStartSettlementDelayMs,
  restartContinuationAllowed,
  scopedTaskStartAllowed,
} from "../jones/provider/RecoveryStartParentStop.ts";
import type { RecoveryStartDenial } from "../jones/provider/RecoveryStartDenial.ts";
import { makeRuntimeStartDispatch } from "../jones/runtime/RuntimeStartDispatch.ts";
import { makeWakeSteerOutcomes } from "../jones/orchestration/DelegatedWakeDelivery.ts";
import { isTaskStopEffect, makeTaskStopStore } from "../jones/remoteDelegation/StopScope.ts";
import {
  CommandId,
  type MessageId,
  ThreadId,
  type RunId,
  type RunAttemptId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { routineSpan } from "@t3tools/shared/routineSpan";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { forkParked } from "../serverActivation.ts";

import {
  enqueue as enqueueEffects,
  prepareEnqueue as prepareOutboxWrites,
  EffectOutboxError,
  NativeOrchestrationEffectPayloadV2,
  OrchestrationEffectRequestV2,
  type PendingOrchestrationEffectV2,
} from "./EffectOutboxEnqueue.ts";

export {
  EffectOutboxError,
  NativeOrchestrationEffectPayloadV2,
  OrchestrationEffectRequestV2,
  type PendingOrchestrationEffectV2,
} from "./EffectOutboxEnqueue.ts";

export const REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS = [
  "provider-runtime.continue",
  "provider-session.detach",
  "provider-thread.rollback",
  "checkpoint.capture",
  "scheduled-tasks.cleanup",
  "terminal.cleanup",
  "preview.cleanup",
  "attachment.cleanup",
  "thread-content.purge",
  "thread-title.generate",
  "delegated-tasks.stop",
  "delegated-tasks.stop-owned",
] as const satisfies ReadonlyArray<OrchestrationEffectRequestV2["type"]>;

export const PROCESS_BOUND_EFFECT_TYPES = [
  "provider-session.apply-model-selection",
  "provider-session.apply-thread-title",
  "provider-turn.start",
  "provider-turn.interrupt",
  "provider-turn.interrupt-owned",
  "provider-turn.steer",
  "provider-turn.steer-batch",
  "provider-turn.restart",
  "runtime-request.respond",
] as const satisfies ReadonlyArray<OrchestrationEffectRequestV2["type"]>;

export const EFFECT_LANES = ["control", "turns", "titles", "housekeeping"] as const;
export type EffectLane = (typeof EFFECT_LANES)[number];

// Each lane has its own worker pool, so a wedged provider turn cannot starve a Stop or a cleanup.
const EFFECT_LANE_BY_TYPE: Record<OrchestrationEffectRequestV2["type"], EffectLane> = {
  "provider-turn.interrupt": "control",
  "runtime-request.respond": "control",
  "provider-session.detach": "control",
  "provider-session.apply-model-selection": "control",
  "provider-session.apply-thread-title": "control",
  "delegated-tasks.stop": "control",
  // Jones: owned Stop variants keep the control lane's reservation.
  "provider-turn.interrupt-owned": "control",
  "delegated-tasks.stop-owned": "control",
  "provider-thread.rollback": "control",
  "provider-turn.start": "turns",
  "provider-turn.restart": "turns",
  "provider-turn.steer": "turns",
  "provider-turn.steer-batch": "turns",
  "provider-runtime.continue": "turns",
  "thread-title.generate": "titles",
  "checkpoint.capture": "housekeeping",
  "scheduled-tasks.cleanup": "housekeeping",
  "terminal.cleanup": "housekeeping",
  "preview.cleanup": "housekeeping",
  "attachment.cleanup": "housekeeping",
  "thread-content.purge": "housekeeping",
};

const EFFECT_TYPES_BY_LANE: Record<
  EffectLane,
  ReadonlyArray<OrchestrationEffectRequestV2["type"]>
> = (() => {
  const grouped: Record<EffectLane, Array<OrchestrationEffectRequestV2["type"]>> = {
    control: [],
    turns: [],
    titles: [],
    housekeeping: [],
  };
  for (const [effectType, lane] of Object.entries(EFFECT_LANE_BY_TYPE) as Array<
    [OrchestrationEffectRequestV2["type"], EffectLane]
  >) {
    grouped[lane].push(effectType);
  }
  return grouped;
})();

const laneForEffectType = (effectType: string): EffectLane =>
  Object.hasOwn(EFFECT_LANE_BY_TYPE, effectType)
    ? EFFECT_LANE_BY_TYPE[effectType as OrchestrationEffectRequestV2["type"]]
    : "housekeeping";

export const lanesForEffects = (
  effects: ReadonlyArray<{
    readonly request: { readonly type: OrchestrationEffectRequestV2["type"] };
  }>,
): ReadonlyArray<EffectLane> => {
  const seen = new Set<EffectLane>();
  for (const effect of effects) {
    seen.add(EFFECT_LANE_BY_TYPE[effect.request.type]);
  }
  return Array.from(seen);
};

export const OrchestrationEffectStatusV2 = Schema.Literals([
  "pending",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type OrchestrationEffectStatusV2 = typeof OrchestrationEffectStatusV2.Type;

/** Receipts deduplicate retries, and restart re-enqueues need far less than a week. Retain failed rows to keep deleted-thread worktrees. */
export const SETTLED_EFFECT_RETENTION = Duration.days(7);
const PRUNE_BATCH_SIZE = 500;

export interface OrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly nativeCreationExecutionReference?: NativeCreationExecutionReferenceV2;
  readonly request: OrchestrationEffectRequestV2;
  readonly status: OrchestrationEffectStatusV2;
  readonly attemptCount: number;
  readonly availableAt: string;
  readonly leaseOwner: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly lastError: string | null;
  /** Exact stored bytes captured by the outbox owner, never a re-encoded request. */
  readonly payloadIdentity?: string;
}

const isEffectOutboxError = Schema.is(EffectOutboxError);

export interface ClaimOptions {
  readonly lane?: EffectLane;
  readonly delegateFilter?: "foreground" | readonly [string, string | null][] | undefined;
}

export interface EffectOutboxV2Shape {
  readonly pendingSteerRefusals?: ReturnType<typeof pendingSteerRefusals>;
  readonly awaitAvailable: (lane: EffectLane) => Effect.Effect<void>;
  /** Wakes up to `count` idle workers in each given lane (every lane by default). */
  readonly notifyAvailable: (
    lanes?: ReadonlyArray<EffectLane>,
    count?: number,
  ) => Effect.Effect<void>;
  /** Persist rows only. Notify workers after the surrounding transaction commits. */
  readonly enqueue: (
    effects: ReadonlyArray<PendingOrchestrationEffectV2>,
  ) => Effect.Effect<void, EffectOutboxError>;
  readonly awaitCompletion: (
    effectIds: ReadonlyArray<string>,
  ) => Effect.Effect<void, EffectOutboxError>;
  /** The statements of `enqueue`, for a caller that sends them with its own. */
  readonly prepareEnqueue: (
    effects: ReadonlyArray<PendingOrchestrationEffectV2>,
  ) => Effect.Effect<ReadonlyArray<Statement.Statement<unknown>>, EffectOutboxError>;
  readonly get: (
    effectId: string,
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly hasUnsettledCheckpointCapture: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  readonly hasPendingRestartContinuation: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  /** With a message id, only the steers that deliver that message. */
  readonly listUnsettledSteerEffectIds: (
    threadId: ThreadId,
    messageId?: MessageId,
  ) => Effect.Effect<ReadonlyArray<string>, EffectOutboxError>;
  readonly listByCommandId: (
    commandId: CommandId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationEffectV2>, EffectOutboxError>;
  readonly listSteerDiscards: ReturnType<typeof makeDiscardedSteerBatchStore>["list"];
  /** Retained ordered delivery attempts, including every member of a batch. */
  readonly listSteersByMessageIds: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
    restorationEvidence?: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationEffectV2>, EffectOutboxError>;
  readonly listByThreadId: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationEffectV2>, EffectOutboxError>;
  /** Each message's first steer effect: it records which runs were queued before the message. */
  readonly firstSteers: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<ReadonlyMap<MessageId, OrchestrationEffectV2>, EffectOutboxError>;
  readonly cancelUnsettled: (input: {
    readonly threadId: ThreadId;
    readonly threadIds?: ReadonlyArray<ThreadId>;
    readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
    readonly reason: string;
    readonly keepEffectIds?: ReadonlyArray<string>;
    readonly runIds?: ReadonlyArray<RunId>;
    readonly restartAttemptIds?: ReadonlyArray<RunAttemptId>;
    readonly preserveSteerBatchRestorations?: true;
  }) => Effect.Effect<ReadonlyArray<string>, EffectOutboxError>;
  readonly signalCancellations: (effectIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly awaitCancellation: (effectId: string) => Effect.Effect<void>;
  readonly clearCancellation: (effectId: string) => Effect.Effect<void>;
  /** Resolves once the effect is neither pending nor running, or right away when it does not exist. */
  readonly awaitSettled: (effectId: string) => Effect.Effect<void, EffectOutboxError>;
  /** Resolves once the thread's interrupted turns have been resumed or declined. */
  readonly awaitRestartContinuations: (
    threadId: ThreadId,
  ) => Effect.Effect<void, EffectOutboxError>;
  readonly reconcileAfterProcessLoss: Effect.Effect<
    { readonly requeued: number; readonly cancelled: number },
    EffectOutboxError
  >;
  readonly claimNext: (
    input: ClaimOptions & {
      readonly workerId: string;
      /** Workers that cross startDispatch.begin can request a first-start witness. */
      readonly trackStartDispatch?: boolean;
      readonly excludeRestartContinuations?: boolean;
      readonly recoveryStartDenial?: RecoveryStartDenial["Service"];
    },
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly nextClaimableAt: (
    input?: ClaimOptions,
  ) => Effect.Effect<Option.Option<DateTime.Utc>, EffectOutboxError>;
  readonly setResendWaiting: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly waiting: boolean;
  }) => Effect.Effect<void, EffectOutboxError>;
  readonly allowsClaimedRecoveryStart: (
    claim: OrchestrationEffectV2,
    run: Pick<OrchestrationV2Run, "activeAttemptId" | "delegatedTaskId">,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  readonly allowsClaimedTaskStart: (
    claim: OrchestrationEffectV2,
    attemptId: RunAttemptId,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  readonly allowsClaimedContinuationStart: (
    claim: OrchestrationEffectV2,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  readonly startDispatch?: {
    readonly hasWitness: (claim: OrchestrationEffectV2) => boolean;
    readonly begin: (claim: OrchestrationEffectV2) => Effect.Effect<boolean, EffectOutboxError>;
  };
  /** Jones: cancels a steer no worker has claimed. False when one has, or it already settled. */
  readonly retireUnclaimedSteer: (effectId: string) => Effect.Effect<boolean, EffectOutboxError>;
  readonly markSteerBatchRestoration: (
    claim: OrchestrationEffectV2,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  readonly succeed: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly claim?: OrchestrationEffectV2;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly retry: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly error: string;
    readonly delayMs: number;
    readonly claim?: OrchestrationEffectV2;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  /** Jones hook: release a claimed ordinary effect back to pending without charging an attempt. */
  readonly deferForAdmission?: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly availableAt: DateTime.Utc;
    readonly capacityHold?: StartCapacityHold | undefined;
    readonly claim?: OrchestrationEffectV2;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly fail: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly error: string;
    readonly claim?: OrchestrationEffectV2;
    readonly recoveryStartDenial?: RecoveryStartDenial["Service"];
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly pruneSettled: Effect.Effect<number, EffectOutboxError>;
}

export class EffectOutboxV2 extends Context.Service<EffectOutboxV2, EffectOutboxV2Shape>()(
  "t3/orchestration-v2/EffectOutbox/EffectOutboxV2",
) {}

type EffectRow = {
  readonly effect_id: string;
  readonly command_id: string;
  readonly thread_id: string;
  readonly effect_type: string;
  readonly payload_json: string;
  readonly status: string;
  readonly attempt_count: number;
  readonly available_at: string;
  readonly lease_owner: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
  readonly last_error: string | null;
};
type ClaimRow = EffectRow & {
  readonly rejected_unclaimed: number;
  readonly rejected_settlement_retry: number;
};

const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationEffectRequestV2),
);

const decodeNativePayload = Schema.decodeUnknownEffect(NativeOrchestrationEffectPayloadV2, {
  onExcessProperty: "error",
});
// An invalid native envelope must never fall back to ordinary provider execution.

const decodeEffectFromJsonStringUnknown = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Unknown),
);

export const decodeOrchestrationEffectPayloadV2 = Effect.fn(
  "EffectOutbox.decodeOrchestrationEffectPayloadV2",
  { attributes: routineSpan },
)(function* (payload: string) {
  const raw = yield* decodeEffectFromJsonStringUnknown(payload);
  if (
    typeof raw === "object" &&
    raw !== null &&
    (Object.hasOwn(raw, "request") || Object.hasOwn(raw, "nativeCreationExecutionReference"))
  )
    return yield* decodeNativePayload(raw);
  return { request: yield* decodeRequest(payload) };
});

const rowToEffect = (row: EffectRow) =>
  decodeOrchestrationEffectPayloadV2(row.payload_json).pipe(
    Effect.map((payload): OrchestrationEffectV2 => ({
      id: row.effect_id,
      commandId: CommandId.make(row.command_id),
      threadId: ThreadId.make(row.thread_id),
      ...payload,
      status: row.status as OrchestrationEffectStatusV2,
      attemptCount: row.attempt_count,
      availableAt: row.available_at,
      leaseOwner: row.lease_owner,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
      lastError: row.last_error,
      payloadIdentity: row.payload_json,
    })),
  );

export const layer: Layer.Layer<EffectOutboxV2, never, SqlClient.SqlClient> = Layer.effect(
  EffectOutboxV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const discardedSteerBatches = makeDiscardedSteerBatchStore(sql);
    const wakeSteerOutcomes = makeWakeSteerOutcomes(sql);
    const scopedStops = makeTaskStopStore(sql);
    const tables = makeJonesTablePresence(sql);
    const deletionWriterFence = yield* DeletionWriterFence.make;
    const withDeletionWriterFence = Effect.fn("EffectOutbox.withDeletionWriterFence")(function* <A>(
      column: Statement.Fragment,
      execute: (allowed: Statement.Fragment) => Effect.Effect<A, SqlError.SqlError>,
    ) {
      const allowed = yield* deletionWriterFence.excludeReservedThreads(column);
      return yield* execute(allowed);
    });
    const guardedRows = <A>(
      column: Statement.Fragment,
      execute: (allowed: Statement.Fragment) => Effect.Effect<A, SqlError.SqlError>,
    ) => sql.withTransaction(withDeletionWriterFence(column, execute));
    const available = {
      control: yield* Queue.dropping<void>(64),
      turns: yield* Queue.dropping<void>(64),
      titles: yield* Queue.dropping<void>(64),
      housekeeping: yield* Queue.dropping<void>(64),
    } satisfies Record<EffectLane, Queue.Queue<void>>;
    let hasLaneConsumers = false;
    const completionChanges = yield* PubSub.sliding<void>(64);
    const cancellationSignals = new Map<string, Deferred.Deferred<void>>();
    const settledSignals = new Map<string, Deferred.Deferred<void>>();
    const startDispatch = makeRuntimeStartDispatch();
    const capacityQueue = makeStartCapacityQueue();
    const signalSettled = (effectIds: ReadonlyArray<string>) =>
      Effect.forEach(
        effectIds,
        (effectId) => {
          startDispatch.forget(effectId);
          const signal = settledSignals.get(effectId);
          if (signal === undefined) return Effect.void;
          settledSignals.delete(effectId);
          return Deferred.succeed(signal, undefined);
        },
        { discard: true },
      );
    // Neither native envelope key is present. json_type is SQL NULL only for a
    // missing key, so an explicit JSON null still takes the strict native path.
    // This predicate reads no Jones table, so it works on upstream-only schema.
    const ordinaryPayload = sql`json_type(payload_json, '$.request') IS NULL
      AND json_type(payload_json, '$.nativeCreationExecutionReference') IS NULL`;
    const capturedClaim = (claim?: OrchestrationEffectV2) => {
      if (claim === undefined) return sql`1 = 1`;
      if (claim.payloadIdentity === undefined) return sql`0 = 1`;
      try {
        const raw: unknown = JSON.parse(claim.payloadIdentity);
        const native =
          typeof raw === "object" &&
          raw !== null &&
          (Object.hasOwn(raw, "request") || Object.hasOwn(raw, "nativeCreationExecutionReference"));
        const request = native && "request" in raw ? raw.request : raw;
        const reference =
          native && "nativeCreationExecutionReference" in raw
            ? raw.nativeCreationExecutionReference
            : undefined;
        if (
          !sameOperationRequest(request, claim.request) ||
          !sameOperationRequest(reference, claim.nativeCreationExecutionReference)
        )
          return sql`0 = 1`;
      } catch {
        return sql`0 = 1`;
      }
      return sql`effect_id = ${claim.id} AND thread_id = ${claim.threadId} AND command_id = ${claim.commandId}
        AND effect_type = ${claim.request.type} AND attempt_count = ${claim.attemptCount}
        AND lease_owner = ${claim.leaseOwner} AND updated_at = ${claim.updatedAt}
        AND payload_json = ${claim.payloadIdentity}`;
    };
    const recoveryStartAdmissionError =
      "The recovered provider start no longer has durable execution authority.";
    const recoveryClaimAdmission = admitsRecoveryStartClaim(sql);
    const continuationClaimAdmission = admitsPendingContinuationStart(sql);
    const notifyAvailable = (lanes: ReadonlyArray<EffectLane> = EFFECT_LANES, count = 1) => {
      const tokens = Array.from(
        { length: Math.min(64, Math.max(0, Math.floor(count))) },
        () => undefined,
      );
      return Effect.forEach(lanes, (lane) => Queue.offerAll(available[lane], tokens), {
        discard: true,
      });
    };
    const lanesFromPendingRows = (
      rows: ReadonlyArray<{ readonly effect_type: string }>,
      settledEffectType: string,
    ): ReadonlyArray<EffectLane> => {
      const lanes = new Set<EffectLane>(rows.map((row) => laneForEffectType(row.effect_type)));
      const settledLane = laneForEffectType(settledEffectType);
      // Settling a turns effect frees capacityQueue/delegateFilter slots on other threads,
      // and settling an ancestor delegated-tasks stop unblocks child restart continuations.
      if (
        settledLane === "turns" ||
        settledEffectType === "delegated-tasks.stop" ||
        settledEffectType === "delegated-tasks.stop-owned"
      ) {
        lanes.add("turns");
      }
      return Array.from(lanes);
    };
    const pendingLanesForThread = (threadId: string, settledEffectType: string) =>
      sql<{ readonly effect_type: string }>`
        SELECT DISTINCT effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId}
          AND status = 'pending'
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => lanesFromPendingRows(rows, settledEffectType)),
        Effect.orElseSucceed(() => EFFECT_LANES),
      );
    const lanePredicate = (lane?: EffectLane) =>
      lane === undefined
        ? sql`1 = 1`
        : lane === "housekeeping"
          ? // Also claims types this build does not know (after a downgrade) so they fail as unreadable.
            sql`candidate.effect_type NOT IN ${sql.in(
              EFFECT_LANES.filter((other) => other !== lane).flatMap(
                (other) => EFFECT_TYPES_BY_LANE[other],
              ),
            )}`
          : sql`candidate.effect_type IN ${sql.in(EFFECT_TYPES_BY_LANE[lane])}`;
    // Retry backoff must block later effects so turns cannot race a pending rollback.
    const claimableCandidatePredicate = (
      excluded: readonly string[],
      availableBefore?: string,
      excludeRestartContinuations = false,
      lane?: EffectLane,
      delegateFilter?: ClaimOptions["delegateFilter"],
    ) => {
      const predicate = sql`
        ${
          availableBefore === undefined
            ? sql`1 = 1`
            : sql`candidate.available_at <= ${availableBefore}`
        }
        AND candidate.status = 'pending'
        ${excluded.length === 0 ? sql`` : sql`AND candidate.effect_id NOT IN (SELECT value FROM json_each(${JSON.stringify(excluded)}))`}
        AND ${continuationClaimAdmission}
        AND NOT (candidate.effect_type = 'provider-runtime.continue'
          AND COALESCE(json_extract(candidate.payload_json, '$.preparedForRestart'), 0) = 1)
        AND (
          candidate.effect_type NOT IN ('provider-turn.steer', 'provider-turn.steer-batch')
          OR candidate.command_id NOT GLOB 'command:queue-tool-boundary:*'
          OR EXISTS (
            SELECT 1 FROM orchestration_command_receipts AS candidate_receipt
            WHERE candidate_receipt.command_id = candidate.command_id
              AND candidate_receipt.aggregate_kind = 'thread'
              AND candidate_receipt.aggregate_id = candidate.thread_id
              AND candidate_receipt.status = 'accepted'
              AND candidate_receipt.command_type IN ('queued-message.promote-to-steer', 'queued-message.promote-batch-to-steer')
              AND typeof(candidate_receipt.result_sequence) = 'integer'
              AND candidate_receipt.result_sequence > 0
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_effect_outbox AS predecessor
                LEFT JOIN orchestration_command_receipts AS predecessor_receipt
                  ON predecessor_receipt.command_id = predecessor.command_id
                WHERE predecessor.thread_id = candidate.thread_id
                  AND predecessor.status IN ('pending', 'running', 'failed', 'cancelled')
                  AND predecessor.effect_type IN ('provider-turn.steer', 'provider-turn.steer-batch')
                  AND predecessor.command_id GLOB 'command:queue-tool-boundary:*'
                  AND predecessor.effect_id != candidate.effect_id
                  AND json_extract(predecessor.payload_json, '$.providerSessionId') = json_extract(candidate.payload_json, '$.providerSessionId')
                  AND json_extract(predecessor.payload_json, '$.providerThreadId') = json_extract(candidate.payload_json, '$.providerThreadId')
                  AND json_extract(predecessor.payload_json, '$.providerTurnId') = json_extract(candidate.payload_json, '$.providerTurnId')
                  AND (
                    predecessor_receipt.command_id IS NULL
                    OR predecessor_receipt.aggregate_kind IS NOT 'thread'
                    OR predecessor_receipt.aggregate_id IS NOT predecessor.thread_id
                    OR predecessor_receipt.status IS NOT 'accepted'
                    OR predecessor_receipt.command_type NOT IN ('queued-message.promote-to-steer', 'queued-message.promote-batch-to-steer')
                    OR typeof(predecessor_receipt.result_sequence) != 'integer'
                    OR predecessor_receipt.result_sequence <= 0
                    OR predecessor_receipt.result_sequence < candidate_receipt.result_sequence
                    OR (predecessor_receipt.result_sequence = candidate_receipt.result_sequence
                      AND predecessor.command_id != candidate.command_id)
                  )
              )
          )
        )
        AND ${
          delegateFilter
            ? sql`NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs r
                JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
                JOIN orchestration_v2_projection_messages m
                  ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
                WHERE candidate.effect_type IN ('provider-turn.start', 'provider-turn.restart')
                  AND r.run_id = json_extract(candidate.payload_json, '$.runId')
                  AND ${
                    delegateFilter === "foreground"
                      ? sql`1 = 1`
                      : sql`(EXISTS (
                        SELECT 1 FROM json_each(${JSON.stringify(delegateFilter)}) block
                        WHERE block.value ->> 0 = r.provider_instance_id
                          AND (block.value ->> 1 IS NULL OR block.value ->> 1 = json_extract(r.payload_json, '$.modelSelection.model'))
                      )
                        OR (r.provider_instance_id, json_extract(r.payload_json, '$.modelSelection.model')) IN (
                        SELECT busy.provider_instance_id, json_extract(busy.payload_json, '$.modelSelection.model')
                        FROM orchestration_v2_effect_outbox running
                        JOIN orchestration_v2_projection_runs busy ON busy.run_id = json_extract(running.payload_json, '$.runId')
                        WHERE running.status = 'running' AND running.effect_type IN ('provider-turn.start', 'provider-turn.restart')
                          AND busy.status = 'starting'
                      ))`
                  }
                  AND json_extract(m.payload_json, '$.createdBy') = 'agent'
                  AND (json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                    OR json_extract(t.payload_json, '$.delegatedFrom') IS NOT NULL)
              )`
            : sql`1 = 1`
        }
        AND ${lanePredicate(lane)}
        AND NOT EXISTS (
          SELECT 1
          FROM orchestration_v2_effect_outbox AS active
          WHERE active.thread_id = candidate.thread_id
            AND active.status IN ('running', 'pending')
            AND (
              active.status = 'running'
              OR (
                active.status = 'pending'
                AND active.rowid < candidate.rowid
                AND NOT (active.effect_type = 'provider-runtime.continue'
                  AND (COALESCE(json_extract(active.payload_json, '$.preparedForRestart'), 0) = 1
                    -- Jones: a continuation waiting out its delay must not hold up a new message.
                    OR active.available_at > candidate.available_at))
                AND NOT (active.effect_type IN ('provider-turn.steer', 'provider-turn.steer-batch')
                  AND active.command_id GLOB 'command:queue-tool-boundary:*')
                AND ${
                  excludeRestartContinuations
                    ? sql`active.effect_type != 'provider-runtime.continue'`
                    : sql`1 = 1`
                }
              )
            )
            AND (
              (
                candidate.effect_type = 'thread-title.generate'
                AND active.effect_type = 'thread-title.generate'
              )
              OR
              (
                candidate.effect_type != 'thread-title.generate'
                AND active.effect_type != 'thread-title.generate'
              )
            )
            -- A conversation-only rewind touches no files, and a capture that commits after it
            -- finds its run rolled back and discards itself.
            AND NOT (
              candidate.effect_type = 'provider-thread.rollback'
              AND COALESCE(json_extract(candidate.payload_json, '$.restoreFiles'), 1) = 0
              AND active.effect_type = 'checkpoint.capture'
            )
            -- Jones: a Stop before provider start queues a capture of the stopped run's files
            -- ahead of the child fan-out. The fan-out touches no files, so it must not wait.
            AND NOT (
              candidate.effect_type = 'delegated-tasks.stop'
              AND active.effect_type = 'checkpoint.capture'
            )
            -- Neither Stop waits for a provider holding a steer or for receipt persistence.
            -- Leave the steer claimed so only its original worker can finish the write.
            AND NOT (
              candidate.effect_type IN ('provider-turn.interrupt', 'provider-turn.interrupt-owned')
              AND active.effect_type IN ('provider-turn.steer', 'provider-turn.steer-batch')
            )
        )
      `;
      return predicate;
    };

    const cancellationSignal = (effectId: string) => {
      const existing = cancellationSignals.get(effectId);
      if (existing !== undefined) return existing;
      const created = Deferred.makeUnsafe<void>();
      cancellationSignals.set(effectId, created);
      return created;
    };

    const decodeRows = (operation: string, rows: ReadonlyArray<EffectRow>) =>
      Effect.forEach(rows, rowToEffect).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation, cause })),
      );

    let lastClaimMs = 0;
    // Rows written later than now predate a clock set back. Restart each row's own delay from this
    // clock, or its thread waits until the old time comes around again.
    const rescheduleAfterClockSetBack = (nowIso: string) =>
      sql`
        UPDATE orchestration_v2_effect_outbox
        SET
          available_at = strftime(
            '%Y-%m-%dT%H:%M:%fZ',
            ${nowIso},
            printf(
              '+%.3f seconds',
              MAX(0, unixepoch(available_at, 'subsec') - unixepoch(updated_at, 'subsec'))
            )
          ),
          updated_at = ${nowIso}
        WHERE status = 'pending' AND updated_at > ${nowIso}
      `;

    const prepareEnqueue: EffectOutboxV2Shape["prepareEnqueue"] = (effects) =>
      prepareOutboxWrites(sql, effects);

    const service: EffectOutboxV2Shape = {
      pendingSteerRefusals: pendingSteerRefusals(),
      enqueue: (effects) =>
        enqueueEffects(effects).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
      prepareEnqueue,
      get: (effectId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE effect_id = ${effectId}
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => {
            const row = rows[0];
            return row === undefined ? Effect.succeedNone : rowToEffect(row).pipe(Effect.asSome);
          }),
          Effect.mapError((cause) => new EffectOutboxError({ operation: "get", effectId, cause })),
        ),
      hasUnsettledCheckpointCapture: Effect.fn("EffectOutbox.hasUnsettledCheckpointCapture")(
        (threadId) =>
          sql`
            SELECT 1
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'checkpoint.capture'
            LIMIT 1
          `,
        (effect) =>
          effect.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.length > 0),
            Effect.mapError(
              (cause) =>
                new EffectOutboxError({ operation: "has-unsettled-checkpoint-capture", cause }),
            ),
          ),
      ),
      awaitCompletion: (effectIds) =>
        Effect.scoped(
          Effect.gen(function* () {
            if (effectIds.length === 0) return;
            const ids = Array.from(new Set(effectIds));
            const subscription = yield* PubSub.subscribe(completionChanges);
            while (true) {
              const rows =
                yield* sql<EffectRow>`SELECT * FROM orchestration_v2_effect_outbox WHERE effect_id IN ${sql.in(ids)}`;
              const effects = yield* decodeRows("await-completion", rows);
              if (effects.length !== ids.length)
                return yield* new EffectOutboxError({
                  operation: "await-completion",
                  cause: "An exact cleanup effect is missing; its completion is unknown.",
                });
              const failed = effects.find(
                (effect) => effect.status === "failed" || effect.status === "cancelled",
              );
              if (failed !== undefined)
                return yield* new EffectOutboxError({
                  operation: "await-completion",
                  effectId: failed.id,
                  cause: failed.lastError ?? `Cleanup ${failed.status}.`,
                });
              if (effects.every((effect) => effect.status === "succeeded")) return;
              yield* PubSub.take(subscription);
            }
          }),
        ).pipe(
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "await-completion", cause }),
          ),
        ),
      hasPendingRestartContinuation: Effect.fn("EffectOutbox.hasPendingRestartContinuation")(
        (threadId) =>
          sql`
            SELECT 1
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'provider-runtime.continue'
            LIMIT 1
          `,
        (effect) =>
          effect.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.length > 0),
            Effect.mapError(
              (cause) =>
                new EffectOutboxError({ operation: "has-pending-restart-continuation", cause }),
            ),
          ),
      ),
      listUnsettledSteerEffectIds: Effect.fn("EffectOutbox.listUnsettledSteerEffectIds")(
        (threadId, messageId) =>
          sql<{ readonly effect_id: string }>`
            SELECT effect_id
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'provider-turn.steer'
              ${messageId === undefined ? sql`` : sql`AND json_extract(payload_json, '$.messageId') = ${messageId}`}
            ORDER BY created_at ASC, effect_id ASC
          `,
        (effect) =>
          effect.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.map(({ effect_id }) => effect_id)),
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "list-unsettled-steers", cause }),
            ),
          ),
      ),
      notifyAvailable,
      awaitAvailable: (lane) =>
        Effect.suspend(() => {
          hasLaneConsumers = true;
          return Queue.take(available[lane]);
        }),
      listByCommandId: (commandId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE command_id = ${commandId}
          ORDER BY created_at ASC, effect_id ASC
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("list", rows)),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "list", cause }),
          ),
        ),
      listSteerDiscards: discardedSteerBatches.list,
      listSteersByMessageIds: (threadId, messageIds, restorationEvidence) =>
        sql<EffectRow>`
          WITH messages AS MATERIALIZED (SELECT value AS id FROM json_each(${JSON.stringify(messageIds)}))
          ${
            restorationEvidence === undefined
              ? sql``
              : sql`, evidence AS MATERIALIZED (
            SELECT rowid AS effect_rowid FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId} AND status IN ('pending', 'cancelled') AND attempt_count = 0
              AND effect_type IN ('provider-turn.steer', 'provider-turn.steer-batch')
            UNION
            SELECT rowid AS effect_rowid FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId} AND ${recordedSteerBatchRestoration(sql)}
            UNION
            SELECT rowid AS effect_rowid FROM orchestration_v2_effect_outbox
            WHERE effect_id IN (SELECT value FROM json_each(${JSON.stringify(restorationEvidence)}))
          )`
          }
          SELECT effect.* FROM ${
            restorationEvidence === undefined
              ? sql`orchestration_v2_effect_outbox AS effect`
              : sql`evidence CROSS JOIN orchestration_v2_effect_outbox AS effect
                ON effect.rowid = evidence.effect_rowid`
          }
          WHERE effect.thread_id = ${threadId}
            AND effect.effect_type IN ('provider-turn.steer', 'provider-turn.steer-batch')
            AND CASE WHEN json_valid(effect.payload_json) THEN
              json_extract(effect.payload_json, '$.messageId') IN (SELECT id FROM messages)
              OR EXISTS (SELECT 1 FROM json_each(effect.payload_json, '$.messageIds')
                WHERE value IN (SELECT id FROM messages))
              ELSE 0 END
          ORDER BY effect.rowid ASC
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("list-steers", rows)),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "list-steers", cause }),
          ),
        ),
      firstSteers: (threadId, messageIds) =>
        (messageIds.length === 0
          ? Effect.succeed([])
          : sql<EffectRow>`
              SELECT *
              FROM orchestration_v2_effect_outbox
              WHERE rowid IN (
                SELECT MIN(rowid)
                FROM orchestration_v2_effect_outbox
                WHERE thread_id = ${threadId}
                  AND effect_type = 'provider-turn.steer'
                  AND json_extract(payload_json, '$.messageId') IN ${sql.in(messageIds)}
                GROUP BY json_extract(payload_json, '$.messageId')
              )
            `
        ).pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("first-steer", rows)),
          Effect.map(
            (effects) =>
              new Map(
                effects.flatMap((effect) =>
                  effect.request.type === "provider-turn.steer"
                    ? [[effect.request.messageId, effect] as const]
                    : [],
                ),
              ),
          ),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "list-steers", cause }),
          ),
        ),
      listByThreadId: (threadId) =>
        sql<EffectRow>`SELECT * FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}
          ORDER BY created_at ASC, effect_id ASC`.pipe(
          Effect.flatMap((rows) => decodeRows("list-thread", rows)),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "list-thread", cause }),
          ),
        ),
      cancelUnsettled: Effect.fn("EffectOutbox.cancelUnsettled")(
        function* ({
          threadId,
          threadIds,
          effectTypes,
          reason,
          keepEffectIds,
          runIds,
          restartAttemptIds,
          preserveSteerBatchRestorations,
        }) {
          const targetThreadIds = Array.from(new Set(threadIds ?? [threadId]));
          if (
            effectTypes.length === 0 ||
            targetThreadIds.length === 0 ||
            (runIds?.length === 0 && !restartAttemptIds?.length)
          )
            return [];
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* guardedRows(
            sql`orchestration_v2_effect_outbox.thread_id`,
            (allowed) => sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'cancelled',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = ${reason}
            WHERE thread_id IN ${sql.in(targetThreadIds)}
              AND status IN ('pending', 'running')
              AND effect_type IN ${sql.in(effectTypes)}
              AND (
                ${runIds === undefined ? sql`1` : runIds.length === 0 ? sql`0` : sql`json_extract(payload_json, '$.runId') IN ${sql.in(runIds)}`}
                ${
                  restartAttemptIds?.length
                    ? sql`OR (
                  effect_type = 'provider-turn.restart' AND EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_run_attempts AS replacement
                    JOIN orchestration_v2_projection_run_attempts AS previous
                      ON previous.thread_id = replacement.thread_id AND previous.run_id = replacement.run_id
                      AND previous.attempt_ordinal = replacement.attempt_ordinal - 1
                    WHERE replacement.thread_id = ${threadId}
                      AND replacement.attempt_id IN ${sql.in(restartAttemptIds)}
                      AND replacement.run_id = json_extract(orchestration_v2_effect_outbox.payload_json, '$.runId')
                      AND previous.attempt_id = json_extract(orchestration_v2_effect_outbox.payload_json, '$.interruptedAttemptId')
                  )
                )`
                    : sql``
                }
              )
              AND ${keepEffectIds?.length ? sql`effect_id NOT IN ${sql.in(keepEffectIds)}` : sql`1`}
              AND ${preserveSteerBatchRestorations ? sql`NOT (${pendingSteerBatchRestoration(sql)})` : sql`1`}
              AND ${allowed}
            RETURNING effect_id
          `,
          );
          if (rows.length > 0) yield* PubSub.publish(completionChanges, undefined);
          return rows.map(({ effect_id }) => effect_id);
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "cancel-unsettled", cause })),
      ),
      signalCancellations: Effect.fn("EffectOutbox.signalCancellations")(function* (effectIds) {
        yield* Effect.forEach(
          effectIds,
          (effectId) => {
            const signal = cancellationSignals.get(effectId);
            return capacityQueue
              .cancel(effectId)
              .pipe(
                Effect.andThen(
                  signal === undefined ? Effect.void : Deferred.succeed(signal, undefined),
                ),
              );
          },
          { discard: true },
        );
        yield* signalSettled(effectIds);
        if (effectIds.length > 0) yield* notifyAvailable(EFFECT_LANES, effectIds.length);
      }),
      awaitCancellation: (effectId) => Deferred.await(cancellationSignal(effectId)),
      clearCancellation: (effectId) => {
        const captured = cancellationSignals.get(effectId);
        return Effect.sync(() => {
          if (cancellationSignals.get(effectId) === captured) cancellationSignals.delete(effectId);
        });
      },
      awaitSettled: Effect.fn("EffectOutbox.awaitSettled")(function* (effectId) {
        // Registered before the read, so a settle right after it still resolves.
        const signal = settledSignals.get(effectId) ?? Deferred.makeUnsafe<void>();
        settledSignals.set(effectId, signal);
        const effect = yield* service.get(effectId);
        if (Option.exists(effect, ({ status }) => status === "pending" || status === "running")) {
          return yield* Deferred.await(signal);
        }
        yield* signalSettled([effectId]);
      }),
      awaitRestartContinuations: Effect.fn("EffectOutbox.awaitRestartContinuations")(
        function* (threadId) {
          const rows = yield* sql<{ readonly effect_id: string }>`
            SELECT effect_id
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'provider-runtime.continue'
          `.pipe(NodeSqliteClient.readOnly);
          yield* Effect.forEach(rows, ({ effect_id }) => service.awaitSettled(effect_id), {
            discard: true,
          });
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause)
            ? cause
            : new EffectOutboxError({ operation: "await-restart-continuations", cause }),
        ),
      ),
      reconcileAfterProcessLoss: Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        const cancelledRows = yield* guardedRows(
          sql`orchestration_v2_effect_outbox.thread_id`,
          (allowed) => sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'cancelled',
            lease_owner = NULL,
            completed_at = ${now},
            updated_at = ${now},
            last_error = ${processLossCancellation}
          WHERE status IN ('pending', 'running')
            AND effect_type IN ${sql.in(PROCESS_BOUND_EFFECT_TYPES)}
            AND NOT (${pendingRecoveryStartSettlementRow(sql)})
            AND NOT (${pendingSteerBatchRestoration(sql)})
            AND ${allowed}
          RETURNING effect_id
        `,
        );
        // A recorded batch restoration retries only the local queue transaction.
        const requeuedRows = yield* guardedRows(
          sql`orchestration_v2_effect_outbox.thread_id`,
          (allowed) => sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'pending',
            lease_owner = NULL,
            available_at = ${now},
            updated_at = ${now},
            last_error = CASE
              WHEN instr(last_error, ${restoreSteerBatchAfterProcessLoss}) = 1 THEN last_error
              WHEN ${pendingSteerBatchRestoration(sql)} THEN
                ${restoreSteerBatchAfterProcessLoss} || substr(last_error, ${restoreSteerBatchRetry.length + 1})
              ELSE 'Requeued after the previous server process ended.' END
          WHERE ((status = 'running'
            AND effect_type IN ${sql.in(REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS)})
            OR (${pendingSteerBatchRestoration(sql)}))
            AND ${allowed}
          RETURNING effect_id
        `,
        );
        const preparedRows = yield* guardedRows(
          sql`orchestration_v2_effect_outbox.thread_id`,
          (allowed) => sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox SET
            payload_json = json_set(payload_json, '$.preparedForRestart', json('false')),
            available_at = ${now}, updated_at = ${now}
          WHERE status = 'pending' AND effect_type = 'provider-runtime.continue'
            AND json_extract(payload_json, '$.preparedForRestart') = 1 AND ${allowed} RETURNING effect_id`,
        );
        if (requeuedRows.length + preparedRows.length + cancelledRows.length > 0)
          yield* notifyAvailable(
            EFFECT_LANES,
            requeuedRows.length + preparedRows.length + cancelledRows.length,
          );
        if (cancelledRows.length > 0) yield* PubSub.publish(completionChanges, undefined);
        return {
          requeued: requeuedRows.length + preparedRows.length,
          cancelled: cancelledRows.length,
        };
      }).pipe(
        Effect.mapError(
          (cause) => new EffectOutboxError({ operation: "reconcile-process-loss", cause }),
        ),
      ),
      // The worker polls for the next effect even when there is no work to claim.
      claimNext: Effect.fnUntraced(
        function* ({
          workerId,
          lane,
          delegateFilter,
          trackStartDispatch = false,
          excludeRestartContinuations = false,
          recoveryStartDenial,
        }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const nowMs = DateTime.toEpochMillis(now);
          if (nowMs < lastClaimMs) yield* rescheduleAfterClockSetBack(nowIso);
          lastClaimMs = nowMs;
          // Idle claims return empty; tracing their full SQL on every poll overwhelms useful traces.
          const canClaimDeletedThreadCleanup = lane === undefined || lane === "housekeeping";
          const chooseStatement = withDeletionWriterFence(sql`candidate.thread_id`, (allowed) => {
            const eligible = sql`
                FROM orchestration_v2_effect_outbox AS candidate
                WHERE ${claimableCandidatePredicate(lane === "control" ? [] : capacityQueue.snapshot(now).excluded, nowIso, excludeRestartContinuations, lane, delegateFilter)}
                  AND ${allowed}
                  AND ${excludeRestartContinuations ? sql`candidate.effect_type != 'provider-runtime.continue'` : sql`1 = 1`}
              `;
            const first = sql`ORDER BY candidate.available_at, candidate.created_at, candidate.effect_id LIMIT 1`;
            // Other threads' work goes ahead of deletion cleanup. Two indexed lookups, because
            // sorting by that priority would scan the entire backlog on every claim.
            return sql<{ readonly effect_id: string | null }>`
              SELECT COALESCE(
                (SELECT candidate.effect_id ${eligible} AND candidate.deleted_thread_cleanup = 0 ${first}),
                ${canClaimDeletedThreadCleanup ? sql`(SELECT candidate.effect_id ${eligible} ${first})` : sql`NULL`}
              ) AS effect_id
            `;
          });
          // Jones: the claim transaction chooses first, then claims that effect. SQLite expands
          // the CTEs again for each RETURNING subquery, so a second copy of the Jones eligibility
          // fragment in one statement exceeds its nesting limit ("no such table: stop_root").
          const claimChosen = (effectId: string) =>
            withDeletionWriterFence(
              sql`candidate.thread_id`,
              (allowed) => sql<ClaimRow>`
            WITH candidate AS MATERIALIZED (
              SELECT candidate.effect_id, candidate.command_id, candidate.thread_id,
                candidate.effect_type, candidate.attempt_count, candidate.payload_json,
                candidate.lease_owner, candidate.completed_at, candidate.last_error
              FROM orchestration_v2_effect_outbox AS candidate
              WHERE candidate.effect_id = ${effectId} AND candidate.status = 'pending'
                AND ${allowed}
            ), selected AS MATERIALIZED (
              SELECT candidate.effect_id, ${recoveryClaimAdmission} AS admitted FROM candidate
            )
            UPDATE orchestration_v2_effect_outbox AS effect
            SET
              status = CASE WHEN selected.admitted THEN 'running' ELSE 'failed' END,
              attempt_count = attempt_count + CASE WHEN selected.admitted THEN 1 ELSE 0 END,
              lease_owner = CASE WHEN selected.admitted THEN ${workerId} ELSE NULL END,
              updated_at = ${nowIso},
              completed_at = CASE WHEN selected.admitted THEN completed_at ELSE ${nowIso} END,
              last_error = CASE
                WHEN selected.admitted AND effect_type = 'provider-turn.steer-batch'
                  AND instr(last_error, ${restoreSteerBatchRetry}) = 1 THEN last_error
                WHEN selected.admitted THEN NULL
                WHEN last_error IS ${pendingRecoveryStartSettlement}
                  THEN 'The recovered provider start failed and will not be retried.'
                ELSE ${recoveryStartAdmissionError}
              END
            FROM selected WHERE effect.effect_id = selected.effect_id
            RETURNING *, CASE WHEN status = 'failed' THEN (
              SELECT attempt_count = 0 AND lease_owner IS NULL AND completed_at IS NULL
              FROM candidate
            ) ELSE 0 END AS rejected_unclaimed,
            CASE WHEN status = 'failed' THEN (
              SELECT attempt_count = 1 AND lease_owner IS NULL AND completed_at IS NULL
                AND last_error IS ${pendingRecoveryStartSettlement}
              FROM candidate
            ) ELSE 0 END AS rejected_settlement_retry
          `,
            );
          const claim = chooseStatement.pipe(
            Effect.flatMap(([chosen]) =>
              chosen?.effect_id == null
                ? Effect.succeed<ReadonlyArray<ClaimRow>>([])
                : claimChosen(chosen.effect_id),
            ),
            Effect.map(([row]) => row),
            Effect.tap((row) =>
              row?.status === "running"
                ? Effect.sync(() => startDispatch.claim(row, trackStartDispatch))
                : Effect.void,
            ),
          );
          let retryingSettlement: ClaimRow | undefined;
          const settleDenied = (row: ClaimRow | undefined) => {
            if (row === undefined) return undefined;
            const retrying = row.rejected_settlement_retry === 1;
            if (row.rejected_unclaimed !== 1 && !retrying) return undefined;
            return Effect.gen(function* () {
              const decoded = yield* Effect.option(rowToEffect(row));
              if (Option.isSome(decoded)) {
                if (recoveryStartDenial === undefined)
                  return yield* new EffectOutboxError({
                    operation: "claim",
                    effectId: row.effect_id,
                    cause: "Recovered start denial requires a run settlement owner.",
                  });
                if (retrying) retryingSettlement = row;
                yield* recoveryStartDenial.settle(
                  decoded.value,
                  now,
                  retrying ? "claimed-failure" : undefined,
                );
              }
            });
          };
          // A zero-claim denial can append run events before releasing this writer.
          // Ordinary claims commit without waiting for the event publication lane.
          const commitClaim = // The control lane never claims a provider start.
            (
              recoveryStartDenial === undefined || lane === "control"
                ? sql.withTransaction(Effect.tap(claim, (row) => settleDenied(row) ?? Effect.void))
                : recoveryStartDenial.withClaimTransaction(claim, settleDenied)
            ).pipe(Effect.withTracerEnabled(false));
          // Idle polls read on a reader without taking the global SQLite writer lock.
          // Keep the pre-check lightweight and index-backed (claim_live_idx first) so
          // active claims run the full eligibility query once inside the writer transaction.
          if (Option.isNone(yield* Effect.serviceOption(sql.transactionService))) {
            const excluded = lane === "control" ? [] : capacityQueue.snapshot(now).excluded;
            const precheckFilter = sql`
              candidate.status = 'pending'
              AND candidate.available_at <= ${nowIso}
              ${excluded.length === 0 ? sql`` : sql`AND candidate.effect_id NOT IN ${sql.in(excluded)}`}
              AND NOT (candidate.effect_type = 'provider-runtime.continue'
                AND COALESCE(json_extract(candidate.payload_json, '$.preparedForRestart'), 0) = 1)
              AND ${excludeRestartContinuations ? sql`candidate.effect_type != 'provider-runtime.continue'` : sql`1 = 1`}
              AND ${lanePredicate(lane)}
            `;
            const candidate = yield* sql`
              SELECT 1
              WHERE EXISTS (
                SELECT 1
                FROM orchestration_v2_effect_outbox AS candidate
                WHERE ${precheckFilter}
                  AND candidate.deleted_thread_cleanup = 0
                LIMIT 1
              )
              ${
                canClaimDeletedThreadCleanup
                  ? sql`OR EXISTS (
                      SELECT 1
                      FROM orchestration_v2_effect_outbox AS candidate
                      WHERE ${precheckFilter}
                      LIMIT 1
                    )`
                  : sql``
              }
            `.pipe(NodeSqliteClient.readOnly, Effect.withTracerEnabled(false));
            if (candidate.length === 0) return Option.none();
          }
          while (true) {
            retryingSettlement = undefined;
            const row = yield* commitClaim.pipe(
              Effect.catchCause((cause) => {
                const retrying = retryingSettlement;
                if (retrying === undefined || Cause.hasInterruptsOnly(cause))
                  return Effect.failCause(cause);
                // The failed transaction rolled back the outbox update. Delay only
                // that settlement so a bad run write cannot starve other threads.
                return guardedRows(
                  sql`orchestration_v2_effect_outbox.thread_id`,
                  (allowed) => sql`
                    UPDATE orchestration_v2_effect_outbox
                    SET available_at = ${DateTime.formatIso(DateTime.add(now, { milliseconds: recoveryStartSettlementDelayMs }))}
                    WHERE effect_id = ${retrying.effect_id} AND status = 'pending'
                      AND thread_id = ${retrying.thread_id} AND command_id = ${retrying.command_id}
                      AND effect_type = ${retrying.effect_type} AND payload_json = ${retrying.payload_json}
                      AND attempt_count = 1 AND lease_owner IS NULL AND completed_at IS NULL
                      AND last_error = ${pendingRecoveryStartSettlement}
                      AND available_at = ${retrying.available_at} AND ${allowed}
                  `,
                ).pipe(
                  Effect.andThen(
                    Effect.logWarning("Deferred recovered start settlement", {
                      effectId: retrying.effect_id,
                      cause: Cause.pretty(cause),
                    }),
                  ),
                  Effect.as(undefined),
                );
              }),
            );
            if (row === undefined) return Option.none();
            capacityQueue.claimed(row.effect_id);
            if (row.status === "failed") {
              yield* signalSettled([row.effect_id]);
              yield* PubSub.publish(completionChanges, undefined);
              continue;
            }
            const decoded = yield* Effect.result(rowToEffect(row));
            if (Result.isSuccess(decoded)) {
              cancellationSignals.set(row.effect_id, Deferred.makeUnsafe<void>());
              return Option.some(decoded.success);
            }
            // Left running, an unreadable row would block every later effect on its thread.
            yield* Effect.logWarning("Failing an orchestration effect this build cannot decode", {
              effectId: row.effect_id,
              effectType: row.effect_type,
              cause: decoded.failure,
            });
            yield* service.fail({
              effectId: row.effect_id,
              workerId,
              error: `This server build cannot decode the ${row.effect_type} effect.`,
            });
          }
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause) ? cause : new EffectOutboxError({ operation: "claim", cause }),
        ),
      ),
      allowsClaimedRecoveryStart: (claim, run) =>
        sql<{ readonly allowed: number }>`
          SELECT 1 AS allowed FROM orchestration_v2_effect_outbox AS effect
          WHERE ${capturedClaim(claim)} AND status = 'running' AND attempt_count = 1
            AND ${recoveryStartParentAllowed(sql, sql`effect.thread_id`, sql`json_extract(effect.payload_json, '$.runId')`, run)}
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) => rows.length === 1),
          Effect.mapError(
            (cause) =>
              new EffectOutboxError({
                operation: "recovery-start-admission",
                effectId: claim.id,
                cause,
              }),
          ),
        ),
      allowsClaimedTaskStart: (claim, attemptId) =>
        tables("jones_codex_failover_steps").pipe(
          Effect.flatMap(
            (failover) =>
              sql`SELECT 1 FROM orchestration_v2_effect_outbox AS effect
          WHERE ${capturedClaim(claim)} AND status = 'running'
            AND ${scopedTaskStartAllowed(
              sql,
              sql`effect.thread_id`,
              sql`json_extract(effect.payload_json, '$.runId')`,
              sql`${attemptId}`,
              failover,
            )}
        `,
          ),
          NodeSqliteClient.readOnly,
          Effect.map((rows) => rows.length === 1),
          Effect.mapError(
            (cause) =>
              new EffectOutboxError({
                operation: "task-start-admission",
                effectId: claim.id,
                cause,
              }),
          ),
        ),
      allowsClaimedContinuationStart: (claim) =>
        sql`SELECT 1 FROM orchestration_v2_effect_outbox AS effect
          WHERE ${capturedClaim(claim)} AND status = 'running'
            AND ${restartContinuationAllowed(sql, sql`effect.thread_id`, sql`json_extract(effect.payload_json, '$.runId')`)}
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) => rows.length === 1),
          Effect.mapError(
            (cause) =>
              new EffectOutboxError({
                operation: "continuation-start-admission",
                effectId: claim.id,
                cause,
              }),
          ),
        ),
      startDispatch: {
        hasWitness: startDispatch.hasWitness,
        begin: Effect.fn("EffectOutbox.beginStartDispatch")(
          function* (claim) {
            const rows = yield* guardedRows(
              sql`orchestration_v2_effect_outbox.thread_id`,
              (allowed) =>
                sql`SELECT 1 FROM orchestration_v2_effect_outbox
                  WHERE effect_id = ${claim.id} AND status = 'running'
                    AND ${capturedClaim(claim)} AND ${allowed}`.pipe(
                  Effect.tap(() => Effect.sync(() => startDispatch.enter(claim))),
                ),
            );
            return rows.length === 1;
          },
          (effect, { id: effectId }) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new EffectOutboxError({ operation: "begin-start-dispatch", effectId, cause }),
              ),
            ),
        ),
      },
      nextClaimableAt: Effect.fnUntraced(
        function* (input?: ClaimOptions) {
          const { excluded, recheckAt } =
            input?.lane === "control"
              ? { excluded: [], recheckAt: undefined }
              : capacityQueue.snapshot(yield* DateTime.now);
          const readNext = guardedRows(
            sql`candidate.thread_id`,
            (allowed) => sql<{ readonly available_at: string | null; readonly updated_at: string }>`
            SELECT candidate.available_at, candidate.updated_at
            FROM orchestration_v2_effect_outbox AS candidate
            WHERE ${claimableCandidatePredicate(excluded, undefined, false, input?.lane, input?.delegateFilter)}
              AND ${allowed}
            ORDER BY candidate.available_at, candidate.created_at, candidate.effect_id
            LIMIT 1
          `,
          ).pipe(NodeSqliteClient.readOnly, Effect.withTracerEnabled(false));
          let row = (yield* readNext)[0];
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          // Claims cannot see a clock that was set back while the server was down.
          if (row !== undefined && row.updated_at > nowIso) {
            yield* rescheduleAfterClockSetBack(nowIso);
            row = (yield* readNext)[0];
          }
          const availableAt = row?.available_at;
          if (availableAt === undefined || availableAt === null)
            return Option.fromNullishOr(recheckAt);
          const parsed = DateTime.make(availableAt);
          if (Option.isNone(parsed)) {
            return yield* new EffectOutboxError({
              operation: "next-claimable",
              cause: `Invalid available_at timestamp: ${availableAt}`,
            });
          }
          return recheckAt === undefined
            ? parsed
            : Option.some(DateTime.min(parsed.value, recheckAt));
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause)
            ? cause
            : new EffectOutboxError({ operation: "next-claimable", cause }),
        ),
      ),
      setResendWaiting: Effect.fn("EffectOutbox.setResendWaiting")(
        function* ({ effectId, workerId, waiting }) {
          // Recovery counts resends that reached startup. Keep the lease while
          // waiting for admission, without spending a crash retry on the wait.
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET attempt_count = ${waiting ? 0 : 1}
            WHERE effect_id = ${effectId} AND status = 'running' AND lease_owner = ${workerId}
              AND attempt_count = ${waiting ? 1 : 0}
            RETURNING effect_id
          `;
          if (!rows.length) return yield* Effect.interrupt;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "resend-wait", effectId, cause }),
            ),
          ),
      ),
      succeed: Effect.fn("EffectOutbox.succeed")(
        function* ({ effectId, workerId, claim }) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const settle = (guard: typeof ordinaryPayload) =>
            guardedRows(sql`orchestration_v2_effect_outbox.thread_id`, (allowed) =>
              Effect.gen(function* () {
                const rows = yield* sql<{
                  readonly thread_id: string;
                  readonly effect_type: string;
                  readonly command_id: CommandId;
                }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'succeeded',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = NULL
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
              AND ${capturedClaim(claim)}
              AND ${guard}
              AND ${allowed}
            RETURNING thread_id, effect_type, command_id
          `;
                const row = rows[0];
                if (row === undefined)
                  return { matched: false as const, lanes: [] as ReadonlyArray<EffectLane> };
                if (isTaskStopEffect(row.effect_type))
                  yield* scopedStops.confirmEffect(row.command_id);
                const lanes =
                  claim !== undefined || hasLaneConsumers
                    ? yield* pendingLanesForThread(
                        claim?.threadId ?? row.thread_id,
                        row.effect_type,
                      )
                    : EFFECT_LANES;
                return { matched: true as const, lanes };
              }),
            );
          let settled = yield* settle(ordinaryPayload);
          if (!settled.matched) {
            const current = yield* guardedRows(
              sql`orchestration_v2_effect_outbox.thread_id`,
              (allowed) => sql<{ readonly payload_json: string }>`
              SELECT payload_json FROM orchestration_v2_effect_outbox
              WHERE effect_id = ${effectId} AND status = 'running' AND lease_owner = ${workerId} AND ${allowed}
            `,
            );
            // A native envelope must pass the strict decode and its proof. The
            // payload match binds that proof to the row that was decoded.
            if (
              current.length === 1 &&
              "nativeCreationExecutionReference" in
                (yield* decodeOrchestrationEffectPayloadV2(current[0]!.payload_json))
            )
              settled = yield* settle(
                sql`payload_json = ${current[0]!.payload_json} AND ${confirmedNativeCompletion(sql, { workerId, now })}`,
              );
          }
          if (settled.matched) {
            cancellationSignals.delete(effectId);
            yield* signalSettled([effectId]);
            yield* PubSub.publish(completionChanges, undefined);
            if (settled.lanes.length > 0) yield* notifyAvailable(settled.lanes);
          }
          return settled.matched;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "succeed", effectId, cause }),
            ),
          ),
      ),
      retireUnclaimedSteer: Effect.fn("EffectOutbox.retireUnclaimedSteer")(
        function* (effectId) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* guardedRows(
            sql`orchestration_v2_effect_outbox.thread_id`,
            (allowed) => sql<{ readonly effect_id: string }>`
              UPDATE orchestration_v2_effect_outbox
              SET status = 'cancelled', completed_at = ${now}, updated_at = ${now},
                last_error = ${endedTurnCancellation}
              WHERE effect_id = ${effectId} AND effect_type IN ('provider-turn.steer', 'provider-turn.steer-batch')
                AND status = 'pending' AND attempt_count = 0 AND lease_owner IS NULL
                AND ${allowed}
              RETURNING effect_id
            `,
          );
          if (rows.length === 0) return false;
          yield* PubSub.publish(completionChanges, undefined);
          yield* service.signalCancellations([effectId]);
          return true;
        },
        (effect, effectId) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "retire-steer", effectId, cause }),
            ),
          ),
      ),
      markSteerBatchRestoration: Effect.fn("EffectOutbox.markSteerBatchRestoration")(
        function* (claim) {
          // Preserve the claim timestamp so marking a local-only phase does not change its lease.
          const rows = yield* guardedRows(
            sql`orchestration_v2_effect_outbox.thread_id`,
            (allowed) => sql<{ readonly effect_id: string }>`
              UPDATE orchestration_v2_effect_outbox
              SET last_error = ${restoreSteerBatchRetry + "Provider turn could not take the batch."}
              WHERE effect_type = 'provider-turn.steer-batch'
                AND status = 'running' AND ${ordinaryPayload}
                AND ${allowed} AND ${capturedClaim(claim)}
              RETURNING effect_id
            `,
          );
          return rows.length === 1;
        },
        (effect, claim) =>
          effect.pipe(
            Effect.mapError(
              (cause) =>
                new EffectOutboxError({
                  operation: "mark-steer-batch-restoration",
                  effectId: claim.id,
                  cause,
                }),
            ),
          ),
      ),
      retry: Effect.fn("EffectOutbox.retry")(
        function* ({ effectId, workerId, error, delayMs, claim }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const availableAt = DateTime.formatIso(
            DateTime.add(now, { milliseconds: Math.max(0, delayMs) }),
          );
          const settled = yield* guardedRows(
            sql`orchestration_v2_effect_outbox.thread_id`,
            (allowed) =>
              Effect.gen(function* () {
                const rows = yield* sql<{
                  readonly thread_id: string;
                  readonly effect_type: string;
                }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = CASE WHEN json_type(payload_json, '$.nativeCreationExecutionReference') IS NULL THEN 'pending' ELSE 'failed' END,
              available_at = ${availableAt},
              lease_owner = NULL,
              updated_at = ${nowIso},
              last_error = ${error}
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
              AND ${allowed}
              AND ${capturedClaim(claim)}
            RETURNING thread_id, effect_type
          `;
                const row = rows[0];
                if (row === undefined)
                  return { matched: false as const, lanes: [] as ReadonlyArray<EffectLane> };
                const lanes = yield* pendingLanesForThread(row.thread_id, row.effect_type);
                return { matched: true as const, lanes };
              }),
          );
          if (settled.matched) {
            startDispatch.forget(effectId);
            cancellationSignals.delete(effectId);
            yield* PubSub.publish(completionChanges, undefined);
            if (settled.lanes.length > 0) yield* notifyAvailable(settled.lanes);
          }
          return settled.matched;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "retry", effectId, cause }),
            ),
          ),
      ),
      deferForAdmission: Effect.fn("EffectOutbox.deferForAdmission")(
        function* ({ effectId, workerId, availableAt, claim, capacityHold }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const availableAtIso = DateTime.formatIso(availableAt);
          const rows = yield* guardedRows(
            sql`orchestration_v2_effect_outbox.thread_id`,
            (allowed) =>
              sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'pending',
              attempt_count = MAX(0, attempt_count - 1),
              available_at = ${availableAtIso},
              lease_owner = NULL,
              updated_at = ${nowIso}
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
              AND json_type(payload_json, '$.nativeCreationExecutionReference') IS NULL
              AND ${allowed}
              AND ${capturedClaim(claim)}
            RETURNING effect_id
          `.pipe(
                Effect.tap((updated) =>
                  Effect.sync(() => {
                    // Install under the writer lock before a successor can claim the pending row.
                    if (updated.length !== 1) return;
                    startDispatch.forget(effectId);
                    cancellationSignals.delete(effectId);
                    if (capacityHold !== undefined) capacityQueue.park(effectId, capacityHold);
                  }),
                ),
              ),
          );
          if (rows.length === 0 && capacityHold !== undefined) yield* capacityHold.cancel;
          if (rows.length === 1) {
            // The release wake may have been consumed while this row was still running.
            if (capacityHold !== undefined && !capacityHold.blocked()) yield* notifyAvailable();
            yield* PubSub.publish(completionChanges, undefined);
          }
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "defer-admission", effectId, cause }),
            ),
          ),
      ),
      fail: Effect.fn("EffectOutbox.fail")(
        function* ({ effectId, workerId, error, claim, recoveryStartDenial }) {
          const failedAt = yield* DateTime.now;
          const now = DateTime.formatIso(failedAt);
          const write = withDeletionWriterFence(
            sql`orchestration_v2_effect_outbox.thread_id`,
            (allowed) =>
              Effect.gen(function* () {
                const rows = yield* sql<{
                  readonly thread_id: string;
                  readonly effect_type: string;
                }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'failed',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = ${error}
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
              AND ${allowed}
              AND ${capturedClaim(claim)}
            RETURNING thread_id, effect_type
          `;
                const row = rows[0];
                if (row === undefined)
                  return { matched: false as const, lanes: [] as ReadonlyArray<EffectLane> };
                const lanes = yield* pendingLanesForThread(row.thread_id, row.effect_type);
                return { matched: true as const, lanes };
              }),
          );
          const settled =
            recoveryStartDenial !== undefined && claim !== undefined
              ? yield* recoveryStartDenial.withClaimTransaction(write, (result) =>
                  result.matched
                    ? recoveryStartDenial.settle(claim, failedAt, "claimed-failure")
                    : undefined,
                )
              : yield* sql.withTransaction(write);
          if (settled.matched) {
            cancellationSignals.delete(effectId);
            yield* signalSettled([effectId]);
            yield* PubSub.publish(completionChanges, undefined);
            if (settled.lanes.length > 0) yield* notifyAvailable(settled.lanes);
          }
          return settled.matched;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "fail", effectId, cause }),
            ),
          ),
      ),
      pruneSettled: Effect.gen(function* () {
        const cutoff = DateTime.formatIso(
          DateTime.subtractDuration(yield* DateTime.now, SETTLED_EFFECT_RETENTION),
        );
        // Live continuations retain their preceding intent's cumulative crash budget.
        // Separate batch statements release the write lock between batches.
        const deleteBatch = guardedRows(
          sql`settled.thread_id`,
          (allowed) => sql<{ readonly effect_id: string }>`
          DELETE FROM orchestration_v2_effect_outbox
          WHERE rowid IN (
            SELECT settled.rowid
            FROM orchestration_v2_effect_outbox AS settled
            WHERE status IN ('succeeded', 'cancelled')
              AND completed_at < ${cutoff}
              AND NOT (${unresolvedSteerBatch(sql, cutoff)})
              AND NOT (
                effect_type = 'provider-runtime.continue'
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS recovery_run
                  WHERE recovery_run.thread_id = settled.thread_id
                    AND recovery_run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    AND json_extract(recovery_run.payload_json, '$.restartContinuationOfRunId') =
                      json_extract(settled.payload_json, '$.sourceRunId')
                )
              )
              AND ${allowed}
            LIMIT ${PRUNE_BATCH_SIZE}
          )
          RETURNING effect_id
        `,
        );
        let pruned = 0;
        while (true) {
          const deleted = (yield* deleteBatch).length;
          pruned += deleted;
          if (deleted < PRUNE_BATCH_SIZE) {
            yield* discardedSteerBatches.prune;
            yield* wakeSteerOutcomes.prune;
            return pruned;
          }
          yield* Effect.yieldNow;
        }
      }).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation: "prune-settled", cause })),
      ),
    };

    return service;
  }),
);

export const layerPruneWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const outbox = yield* EffectOutboxV2;
    yield* forkParked(
      outbox.pruneSettled.pipe(
        Effect.catch((cause) => Effect.logWarning("Failed to prune settled effects", { cause })),
        Effect.repeat(Schedule.spaced(Duration.hours(1))),
      ),
    );
  }),
);
