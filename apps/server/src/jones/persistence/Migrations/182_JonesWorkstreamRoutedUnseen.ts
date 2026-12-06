import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS jones_personal_workstream_routed_unseen (
    thread_id TEXT PRIMARY KEY,
    workstream_id TEXT NOT NULL,
    assignment_revision INTEGER NOT NULL,
    routed_at TEXT NOT NULL
  ) STRICT`;
});
