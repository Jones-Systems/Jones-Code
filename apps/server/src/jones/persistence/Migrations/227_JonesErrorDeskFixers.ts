import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE jones_error_desk_threads ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1`;
  // The exact launch request, kept until the launch is confirmed so it can be finished later.
  yield* sql`ALTER TABLE jones_error_desk_threads ADD COLUMN request_json TEXT`;
  yield* sql`CREATE UNIQUE INDEX jones_error_desk_threads_attempt_idx
    ON jones_error_desk_threads(incident_id, attempt)`;
});
