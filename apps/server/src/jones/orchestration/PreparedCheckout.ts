import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export interface PreparedCheckout {
  readonly worktreePath: string | null;
  readonly branch: string | null;
}

export function checkoutMatches(current: PreparedCheckout, prepared: PreparedCheckout) {
  return current.worktreePath === prepared.worktreePath && current.branch === prepared.branch;
}

// The launch or a retry that actually materialized the worktree owns its
// workspace write and optional rename. Ordinary thread edits never confer
// custody. Require the accepted event itself, including after log pruning.
export const readPreparedCheckout = Effect.fn("WorkspacePreparation.readPreparedCheckout")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId, runId: RunId) {
    const [checkout] = yield* sql<PreparedCheckout>`
    WITH preparations AS (
      SELECT e.sequence, CASE WHEN a.command_type='message.dispatch' AND substr(e.command_id,-16)=':initial-message'
        THEN substr(e.command_id,1,length(e.command_id)-16) ELSE e.command_id END AS owner
      FROM orchestration_events AS e INDEXED BY idx_orchestration_events_agent_stream_sequence
      JOIN orchestration_command_receipts a ON a.command_id=e.command_id
      WHERE e.aggregate_kind='thread' AND e.stream_id=${threadId} AND e.application_event_version=2
        AND a.aggregate_kind='thread' AND a.status='accepted'
        AND ((e.event_type='run.created' AND a.command_type IN ('message.dispatch','thread.create','delegated_task.request'))
          OR (e.event_type='run.updated' AND a.command_type='prepared-run.retry'))
        AND json_extract(e.payload_json,'$.id')=${runId}
        AND json_extract(e.payload_json,'$.status')='preparing'
    ), recorded AS (
      SELECT p.owner, w.result_sequence AS sequence
      FROM preparations p JOIN orchestration_command_receipts w ON w.command_id=p.owner||':workspace'
      WHERE w.aggregate_id=${threadId} AND w.aggregate_kind='thread' AND w.command_type='thread.metadata.update'
        AND w.status='accepted' AND w.result_sequence>p.sequence
      ORDER BY w.result_sequence DESC LIMIT 1
    )
    SELECT json_extract(e.payload_json,'$.worktreePath') AS "worktreePath",
           json_extract(e.payload_json,'$.branch') AS branch
    FROM recorded w
    JOIN orchestration_events materialized ON materialized.sequence=w.sequence
      AND materialized.command_id=w.owner||':workspace' AND materialized.stream_id=${threadId}
      AND materialized.aggregate_kind='thread' AND materialized.application_event_version=2
      AND materialized.event_type='thread.metadata-updated'
    LEFT JOIN orchestration_command_receipts r ON r.command_id=w.owner||':branch-rename'
      AND r.status='accepted'
    JOIN orchestration_events e ON e.sequence=coalesce(r.result_sequence,w.sequence)
    WHERE e.aggregate_kind='thread' AND e.stream_id=${threadId} AND e.application_event_version=2
      AND e.event_type='thread.metadata-updated'
      AND e.command_id=coalesce(r.command_id,w.owner||':workspace')
      AND json_extract(e.payload_json,'$.worktreePath')=json_extract(materialized.payload_json,'$.worktreePath')
      AND (r.command_id IS NULL OR (r.command_type='thread.metadata.update' AND r.aggregate_id=${threadId} AND r.result_sequence>w.sequence))
      AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts c
        WHERE c.command_id=w.owner||':cancel-workspace' AND c.status='accepted')
  `;
    return checkout;
  },
);
