import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE jones_thread_checklist_items ADD COLUMN parent_item_id TEXT
    CHECK (parent_item_id IS NULL OR (length(parent_item_id) BETWEEN 1 AND 128 AND parent_item_id <> item_id))`;
  const [column] = yield* sql`SELECT name FROM pragma_table_info('jones_thread_checklist_items')
    WHERE name = 'parent_item_id' AND "notnull" = 0 AND dflt_value IS NULL`;
  if (!column) return yield* Effect.die(new Error("Missing nullable checklist parent column"));
});
