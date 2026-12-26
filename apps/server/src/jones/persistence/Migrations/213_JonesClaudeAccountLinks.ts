import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_claude_account_links (
    account_key TEXT PRIMARY KEY NOT NULL,
    earlier_key TEXT NOT NULL,
    checked_off_at INTEGER
  ) STRICT`;
});
