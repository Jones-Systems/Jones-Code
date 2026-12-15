import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX jones_remote_delegation_by_task
    ON jones_remote_delegation_intents(task_id) WHERE task_id IS NOT NULL`;
});
