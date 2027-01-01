import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Thread, run and environment IDs are plain values: nothing here references an upstream table.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_error_desk_incidents (
    incident_id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    episode_seq INTEGER NOT NULL,
    repo TEXT NOT NULL,
    source TEXT NOT NULL,
    subsystem TEXT NOT NULL,
    stage TEXT NOT NULL,
    code TEXT NOT NULL,
    driver_or_platform TEXT NOT NULL,
    verdict TEXT NOT NULL,
    state TEXT NOT NULL,
    occurrence_count INTEGER NOT NULL,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    state_changed_at TEXT NOT NULL,
    pr_url TEXT,
    prior_incident_id TEXT,
    UNIQUE (fingerprint, episode_seq)
  )`;
  yield* sql`CREATE UNIQUE INDEX jones_error_desk_live_fp_idx
    ON jones_error_desk_incidents(fingerprint) WHERE state <> 'dismissed'`;
  yield* sql`CREATE INDEX jones_error_desk_incidents_seen_idx
    ON jones_error_desk_incidents(last_seen_at)`;
  yield* sql`CREATE TABLE jones_error_desk_occurrences (
    occurrence_id INTEGER PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES jones_error_desk_incidents(incident_id),
    environment_id TEXT NOT NULL,
    source TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    installed_version TEXT NOT NULL,
    installed_sha TEXT,
    delivery_certainty TEXT,
    thread_id TEXT,
    run_id TEXT,
    redacted_summary TEXT,
    occurred_at TEXT NOT NULL,
    UNIQUE (environment_id, source, operation_id)
  )`;
  yield* sql`CREATE INDEX jones_error_desk_occurrences_incident_idx
    ON jones_error_desk_occurrences(incident_id, occurred_at)`;
  // Threads the desk starts. Their errors, and their children's, never reach the ledger.
  yield* sql`CREATE TABLE jones_error_desk_threads (
    thread_id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES jones_error_desk_incidents(incident_id),
    created_at TEXT NOT NULL
  )`;
  // Present only while recording: the last event the collector finished with.
  yield* sql`CREATE TABLE jones_error_desk_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_sequence INTEGER NOT NULL
  )`;
  // The stage and cause code of a failed preparation, kept until the collector has read it.
  yield* sql`CREATE TABLE jones_error_desk_preparations (
    run_id TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    stage TEXT NOT NULL,
    cause_code TEXT NOT NULL,
    PRIMARY KEY (run_id, recorded_at)
  ) WITHOUT ROWID`;
});
