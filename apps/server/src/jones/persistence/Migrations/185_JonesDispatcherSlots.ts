import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE jones_dispatcher_slots (
      slot_id TEXT PRIMARY KEY CHECK (slot_id = 'primary'),
      thread_id TEXT NOT NULL,
      thread_created_at TEXT NOT NULL,
      project_id TEXT NOT NULL,
      previous_thread_id TEXT,
      revision INTEGER NOT NULL CHECK (revision > 0),
      updated_at TEXT NOT NULL
    ) STRICT
  `;
  yield* sql`
    CREATE TABLE jones_dispatcher_requests (
      client_request_id TEXT PRIMARY KEY NOT NULL,
      request_digest TEXT NOT NULL,
      result_json TEXT NOT NULL
    ) STRICT
  `;
});
