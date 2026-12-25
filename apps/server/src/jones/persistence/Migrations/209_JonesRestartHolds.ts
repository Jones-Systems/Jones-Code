import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// restored_at is set when a new server process first takes a hold over. From then on the old
// turn's recorded status proves nothing: startup recovery closes leftover turns itself.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_restart_holds (
    effect_id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL,
    provider_thread_id TEXT NOT NULL,
    provider_turn_id TEXT NOT NULL,
    interrupted_attempt_id TEXT NOT NULL,
    stage TEXT NOT NULL CHECK (stage IN ('interrupt', 'detach')),
    binding_json TEXT,
    created_at TEXT NOT NULL,
    restored_at TEXT
  ) STRICT`;
});
