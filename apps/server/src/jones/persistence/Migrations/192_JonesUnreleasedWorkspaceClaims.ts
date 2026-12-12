import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX jones_workspace_duty_claims_unreleased
    ON jones_workspace_duty_claims(claim_id) WHERE released_at IS NULL`;
});
