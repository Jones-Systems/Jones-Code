import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Old builds insert the original five columns and can ignore the optional response.
  yield* sql`ALTER TABLE jones_remote_admission_question_answers ADD COLUMN started_json TEXT`;
  yield* sql`CREATE TABLE jones_pending_remote_answers (
    parent_thread_id TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    remote_thread_id TEXT NOT NULL,
    remote_run_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    message TEXT NOT NULL,
    queued INTEGER NOT NULL CHECK (queued IN (0,1)),
    candidate_ids TEXT NOT NULL,
    PRIMARY KEY (parent_thread_id, environment_id, remote_thread_id, remote_run_id)
  )`;
});
