import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** The latest `main` status each scheduled task's gate reported, keyed by the upstream task ID. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_scheduled_task_main_status (
    task_id TEXT PRIMARY KEY NOT NULL,
    gate_script TEXT NOT NULL,
    repository TEXT NOT NULL,
    branch TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('green', 'red', 'unknown')),
    finished_at TEXT,
    red_since TEXT,
    failure TEXT,
    run_url TEXT,
    checked_at TEXT NOT NULL
  ) STRICT`;
});
