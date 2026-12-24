import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * Settling cancels queued automatic work but refuses while an owner message is queued, however
 * old it is. Offering such a thread to automatic settlement only repeats that refusal, so the
 * candidate reads leave it out. Both forms mirror the split in the settle command.
 */
export function hasQueuedOwnerMessage(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "status" | "userMessageId">>,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): boolean {
  const queued = new Set(
    runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
  );
  return messages.some(
    (message) =>
      queued.has(message.id) &&
      !(
        message.role === "user" &&
        (message.createdBy !== "user" ||
          message.scheduledTaskId !== undefined ||
          message.notification !== undefined ||
          message.delegatedCompletion !== undefined)
      ),
  );
}

/** `hasQueuedOwnerMessage` for the thread row aliased `t`. */
export const queuedOwnerMessageSql = (sql: SqlClient.SqlClient) => sql`EXISTS (
  SELECT 1 FROM orchestration_v2_projection_runs queued
  JOIN orchestration_v2_projection_messages message
    ON message.message_id = json_extract(queued.payload_json, '$.userMessageId')
    AND message.thread_id = queued.thread_id
  WHERE queued.thread_id = t.thread_id AND queued.status = 'queued'
    AND NOT (
      message.role = 'user'
      AND (
        json_extract(message.payload_json, '$.createdBy') IS NOT 'user'
        OR json_type(message.payload_json, '$.scheduledTaskId') IS NOT NULL
        OR json_type(message.payload_json, '$.notification') IS NOT NULL
        OR json_type(message.payload_json, '$.delegatedCompletion') IS NOT NULL
      )
    )
)`;
