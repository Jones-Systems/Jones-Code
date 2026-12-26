// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 inventory digests.
import * as NodeCrypto from "node:crypto";
import { MessageId, ProjectId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  HISTORY_MIRROR_LIMITS,
  type HistoryMirrorCursor,
  type HistoryMirrorInventoryEntry,
  HistoryMirrorItem,
  type HistoryMirrorProject,
  type HistoryMirrorRun,
  HistoryMirrorThread,
  HistoryMirrorThreadDelta,
} from "@t3tools/contracts/jones/historyMirror";
import {
  ThreadTimelineAttachment,
  type ThreadTimelineAttachment as Attachment,
} from "@t3tools/contracts/jones/threadTimelineMetadata";
import { findSqliteReaderAdmissionFailure } from "@t3tools/shared/jones/sqliteReaders/admissionFailure";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { withoutWebhookUrlToken } from "../../scheduledTasks/webhookUrlToken.ts";
import { truncateUtf8 } from "./replica.ts";
import { positionRanges, windowDigest } from "./windowDigest.ts";

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeThread = Schema.encodeSync(Schema.fromJsonString(HistoryMirrorThread));
const encodeDelta = Schema.encodeSync(Schema.fromJsonString(HistoryMirrorThreadDelta));
const encodeItem = Schema.encodeSync(Schema.fromJsonString(HistoryMirrorItem));
const decodePayload = Schema.decodeOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/** Response budget for one sync page; a page stops adding threads past it. */
const SYNC_PAGE_BUDGET_BYTES = 8 * 1024 * 1024;
/**
 * Time budget for one sync page; a page stops adding threads past it. The mirror gives a peer call
 * 60 s, so a page of slow threads answers with what it has and the cursor carries on.
 */
const SYNC_PAGE_BUDGET_MS = 15_000;
/** Messages read per keyset step of one thread's newest-first scan. */
const MESSAGE_SCAN_PAGE_SIZE = 200;
/**
 * One thread's export holds a reader snapshot; past this it stops scanning older messages and
 * marks the thread truncated, so a huge thread cannot pin a reader or the WAL for long.
 */
const THREAD_EXPORT_BUDGET_MS = 5_000;
const MAX_EXPORT_MESSAGES_PER_THREAD = 2_000;
const THREAD_SERIALIZED_BUDGET_BYTES = 2 * 1024 * 1024;
const DELTA_OVERLAP_MS = 2_000;
const ACTORS = new Set(["user", "agent", "system"]);
const SOURCES = new Set(["web", "mobile", "mcp", "provider", "server"]);
const isAttachment = Schema.is(ThreadTimelineAttachment);
// Budgets measure elapsed work, so wall-clock adjustments must not extend or cut them.
const monotonicMs = Effect.clockWith((clock) =>
  Effect.sync(() => Number(clock.monotonicTimeNanosUnsafe()) / 1e6),
);

interface ThreadRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly title: string;
  readonly created_by: string | null;
  readonly creation_source: string | null;
  readonly provider_instance_id: string | null;
  readonly model: string | null;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly parent_thread_id: string | null;
  readonly relationship_to_parent: string | null;
  readonly archived_at: string | null;
  readonly settled_at: string | null;
  readonly snoozed_until: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface MessageRow {
  readonly message_id: string;
  readonly run_id: string | null;
  readonly role: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly payload_json: string;
}

interface RunRow {
  readonly run_id: string;
  readonly ordinal: number;
  readonly status: string;
  readonly requested_at: string;
  readonly completed_at: string | null;
  readonly provider_instance_id: string | null;
  readonly model: string | null;
  readonly started_at: string | null;
}

/** Metadata only: id, type, name, MIME type and size. Paths and sources never leave. */
const attachmentStubs = (raw: unknown): Array<Attachment> => {
  if (!Array.isArray(raw)) return [];
  const stubs: Array<Attachment> = [];
  for (const entry of raw) {
    if (stubs.length >= HISTORY_MIRROR_LIMITS.attachmentsPerItem) break;
    if (entry === null || typeof entry !== "object") continue;
    const value = entry as Record<string, unknown>;
    const stub = {
      id: value.id,
      type: value.type,
      name: value.name,
      mimeType: value.mimeType,
      sizeBytes: value.sizeBytes,
    };
    if (isAttachment(stub)) stubs.push(stub);
  }
  return stubs;
};

