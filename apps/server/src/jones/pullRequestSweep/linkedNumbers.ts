import type * as SqlClient from "effect/sql/SqlClient";

/**
 * Restricts a read of `orchestration_v2_projection_threads` to threads linking one of `numbers`.
 *
 * Links live in the thread's payload, and an index on that upstream table is not ours to add, so
 * each linked thread is still examined. `instr` rules most of them out without parsing their JSON,
 * and the exact match decides. Numbers repeat across repositories: callers compare full keys.
 */
export const linksPullRequestNumber = (
  sql: SqlClient.SqlClient,
  numbers: ReadonlyArray<number>,
) => {
  const wanted = JSON.stringify(numbers);
  return sql`AND EXISTS (
    SELECT 1 FROM json_each(${wanted}) AS wanted
    WHERE instr(payload_json, CAST(wanted.value AS TEXT)) > 0
      AND EXISTS (
        SELECT 1 FROM json_each(payload_json, '$.pullRequests') AS link
        WHERE json_extract(link.value, '$.number') = wanted.value
      )
  )`;
};
