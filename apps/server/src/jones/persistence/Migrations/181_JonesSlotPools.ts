import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_slot_pools (
    pool_id TEXT PRIMARY KEY,
    parent_thread_id TEXT NOT NULL,
    parent_run_id TEXT NOT NULL,
    parent_node_id TEXT NOT NULL,
    parent_provider_instance_id TEXT NOT NULL,
    parent_provider_session_id TEXT NOT NULL,
    parent_environment_id TEXT NOT NULL,
    create_client_request_id TEXT,
    state TEXT NOT NULL,
    target_n INTEGER NOT NULL,
    ceiling_c INTEGER NOT NULL,
    max_unknown INTEGER NOT NULL,
    circuit_breaker_threshold INTEGER NOT NULL,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    completed_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    breaker_reason TEXT,
    breaker_trip_count INTEGER NOT NULL DEFAULT 0,
    template_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE UNIQUE INDEX jones_slot_pools_parent_create_key_idx
    ON jones_slot_pools (parent_thread_id, create_client_request_id)
    WHERE create_client_request_id IS NOT NULL`;
  yield* sql`CREATE INDEX jones_slot_pools_parent_state_idx
    ON jones_slot_pools (parent_thread_id, state)`;

  yield* sql`CREATE TABLE jones_slot_pool_slots (
    pool_id TEXT NOT NULL REFERENCES jones_slot_pools(pool_id) ON DELETE CASCADE,
    slot_index INTEGER NOT NULL,
    state TEXT NOT NULL,
    generation INTEGER NOT NULL DEFAULT 0,
    client_request_id TEXT,
    task_id TEXT,
    child_thread_id TEXT,
    child_run_id TEXT,
    last_error TEXT,
    last_evidence_at TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (pool_id, slot_index)
  )`;
  yield* sql`CREATE INDEX jones_slot_pool_slots_task_idx
    ON jones_slot_pool_slots (task_id)
    WHERE task_id IS NOT NULL`;
  yield* sql`CREATE INDEX jones_slot_pool_slots_child_thread_idx
    ON jones_slot_pool_slots (child_thread_id)
    WHERE child_thread_id IS NOT NULL`;

  yield* sql`CREATE TABLE jones_slot_pool_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    pool_id TEXT NOT NULL REFERENCES jones_slot_pools(pool_id) ON DELETE CASCADE,
    slot_index INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    kind TEXT NOT NULL,
    task_id TEXT,
    child_thread_id TEXT,
    error TEXT,
    occurred_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX jones_slot_pool_events_pool_idx
    ON jones_slot_pool_events (pool_id, event_id DESC)`;
});
