import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DispatcherHeldRequest,
  DispatcherRecoveredRequest,
} from "@t3tools/contracts/jones/dispatcher";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { dispatcherDigest } from "./slotStore.ts";
import type { HeldReason, UnansweredRequest } from "./unansweredRequests.ts";

/** The slot state lists only the newest entries; every row stays in the table. */
const LISTED_REQUESTS = 8;

/** One failure and the recoveries that followed it without a completed run in between. */
export interface RecoveryChain {
  readonly rootRunId: RunId;
  /** The recovery to make next, counted from 1. Zero for a replacement somebody asked for. */
  readonly attempt: number;
  /** Provider accounts this chain has already failed on. */
  readonly failedInstanceIds: ReadonlyArray<ProviderInstanceId>;
}

export interface PendingReplay {
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly replacementThreadId: ThreadId;
  readonly createdAt: string;
}

/** Both IDs derive from the failed run, so every delivery of it is the same command. */
export const replayMessageId = (runId: RunId) =>
  "dispatcher-recovered:" + dispatcherDigest({ runId });

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

/**
 * The chain a failure on `threadId` belongs to. A completed run on the thread ends the chain, and
 * so does a replacement somebody asked for.
 */
export const readRecoveryChain = Effect.fn("DispatcherRecoveryStore.readChain")(function* (
  threadId: ThreadId,
  failedRunId: RunId,
) {
  const sql = yield* SqlClient.SqlClient;
  const [created] = yield* sql<{ rootRunId: RunId; attempt: number }>`
    SELECT root_run_id AS rootRunId, attempt FROM jones_dispatcher_recoveries
    WHERE replacement_thread_id = ${threadId} AND attempt > 0
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId} AND status = 'completed')
    LIMIT 1
  `;
  if (!created)
    return { rootRunId: failedRunId, attempt: 1, failedInstanceIds: [] } satisfies RecoveryChain;
  const failed = yield* sql<{ instanceId: ProviderInstanceId }>`
    SELECT DISTINCT failed_instance_id AS instanceId FROM jones_dispatcher_recoveries
    WHERE root_run_id = ${created.rootRunId}
  `;
  return {
    rootRunId: created.rootRunId,
    attempt: created.attempt + 1,
    failedInstanceIds: failed.map(({ instanceId }) => instanceId),
  } satisfies RecoveryChain;
});

/** The caller holds the writer transaction that also replaces the slot binding. */
export const recordRecovery = Effect.fn("DispatcherRecoveryStore.record")(function* (input: {
  readonly requests: ReadonlyArray<UnansweredRequest>;
  readonly chain: RecoveryChain;
  readonly replacementThreadId: ThreadId;
  readonly slotRevision: number;
  readonly selection: ModelSelection;
}) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* nowIso;
  const { chain, selection } = input;
  for (const { run, failedAt, disposition } of input.requests) {
    yield* sql`
      INSERT INTO jones_dispatcher_recoveries
        (run_id, root_run_id, thread_id, message_id, failed_at, replacement_thread_id,
         slot_revision, attempt, failed_instance_id, instance_id, model, request_state,
         held_reason, created_at, updated_at)
      VALUES (${run.id}, ${chain.rootRunId}, ${run.threadId}, ${run.userMessageId}, ${failedAt},
        ${input.replacementThreadId}, ${input.slotRevision}, ${chain.attempt},
        ${run.providerInstanceId}, ${selection.instanceId}, ${selection.model},
        ${disposition.state}, ${disposition.state === "held" ? disposition.reason : null},
        ${now}, ${now})
    `;
  }
});

export const readPendingReplays = Effect.fn("DispatcherRecoveryStore.readPending")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<PendingReplay>`
    SELECT run_id AS runId, thread_id AS threadId, message_id AS messageId,
           replacement_thread_id AS replacementThreadId, created_at AS createdAt
    FROM jones_dispatcher_recoveries WHERE request_state = 'pending'
    ORDER BY created_at, rowid
  `;
});

export const finishReplay = Effect.fn("DispatcherRecoveryStore.finishReplay")(function* (
  runId: RunId,
  outcome: "delivered" | "skipped" | HeldReason,
) {
  const sql = yield* SqlClient.SqlClient;
  const held = outcome !== "delivered" && outcome !== "skipped";
  yield* sql`
    UPDATE jones_dispatcher_recoveries
    SET request_state = ${held ? "held" : outcome}, held_reason = ${held ? outcome : null},
        updated_at = ${yield* nowIso}
    WHERE run_id = ${runId} AND request_state = 'pending'
  `;
});

/**
 * A held request stays listed until its owner deals with it: settling, archiving or deleting the
 * old thread, or running anything newer there.
 */
export const readHeldRequests = Effect.fn("DispatcherRecoveryStore.readHeld")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<DispatcherHeldRequest>`
    SELECT recovery.thread_id AS threadId, recovery.run_id AS runId,
           recovery.failed_at AS failedAt, recovery.held_reason AS reason
    FROM jones_dispatcher_recoveries AS recovery
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = recovery.thread_id
    WHERE recovery.request_state = 'held'
      AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
      AND json_extract(thread.payload_json, '$.settledOverride') IS NOT 'settled'
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs AS newer
        WHERE newer.thread_id = recovery.thread_id AND newer.status <> 'queued'
          AND newer.requested_at > recovery.created_at)
    ORDER BY recovery.created_at DESC, recovery.rowid DESC LIMIT ${LISTED_REQUESTS}
  `;
});

export const readRecoveredRequests = Effect.fn("DispatcherRecoveryStore.readRecovered")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<
      Pick<PendingReplay, "runId" | "threadId" | "messageId" | "replacementThreadId">
    >`
      SELECT run_id AS runId, thread_id AS threadId, message_id AS messageId,
             replacement_thread_id AS replacementThreadId
      FROM jones_dispatcher_recoveries WHERE request_state = 'delivered'
      ORDER BY created_at DESC, rowid DESC LIMIT ${LISTED_REQUESTS}
    `;
    return rows.map((row): DispatcherRecoveredRequest => ({
      fromThreadId: row.threadId,
      fromMessageId: row.messageId,
      threadId: row.replacementThreadId,
      messageId: replayMessageId(row.runId) as MessageId,
    }));
  },
);
