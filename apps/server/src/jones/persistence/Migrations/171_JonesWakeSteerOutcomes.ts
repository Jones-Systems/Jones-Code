import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_wake_steer_outcomes (
    effect_id TEXT PRIMARY KEY NOT NULL,
    claim_attempt INTEGER NOT NULL CHECK(claim_attempt > 0),
    outcome TEXT NOT NULL CHECK(outcome IN ('accepted', 'refused', 'legacy')),
    native_offer_id TEXT NOT NULL CHECK(length(native_offer_id) > 0)
  )`;
});
