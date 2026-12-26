import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Answers a thread leaves in the owner's notice when it settles itself. Rows expire by age. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_self_settlement_answers (
    command_id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL,
    answer TEXT NOT NULL,
    recorded_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX jones_self_settlement_answers_by_recorded_at
    ON jones_self_settlement_answers(recorded_at)`;
});
