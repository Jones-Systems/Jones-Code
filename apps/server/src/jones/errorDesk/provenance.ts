import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

const MAX_ANCESTORS = 64;

/**
 * Whether the desk started this thread or any thread above it. A desk thread's own errors must
 * never come back to the desk, or its work would feed itself.
 */
export const isDeskThread = Effect.fn("ErrorDesk.isDeskThread")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  const any = yield* sql`SELECT 1 FROM jones_error_desk_threads LIMIT 1`;
  if (any.length === 0) return false;
  const rows = yield* sql`
    WITH RECURSIVE ancestors(thread_id, depth) AS (
      SELECT ${threadId}, 0
      UNION
      SELECT parent.value, ancestors.depth + 1
      FROM ancestors
      JOIN orchestration_v2_projection_threads thread ON thread.thread_id = ancestors.thread_id
      JOIN json_each(CASE WHEN json_valid(thread.payload_json) THEN json_array(
        json_extract(thread.payload_json, '$.lineage.parentThreadId'),
        json_extract(thread.payload_json, '$.delegatedFrom.threadId')
      ) ELSE '[]' END) parent
      WHERE parent.value IS NOT NULL AND ancestors.depth < ${MAX_ANCESTORS}
    )
    SELECT 1 FROM ancestors
    JOIN jones_error_desk_threads desk ON desk.thread_id = ancestors.thread_id
    LIMIT 1`;
  return rows.length > 0;
});
