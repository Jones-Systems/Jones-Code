import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Control plane only: mirrored thread bodies live in separate per-source replica files under
// <stateDir>/jones-history-mirror/, never in this database. No table references upstream rows.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Source side: what each inbound linked session may do with this environment's history.
  yield* sql`
    CREATE TABLE jones_peer_link_history_mirror_grants (
      session_id TEXT PRIMARY KEY NOT NULL,
      allow_mirror_sync INTEGER NOT NULL DEFAULT 0 CHECK (allow_mirror_sync IN (0, 1)),
      allow_offline_mirror_read INTEGER NOT NULL DEFAULT 0
        CHECK (allow_offline_mirror_read IN (0, 1)),
      excluded_project_ids TEXT NOT NULL DEFAULT '[]',
      offline_retention_days INTEGER NOT NULL DEFAULT 7 CHECK (offline_retention_days > 0),
      key_id TEXT,
      mirror_environment_id TEXT,
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    ) STRICT
  `;
  // Mirror side: which sources this environment keeps a replica of, and how far it got.
  yield* sql`
    CREATE TABLE jones_history_mirror_subscriptions (
      source_environment_id TEXT PRIMARY KEY NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      max_bytes INTEGER NOT NULL DEFAULT 2147483648 CHECK (max_bytes > 0),
      poll_interval_seconds INTEGER NOT NULL DEFAULT 240 CHECK (poll_interval_seconds > 0),
      last_synced_at TEXT,
      last_attempt_at TEXT,
      last_error TEXT,
      sync_state TEXT NOT NULL DEFAULT 'idle',
      source_epoch TEXT,
      cursor_json TEXT,
      grant_revision INTEGER NOT NULL DEFAULT 0,
      lease_expires_at TEXT,
      evicted_thread_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    ) STRICT
  `;
  // Third-peer side: which linked mirror answers offline reads for a source.
  yield* sql`
    CREATE TABLE jones_history_mirror_routes (
      source_environment_id TEXT PRIMARY KEY NOT NULL,
      mirror_environment_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      updated_at TEXT NOT NULL
    ) STRICT
  `;
});
