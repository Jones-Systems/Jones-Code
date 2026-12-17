import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE jones_remote_admission_question_answers (
    admission_id TEXT PRIMARY KEY NOT NULL,
    binding_digest TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    result_sequence INTEGER NOT NULL
  )`;
});
