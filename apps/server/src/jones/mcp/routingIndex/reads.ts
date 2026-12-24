import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { readMobileDispatcherEnvelope } from "@t3tools/contracts/jones/dispatcher";
import { OrchestrationV2ConversationMessageJson } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { isOwnerMessageEvidence } from "../../threadTitle/evidence.ts";

export const readThreadMetadata = Effect.fn("RoutingIndex.readThreadMetadata")(
  (sql: SqlClient.SqlClient, ids: ReadonlyArray<ThreadId>) =>
    sql<{
      threadId: ThreadId;
      branch: string | null;
      projectTitle: string | null;
      workstreamId: string | null;
    }>`
      SELECT t.thread_id AS threadId, json_extract(t.payload_json, '$.branch') AS branch,
        p.title AS projectTitle, a.workstream_id AS workstreamId
      FROM json_each(${encodeJson(ids)}) AS selected
      CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = selected.value
      LEFT JOIN projection_projects p ON p.project_id = t.project_id AND p.deleted_at IS NULL
      LEFT JOIN jones_personal_workstream_assignments a ON a.thread_id = t.thread_id
    `,
);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const pageSize = 16;
type MessageCursor = { id: ThreadId; createdAt: string; messageId: string };
const decodeMessageRows = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        createdAt: Schema.String,
        messageId: Schema.String,
        payload: Schema.String,
      }),
    ),
  ),
);
type MessageBatch = { threadId: ThreadId; batch: string };

// Seek backwards on the existing composite index. Fetch a bounded page for
// each unresolved thread, skipping rolled-back runs in the same snapshot.
export const ownerMessageBatch = (
  sql: SqlClient.SqlClient,
  cursors: ReadonlyArray<MessageCursor>,
) =>
  sql<MessageBatch>`
    SELECT json_extract(cursor.value, '$.id') AS threadId, (
      SELECT json_group_array(json_object(
        'createdAt', page.created_at, 'messageId', page.message_id, 'payload', page.payload_json
      ))
      FROM (
        SELECT m.created_at, m.message_id, m.payload_json
        FROM orchestration_v2_projection_messages m
        WHERE m.thread_id = json_extract(cursor.value, '$.id')
          AND (m.created_at, m.message_id) <
            (json_extract(cursor.value, '$.createdAt'), json_extract(cursor.value, '$.messageId'))
          AND m.role = 'user'
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs r
            WHERE r.run_id = m.run_id AND r.status = 'rolled_back'
          )
        ORDER BY m.created_at DESC, m.message_id DESC
        LIMIT ${pageSize}
      ) AS page
    ) AS batch
    FROM json_each(${encodeJson(cursors)}) AS cursor
  `;

export const readOwnerExcerpts = Effect.fn("RoutingIndex.readOwnerExcerpts")(function* (
  sql: SqlClient.SqlClient,
  ids: ReadonlyArray<ThreadId>,
) {
  const excerpts = new Map<ThreadId, string>();
  for (let start = 0; start < ids.length; start += 64) {
    let pending = ids
      .slice(start, start + 64)
      .map((id) => ({ id, createdAt: "\uffff", messageId: "" }));
    while (pending.length > 0) {
      const next: MessageCursor[] = [];
      for (const { threadId, batch } of yield* ownerMessageBatch(sql, pending)) {
        const rows = decodeMessageRows(batch);
        let found = false;
        for (const row of rows) {
          const message = decodeMessage(row.payload);
          if (message._tag === "None") continue;
          let text = message.value.text;
          for (
            let envelope = readMobileDispatcherEnvelope(text);
            envelope;
            envelope = readMobileDispatcherEnvelope(text)
          ) {
            text = envelope.body;
          }
          if (!isOwnerMessageEvidence({ ...message.value, text })) continue;
          const normalized = text.replace(/\s+/gu, " ").trim();
          if (!normalized) continue;
          if (normalized.length >= 20) {
            let excerpt = normalized.slice(0, 120);
            // Avoid returning half of a surrogate pair at the output limit.
            if (/[\uD800-\uDBFF]$/u.test(excerpt)) excerpt = excerpt.slice(0, -1);
            excerpts.set(threadId, excerpt);
            found = true;
            break;
          }
          if (!excerpts.has(threadId)) excerpts.set(threadId, normalized);
        }
        const last = rows.at(-1);
        if (!found && rows.length === pageSize && last) {
          next.push({ id: threadId, createdAt: last.createdAt, messageId: last.messageId });
        }
      }
      pending = next;
    }
  }
  return excerpts;
});
