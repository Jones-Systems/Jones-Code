import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_account_routing_provenance (
    thread_id TEXT PRIMARY KEY,
    provenance_json TEXT NOT NULL
  )`;
});
