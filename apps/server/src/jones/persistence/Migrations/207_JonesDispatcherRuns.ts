import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * One row for each finished Dispatcher run, kept for a limited time. NULL means unknown, never
 * zero. Never store message text here.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE jones_dispatcher_runs (
      run_id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      run_class TEXT NOT NULL,
      outcome TEXT NOT NULL,
      ingress_channel TEXT,
      provider_instance_id TEXT NOT NULL,
      requested_model TEXT NOT NULL,
      observed_model TEXT,
      on_retired_thread INTEGER NOT NULL CHECK (on_retired_thread IN (0, 1)),
      complete_observation INTEGER NOT NULL CHECK (complete_observation IN (0, 1)),
      usage_json TEXT CHECK (usage_json IS NULL OR length(usage_json) <= 4096),
      duration_ms INTEGER
    ) STRICT
  `;
  yield* sql`CREATE INDEX jones_dispatcher_runs_completed_idx
    ON jones_dispatcher_runs (completed_at)`;
});
