import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_task_owned_stops (
    command_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    root_command_id TEXT NOT NULL,
    run_ids_json TEXT NOT NULL,
    remote_task_ids_json TEXT NOT NULL DEFAULT '[]',
    unsettled_effects INTEGER NOT NULL CHECK (unsettled_effects >= 0)
  )`;
  yield* sql`CREATE INDEX jones_task_owned_stops_thread ON jones_task_owned_stops(thread_id)`;
  yield* sql`CREATE INDEX jones_task_owned_stops_root ON jones_task_owned_stops(root_command_id)`;
});
