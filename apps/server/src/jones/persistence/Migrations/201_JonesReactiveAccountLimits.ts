import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_reactive_account_limits (
    family TEXT NOT NULL,
    account_key TEXT NOT NULL,
    window_key TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('account','window','model')),
    observed_at INTEGER NOT NULL,
    resets_at INTEGER,
    retry_at INTEGER NOT NULL,
    PRIMARY KEY (family, account_key, window_key)
  ) STRICT`;
});
