import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE jones_task_owned_stops
    ADD COLUMN attempt_ids_json TEXT NOT NULL DEFAULT '[]'`;
  yield* sql`ALTER TABLE jones_task_owned_stops
    ADD COLUMN background_attempt_ids_json TEXT NOT NULL DEFAULT '[]'`;
});
