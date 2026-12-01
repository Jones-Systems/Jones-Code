import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_direct_remote_child_sends (
    environment_id TEXT NOT NULL,
    forwarded_key TEXT NOT NULL,
    PRIMARY KEY (environment_id, forwarded_key)
  )`;
});
