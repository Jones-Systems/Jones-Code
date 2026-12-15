import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const makePairingExchange = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return Effect.fn("PairingExchange.run")(
    function <A, E, R>(exchange: Effect.Effect<A, E, R>) {
      // Grant, trust, and session writes share the same SQLite connection. A
      // failed transaction leaves the grant subject to its original expiry and revocation.
      return sql.withTransaction(exchange);
    },
    // Complete local issuance and commit once a claim starts.
    Effect.uninterruptible,
  );
});
