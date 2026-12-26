import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS jones_workstream_descriptions (
    workstream_id TEXT PRIMARY KEY,
    description TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT`;
});
