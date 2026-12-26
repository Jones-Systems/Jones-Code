import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  mobileDispatcherRequestPrefix,
  readMobileDispatcherEnvelope,
} from "@t3tools/contracts/jones/dispatcher";
import { OrchestrationV2ConversationMessageJson } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { isOwnerMessageEvidence } from "../../threadTitle/evidence.ts";
import { agentMessageBody } from "../agentMessageHeader.ts";

export interface RoutingIndexThreadRow {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly updatedAt: string;
  readonly branch: string | null;
  readonly projectTitle: string | null;
  readonly workstreamId: string | null;
  readonly settled: boolean;
}

export interface RoutingIndexThreadsQueryInput {
  readonly projectId?: ProjectId | undefined;
  readonly includeSettled: boolean;
  readonly excludeThreadIds: ReadonlyArray<ThreadId>;
}

/**
 * Single-query active listed-thread read for `t3_routing_index`: filters archived/deleted,
 * subagents/side-chats/workflow-steps/delegated threads, caller/Dispatcher threads, and
 * optionally settled threads, joins project and workstream metadata once, and returns rows in
 * recency order (`updated_at DESC, thread_id ASC`).
 */
export const routingIndexThreadsQuery = (
  sql: SqlClient.SqlClient,
  input: RoutingIndexThreadsQueryInput,
) => {
  const excludeThreadIds = input.excludeThreadIds.filter(
    (id: ThreadId | null | undefined): id is ThreadId => id !== undefined && id !== null,
  );
  return sql<{
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly title: string;
    readonly updatedAt: string;
    readonly branch: string | null;
    readonly projectTitle: string | null;
    readonly workstreamId: string | null;
    readonly settled: number;
  }>`
  SELECT
    t.thread_id AS threadId,
    t.project_id AS projectId,
    t.title AS title,
    t.updated_at AS updatedAt,
    CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.branch') END AS branch,
    p.title AS projectTitle,
    a.workstream_id AS workstreamId,
    (CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.settledOverride') END IS 'settled') AS settled
  FROM orchestration_v2_projection_threads t
  LEFT JOIN projection_projects p
    ON p.project_id = t.project_id AND p.deleted_at IS NULL
  LEFT JOIN jones_personal_workstream_assignments a
    ON a.thread_id = t.thread_id
  WHERE t.deleted_at IS NULL
    AND t.archived_at IS NULL
    ${input.projectId === undefined ? sql`` : sql`AND t.project_id = ${input.projectId}`}
    AND substr(t.thread_id, 1, 11) <> 'dispatcher:'
    ${excludeThreadIds.length === 0 ? sql`` : sql`AND t.thread_id NOT IN ${sql.in(excludeThreadIds)}`}
    AND CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.lineage.relationshipToParent') END IS NOT 'subagent'
    AND CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.lineage.sideChat') END IS NOT 1
    AND CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.lineage.workflowStep') END IS NOT 1
    AND (
      CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.delegatedFrom.environmentId') END IS NULL
      OR CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.delegatedFrom.threadId') END IS NULL
    )
    ${
      input.includeSettled
        ? sql``
        : sql`AND CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.settledOverride') END IS NOT 'settled'`
    }
  ORDER BY t.updated_at DESC, t.thread_id ASC
