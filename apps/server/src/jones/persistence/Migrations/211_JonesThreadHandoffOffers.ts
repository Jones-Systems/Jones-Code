import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The exact handoff a caller's key first named, saved before it is sent. A retry repeats it.
// A row proves that sending may have begun, never that anything arrived.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_thread_handoff_offers (
    owner TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    request_key TEXT NOT NULL,
    input_json TEXT NOT NULL,
    message TEXT NOT NULL,
    handoff_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (owner, environment_id, request_key)
  ) STRICT`;
});
