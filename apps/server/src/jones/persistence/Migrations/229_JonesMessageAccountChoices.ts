import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_message_account_choices (
    message_id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL,
    choice TEXT CHECK (choice IN ('picked', 'inherited')),
    text_edited_at TEXT,
    updated_at TEXT NOT NULL
  ) STRICT`;
  // Earlier builds kept this only for queued runs, and only when the account was inherited.
  yield* sql`INSERT INTO jones_message_account_choices (message_id, thread_id, choice, updated_at)
    SELECT json_extract(run.payload_json, '$.userMessageId'), run.thread_id, 'inherited',
      MAX(marker.updated_at)
    FROM jones_codex_failover_queued_runs AS marker
    JOIN orchestration_v2_projection_runs AS run
      ON run.run_id = marker.run_id AND run.thread_id = marker.thread_id
    WHERE json_extract(run.payload_json, '$.userMessageId') IS NOT NULL
    GROUP BY 1`;
});
