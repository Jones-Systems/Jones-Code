import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// One row for each hold a person released without proof. It records who chose that and which old
// turn it was about, and never claims that the old runtime stopped. Its conversation stays unused.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_restart_hold_releases (
    effect_id TEXT NOT NULL,
    held_at TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    provider_thread_id TEXT NOT NULL,
    provider_turn_id TEXT NOT NULL,
    interrupted_attempt_id TEXT NOT NULL,
    stage TEXT NOT NULL CHECK (stage IN ('interrupt', 'detach')),
    binding_json TEXT,
    refused_run_id TEXT NOT NULL,
    released_at TEXT NOT NULL,
    released_by_session TEXT NOT NULL,
    released_by_subject TEXT NOT NULL,
    released_by_method TEXT NOT NULL,
    PRIMARY KEY (effect_id, held_at)
  ) STRICT`;
  yield* sql`CREATE INDEX jones_restart_hold_releases_thread
    ON jones_restart_hold_releases (thread_id)`;
});
