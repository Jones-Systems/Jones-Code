import type { MessageId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { JonesTablePresence } from "../persistence/JonesTablePresence.ts";

/**
 * Which of these queued messages still carry a result their thread is owed. A failed read fails
 * the caller; it must never be taken to mean that nothing is owed.
 */
export const readOwedResultMessages = Effect.fn("OwedResultDelivery.read")(function* (
  sql: SqlClient.SqlClient,
  tables: JonesTablePresence,
  messageIds: ReadonlyArray<MessageId>,
) {
  if (messageIds.length === 0) return new Set<string>();
  // A wake counts even after a newer one replaced it, because cancelling it disposes the results it
  // names. A task without a delivery state, or without a row, has nothing proving it was read.
  const delegated = yield* sql<{ readonly message_id: string }>`
    SELECT DISTINCT message.message_id
    FROM orchestration_v2_projection_messages AS message
    JOIN orchestration_v2_projection_runs AS parent
      ON parent.run_id = json_extract(message.payload_json, '$.delegatedCompletion.parentRunId')
      AND parent.thread_id = message.thread_id
    JOIN json_each(message.payload_json, '$.delegatedCompletion.taskIds') AS carried
    LEFT JOIN orchestration_v2_projection_subagents AS task
      ON task.subagent_id = carried.value AND task.thread_id = message.thread_id
    WHERE message.message_id IN ${sql.in(messageIds)}
      AND json_extract(parent.payload_json, '$.delegatedCompletion.disposition') = 'open'
      AND (
        task.completion_delivery_state IS NULL
        OR task.completion_delivery_state NOT IN ('acknowledged', 'delivered', 'disposed')
      )`;
  // A peer result is marked delivered as soon as its wake is queued, so nothing sends it again.
  const peer = (yield* tables("jones_thread_result_dependencies"))
    ? yield* sql<{ readonly message_id: string }>`
        SELECT message.message_id
        FROM orchestration_v2_projection_messages AS message
        JOIN jones_thread_result_dependencies AS dependency
          ON dependency.waiter_thread_id = message.thread_id
          AND dependency.state = 'delivered'
          AND dependency.wake_message_id = message.message_id
        WHERE message.message_id IN ${sql.in(messageIds)}`
    : [];
  return new Set([...delegated, ...peer].map((row) => row.message_id));
});
