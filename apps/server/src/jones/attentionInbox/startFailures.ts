import { type EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { AttentionInboxStartFailureItem } from "@t3tools/contracts/jones/attentionInbox";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

const REASON_MAX_LENGTH = 400;

/**
 * Derived from the run, message and request records, so a restart loses and repeats nothing. Only a
 * provider turn proves an agent took a prompt. An open checkout question already asks about its run.
 */
const startFailuresSql = (threadFilter: string) => `
  WITH open_threads AS (
    SELECT thread_id
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL
      ${threadFilter}
      AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END
        IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END
        IS NOT 'settled'
  )
  SELECT
    run.run_id,
    run.thread_id,
    thread.title,
    thread.project_id,
    COALESCE(run.completed_at, run.requested_at) AS failed_at,
    json_extract(run.payload_json, '$.startedAt') IS NOT NULL AS handed_over,
    (
      SELECT json_extract(item.payload_json, '$.failure.message')
      FROM orchestration_v2_projection_turn_items item
      WHERE item.thread_id = run.thread_id
        AND item.run_id = run.run_id
        AND item.type = 'error'
        AND item.status = 'failed'
      ORDER BY item.updated_at DESC, item.ordinal DESC
      LIMIT 1
    ) AS reason
  FROM open_threads
  CROSS JOIN orchestration_v2_projection_runs run
    ON run.thread_id = open_threads.thread_id
    AND run.status = 'failed'
  CROSS JOIN orchestration_v2_projection_messages message
    ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
  CROSS JOIN orchestration_v2_projection_threads thread
    ON thread.thread_id = run.thread_id
  WHERE NOT EXISTS (
      SELECT 1
      FROM orchestration_v2_projection_runs later
      WHERE later.thread_id = run.thread_id
        AND later.ordinal > run.ordinal
        AND (
          +later.status IN ('running', 'waiting', 'completed')
          OR json_extract(later.payload_json, '$.userMessageId')
            = json_extract(run.payload_json, '$.userMessageId')
          OR EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_run_attempts attempt
            JOIN orchestration_v2_projection_provider_turns turn
              ON turn.run_attempt_id = attempt.attempt_id
            WHERE attempt.run_id = later.run_id
          )
        )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM orchestration_v2_projection_run_attempts attempt
      JOIN orchestration_v2_projection_provider_turns turn
        ON turn.run_attempt_id = attempt.attempt_id
      WHERE attempt.run_id = run.run_id
    )
    AND (
      json_extract(message.payload_json, '$.context.ownerAnswer') IS NOT NULL
      OR json_extract(message.payload_json, '$.context.checkoutRecovery') IS NOT NULL
    )
    AND NOT EXISTS (
      SELECT 1
      FROM orchestration_v2_projection_turn_items stop
      WHERE stop.thread_id = run.thread_id
        AND stop.run_id = run.run_id
        AND stop.type = 'run_interrupt_request'
    )
    AND NOT EXISTS (
      SELECT 1
      FROM orchestration_v2_projection_runtime_requests question
      WHERE question.runtime_request_id = 'checkout-recovery:' || run.run_id
        AND (
          question.status = 'pending'
          OR (question.status = 'cancelled' AND question.resolved_at >= run.completed_at)
        )
    )
  ORDER BY run.thread_id, run.ordinal
`;

export const START_FAILURES_SQL = startFailuresSql("");
/** The same rows for the threads named in one JSON array parameter. */
export const THREAD_START_FAILURES_SQL = startFailuresSql(
  "AND thread_id IN (SELECT value FROM json_each(?))",
);

/** At most one item for each thread: its newest answer that did not start. */
export const readStartFailures = Effect.fn("AttentionInbox.readStartFailures")(function* (
  sql: SqlClient.SqlClient,
  environmentId: EnvironmentId,
  itemIdOf: (runId: string) => string,
  /** A JSON array of thread IDs; every open thread without it. */
  threadIdsJson?: string,
) {
  const rows = yield* sql
    .unsafe<{
      readonly run_id: string;
      readonly thread_id: string;
      readonly title: string;
      readonly project_id: string;
      readonly failed_at: string;
      readonly handed_over: number;
      readonly reason: string | null;
    }>(
      threadIdsJson === undefined ? START_FAILURES_SQL : THREAD_START_FAILURES_SQL,
      threadIdsJson === undefined ? [] : [threadIdsJson],
    )
    .pipe(NodeSqliteClient.readOnly);
  const newest = new Map(rows.map((row) => [row.thread_id, row] as const));
  return [...newest.values()].map((row): AttentionInboxStartFailureItem => {
    const reason = row.reason?.trim().slice(0, REASON_MAX_LENGTH);
    return {
      environmentId,
      kind: "start_failure",
      itemId: itemIdOf(row.run_id),
      runId: RunId.make(row.run_id),
      threadId: ThreadId.make(row.thread_id),
      threadTitle: row.title,
      projectId: ProjectId.make(row.project_id),
      createdAt: row.failed_at,
      delivery: row.handed_over === 1 ? "unconfirmed" : "not_sent",
      ...(reason === undefined || reason === "" ? {} : { reason }),
    };
  });
});
