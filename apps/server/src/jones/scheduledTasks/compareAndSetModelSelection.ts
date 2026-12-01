import { ModelSelection, type ScheduledTask } from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const ModelSelectionJson = Schema.fromJsonString(ModelSelection);
const decodeSelection = Schema.decodeUnknownEffect(ModelSelectionJson);
const encodeSelection = Schema.encodeEffect(ModelSelectionJson);

export function sameSavedModelSelection(left: ModelSelection, right: ModelSelection): boolean {
  return (
    (left.options === undefined) === (right.options === undefined) &&
    modelSelectionsEqual(left, right)
  );
}

export const compareAndSetModelSelection = Effect.fn(
  "ScheduledTaskService.compareAndSetModelSelection",
)(function* (
  sql: SqlClient.SqlClient,
  expected: ScheduledTask,
  modelSelection: ModelSelection,
  updatedAt: ScheduledTask["updatedAt"],
) {
  const [row] = yield* sql<{ model_selection_json: string }>`
    SELECT model_selection_json FROM scheduled_tasks WHERE task_id = ${expected.id}
  `.pipe(NodeSqliteClient.readOnly);
  if (row === undefined) return [];
  // Two saved edits can share a timestamp. Decode legacy rows for comparison and
  // use the original JSON in the write guard so an interleaving edit is rejected.
  const saved = yield* decodeSelection(row.model_selection_json);
  if (!sameSavedModelSelection(saved, expected.modelSelection)) return [];
  return yield* sql<{ task_id: string }>`
    UPDATE scheduled_tasks
    SET model_selection_json = ${yield* encodeSelection(modelSelection)}, updated_at = ${updatedAt}
    WHERE task_id = ${expected.id}
      AND created_at = ${expected.createdAt}
      AND updated_at = ${expected.updatedAt}
      AND model_selection_json = ${row.model_selection_json}
      AND project_id = ${expected.projectId}
      AND thread_id IS NULL
      AND COALESCE(thread_mode, 'new_thread') = 'new_thread'
    RETURNING task_id
  `;
});
