import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_message_account_choices (
    message_id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL,
    choice TEXT NOT NULL CHECK (choice IN ('picked', 'inherited')),
    updated_at TEXT NOT NULL
  ) STRICT`;
});
