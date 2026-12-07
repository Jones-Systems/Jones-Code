import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE jones_dispatcher_failover_order (
      slot_id TEXT PRIMARY KEY CHECK (slot_id = 'primary'),
      environment_ids_json TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      updated_at TEXT NOT NULL
    ) STRICT
  `;
  yield* sql`
    CREATE TABLE jones_dispatcher_degradation_alerts (
      environment_id TEXT NOT NULL,
      slot_revision INTEGER NOT NULL,
      status TEXT NOT NULL,
      reason TEXT NOT NULL,
      PRIMARY KEY (environment_id, slot_revision, status, reason)
    ) STRICT
  `;
});
