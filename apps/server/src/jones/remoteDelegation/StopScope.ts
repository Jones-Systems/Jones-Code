import {
  CommandId,
  type NodeId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import * as Schema from "effect/Schema";

export class TaskStopProofError extends Schema.TaggedError<TaskStopProofError>()(
  "TaskStopProofError",
  {},
) {}

export interface TaskStopReceipt {
  readonly threadId: ThreadId;
  readonly commandId: CommandId;
}

export type TaskStopScope =
  | {
      readonly kind: "linked";
      readonly originalRunId: RunId;
      readonly verify: (
        projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
      ) => Effect.Effect<boolean, TaskStopProofError>;
    }
  | {
      readonly kind: "local";
      readonly taskId: NodeId;
      readonly parentThreadId: ThreadId;
      readonly rootStop: TaskStopReceipt;
    };

export const TASK_OWNED_STOP_RECEIPT = "thread.task-owned.stop";

export const ScopedTaskStop = Context.Reference<TaskStopScope | undefined>(
  "jones/remoteDelegation/ScopedTaskStop",
  { defaultValue: () => undefined },
);

export const isTaskStopEffect = (type: string) =>
  type === "provider-turn.interrupt-owned" || type === "delegated-tasks.stop-owned";

export interface TaskStopCommit {
  readonly runIds: ReadonlyArray<RunId>;
  readonly rootCommandId: CommandId;
  readonly unconfirmed: boolean;
}

export const makeTaskStopStore = (sql: SqlClient.SqlClient) => {
  const available = makeJonesTablePresence(sql)("jones_task_owned_stops");
  const scope = (threadId: ThreadId) => sql`
    FROM jones_task_owned_stops AS stop
    JOIN orchestration_command_receipts AS receipt ON receipt.command_id = stop.command_id
      AND receipt.aggregate_kind = 'thread' AND receipt.aggregate_id = stop.thread_id
      AND receipt.command_type = ${TASK_OWNED_STOP_RECEIPT}
      AND receipt.status = 'accepted' AND receipt.error IS NULL
    JOIN json_each(stop.run_ids_json) AS run
    WHERE stop.thread_id = ${threadId}`;
  return {
    record: (
      input: TaskStopCommit & { commandId: CommandId; threadId: ThreadId; effectCount: number },
    ) =>
      sql`INSERT INTO jones_task_owned_stops
        (command_id, thread_id, root_command_id, run_ids_json, unsettled_effects)
        VALUES (${input.commandId}, ${input.threadId}, ${input.rootCommandId},
          ${JSON.stringify(input.runIds)}, ${input.effectCount + Number(input.unconfirmed)})`,
    hasRun: Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId | null) {
      if (runId === null || !(yield* available)) return false;
      const rows = yield* sql`SELECT 1 ${scope(threadId)} AND run.value = ${runId} LIMIT 1`;
      return rows.length > 0;
    }),
    readRunsAfter: Effect.fnUntraced(function* (threadId: ThreadId, afterReceiptRowId: number) {
      if (!(yield* available)) return [];
      return yield* sql<{ readonly run_id: RunId }>`SELECT DISTINCT run.value AS run_id
        ${scope(threadId)} AND receipt.rowid > ${afterReceiptRowId}`;
    }),
    // This runs inside the outbox settlement transaction after its conditional lease update.
    confirmEffect: (commandId: CommandId) =>
      sql`UPDATE jones_task_owned_stops SET unsettled_effects = unsettled_effects - 1
        WHERE command_id = ${commandId} AND unsettled_effects > 0`,
    confirmed: Effect.fnUntraced(function* (threadId: ThreadId, commandId: CommandId) {
      if (!(yield* available)) return false;
      const rows = yield* sql`SELECT 1 FROM jones_task_owned_stops AS root
        WHERE root.command_id = ${commandId} AND root.thread_id = ${threadId}
          AND root.root_command_id = root.command_id
          AND NOT EXISTS (
            SELECT 1 FROM jones_task_owned_stops AS owned
            WHERE owned.root_command_id = root.command_id AND owned.unsettled_effects > 0
          )`;
      return rows.length === 1;
    }),
  };
};

/** An automatic failover owns its exact accepter and the user message that started the next run. */
export const readStopFailoverContinuations = Effect.fn(
  "RemoteDelegation.readStopFailoverContinuations",
)(function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
  if (!(yield* makeJonesTablePresence(sql)("jones_codex_failover_steps"))) return [];
  return yield* sql<{ readonly originRunId: RunId; readonly runId: RunId }>`
      SELECT step.origin_run_id AS originRunId, run.run_id AS runId
      FROM jones_codex_failover_steps AS step
      JOIN orchestration_command_receipts AS accepted ON accepted.command_id = step.continue_command_id
        AND accepted.aggregate_kind = 'thread' AND accepted.aggregate_id = step.thread_id
        AND accepted.command_type = 'message.dispatch' AND accepted.status = 'accepted' AND accepted.error IS NULL
      JOIN orchestration_v2_projection_messages AS message ON message.thread_id = step.thread_id
        AND message.message_id = step.continue_message_id AND message.role = 'user'
      JOIN orchestration_v2_projection_runs AS run ON run.thread_id = message.thread_id AND run.run_id = message.run_id
        AND json_extract(run.payload_json, '$.userMessageId') = message.message_id
      JOIN orchestration_events AS birth ON birth.command_id = accepted.command_id AND birth.stream_id = step.thread_id
        AND birth.aggregate_kind = 'thread' AND birth.application_event_version = 2 AND birth.event_type = 'run.created'
        AND birth.sequence <= accepted.result_sequence AND json_extract(birth.payload_json, '$.id') = run.run_id
      WHERE step.thread_id = ${threadId} AND step.status = 'continued'
    `;
});

