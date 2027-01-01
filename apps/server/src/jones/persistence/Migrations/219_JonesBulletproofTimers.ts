import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_bulletproof_timers (
    job_key TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    definition TEXT NOT NULL,
    next_ms INTEGER,
    sync_ms INTEGER,
    review_ms INTEGER
  ) WITHOUT ROWID`;
  yield* sql`CREATE TABLE jones_timer_evidence (
    occurrence_key TEXT PRIMARY KEY,
    evidence TEXT NOT NULL
  ) WITHOUT ROWID`;
});
