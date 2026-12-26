import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * A recovery row is one unanswered request on a replaced Dispatcher. Attempt 0 means somebody asked
 * for the replacement. Never store message text. A retirement row records that a replaced thread
 * was closed to other threads, so an owner who opens it again is not overruled.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE jones_dispatcher_recoveries (
      run_id TEXT PRIMARY KEY NOT NULL,
      root_run_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      failed_at TEXT NOT NULL,
      replacement_thread_id TEXT NOT NULL,
      slot_revision INTEGER NOT NULL,
      attempt INTEGER NOT NULL CHECK (attempt >= 0),
      failed_instance_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      request_state TEXT NOT NULL
        CHECK (request_state IN ('pending', 'delivered', 'held', 'skipped')),
      held_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK ((request_state = 'held') = (held_reason IS NOT NULL))
    ) STRICT
  `;
  yield* sql`CREATE INDEX jones_dispatcher_recoveries_replacement_idx
    ON jones_dispatcher_recoveries (replacement_thread_id)`;
  yield* sql`CREATE INDEX jones_dispatcher_recoveries_open_idx
    ON jones_dispatcher_recoveries (request_state, created_at)
    WHERE request_state IN ('pending', 'held')`;
  yield* sql`
    CREATE TABLE jones_dispatcher_retirements (
      thread_id TEXT PRIMARY KEY NOT NULL,
      slot_revision INTEGER NOT NULL,
      blocked_at TEXT NOT NULL
    ) STRICT
  `;
});