// The first local run predates the explicit task tag used by subsequent sends.
export function localTaskForRun(sql: SqlClient.SqlClient, run: Statement.Fragment) {
  return sql`COALESCE(json_extract(${run}.payload_json, '$.delegatedTaskId'), (
    SELECT json_extract(child.payload_json, '$.forkedFrom.nodeId')
    FROM orchestration_v2_projection_threads AS child
    JOIN orchestration_events AS birth ON birth.stream_id = child.thread_id
      AND birth.aggregate_kind = 'thread' AND birth.application_event_version = 2 AND birth.event_type = 'run.created'
      AND json_extract(birth.payload_json, '$.id') = ${run}.run_id
      AND json_extract(birth.payload_json, '$.ordinal') = 1
    JOIN orchestration_command_receipts AS accepted ON accepted.command_id = birth.command_id
      AND accepted.aggregate_kind = 'thread' AND accepted.command_type = 'delegated_task.request'
      AND accepted.aggregate_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
      AND accepted.status = 'accepted' AND accepted.error IS NULL AND accepted.result_sequence >= birth.sequence
    WHERE child.thread_id = ${run}.thread_id
      AND json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
      AND json_extract(child.payload_json, '$.forkedFrom.type') = 'node'
      AND json_extract(${run}.payload_json, '$.ordinal') = 1
  ))`;
}

export function readLocalTaskStopRuns(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  taskId: NodeId,
) {
  return sql<{ readonly run_id: RunId }>`
    SELECT run.run_id FROM orchestration_v2_projection_runs AS run
    WHERE run.thread_id = ${threadId} AND ${localTaskForRun(sql, sql`run`)} = ${taskId}`;
}

function taskBirthCommandId(taskId: NodeId) {
  const prefix = "node:delegated-task:";
  if (!taskId.startsWith(prefix)) return null;
  try {
    const commandId = CommandId.make(decodeURIComponent(taskId.slice(prefix.length)));
    return derive.delegatedTaskNode({ commandId }) === taskId ? commandId : null;
  } catch {
    return null;
  }
}

/** A retained update proves presence. Exact birth receipts also prove presence after pruning. */
export function readTaskStopBirthOrder(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  root: TaskStopReceipt,
  tasks: ReadonlyArray<Pick<OrchestrationV2Subagent, "id" | "childThreadId">>,
) {
  const taskBindings = tasks.map((task) => ({
    taskId: task.id,
    commandId: taskBirthCommandId(task.id),
    childThreadId: task.childThreadId,
  }));
  return sql<{ readonly task_id: NodeId; readonly birth_order: "before" | "after" | "unknown" }>`
    WITH cutoff AS (
      SELECT result_sequence FROM orchestration_command_receipts
      WHERE command_id = ${root.commandId} AND aggregate_kind = 'thread'
        AND aggregate_id = ${root.threadId} AND command_type = ${TASK_OWNED_STOP_RECEIPT}
        AND status = 'accepted' AND error IS NULL
    ), seen_before AS (
      SELECT DISTINCT json_extract(birth.payload_json, '$.id') AS task_id
      FROM cutoff
      JOIN orchestration_events AS birth ON birth.stream_id = ${threadId}
        AND birth.aggregate_kind = 'thread' AND birth.application_event_version = 2
        AND birth.event_type = 'subagent.updated' AND birth.sequence <= cutoff.result_sequence
        AND json_extract(birth.payload_json, '$.origin') = 'app_owned'
    )
    SELECT json_extract(task.value, '$.taskId') AS task_id,
      CASE
        WHEN seen_before.task_id IS NOT NULL THEN 'before'
        WHEN admitted.result_sequence <= cutoff.result_sequence THEN 'before'
        WHEN admitted.result_sequence > cutoff.result_sequence THEN 'after'
        ELSE 'unknown'
      END AS birth_order
    FROM json_each(${JSON.stringify(taskBindings)}) AS task
    LEFT JOIN cutoff ON 1 = 1
    LEFT JOIN seen_before ON seen_before.task_id = json_extract(task.value, '$.taskId')
    LEFT JOIN orchestration_command_receipts AS admitted
      ON admitted.command_id = json_extract(task.value, '$.commandId')
      AND admitted.aggregate_kind = 'thread' AND admitted.status = 'accepted' AND admitted.error IS NULL
      AND (
        (admitted.aggregate_id = ${threadId}
          AND admitted.command_type IN ('delegated_task.request', 'delegated_task.remote.request'))
        OR (admitted.aggregate_id = json_extract(task.value, '$.childThreadId')
          AND admitted.command_type = 'message.dispatch')
      )`;
}
