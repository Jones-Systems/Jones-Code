import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_delegated_launch_fences (
    command_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    origin_environment_id TEXT NOT NULL,
    origin_thread_id TEXT NOT NULL,
    project_id TEXT NOT NULL
  )`;
});
