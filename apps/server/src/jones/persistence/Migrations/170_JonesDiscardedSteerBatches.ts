import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_discarded_steer_batches (
    effect_id TEXT PRIMARY KEY NOT NULL,
    claim_attempt INTEGER NOT NULL CHECK(claim_attempt > 0),
    native_offer_id TEXT NOT NULL
  )`;
});
