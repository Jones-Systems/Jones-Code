import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Sparse Jones state keyed by upstream IDs. Nothing here references an upstream table: a missing
 * thread, command or run is read as absent, and upstream pruning cannot be blocked by these rows.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // One row per recorded ingress. `command_id` is the queue command, or a seed key such as
  // `scheduled-task:<id>` for work an agent scheduled from a tainted run.
  yield* sql`
    CREATE TABLE jones_ingress_provenance (
      command_id TEXT PRIMARY KEY NOT NULL,
      message_id TEXT,
      thread_id TEXT,
      channel TEXT NOT NULL,
      trust_tier TEXT NOT NULL,
      origin_label TEXT NOT NULL,
      principal_kind TEXT NOT NULL,
      provenance_json TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    ) STRICT
  `;
  yield* sql`
    CREATE INDEX idx_jones_ingress_provenance_message
    ON jones_ingress_provenance(message_id) WHERE message_id IS NOT NULL
  `;
  // A run's root ingress, written only for a run a tainted run reached. A run with no row here
  // starts clean unless its message has an ingress row of its own.
  yield* sql`
    CREATE TABLE jones_run_lineage (
      run_id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      root_ingress_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      trust_tier TEXT NOT NULL,
      origin_label TEXT NOT NULL,
      parent_run_id TEXT,
      via_tool TEXT,
      recorded_at TEXT NOT NULL
    ) STRICT
  `;
  yield* sql`
    CREATE TABLE jones_guard_holds (
      hold_id TEXT PRIMARY KEY NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      thread_id TEXT NOT NULL,
      client_request_id TEXT,
      request_digest TEXT,
      status TEXT NOT NULL CHECK (status IN ('pending', 'resolved', 'expired', 'cancelled')),
      payload_json TEXT NOT NULL,
      resolution_json TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      resolved_at TEXT,
      delivered_at TEXT
    ) STRICT
  `;
  yield* sql`
    CREATE INDEX idx_jones_guard_holds_status
    ON jones_guard_holds(status, expires_at)
  `;
  yield* sql`
    CREATE UNIQUE INDEX idx_jones_guard_holds_request
    ON jones_guard_holds(thread_id, client_request_id) WHERE client_request_id IS NOT NULL
  `;
});
