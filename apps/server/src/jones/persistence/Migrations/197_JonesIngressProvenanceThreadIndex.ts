import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Adds a thread-scoped index on `jones_ingress_provenance` so live per-thread message origin
 * reads stay indexed without scanning the table. Touches no upstream tables.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX idx_jones_ingress_provenance_thread
    ON jones_ingress_provenance(thread_id, recorded_at)
    WHERE thread_id IS NOT NULL AND message_id IS NOT NULL
  `;
});