/** The redacted, bounded message an exported item carries; its turn item id is resolved later. */
const exportMessage = (row: MessageRow, position: number): HistoryMirrorItem | null => {
  const decoded = decodePayload(row.payload_json);
  if (decoded._tag === "None") return null;
  const payload = decoded.value;
  if (row.role !== "user" && row.role !== "assistant") return null;
  const rawText = typeof payload.text === "string" ? payload.text : "";
  const bounded = truncateUtf8(
    withoutWebhookUrlToken(rawText),
    HISTORY_MIRROR_LIMITS.itemTextBytes,
  );
  return {
    position,
    itemId: TurnItemId.make(row.message_id),
    messageId: MessageId.make(row.message_id),
    runId: row.run_id === null ? null : RunId.make(row.run_id),
    role: row.role,
    createdBy:
      typeof payload.createdBy === "string" && ACTORS.has(payload.createdBy)
        ? payload.createdBy
        : null,
    creationSource:
      typeof payload.creationSource === "string" && SOURCES.has(payload.creationSource)
        ? payload.creationSource
        : null,
    text: bounded.text,
    textTruncated: bounded.truncated,
    attachments: attachmentStubs(payload.attachments),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

// A tab, newline or unpaired surrogate makes `id\ttime\n` ambiguous: `a\tb` + `c` and `a` + `b\tc`
// wrote the same line, and UTF-8 encodes every unpaired surrogate as U+FFFD.
const AMBIGUOUS = /[\t\n]|\p{Cs}/u;

/**
 * One line per entry. An entry without those characters keeps the original `id\ttime\n` line, so
 * digests still match older peers; any other entry is a tab-led line of JSON strings, which a
 * plain line (a non-empty id first) never starts with. Distinct entry lists never share an input.
 */
const inventoryLine = ({ threadId, updatedAt }: HistoryMirrorInventoryEntry) =>
  threadId.length > 0 && !AMBIGUOUS.test(threadId) && !AMBIGUOUS.test(updatedAt)
    ? `${threadId}\t${updatedAt}\n`
    : `\t${JSON.stringify(threadId)}\t${JSON.stringify(updatedAt)}\n`;

export const inventoryDigest = (entries: ReadonlyArray<HistoryMirrorInventoryEntry>) =>
  NodeCrypto.createHash("sha256").update(entries.map(inventoryLine).join("")).digest("hex");

/**
 * What a mirror that synced at `since` needs of `thread`. The digest still covers every exported
 * item, so a change no timestamp shows sends the mirror back for the whole thread.
 */
const threadDelta = (thread: HistoryMirrorThread, since: string): HistoryMirrorThreadDelta => ({
  ...thread,
  items: thread.items.filter((item) => item.updatedAt >= since),
  window: { positions: positionRanges(thread.items), digest: windowDigest(thread.items) },
});

/**
 * Reads this environment's thread history for a mirror. Read-only over the upstream projections:
 * side chats, deleted threads and excluded projects never leave, nor do activity items, tool
 * output, worktree paths, goals or provider state; message text drops webhook URL tokens and
 * attachments shrink to metadata stubs before anything is serialized.
 */
export function makeSourceExport(sql: SqlClient.SqlClient) {
  // Callers short-circuit "*" (everything excluded) before any SQL runs.
  const notExcluded = (excludedIds: ReadonlyArray<string>) =>
    excludedIds.length === 0
      ? sql``
      : sql`AND t.project_id NOT IN (SELECT value FROM json_each(${encodeIds(excludedIds)}))`;
  // Indexed columns first; the side-chat JSON probe runs last, on rows that survived the rest.
  const sideChatLast = sql`AND json_extract(t.payload_json, '$.lineage.sideChat') IS NOT 1`;
  const threadColumns = sql`t.thread_id, t.project_id, t.title,
    json_extract(t.payload_json, '$.createdBy') AS created_by,
    json_extract(t.payload_json, '$.creationSource') AS creation_source,
    COALESCE(json_extract(t.payload_json, '$.providerInstanceId'), t.default_provider)
      AS provider_instance_id,
    json_extract(t.payload_json, '$.modelSelection.model') AS model,
    t.runtime_mode, t.interaction_mode,
    json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_thread_id,
    json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship_to_parent,
    t.archived_at,
    json_extract(t.payload_json, '$.settledAt') AS settled_at,
    json_extract(t.payload_json, '$.snoozedUntil') AS snoozed_until,
    t.created_at, t.updated_at`;

  /**
   * The turn item of each exported message, in one read per thread. Only message items carry
   * `$.messageId`; migration 94 indexes exactly this expression, type list and json_valid term,
   * so the read seeks each id instead of parsing every item of the thread once per message.
   * When several items name one message, the lowest ordinal wins.
   */
  const turnItemIds = Effect.fn("HistoryMirrorSourceExport.turnItemIds")(function* (
    threadId: string,
    messageIds: ReadonlyArray<string>,
  ) {
    const found = new Map<string, { readonly ordinal: number; readonly turnItemId: string }>();
    if (messageIds.length === 0) return found;
    // No ORDER BY: sorting by ordinal would steer SQLite to walk every item of the thread in
    // ordinal order instead of seeking the message index.
    const rows = yield* sql<{ message_id: string; turn_item_id: string; ordinal: number }>`
      SELECT json_extract(payload_json, '$.messageId') AS message_id, turn_item_id, ordinal
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} AND type IN ('user_message', 'assistant_message')
        AND json_valid(payload_json)
        AND json_extract(payload_json, '$.messageId') IN (SELECT value FROM json_each(${encodeIds(messageIds)}))`;
    for (const item of rows) {
      const current = found.get(item.message_id);
      if (
        current === undefined ||
        item.ordinal < current.ordinal ||
        (item.ordinal === current.ordinal && item.turn_item_id < current.turnItemId)
      )
        found.set(item.message_id, { ordinal: item.ordinal, turnItemId: item.turn_item_id });
    }
    return found;
  });

  // One deferred read transaction per thread: counts, positions and the keyset scan all read one
  // snapshot, and the reader is released between threads.
  const exportThread = Effect.fn("HistoryMirrorSourceExport.exportThread")(
    function* (row: ThreadRow) {
      const threadStartedMs = yield* monotonicMs;
      const [counted] = yield* sql<{ total: number }>`SELECT COUNT(*) AS total
      FROM orchestration_v2_projection_messages
      WHERE thread_id = ${row.thread_id} AND role IN ('user', 'assistant')`;
      const total = counted?.total ?? 0;
      const messageColumns = sql`m.message_id, m.run_id, m.role, m.created_at, m.updated_at,
      m.payload_json`;
      const items: Array<HistoryMirrorItem> = [];
      let budget = HISTORY_MIRROR_LIMITS.threadTextBytes;
      let serializedBudget = THREAD_SERIALIZED_BUDGET_BYTES;
      let truncatedOlder = false;
      const [firstRow] = yield* sql<MessageRow>`SELECT ${messageColumns}
      FROM orchestration_v2_projection_messages m
      WHERE m.thread_id = ${row.thread_id} AND m.role = 'user'
      ORDER BY m.created_at, m.message_id LIMIT 1`;
      let firstIncludedPosition = -1;
      if (firstRow !== undefined) {
        const [preceding] = yield* sql<{ before: number }>`SELECT COUNT(*) AS before
        FROM orchestration_v2_projection_messages
        WHERE thread_id = ${row.thread_id} AND role IN ('user', 'assistant')
          AND (created_at < ${firstRow.created_at}
            OR (created_at = ${firstRow.created_at} AND message_id < ${firstRow.message_id}))`;
        const before = preceding?.before ?? 0;
        firstIncludedPosition = before;
        const first = exportMessage(firstRow, before);
        if (first !== null) {
          items.push(first);
          budget -= Buffer.byteLength(first.text, "utf8");
          serializedBudget -= Buffer.byteLength(encodeItem(first), "utf8");
        }
      }
      // Newest first by keyset until a text, serialized-size, row or time budget is spent.
      let scanned = 0;
      let cursor: { readonly createdAt: string; readonly messageId: string } | null = null;
      scan: while (scanned < total) {
        const after =
          cursor === null
            ? sql``
            : sql`AND (m.created_at, m.message_id) < (${cursor.createdAt}, ${cursor.messageId})`;
        const rows: ReadonlyArray<MessageRow> = yield* sql<MessageRow>`SELECT ${messageColumns}
          FROM orchestration_v2_projection_messages m
          WHERE m.thread_id = ${row.thread_id} AND m.role IN ('user', 'assistant') ${after}
          ORDER BY m.created_at DESC, m.message_id DESC LIMIT ${MESSAGE_SCAN_PAGE_SIZE}`;
        if (rows.length === 0) break;
        for (const [index, message] of rows.entries()) {
          const position = total - 1 - (scanned + index);
          if (position === firstIncludedPosition) continue;
          const item = exportMessage(message, position);
          if (item === null) continue;
          const textBytes = Buffer.byteLength(item.text, "utf8");
          const itemSerializedBytes = Buffer.byteLength(encodeItem(item), "utf8");
          if (
            items.length >= MAX_EXPORT_MESSAGES_PER_THREAD ||
            textBytes > budget ||
            itemSerializedBytes > serializedBudget
          ) {
            truncatedOlder = true;
            break scan;
          }
          budget -= textBytes;
          serializedBudget -= itemSerializedBytes;
          items.push(item);
        }
        scanned += rows.length;
        const last = rows.at(-1)!;
        cursor = { createdAt: last.created_at, messageId: last.message_id };
        if (rows.length < MESSAGE_SCAN_PAGE_SIZE || total - scanned <= 0) break;
        // Cooperative bound between steps: older messages stay on the source.
        if ((yield* monotonicMs) - threadStartedMs >= THREAD_EXPORT_BUDGET_MS) {
          truncatedOlder = true;
          break scan;
        }
      }
      // Only the messages that made the budget need their turn item ids.
      const itemIds = yield* turnItemIds(
        row.thread_id,
        items.map((item) => item.messageId),
      );
      const resolved = items.map((item) => {
        const itemId = itemIds.get(item.messageId)?.turnItemId;
        return itemId === undefined ? item : { ...item, itemId: TurnItemId.make(itemId) };
      });
      const runs = yield* sql<RunRow>`SELECT run_id, ordinal, status, requested_at, completed_at,
        json_extract(payload_json, '$.providerInstanceId') AS provider_instance_id,
        json_extract(payload_json, '$.modelSelection.model') AS model,
        json_extract(payload_json, '$.startedAt') AS started_at
      FROM orchestration_v2_projection_runs WHERE thread_id = ${row.thread_id}
      ORDER BY ordinal DESC LIMIT ${HISTORY_MIRROR_LIMITS.runsPerThread}`;
      const [runTotal] = yield* sql<{ runCount: number }>`SELECT COUNT(*) AS runCount
      FROM orchestration_v2_projection_runs WHERE thread_id = ${row.thread_id}`;
      const exportedRuns: Array<HistoryMirrorRun> = runs
        .filter((run) => run.ordinal >= 1)
        .map((run) => ({
          runId: RunId.make(run.run_id),
          ordinal: run.ordinal,
          status: run.status,
          providerInstanceId: run.provider_instance_id ?? row.provider_instance_id ?? "unknown",
          model: run.model ?? row.model ?? "",
          requestedAt: run.requested_at,
          startedAt: run.started_at,
          completedAt: run.completed_at,
        }));
      const relationship = row.relationship_to_parent;
      const thread: HistoryMirrorThread = {
        threadId: ThreadId.make(row.thread_id),
        projectId: ProjectId.make(row.project_id),
        title: withoutWebhookUrlToken(row.title),
        createdBy: row.created_by !== null && ACTORS.has(row.created_by) ? row.created_by : "user",
        creationSource:
          row.creation_source !== null && SOURCES.has(row.creation_source)
            ? row.creation_source
            : "server",
        providerInstanceId: row.provider_instance_id ?? "unknown",
        model: row.model ?? "",
        runtimeMode: row.runtime_mode,
        interactionMode: row.interaction_mode,
        parentThreadId: row.parent_thread_id === null ? null : ThreadId.make(row.parent_thread_id),
        relationshipToParent:
          relationship === "fork" || relationship === "subagent" ? relationship : null,
        archivedAt: row.archived_at,
        settledAt: row.settled_at,
        snoozedUntil: row.snoozed_until,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        runCount: runTotal?.runCount ?? 0,
        itemCount: total,
        runs: exportedRuns,
        items: resolved.toSorted((left, right) => left.position - right.position),
        truncatedOlder,
      };
      return thread;
    },
    (effect) => sql.withTransaction(effect).pipe(NodeSqliteClient.readOnly),
  );

  /** One keyset page ordered by `(updated_at, thread_id)`. */
  const page = Effect.fn("HistoryMirrorSourceExport.page")(function* (input: {
    readonly excludedProjectIds: ReadonlyArray<string>;
    readonly cursor: HistoryMirrorCursor | null;
    readonly since: string | null;
    readonly threadIds?: ReadonlyArray<string> | undefined;
    readonly limit: number;
    readonly acceptsThreadDeltas?: boolean | undefined;
    readonly pageBytes?: number | undefined;
  }) {
    const since = input.since === null ? Option.none() : DateTime.make(input.since);
    const overlapped = Option.map(since, (from) =>
      DateTime.formatIso(DateTime.subtract(from, { milliseconds: DELTA_OVERLAP_MS })),
    );
    let start = input.cursor;
    if (start === null && input.since !== null)
      start = { updatedAt: Option.getOrElse(overlapped, () => ""), threadId: "" };
    const stats = { selectMs: 0, exportMs: 0, messagesSent: 0, messagesInWindow: 0 };
    if (input.excludedProjectIds.includes("*"))
      return {
        threads: [],
        threadDeltas: [],
        projects: [],
        nextCursor: start,
        hasMore: false,
        stats,
      };
    const excluded = notExcluded(input.excludedProjectIds);
    const targeted = input.threadIds !== undefined && input.threadIds.length > 0;
    // A targeted page answers a mirror that could not use a delta, or never had the thread.
    const deltaSince =
      input.acceptsThreadDeltas === true && !targeted ? Option.getOrNull(overlapped) : null;
    const budgetBytes = Math.min(input.pageBytes ?? Infinity, SYNC_PAGE_BUDGET_BYTES);
    // The page budget covers selection too, so a slow thread scan counts against it.
    const startedMs = yield* monotonicMs;
    const rows = yield* (
      targeted
        ? sql<ThreadRow>`SELECT ${threadColumns} FROM orchestration_v2_projection_threads t
          WHERE t.thread_id IN (SELECT value FROM json_each(${encodeIds(input.threadIds ?? [])}))
            AND t.deleted_at IS NULL ${excluded} ${sideChatLast}
          ORDER BY t.updated_at, t.thread_id`
        : start === null
          ? sql<ThreadRow>`SELECT ${threadColumns} FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL ${excluded} ${sideChatLast}
          ORDER BY t.updated_at, t.thread_id LIMIT ${input.limit + 1}`
          : sql<ThreadRow>`SELECT ${threadColumns} FROM orchestration_v2_projection_threads t
          WHERE (t.updated_at, t.thread_id) > (${start.updatedAt}, ${start.threadId})
            AND t.deleted_at IS NULL ${excluded} ${sideChatLast}
          ORDER BY t.updated_at, t.thread_id LIMIT ${input.limit + 1}`
    ).pipe(NodeSqliteClient.readOnly);
    const selectedMs = yield* monotonicMs;
    stats.selectMs = selectedMs - startedMs;
    const threads: Array<HistoryMirrorThread> = [];
    const threadDeltas: Array<HistoryMirrorThreadDelta> = [];
    let last: HistoryMirrorThread | undefined;
    let bytes = 0;
    let truncatedByBudget = false;
    for (const row of rows.slice(0, targeted ? rows.length : input.limit)) {
      // A page always admits its first thread, so a slow thread never stalls paging.
      if (last !== undefined && (yield* monotonicMs) - startedMs >= SYNC_PAGE_BUDGET_MS) {
        truncatedByBudget = true;
        break;
      }
      const exported = yield* Effect.result(exportThread(row));
      if (exported._tag === "Failure") {
        // Busy readers after progress end the page early; the cursor carries on from there.
        if (
          last !== undefined &&
          findSqliteReaderAdmissionFailure(exported.failure) !== undefined
        ) {
          truncatedByBudget = true;
          break;
        }
        return yield* exported.failure;
      }
      const thread = exported.success;
      const delta = deltaSince === null ? null : threadDelta(thread, deltaSince);
      const size = Buffer.byteLength(
        delta === null ? encodeThread(thread) : encodeDelta(delta),
        "utf8",
      );
      if (last !== undefined && bytes + size > budgetBytes) {
        truncatedByBudget = true;
        break;
      }
      bytes += size;
      last = thread;
      if (delta === null) threads.push(thread);
      else threadDeltas.push(delta);
      stats.messagesSent += (delta ?? thread).items.length;
      stats.messagesInWindow += thread.items.length;
      // Outside the closed per-thread transaction: let other fibers run between threads.
      yield* Effect.yieldNow;
    }
    stats.exportMs = (yield* monotonicMs) - selectedMs;
    // A targeted page cut short by a budget simply omits the rest; the mirror asks again for the
    // ids it did not get, so `hasMore` keeps its meaning for keyset pages only.
    const hasMore = !targeted && (rows.length > input.limit || truncatedByBudget);
    const nextCursor: HistoryMirrorCursor | null =
      last === undefined ? start : { updatedAt: last.updatedAt, threadId: last.threadId };
    const projectIds = [
      ...new Set([...threads, ...threadDeltas].map((thread) => thread.projectId)),
    ];
    const projects =
      projectIds.length === 0
        ? []
        : yield* sql<{ project_id: string; title: string }>`SELECT project_id, title
            FROM projection_projects
            WHERE project_id IN (SELECT value FROM json_each(${encodeIds(projectIds)}))`.pipe(
            NodeSqliteClient.readOnly,
          );
    return {
      threads,
      threadDeltas,
      stats,
      projects: projects.map((project): HistoryMirrorProject => ({
        projectId: ProjectId.make(project.project_id),
        title: project.title,
      })),
      nextCursor,
      hasMore,
    };
  });

  /** Threads deleted since `since` (with the same overlap), as tombstones. */
  const tombstones = Effect.fn("HistoryMirrorSourceExport.tombstones")(function* (
    since: string | null,
  ) {
    if (since === null) return [];
    const parsed = DateTime.make(since);
    if (parsed._tag === "None") return [];
    const from = DateTime.formatIso(
      DateTime.subtract(parsed.value, { milliseconds: DELTA_OVERLAP_MS }),
    );
    const rows = yield* sql<{ thread_id: string }>`SELECT thread_id
      FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NOT NULL AND deleted_at >= ${from}
      ORDER BY deleted_at DESC LIMIT ${HISTORY_MIRROR_LIMITS.tombstonesPerPage}`.pipe(
      NodeSqliteClient.readOnly,
    );
    return rows.map((row) => ThreadId.make(row.thread_id));
  });

  /** A compact page of what a mirror may hold, keyed by thread id. */
  const inventory = Effect.fn("HistoryMirrorSourceExport.inventory")(function* (input: {
    readonly excludedProjectIds: ReadonlyArray<string>;
    readonly after: string | null;
    readonly limit: number;
  }) {
    if (input.excludedProjectIds.includes("*"))
      return { entries: [], digest: inventoryDigest([]), nextAfter: input.after, hasMore: false };
    const rows = yield* sql<{ thread_id: string; updated_at: string }>`
      SELECT t.thread_id, t.updated_at FROM orchestration_v2_projection_threads t
      WHERE t.thread_id > ${input.after ?? ""} AND t.deleted_at IS NULL
        ${notExcluded(input.excludedProjectIds)} ${sideChatLast}
      ORDER BY t.thread_id LIMIT ${input.limit + 1}`.pipe(NodeSqliteClient.readOnly);
    const entries = rows.slice(0, input.limit).map((row): HistoryMirrorInventoryEntry => ({
      threadId: ThreadId.make(row.thread_id),
      updatedAt: row.updated_at,
    }));
    return {
      entries,
      digest: inventoryDigest(entries),
      nextAfter: entries.at(-1)?.threadId ?? input.after,
      hasMore: rows.length > input.limit,
    };
  });

  return { page, tombstones, inventory, exportThread };
}

export type SourceExport = ReturnType<typeof makeSourceExport>;