`;
};

export const readRoutingIndexThreads = Effect.fn("RoutingIndex.readRoutingIndexThreads")(
  (sql: SqlClient.SqlClient, input: RoutingIndexThreadsQueryInput) =>
    routingIndexThreadsQuery(sql, input).pipe(
      Effect.map((rows) =>
        rows.map((row): RoutingIndexThreadRow => ({
          threadId: row.threadId,
          projectId: row.projectId,
          title: row.title,
          updatedAt: DateTime.formatIso(DateTime.makeUnsafe(row.updatedAt)),
          branch: row.branch,
          projectTitle: row.projectTitle,
          workstreamId: row.workstreamId,
          settled: row.settled === 1,
        })),
      ),
    ),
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

const withoutEnvelopes = (value: string) => {
  let text = value;
  for (
    let envelope = readMobileDispatcherEnvelope(text);
    envelope;
    envelope = readMobileDispatcherEnvelope(text)
  ) {
    text = envelope.body;
  }
  return text;
};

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
          const text = withoutEnvelopes(message.value.text);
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

/** The bounds of one lookup: threads read for text, then what is read and kept of each. */
export const LOOKUP_THREADS = 500;
const LOOKUP_NEWEST_ROWS = 8;
const LOOKUP_OLDEST_ROWS = 2;
const LOOKUP_ROW_CHARS = 2048;
const LOOKUP_RECENT_REQUESTS = 3;
const LOOKUP_REQUEST_CHARS = 400;

const decodeLookupRows = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.NullOr(Schema.String))),
);

/**
 * Seeks user-role messages on their partial index, so a long thread costs no more than a short one.
 * Unlike title evidence, requests an agent passed on count: a thread the Dispatcher feeds has no other.
 */
export const lookupTextBatch = (sql: SqlClient.SqlClient, ids: ReadonlyArray<ThreadId>) => {
  const page = (order: "ASC" | "DESC", rows: number) => sql`(
    SELECT json_group_array(CASE
      WHEN NOT json_valid(page.payload_json) THEN NULL
      WHEN (
        (json_extract(page.payload_json, '$.createdBy') = 'user'
          AND json_extract(page.payload_json, '$.creationSource') <> 'provider')
        OR (json_extract(page.payload_json, '$.createdBy') = 'agent'
          AND json_extract(page.payload_json, '$.creationSource') = 'mcp')
      )
        AND json_extract(page.payload_json, '$.scheduledTaskId') IS NULL
        AND json_extract(page.payload_json, '$.notification') IS NULL
        AND json_extract(page.payload_json, '$.delegatedCompletion') IS NULL
        AND json_extract(page.payload_json, '$.workflowScript') IS NOT 1
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs r
          WHERE r.run_id = page.run_id AND r.status = 'rolled_back'
        )
      THEN substr(json_extract(page.payload_json, '$.text'), 1, ${sql.literal(String(LOOKUP_ROW_CHARS))})
      END)
    FROM (
      SELECT m.run_id, m.payload_json
      FROM orchestration_v2_projection_messages m
        INDEXED BY orchestration_v2_projection_messages_latest_user_idx
      WHERE m.thread_id = selected.value AND m.role = 'user'
      ORDER BY m.updated_at ${sql.literal(order)}, m.message_id ${sql.literal(order)}
      LIMIT ${sql.literal(String(rows))}
    ) AS page
  )`;
  return sql<{ threadId: ThreadId; newest: string; oldest: string }>`
    SELECT selected.value AS threadId,
      ${page("DESC", LOOKUP_NEWEST_ROWS)} AS newest,
      ${page("ASC", LOOKUP_OLDEST_ROWS)} AS oldest
    FROM json_each(${encodeJson(ids)}) AS selected
  `;
};

const requests = (rows: string, limit: number) =>
  decodeLookupRows(rows)
    .flatMap((row) => {
      const text = withoutEnvelopes(agentMessageBody(row ?? "")).trim();
      // Routing instructions longer than the row bound hide the request that follows them.
      return text === "" || text.startsWith(mobileDispatcherRequestPrefix) || /^\/\w+$/.test(text)
        ? []
        : [text.slice(0, LOOKUP_REQUEST_CHARS)];
    })
    .slice(0, limit);

/** What was asked of each thread, by the owner or for them: its opening and newest requests. */
export const readLookupText = Effect.fn("RoutingIndex.readLookupText")(function* (
  sql: SqlClient.SqlClient,
  ids: ReadonlyArray<ThreadId>,
) {
  const found = new Map<ThreadId, string>();
  for (let start = 0; start < ids.length; start += 64) {
    for (const row of yield* lookupTextBatch(sql, ids.slice(start, start + 64))) {
      const text = [
        ...requests(row.oldest, 1),
        ...requests(row.newest, LOOKUP_RECENT_REQUESTS),
      ].join(" ");
      if (text) found.set(row.threadId, text);
    }
  }
  return found;
});
