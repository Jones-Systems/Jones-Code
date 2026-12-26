import type { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { type ProjectId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { AttentionInboxItem } from "@t3tools/contracts/jones/attentionInbox";
import type { IngressChannel } from "@t3tools/contracts/jones/ingressProvenance";
import { isVoiceIngressChannel } from "@t3tools/contracts/jones/ingressProvenance";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import type { IngressProvenanceService } from "../ingressProvenance/IngressProvenanceService.ts";
import { readStartFailures } from "./startFailures.ts";

const isProviderRequestKind = Schema.is(ProviderRequestKind);
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const excerpt = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

const pendingThreadIdsSql = (filter: (column: string) => string) => `
  WITH candidate_threads AS (
    SELECT request.thread_id
    FROM orchestration_v2_projection_runtime_requests request
    WHERE request.status = 'pending'${filter("request.thread_id")}
    UNION
    SELECT r.thread_id
    FROM orchestration_v2_projection_runs r
    CROSS JOIN orchestration_v2_projection_turn_items secret
      ON secret.thread_id = r.thread_id
      AND secret.run_id = r.run_id
      AND secret.type = 'secret_request'
      AND secret.status = 'waiting'
    WHERE r.status IN ('preparing', 'starting', 'running', 'waiting')${filter("r.thread_id")}
  )
  SELECT t.thread_id
  FROM candidate_threads c
  JOIN orchestration_v2_projection_threads t
    ON t.thread_id = c.thread_id
  WHERE t.deleted_at IS NULL
    AND t.archived_at IS NULL
`;

/**
 * Targeted indexed query for active threads that may currently surface a pending request
 * or secret card in the inbox. Reads existing upstream indexes instead of scanning every
 * active thread shell.
 */
export const PENDING_ATTENTION_THREAD_IDS_SQL = pendingThreadIdsSql(() => "");
/** The same query for the threads named in one JSON array, passed once for each branch. */
export const PENDING_ATTENTION_AMONG_THREADS_SQL = pendingThreadIdsSql(
  (column) => ` AND ${column} IN (SELECT value FROM json_each(?))`,
);

/** The wording and run behind each pending request named in one JSON array. */
export const REQUEST_DETAILS_SQL = `
  SELECT
    request.runtime_request_id AS request_id,
    request.kind,
    item.type AS item_type,
    item.run_id,
    json_extract(item.payload_json, '$.prompt') AS prompt,
    json_extract(item.payload_json, '$.questions[0].question') AS question,
    json_array_length(item.payload_json, '$.questions') AS question_count
  FROM json_each(?) asked
  CROSS JOIN orchestration_v2_projection_runtime_requests request
    ON request.runtime_request_id = asked.value
  LEFT JOIN orchestration_v2_projection_turn_items item
    ON item.turn_item_id = (
      SELECT candidate.turn_item_id
      FROM orchestration_v2_projection_turn_items candidate
      WHERE candidate.node_id = request.node_id
        AND candidate.thread_id = request.thread_id
        AND candidate.type IN ('approval_request', 'user_input_request')
        AND json_extract(candidate.payload_json, '$.requestId') = request.runtime_request_id
      ORDER BY candidate.ordinal ASC
      LIMIT 1
    )
`;

/** A card is not a runtime request: only a secret card still waiting is offered. */
export const SECRET_CARDS_SQL = `
  SELECT card.turn_item_id, json_extract(card.payload_json, '$.label') AS label
  FROM json_each(?) asked
  CROSS JOIN orchestration_v2_projection_turn_items card
    ON card.turn_item_id = asked.value
  WHERE card.type = 'secret_request'
    AND json_extract(card.payload_json, '$.secretStatus') = 'pending'
`;

interface RequestDetailsRow {
  readonly request_id: string;
  readonly kind: string;
  readonly item_type: string | null;
  readonly run_id: string | null;
  readonly prompt: string | null;
  readonly question: string | null;
  readonly question_count: number | null;
}

/** What one thread shows, and the run whose origin decides an approval's `voiceTainted`. */
export interface AttentionThread {
  readonly items: ReadonlyArray<AttentionInboxItem>;
  readonly approvalRunId?: RunId;
}
export type AttentionThreads = ReadonlyMap<ThreadId, AttentionThread>;

export interface AttentionReads {
  readonly sql: SqlClient.SqlClient;
  readonly environmentId: EnvironmentId;
  readonly projections: Pick<ProjectionStoreV2["Service"], "readShellSnapshot">;
  readonly provenance: Pick<IngressProvenanceService["Service"], "channelsForRuns"> | undefined;
  readonly itemIdOf: (id: string) => string;
}

/** `undefined` when the origins cannot be read, which leaves the flag out rather than clearing it. */
export const readRunOrigins = (
  { provenance }: Pick<AttentionReads, "provenance">,
  runIds: ReadonlyArray<RunId>,
): Effect.Effect<ReadonlyMap<RunId, IngressChannel> | undefined> =>
  provenance === undefined
    ? Effect.undefined
    : runIds.length === 0
      ? Effect.succeed(new Map())
      : provenance.channelsForRuns(runIds).pipe(Effect.orElseSucceed(() => undefined));

/** The approval with its origin flag as `origins` has it. */
export const withVoiceOrigin = (
  item: AttentionInboxItem,
  runId: RunId | undefined,
  origins: ReadonlyMap<RunId, IngressChannel> | undefined,
): AttentionInboxItem => {
  if (item.kind !== "tool_approval") return item;
  const { voiceTainted: _previous, ...approval } = item;
  if (origins === undefined) return approval;
  const channel = runId === undefined ? undefined : origins.get(runId);
  return { ...approval, voiceTainted: channel !== undefined && isVoiceIngressChannel(channel) };
};

/**
 * Every thread with an item, or those among `threadIds`; a thread left out shows nothing. The
 * number of statements does not depend on the number of threads.
 */
export const readAttentionThreads = Effect.fn("AttentionInbox.readThreads")(function* (
  reads: AttentionReads,
  threadIds?: ReadonlyArray<ThreadId>,
) {
  const { sql, environmentId, itemIdOf } = reads;
  const scope = threadIds === undefined ? undefined : encodeIds(threadIds);
  const candidates = yield* sql
    .unsafe<{ readonly thread_id: string }>(
      scope === undefined ? PENDING_ATTENTION_THREAD_IDS_SQL : PENDING_ATTENTION_AMONG_THREADS_SQL,
      scope === undefined ? [] : [scope, scope],
    )
    .pipe(NodeSqliteClient.readOnly);
  const failures = yield* readStartFailures(sql, environmentId, itemIdOf, scope);
  const threads = new Map<ThreadId, AttentionThread>(
    failures.map((item) => [item.threadId, { items: [item] }]),
  );
  if (candidates.length === 0) return threads;

  const shells = yield* Effect.flatten(
    reads.projections.readShellSnapshot({
      threadIds: candidates.map((row) => ThreadId.make(row.thread_id)),
    }),
  );
  const asking = shells.threads.flatMap((thread) =>
    thread.archivedAt !== null || thread.deletedAt !== null || thread.pendingRuntimeRequest === null
      ? []
      : [{ thread, request: thread.pendingRuntimeRequest }],
  );
  if (asking.length === 0) return threads;

  const requestIds = encodeIds(asking.map(({ request }) => request.id));
  const details = new Map(
    (yield* sql
      .unsafe<RequestDetailsRow>(REQUEST_DETAILS_SQL, [requestIds])
      .pipe(NodeSqliteClient.readOnly)).map((row) => [row.request_id, row] as const),
  );
  const cardIds = asking.flatMap(({ request }) => (details.has(request.id) ? [] : [request.id]));
  const cards = new Map(
    cardIds.length === 0
      ? []
      : (yield* sql
          .unsafe<{ readonly turn_item_id: string; readonly label: string }>(SECRET_CARDS_SQL, [
            encodeIds(cardIds),
          ])
          .pipe(NodeSqliteClient.readOnly)).map((row) => [row.turn_item_id, row.label] as const),
  );
  const approvalRunIds = [...details.values()].flatMap((row) =>
    row.run_id !== null && isProviderRequestKind(row.kind) ? [RunId.make(row.run_id)] : [],
  );
  const origins = yield* readRunOrigins(reads, approvalRunIds);

  for (const { thread, request } of asking) {
    const row = details.get(request.id);
    const item = pendingItem(reads, thread, request, row, cards.get(request.id));
    if (item === undefined) continue;
    const approvalRunId =
      item.kind === "tool_approval" && row?.run_id != null ? RunId.make(row.run_id) : undefined;
    threads.set(thread.id, {
      items: [
        ...(threads.get(thread.id)?.items ?? []),
        withVoiceOrigin(item, approvalRunId, origins),
      ],
      ...(approvalRunId === undefined ? {} : { approvalRunId }),
    });
  }
  return threads;
});

const pendingItem = (
  { environmentId, itemIdOf }: AttentionReads,
  thread: OrchestrationV2ThreadShell,
  request: { readonly id: RuntimeRequestId; readonly createdAt: DateTime.Utc },
  row: RequestDetailsRow | undefined,
  cardLabel: string | undefined,
): AttentionInboxItem | undefined => {
  const base = {
    environmentId,
    threadId: thread.id,
    threadTitle: thread.title,
    projectId: thread.projectId,
    createdAt: DateTime.formatIso(request.createdAt),
    itemId: itemIdOf(request.id),
  };
  if (row === undefined)
    return cardLabel === undefined
      ? undefined
      : {
          ...base,
          kind: "secret_request",
          turnItemId: TurnItemId.make(request.id),
          label: excerpt(cardLabel, 240),
        };
  if (row.kind === "user_input") {
    const asked = row.item_type === "user_input_request";
    return {
      ...base,
      kind: "user_input",
      requestId: request.id,
      questionCount: asked ? (row.question_count ?? 0) : 0,
      ...(asked && row.question !== null ? { contextExcerpt: excerpt(row.question, 400) } : {}),
    };
  }
  // Dynamic tool calls and auth refreshes are not approvals the owner gives here.
  if (!isProviderRequestKind(row.kind)) return undefined;
  const prompt = row.item_type === "approval_request" ? row.prompt : null;
  return {
    ...base,
    kind: "tool_approval",
    requestId: request.id,
    requestKind: row.kind,
    summary: excerpt(prompt ?? `Approve ${row.kind}`, 400),
  };
};

export interface OpenThread {
  readonly title: string;
  readonly projectId: ProjectId;
}

/** The threads among `threadIds` that are neither archived nor deleted. */
export const readOpenThreads = Effect.fn("AttentionInbox.readOpenThreads")(function* (
  sql: SqlClient.SqlClient,
  threadIds: ReadonlyArray<ThreadId>,
) {
  if (threadIds.length === 0) return new Map<ThreadId, OpenThread>();
  const rows = yield* sql<{
    readonly threadId: ThreadId;
    readonly title: string;
    readonly projectId: ProjectId;
  }>`
    SELECT thread_id AS "threadId", title, project_id AS "projectId"
    FROM orchestration_v2_projection_threads
    WHERE thread_id IN (SELECT value FROM json_each(${encodeIds(threadIds)}))
      AND deleted_at IS NULL AND archived_at IS NULL
  `.pipe(NodeSqliteClient.readOnly);
  return new Map(rows.map((row) => [row.threadId, row] as const));
});
