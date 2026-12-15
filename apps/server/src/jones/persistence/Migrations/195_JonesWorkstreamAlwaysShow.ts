import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS jones_personal_workstream_always_show (
    thread_id TEXT PRIMARY KEY,
    updated_at TEXT NOT NULL
  ) STRICT`;
});
