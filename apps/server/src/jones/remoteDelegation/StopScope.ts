import type {
  CommandId,
  NodeId,
  OrchestrationV2ThreadProjection,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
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

/** Identify runs affected by a scoped receipt without treating it as whole-thread control. */
export function readScopedStoppedRunIds(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  afterReceiptRowId: number,
) {
  return sql<{ readonly run_id: RunId }>`
    SELECT DISTINCT CASE WHEN event.event_type = 'run.updated'
      THEN json_extract(event.payload_json, '$.id')
      ELSE json_extract(event.payload_json, '$.runId') END AS run_id
    FROM orchestration_command_receipts AS receipt
    JOIN orchestration_events AS event ON event.command_id = receipt.command_id
      AND event.stream_id = receipt.aggregate_id AND event.aggregate_kind = 'thread'
      AND event.application_event_version = 2 AND event.sequence <= receipt.result_sequence
    WHERE receipt.aggregate_kind = 'thread' AND receipt.aggregate_id = ${threadId}
      AND receipt.command_type = ${TASK_OWNED_STOP_RECEIPT}
      AND receipt.rowid > ${afterReceiptRowId} AND receipt.status = 'accepted' AND receipt.error IS NULL
      AND (
        (event.event_type = 'turn-item.updated'
          AND json_extract(event.payload_json, '$.type') = 'run_interrupt_request')
        OR (event.event_type = 'run.updated'
          AND json_extract(event.payload_json, '$.status') IN ('interrupted', 'cancelled'))
      )`;
}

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

/** Nested fan-out inherits the first receiver receipt's bound on task birth. */
export function readTasksPresentAtStop(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  root: TaskStopReceipt,
) {
  return sql<{ readonly task_id: NodeId }>`
    SELECT DISTINCT json_extract(birth.payload_json, '$.id') AS task_id
    FROM orchestration_command_receipts AS stop
    JOIN orchestration_events AS birth ON birth.stream_id = ${threadId}
      AND birth.aggregate_kind = 'thread' AND birth.application_event_version = 2
      AND birth.event_type = 'subagent.updated' AND birth.sequence <= stop.result_sequence
    WHERE stop.command_id = ${root.commandId} AND stop.aggregate_kind = 'thread'
      AND stop.aggregate_id = ${root.threadId} AND stop.command_type = ${TASK_OWNED_STOP_RECEIPT}
      AND stop.status = 'accepted' AND stop.error IS NULL
      AND json_extract(birth.payload_json, '$.origin') = 'app_owned'`;
}
