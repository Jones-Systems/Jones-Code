import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** The one goal each native Codex thread may restart after a usage limit, until that is settled. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_codex_goal_restarts (
    native_thread_id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL,
    provider_turn_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    continue_run_id TEXT,
    continue_instance_id TEXT,
    goal_json TEXT NOT NULL CHECK (json_valid(goal_json)),
    updated_at TEXT NOT NULL
  ) STRICT`;
});
