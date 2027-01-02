import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Commits, builds and command IDs are plain values: nothing here references an upstream table.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // An error that returns after its fix closes its incident, as dismissing one does.
  yield* sql`DROP INDEX jones_error_desk_live_fp_idx`;
  yield* sql`CREATE UNIQUE INDEX jones_error_desk_live_fp_idx
    ON jones_error_desk_incidents(fingerprint) WHERE state NOT IN ('dismissed', 'regressed')`;
  yield* sql`CREATE TABLE jones_error_desk_fixes (
    incident_id TEXT PRIMARY KEY REFERENCES jones_error_desk_incidents(incident_id),
    merged_sha TEXT NOT NULL,
    watching_since TEXT,
    success_sequence INTEGER
  )`;
  // Real uses that worked since the fix was installed, up to the number that proves it.
  yield* sql`CREATE TABLE jones_error_desk_fix_successes (
    incident_id TEXT NOT NULL REFERENCES jones_error_desk_fixes(incident_id),
    run_id TEXT NOT NULL,
    PRIMARY KEY (incident_id, run_id)
  ) WITHOUT ROWID`;
  // Two commits keep one ancestry, so each proven answer is asked for once.
  yield* sql`CREATE TABLE jones_error_desk_fix_builds (
    merged_sha TEXT NOT NULL,
    build_sha TEXT NOT NULL,
    contains_fix INTEGER NOT NULL,
    PRIMARY KEY (merged_sha, build_sha)
  ) WITHOUT ROWID`;
  // Which build was running when. Failures are read minutes later, perhaps by the next build.
  yield* sql`CREATE TABLE jones_error_desk_builds (
    started_at TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    sha TEXT
  ) WITHOUT ROWID`;
  // Present only while recording: the last receipt and failover step the collector finished with.
  yield* sql`CREATE TABLE jones_error_desk_switch_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    receipt_command_id TEXT,
    steps_through TEXT NOT NULL
  )`;
});
