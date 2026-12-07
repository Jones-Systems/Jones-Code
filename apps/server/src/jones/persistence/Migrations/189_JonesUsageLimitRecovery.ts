import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE jones_usage_limit_recoveries (
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      root_node_id TEXT NOT NULL,
      evidence_id TEXT NOT NULL,
      provider_instance_id TEXT,
      provider_session_id TEXT,
      provider_thread_id TEXT,
      provider_turn_id TEXT,
      native_thread_id TEXT,
      driver_kind TEXT,
      model TEXT,
      project_id TEXT,
      worktree_path TEXT,
      branch TEXT,
      failure_code TEXT,
      observed_at TEXT NOT NULL,
      reset_at TEXT,
      reset_provenance TEXT,
      reset_evidence_id TEXT,
      reset_observed_at TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN (
        'held', 'waiting_reset', 'admitted', 'continuing', 'resolved', 'cancelled', 'superseded'
      )),
      reason TEXT,
      generation INTEGER NOT NULL CHECK (generation > 0),
      next_eligible_at TEXT,
      successor_run_id TEXT,
      command_id TEXT,
      admitted_at TEXT,
      admitted_generation INTEGER,
      successor_attempt_id TEXT,
      successor_evidence_id TEXT,
      disposition_evidence_id TEXT,
      stopped_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, run_id, attempt_id),
      CHECK ((successor_run_id IS NULL) = (command_id IS NULL)),
      CHECK ((successor_run_id IS NULL) = (admitted_at IS NULL)),
      CHECK ((successor_run_id IS NULL) = (admitted_generation IS NULL)),
      CHECK (successor_run_id IS NULL OR successor_run_id <> run_id),
      CHECK (state <> 'waiting_reset' OR (next_eligible_at IS NOT NULL AND successor_run_id IS NULL)),
      CHECK (state NOT IN ('admitted', 'continuing') OR successor_run_id IS NOT NULL),
      CHECK (state NOT IN ('resolved', 'cancelled', 'superseded') OR disposition_evidence_id IS NOT NULL)
    ) WITHOUT ROWID`;
  yield* sql`
    CREATE INDEX jones_usage_limit_recoveries_open_thread_idx
    ON jones_usage_limit_recoveries (thread_id, observed_at DESC, run_id, attempt_id)
    WHERE state IN ('held', 'waiting_reset', 'admitted', 'continuing')`;
  yield* sql`
    CREATE INDEX jones_usage_limit_recoveries_unadmitted_idx
    ON jones_usage_limit_recoveries (next_eligible_at, observed_at, thread_id, run_id, attempt_id)
    WHERE successor_run_id IS NULL AND state IN ('held', 'waiting_reset')`;
  yield* sql`
    CREATE UNIQUE INDEX jones_usage_limit_recoveries_successor_idx
    ON jones_usage_limit_recoveries (successor_run_id) WHERE successor_run_id IS NOT NULL`;
  yield* sql`
    CREATE UNIQUE INDEX jones_usage_limit_recoveries_command_idx
    ON jones_usage_limit_recoveries (command_id) WHERE command_id IS NOT NULL`;
});
