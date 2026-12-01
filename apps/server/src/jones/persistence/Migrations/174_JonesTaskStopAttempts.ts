import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE jones_task_owned_stops
    ADD COLUMN attempt_ids_json TEXT NOT NULL DEFAULT '[]'`;
  yield* sql`ALTER TABLE jones_task_owned_stops
    ADD COLUMN background_attempt_ids_json TEXT NOT NULL DEFAULT '[]'`;
  yield* sql`CREATE TABLE jones_task_stop_provider_evidence (
    attempt_id TEXT NOT NULL,
    provider_thread_id TEXT NOT NULL,
    shell_roster_closed INTEGER NOT NULL DEFAULT 0,
    historical_terminal_id TEXT,
    PRIMARY KEY (attempt_id, provider_thread_id)
  ) WITHOUT ROWID`;
});
