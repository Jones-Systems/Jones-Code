import { IsoDateTime, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  THREAD_CHECKLIST_DEFAULT_ID,
  THREAD_CHECKLIST_MAX_CHECKLISTS,
  THREAD_CHECKLIST_MAX_ITEMS,
  ThreadChecklist,
  type ThreadChecklistAddItemInput,
  type ThreadChecklistClearResult,
  type ThreadChecklistCreateInput,
  ThreadChecklistError,
  type ThreadChecklistEvent,
  type ThreadChecklistItem,
  type ThreadChecklistItemDraft,
  type ThreadChecklistItemStatus,
  type ThreadChecklistRemoveItemInput,
  type ThreadChecklistReorderItemsInput,
  type ThreadChecklistSetTitleInput,
  type ThreadChecklistUpdateItemInput,
  type ThreadChecklistUpsertInput,
} from "@t3tools/contracts/jones/threadChecklist";
import {
  applyThreadChecklistItemChange,
  settleListedThreadChecklistOrder,
} from "@t3tools/contracts/jones/threadChecklistOrdering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

const DEFAULT_CHECKLIST_TITLE = "Checklist";
const LEGACY_UNDO_TTL_MS = 15 * 60_000;
const LEGACY_UNDO_MAX_LISTS = 64;

export const legacyChecklistStatus = (status: ThreadChecklistItemStatus) =>
  status === "needs_you" ? "open" : status;

const recoveryKey = (threadId: ThreadId, checklistId: string) =>
  JSON.stringify([threadId, checklistId]);

interface ChecklistRow {
  readonly thread_id: string;
  readonly checklist_id: string;
  readonly title: string;
  readonly position: number;
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface ChecklistItemRow {
  readonly checklist_id: string;
  readonly item_id: string;
  readonly parent_item_id: string | null;
  readonly text: string;
  readonly status: ThreadChecklistItemStatus;
  readonly section: string | null;
  readonly note: string | null;
  readonly details: string | null;
  readonly position: number;
  readonly restore_after_item_id: string | null;
  readonly restore_index: number | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
}

interface ExistingThreadRow {
  readonly thread_id: string;
}

export interface ThreadChecklistItemPatch {
  readonly itemId: string;
  readonly text?: string;
  readonly status?: ThreadChecklistItemStatus;
  readonly section?: string | null;
  readonly note?: string | null;
  readonly parentId?: string | null;
  readonly details?: string | null;
}

export interface ThreadChecklistBatchAddInput {
  readonly threadId: ThreadId;
  readonly checklistId?: string;
  readonly title?: string;
  readonly items: ReadonlyArray<ThreadChecklistItemDraft>;
}

export interface ThreadChecklistBatchUpdateInput {
  readonly threadId: ThreadId;
  readonly checklistId?: string;
  readonly updates: ReadonlyArray<ThreadChecklistItemPatch>;
}

export interface ThreadChecklistBatchRemoveInput {
  readonly threadId: ThreadId;
  readonly checklistId?: string;
  readonly itemIds: ReadonlyArray<string>;
}

export class ThreadChecklistService extends Context.Service<
  ThreadChecklistService,
  {
    /** The named checklist, or the thread's primary (first) checklist when `checklistId` is omitted. */
    readonly get: (
      threadId: ThreadId,
      checklistId?: string,
    ) => Effect.Effect<ThreadChecklist | null, ThreadChecklistError>;
    /** Every checklist on the thread, primary first; empty for a missing thread. */
    readonly list: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadChecklist>, ThreadChecklistError>;
    /** Like `list`, but fails with `thread_not_found` for a missing thread. */
    readonly listForExistingThread: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadChecklist>, ThreadChecklistError>;
    readonly getForExistingThread: (
      threadId: ThreadId,
      checklistId?: string,
    ) => Effect.Effect<ThreadChecklist | null, ThreadChecklistError>;
    readonly subscribe: (
      threadId: ThreadId,
    ) => Stream.Stream<ThreadChecklistEvent, ThreadChecklistError>;
    readonly create: (
      input: ThreadChecklistCreateInput,
    ) => Effect.Effect<ThreadChecklist, ThreadChecklistError>;
    readonly upsert: (
      input: ThreadChecklistUpsertInput,
      options?: { readonly protectNesting: boolean },
    ) => Effect.Effect<ThreadChecklist, ThreadChecklistError>;
    readonly addItem: (
      input: ThreadChecklistAddItemInput,
      options?: { readonly legacyUndo: boolean },
    ) => Effect.Effect<ThreadChecklist, ThreadChecklistError>;
    readonly addItems: (
      input: ThreadChecklistBatchAddInput,
    ) => Effect.Effect<ThreadChecklist, ThreadChecklistError>;
    readonly updateItem: (
      input: ThreadChecklistUpdateItemInput,
    ) => Effect.Effect<ThreadChecklist, ThreadChecklistError>;
    readonly updateItems: (
      input: ThreadChecklistBatchUpdateInput,
    ) => Effect.Effect<ThreadChecklist, ThreadChecklistError>;
    readonly removeItem: (
      input: ThreadChecklistRemoveItemInput,
      options?: { readonly legacyUndo: boolean },
    ) => Effect.Effect<ThreadChecklist, ThreadChecklistError>;
    readonly removeItems: (
      input: ThreadChecklistBatchRemoveInput,
    ) => Effect.Effect<
      { checklist: ThreadChecklist; removedItemIds: readonly string[] },
      ThreadChecklistError
    >;
    readonly reorderItems: (
      input: ThreadChecklistReorderItemsInput,
    ) => Effect.Effect<ThreadChecklist, ThreadChecklistError>;
    readonly setTitle: (
      input: ThreadChecklistSetTitleInput,
    ) => Effect.Effect<ThreadChecklist, ThreadChecklistError>;
    /** Deletes the named checklist, or the primary checklist when `checklistId` is omitted. */
    readonly clear: (
      threadId: ThreadId,
      checklistId?: string,
    ) => Effect.Effect<ThreadChecklistClearResult, ThreadChecklistError>;
  }
>()("t3/jones/threadChecklists/ThreadChecklistService") {}

const isThreadChecklistError = Schema.is(ThreadChecklistError);
const encodeChecklistsSnapshot = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(ThreadChecklist)),
);

const mapStorageError = (error: unknown): ThreadChecklistError =>
  isThreadChecklistError(error) ? error : new ThreadChecklistError({ code: "storage_unavailable" });

const normalizeOptionalText = (value: string | null | undefined): string | null => {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const normalizeMatchText = (value: string): string => value.trim().toLowerCase();

const rowToItem = (row: ChecklistItemRow): ThreadChecklistItem => ({
  id: row.item_id,
  ...(row.parent_item_id !== null ? { parentId: row.parent_item_id } : {}),
  text: row.text,
  status: row.status,
  section: row.section,
  note: row.note,
  details: row.details,
  position: row.position,
  createdAt: IsoDateTime.make(row.created_at),
  updatedAt: IsoDateTime.make(row.updated_at),
  completedAt: row.completed_at === null ? null : IsoDateTime.make(row.completed_at),
  restorePlacement:
    row.restore_index === null
      ? null
      : { afterItemId: row.restore_after_item_id, index: row.restore_index },
});

const toChecklist = (
  threadId: ThreadId,
  header: ChecklistRow,
  items: ReadonlyArray<ThreadChecklistItem>,
): ThreadChecklist => ({
  threadId,
  checklistId: header.checklist_id,
  title: header.title,
  items,
  revision: header.revision,
  createdAt: IsoDateTime.make(header.created_at),
  updatedAt: IsoDateTime.make(header.updated_at),
});

/** Where a write lands: an existing checklist, or a new one it will create. */
interface WriteTarget {
  readonly checklistId: string;
  readonly existingHeader: ChecklistRow | null;
  readonly position: number;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  // One slot per subscribed thread: viewers re-read the thread, so one pending notice covers every
  // earlier one, and a busy thread cannot push out another thread's. The last viewer releases it.
  const events = yield* RcMap.make({
    lookup: (_: ThreadId) => Effect.acquireRelease(PubSub.sliding<ThreadId>(1), PubSub.shutdown),
  });

  const generateId = Effect.fnUntraced(function* (prefix: string) {
    const id = yield* random.uuidV4();
    return `${prefix}_${id.replace(/-/g, "").slice(0, 16)}`;
  });

  const nowIso = Effect.fnUntraced(function* () {
    return IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
  });

  // Upstream thread rows are verified inside the owning transaction rather than via foreign keys.
  const hasActiveThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const rows = yield* sql<ExistingThreadRow>`
      SELECT thread_id
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId}
        AND deleted_at IS NULL
      LIMIT 1
    `;
    return rows.length > 0;
  });

  const requireActiveThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const exists = yield* hasActiveThread(threadId);
    if (!exists) {
      return yield* new ThreadChecklistError({ code: "thread_not_found" });
    }
  });

  const readHeaders = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* sql<ChecklistRow>`
      SELECT thread_id, checklist_id, title, position, revision, created_at, updated_at
      FROM jones_thread_checklists
      WHERE thread_id = ${threadId}
      ORDER BY position ASC, created_at ASC, checklist_id ASC
    `;
  });

  const findHeader = (headers: ReadonlyArray<ChecklistRow>, checklistId: string | undefined) =>
    (checklistId === undefined
      ? headers[0]
      : headers.find((header) => header.checklist_id === checklistId)) ?? null;

  const readItems = Effect.fnUntraced(function* (threadId: ThreadId, checklistId: string) {
    const rows = yield* sql<ChecklistItemRow>`
      SELECT checklist_id, item_id, parent_item_id, text, status, section, note, details, position,
        restore_after_item_id, restore_index, created_at, updated_at, completed_at
      FROM jones_thread_checklist_items
      WHERE thread_id = ${threadId} AND checklist_id = ${checklistId}
      ORDER BY position ASC, item_id ASC
    `;
    return rows.map(rowToItem);
  });

  const readAllInTx = Effect.fnUntraced(function* (threadId: ThreadId) {
    const headers = yield* readHeaders(threadId);
    if (headers.length === 0) return [];
    const rows = yield* sql<ChecklistItemRow>`
      SELECT checklist_id, item_id, parent_item_id, text, status, section, note, details, position,
        restore_after_item_id, restore_index, created_at, updated_at, completed_at
      FROM jones_thread_checklist_items
      WHERE thread_id = ${threadId}
      ORDER BY checklist_id ASC, position ASC, item_id ASC
    `;
    const itemsByChecklist = new Map<string, Array<ThreadChecklistItem>>();
    for (const row of rows) {
      const items = itemsByChecklist.get(row.checklist_id) ?? [];
      items.push(rowToItem(row));
      itemsByChecklist.set(row.checklist_id, items);
    }
    return headers.map((header) =>
      toChecklist(threadId, header, itemsByChecklist.get(header.checklist_id) ?? []),
    );
  });

  const readOneInTx = Effect.fnUntraced(function* (
    threadId: ThreadId,
    checklistId: string | undefined,
  ) {
    const header = findHeader(yield* readHeaders(threadId), checklistId);
    if (header === null) return null;
    return toChecklist(threadId, header, yield* readItems(threadId, header.checklist_id));
  });

  /** Resolves the checklist a write targets, planning a new one when it does not exist yet. */
  const resolveWriteTarget = Effect.fnUntraced(function* (
    threadId: ThreadId,
    checklistId: string | undefined,
    options: { readonly create: boolean },
  ) {
    const headers = yield* readHeaders(threadId);
    const existingHeader = findHeader(headers, checklistId);
    if (existingHeader !== null) {
      return {
        checklistId: existingHeader.checklist_id,
        existingHeader,
        position: existingHeader.position,
      } satisfies WriteTarget;
    }
    if (!options.create) {
      return yield* new ThreadChecklistError({ code: "checklist_not_found" });
    }
    if (headers.length >= THREAD_CHECKLIST_MAX_CHECKLISTS) {
      return yield* new ThreadChecklistError({ code: "max_checklists_exceeded" });
    }
    return {
      checklistId: checklistId ?? THREAD_CHECKLIST_DEFAULT_ID,
      existingHeader: null,
      position: headers.reduce((max, header) => Math.max(max, header.position + 1), 0),
    } satisfies WriteTarget;
  });

  const writeChecklistInTx = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly target: WriteTarget;
    readonly title: string;
    readonly items: ReadonlyArray<ThreadChecklistItem>;
    readonly now: IsoDateTime;
    readonly legacyRemoval?: ThreadChecklistItem | undefined;
  }) {
    const { threadId, target } = input;
    if (input.items.length > THREAD_CHECKLIST_MAX_ITEMS) {
      return yield* new ThreadChecklistError({ code: "max_items_exceeded" });
    }
    const members = byId(input.items);
    if (members.size !== input.items.length)
      return yield* new ThreadChecklistError({ code: "duplicate_item_id" });
    if (input.items.some((item) => item.id === item.parentId)) {
      return yield* new ThreadChecklistError({ code: "invalid_input", reason: "self_parent" });
    }
    for (const item of input.items) {
      if (item.parentId == null) continue;
      const parent = members.get(item.parentId);
      if (!parent || parent.parentId != null) {
        return yield* new ThreadChecklistError({
          code: "invalid_input",
          reason: !parent ? "missing_parent" : "nested_parent",
        });
      }
    }
    const existingHeader = target.existingHeader;
    const revision = existingHeader === null ? 1 : existingHeader.revision + 1;
    const createdAt =
      existingHeader === null ? input.now : IsoDateTime.make(existingHeader.created_at);

    if (existingHeader === null) {
      yield* sql`
        INSERT INTO jones_thread_checklists (
          thread_id, checklist_id, title, position, revision, created_at, updated_at
        )
        VALUES (
          ${threadId}, ${target.checklistId}, ${input.title}, ${target.position}, ${revision},
          ${createdAt}, ${input.now}
        )
      `;
    } else {
      yield* sql`
        UPDATE jones_thread_checklists
        SET title = ${input.title}, revision = ${revision}, updated_at = ${input.now}
        WHERE thread_id = ${threadId} AND checklist_id = ${target.checklistId}
      `;
    }

    yield* sql`
      DELETE FROM jones_thread_checklist_items
      WHERE thread_id = ${threadId} AND checklist_id = ${target.checklistId}
    `;
    const normalizedItems: Array<ThreadChecklistItem> = [];
    for (let index = 0; index < input.items.length; index += 1) {
      const item = input.items[index]!;
      const restorePlacement = item.status === "done" ? (item.restorePlacement ?? null) : null;
      const normalized: ThreadChecklistItem = {
        ...item,
        position: index,
        restorePlacement,
      };
      normalizedItems.push(normalized);
      yield* sql`
        INSERT INTO jones_thread_checklist_items (
          thread_id,
          checklist_id,
          item_id,
          parent_item_id,
          text,
          status,
          section,
          note,
          details,
          position,
          restore_after_item_id,
          restore_index,
          created_at,
          updated_at,
          completed_at
        )
        VALUES (
          ${threadId},
          ${target.checklistId},
          ${normalized.id},
          ${normalized.parentId ?? null},
          ${normalized.text},
          ${normalized.status},
          ${normalized.section},
          ${normalized.note},
          ${normalized.details ?? null},
          ${normalized.position},
          ${restorePlacement?.afterItemId ?? null},
          ${restorePlacement?.index ?? null},
          ${normalized.createdAt},
          ${normalized.updatedAt},
          ${normalized.completedAt}
        )
      `;
    }

    const checklist = {
      threadId,
      checklistId: target.checklistId,
      title: input.title,
      items: normalizedItems,
      revision,
      createdAt,
      updatedAt: input.now,
    } satisfies ThreadChecklist;
    return { checklist, legacyRemoval: input.legacyRemoval };
  });

  /** Only a subscribed thread has a channel; a later viewer reads the committed state first. */
  const publish = Effect.fnUntraced(function* (threadId: ThreadId) {
    const channel = yield* RcMap.getOption(events, threadId);
    if (Option.isSome(channel)) yield* PubSub.publish(channel.value, threadId);
  }, Effect.scoped);

  // Old clients undo by re-adding the projected item. Each resolved list has its own budget.
  const recentlyRemoved = new Map<
    string,
    Map<string, { item: ThreadChecklistItem; expiresAt: number }>
  >();

  const updateLegacyUndo = (
    checklist: ThreadChecklist,
    removed: ThreadChecklistItem | undefined,
  ) => {
    const key = recoveryKey(checklist.threadId, checklist.checklistId);
    const now = Date.parse(checklist.updatedAt);
    for (const [listKey, entries] of recentlyRemoved) {
      // Entries are inserted in removal order, with the same TTL.
      for (const [id, entry] of entries) {
        if (entry.expiresAt > now) break;
        entries.delete(id);
      }
      // Any successful reuse consumes the entry, including a non-Undo add or upsert.
      if (listKey === key) {
        for (const item of checklist.items) entries.delete(item.id);
      }
      if (entries.size === 0) recentlyRemoved.delete(listKey);
    }
    if (!removed || (removed.status !== "needs_you" && removed.details == null)) return;
    let entries = recentlyRemoved.get(key);
    if (!entries) {
      // At capacity, never evict a different checklist's unexpired Undo.
      if (recentlyRemoved.size >= LEGACY_UNDO_MAX_LISTS) return;
      entries = new Map();
      recentlyRemoved.set(key, entries);
    }
    entries.set(removed.id, { item: removed, expiresAt: now + LEGACY_UNDO_TTL_MS });
    if (entries.size > THREAD_CHECKLIST_MAX_ITEMS) entries.delete(entries.keys().next().value!);
  };

  /** Update recovery state only after commit, before notifying subscribers. */
  type WriteResult = { checklist: ThreadChecklist; legacyRemoval: ThreadChecklistItem | undefined };
  const commitWrite = <A extends WriteResult, E>(write: Effect.Effect<A, E>) =>
    sql.withTransaction(write).pipe(
      Effect.mapError(mapStorageError),
      Effect.tap(({ checklist, legacyRemoval }) => {
        updateLegacyUndo(checklist, legacyRemoval);
        return publish(checklist.threadId);
      }),
    );
  const runWrite = <E>(write: Effect.Effect<WriteResult, E>) =>
    commitWrite(write).pipe(Effect.map(({ checklist }) => checklist));

  const draftToItem = (
    draft: ThreadChecklistItemDraft,
    itemId: string,
    now: IsoDateTime,
  ): ThreadChecklistItem => {
    const status: ThreadChecklistItemStatus = draft.status ?? "open";
    return {
      id: itemId,
      text: draft.text.trim(),
      ...(draft.parentId != null ? { parentId: draft.parentId } : {}),
      status,
      section: normalizeOptionalText(draft.section),
      note: normalizeOptionalText(draft.note),
      details: normalizeOptionalText(draft.details),
      position: 0,
      createdAt: now,
      updatedAt: now,
      completedAt: status === "done" ? now : null,
      restorePlacement: null,
    };
  };

  const byId = (items: ReadonlyArray<ThreadChecklistItem>) =>
    new Map(items.map((item) => [item.id, item] as const));

  const get = Effect.fn("ThreadChecklistService.get")(function* (
    threadId: ThreadId,
    checklistId?: string,
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (!(yield* hasActiveThread(threadId))) return null;
          return yield* readOneInTx(threadId, checklistId);
        }),
      )
      .pipe(NodeSqliteClient.readOnly, Effect.mapError(mapStorageError));
  });

  const list = Effect.fn("ThreadChecklistService.list")(function* (threadId: ThreadId) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (!(yield* hasActiveThread(threadId))) return [];
          return yield* readAllInTx(threadId);
        }),
      )
      .pipe(NodeSqliteClient.readOnly, Effect.mapError(mapStorageError));
  });

  const listForExistingThread = Effect.fn("ThreadChecklistService.listForExistingThread")(
    function* (threadId: ThreadId) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireActiveThread(threadId);
            return yield* readAllInTx(threadId);
          }),
        )
        .pipe(NodeSqliteClient.readOnly, Effect.mapError(mapStorageError));
    },
  );

  const getForExistingThread = Effect.fn("ThreadChecklistService.getForExistingThread")(function* (
    threadId: ThreadId,
    checklistId?: string,
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireActiveThread(threadId);
          return yield* readOneInTx(threadId, checklistId);
        }),
      )
      .pipe(NodeSqliteClient.readOnly, Effect.mapError(mapStorageError));
  });

  const snapshotEvent = (
    threadId: ThreadId,
    checklists: ReadonlyArray<ThreadChecklist>,
  ): ThreadChecklistEvent => ({
    type: "snapshot",
    threadId,
    checklist: checklists[0] ?? null,
    checklists,
  });

  const subscribe = (
    threadId: ThreadId,
  ): Stream.Stream<ThreadChecklistEvent, ThreadChecklistError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading the initial snapshot so mutations committed during startup are never dropped.
        const subscription = yield* PubSub.subscribe(yield* RcMap.get(events, threadId));
        const initial = yield* list(threadId);
        let lastSerialized = encodeChecklistsSnapshot(initial);

        const updates = Stream.fromSubscription(subscription).pipe(
          // Re-read authoritative state on every notification so clear-then-recreate or sliding drops never leave viewers stale.
          Stream.mapEffect(() => list(threadId)),
          Stream.filter((next) => {
            const serialized = encodeChecklistsSnapshot(next);
            if (serialized === lastSerialized) {
              return false;
            }
            lastSerialized = serialized;
            return true;
          }),
          Stream.map((checklists) => snapshotEvent(threadId, checklists)),
        );

        return Stream.concat(Stream.make(snapshotEvent(threadId, initial)), updates);
      }),
    );

  const create = Effect.fn("ThreadChecklistService.create")(function* (
    input: ThreadChecklistCreateInput,
  ) {
    return yield* runWrite(
      Effect.gen(function* () {
        yield* requireActiveThread(input.threadId);
        const headers = yield* readHeaders(input.threadId);
        if (
          input.checklistId !== undefined &&
          headers.some((header) => header.checklist_id === input.checklistId)
        ) {
          return yield* new ThreadChecklistError({ code: "duplicate_checklist_id" });
        }
        if (headers.length >= THREAD_CHECKLIST_MAX_CHECKLISTS) {
          return yield* new ThreadChecklistError({ code: "max_checklists_exceeded" });
        }
        let checklistId = input.checklistId;
        while (
          checklistId === undefined ||
          headers.some((header) => header.checklist_id === checklistId)
        ) {
          checklistId = yield* generateId("chk");
        }
        const now = yield* nowIso();
        const items: Array<ThreadChecklistItem> = [];
        for (const draft of input.items ?? []) {
          items.push(draftToItem(draft, draft.id ?? (yield* generateId("cli")), now));
        }
        return yield* writeChecklistInTx({
          threadId: input.threadId,
          target: {
            checklistId,
            existingHeader: null,
            position: headers.reduce((max, header) => Math.max(max, header.position + 1), 0),
          },
          title: input.title.trim(),
          items: settleListedThreadChecklistOrder(items, new Map()),
          now,
        });
      }),
    );
  });

  const upsert = Effect.fn("ThreadChecklistService.upsert")(function* (
    input: ThreadChecklistUpsertInput,
    options?: { readonly protectNesting: boolean },
  ) {
    return yield* runWrite(
      Effect.gen(function* () {
        yield* requireActiveThread(input.threadId);
        const now = yield* nowIso();
        const target = yield* resolveWriteTarget(input.threadId, input.checklistId, {
          create: true,
        });
        const existingItems =
          target.existingHeader === null
            ? []
            : yield* readItems(input.threadId, target.checklistId);
        const existingById = byId(existingItems);
        const existingByText = new Map<string, Array<ThreadChecklistItem>>();
        for (const item of existingItems) {
          const key = normalizeMatchText(item.text);
          const list = existingByText.get(key) ?? [];
          list.push(item);
          existingByText.set(key, list);
        }

        const preserveExistingState = input.preserveExistingState ?? true;
        const usedExistingIds = new Set<string>();
        const seenDraftIds = new Set<string>();

        // Pass 1: validate and reserve explicit IDs before text matching so item order cannot collide.
        for (const draft of input.items) {
          if (draft.id === undefined) continue;
          if (seenDraftIds.has(draft.id)) {
            return yield* new ThreadChecklistError({ code: "duplicate_item_id" });
          }
          seenDraftIds.add(draft.id);
          if (existingById.has(draft.id)) {
            usedExistingIds.add(draft.id);
          }
        }

        const nextItems: Array<ThreadChecklistItem> = [];
        for (let index = 0; index < input.items.length; index += 1) {
          const draft = input.items[index]!;
          const text = draft.text.trim();
          let matched: ThreadChecklistItem | undefined;
          if (draft.id !== undefined) {
            matched = existingById.get(draft.id);
          } else if (preserveExistingState) {
            const candidates = existingByText.get(normalizeMatchText(text)) ?? [];
            matched = candidates.find(
              (candidate) => !usedExistingIds.has(candidate.id) && !seenDraftIds.has(candidate.id),
            );
            if (matched !== undefined) {
              usedExistingIds.add(matched.id);
            }
          }

          let itemId = draft.id ?? matched?.id;
          if (itemId === undefined) {
            do {
              itemId = yield* generateId("cli");
            } while (seenDraftIds.has(itemId));
          }
          seenDraftIds.add(itemId);

          const status: ThreadChecklistItemStatus =
            preserveExistingState && matched !== undefined && draft.status === undefined
              ? matched.status
              : (draft.status ?? "open");
          const section =
            draft.section !== undefined
              ? normalizeOptionalText(draft.section)
              : preserveExistingState && matched !== undefined
                ? matched.section
                : null;
          const note =
            draft.note !== undefined
              ? normalizeOptionalText(draft.note)
              : preserveExistingState && matched !== undefined
                ? matched.note
                : null;
          const completedAt =
            status === "done"
              ? matched?.status === "done" && matched.completedAt !== null
                ? matched.completedAt
                : now
              : null;

          const parentId =
            draft.parentId !== undefined
              ? draft.parentId
              : preserveExistingState || options?.protectNesting
                ? matched?.parentId
                : null;
          nextItems.push({
            ...(parentId != null ? { parentId } : {}),
            id: itemId,
            text,
            status,
            section,
            note,
            details:
              draft.details !== undefined
                ? normalizeOptionalText(draft.details)
                : preserveExistingState
                  ? (matched?.details ?? null)
                  : null,
            position: index,
            createdAt: matched?.createdAt ?? now,
            updatedAt: now,
            completedAt,
            restorePlacement: null,
          });
        }

        if (
          options?.protectNesting &&
          existingItems.some((item) => item.parentId != null && !seenDraftIds.has(item.id))
        ) {
          return yield* new ThreadChecklistError({
            code: "invalid_input",
            reason: "subtasks_changed",
          });
        }
        const title =
          input.title?.trim() || target.existingHeader?.title || DEFAULT_CHECKLIST_TITLE;
        return yield* writeChecklistInTx({
          threadId: input.threadId,
          target,
          title,
          // Without preserved state, earlier completions are not this list's history.
          items: settleListedThreadChecklistOrder(
            nextItems,
            preserveExistingState ? existingById : new Map(),
          ),
          now,
        });
      }),
    );
  });

  const addItemsAt = (input: {
    readonly threadId: ThreadId;
    readonly checklistId: string | undefined;
    readonly title: string | undefined;
    readonly drafts: ReadonlyArray<ThreadChecklistItemDraft>;
    readonly position: number | undefined;
    readonly legacyUndo?: boolean;
  }) =>
    runWrite(
      Effect.gen(function* () {
        yield* requireActiveThread(input.threadId);
        const now = yield* nowIso();
        const target = yield* resolveWriteTarget(input.threadId, input.checklistId, {
          create: true,
        });
        const existingItems =
          target.existingHeader === null
            ? []
            : yield* readItems(input.threadId, target.checklistId);
        const existingIds = new Set(existingItems.map((item) => item.id));

        const added: Array<ThreadChecklistItem> = [];
        for (const draft of input.drafts) {
          const itemId = draft.id ?? (yield* generateId("cli"));
          if (existingIds.has(itemId)) {
            return yield* new ThreadChecklistError({ code: "duplicate_item_id" });
          }
          existingIds.add(itemId);
          const item = draftToItem(draft, itemId, now);
          const recovery =
            input.legacyUndo &&
            draft.id !== undefined &&
            draft.details === undefined &&
            draft.parentId === undefined
              ? recentlyRemoved.get(recoveryKey(input.threadId, target.checklistId))?.get(itemId)
              : undefined;
          if (
            recovery &&
            recovery.expiresAt > Date.parse(now) &&
            recovery.item.text === item.text &&
            recovery.item.note === item.note &&
            recovery.item.section === item.section &&
            legacyChecklistStatus(recovery.item.status) === item.status
          ) {
            added.push({
              ...item,
              status: recovery.item.status,
              details: recovery.item.details ?? null,
            });
          } else {
            added.push(item);
          }
        }

        const nextItems = [...existingItems];
        const insertAt =
          input.position === undefined
            ? nextItems.length
            : Math.min(Math.max(0, input.position), nextItems.length);
        nextItems.splice(insertAt, 0, ...added);

        const title =
          input.title?.trim() || target.existingHeader?.title || DEFAULT_CHECKLIST_TITLE;
        return yield* writeChecklistInTx({
          threadId: input.threadId,
          target,
          title,
          items: settleListedThreadChecklistOrder(nextItems, byId(existingItems)),
          now,
        });
      }),
    );

  const addItems = Effect.fn("ThreadChecklistService.addItems")(function* (
    input: ThreadChecklistBatchAddInput,
  ) {
    return yield* addItemsAt({
      threadId: input.threadId,
      checklistId: input.checklistId,
      title: input.title,
      drafts: input.items,
      position: undefined,
    });
  });

  const addItem = Effect.fn("ThreadChecklistService.addItem")(function* (
    input: ThreadChecklistAddItemInput,
    options?: { readonly legacyUndo: boolean },
  ) {
    return yield* addItemsAt({
      legacyUndo: options?.legacyUndo ?? false,
      threadId: input.threadId,
      checklistId: input.checklistId,
      title: input.title,
      drafts: [
        {
          ...(input.id !== undefined ? { id: input.id } : {}),
          text: input.text,
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.section !== undefined ? { section: input.section } : {}),
          ...(input.note !== undefined ? { note: input.note } : {}),
          ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
          ...(input.details !== undefined ? { details: input.details } : {}),
        },
      ],
      position: input.position,
    });
  });

  /** Reads an existing checklist for an item-level write. */
  const readExistingForWrite = Effect.fnUntraced(function* (
    threadId: ThreadId,
    checklistId: string | undefined,
  ) {
    yield* requireActiveThread(threadId);
    const target = yield* resolveWriteTarget(threadId, checklistId, { create: false });
    const items = yield* readItems(threadId, target.checklistId);
    return { target, header: target.existingHeader!, items };
  });

  const updateItems = Effect.fn("ThreadChecklistService.updateItems")(function* (
    input: ThreadChecklistBatchUpdateInput,
  ) {
    return yield* runWrite(
      Effect.gen(function* () {
        const { target, header, items } = yield* readExistingForWrite(
          input.threadId,
          input.checklistId,
        );
        const now = yield* nowIso();
        const existingIds = new Set(items.map((item) => item.id));
        for (const patch of input.updates) {
          if (!existingIds.has(patch.itemId)) {
            return yield* new ThreadChecklistError({ code: "item_not_found" });
          }
        }

        // Apply patches in request order so completion/restore placement follows each change.
        let nextItems: Array<ThreadChecklistItem> = [...items];
        for (const patch of input.updates) {
          const item = nextItems.find((entry) => entry.id === patch.itemId)!;
          const nextStatus = patch.status ?? item.status;
          const nextCompletedAt =
            nextStatus === "done"
              ? item.status === "done" && item.completedAt !== null
                ? item.completedAt
                : now
              : null;
          nextItems = applyThreadChecklistItemChange(nextItems, {
            ...item,
            ...(patch.parentId !== undefined ? { parentId: patch.parentId } : {}),
            text: patch.text !== undefined ? patch.text.trim() : item.text,
            status: nextStatus,
            section:
              patch.section !== undefined ? normalizeOptionalText(patch.section) : item.section,
            note: patch.note !== undefined ? normalizeOptionalText(patch.note) : item.note,
            details:
              patch.details !== undefined
                ? normalizeOptionalText(patch.details)
                : (item.details ?? null),
            updatedAt: now,
            completedAt: nextCompletedAt,
          });
        }

        return yield* writeChecklistInTx({
          threadId: input.threadId,
          target,
          title: header.title,
          items: nextItems,
          now,
        });
      }),
    );
  });

  const updateItem = Effect.fn("ThreadChecklistService.updateItem")(function* (
    input: ThreadChecklistUpdateItemInput,
  ) {
    return yield* updateItems({
      threadId: input.threadId,
      ...(input.checklistId !== undefined ? { checklistId: input.checklistId } : {}),
      updates: [
        {
          itemId: input.itemId,
          ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.section !== undefined ? { section: input.section } : {}),
          ...(input.note !== undefined ? { note: input.note } : {}),
          ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
          ...(input.details !== undefined ? { details: input.details } : {}),
        },
      ],
    });
  });

  const removeItems = Effect.fn("ThreadChecklistService.removeItems")(function* (
    input: ThreadChecklistBatchRemoveInput,
    single?: {
      readonly expectedSubtaskIds?: readonly string[];
      readonly legacyUndoItemId?: string;
    },
  ) {
    return yield* commitWrite(
      Effect.gen(function* () {
        const { target, header, items } = yield* readExistingForWrite(
          input.threadId,
          input.checklistId,
        );
        const removeSet = new Set(input.itemIds);
        const existing = byId(items);
        for (const itemId of removeSet) {
          if (!existing.has(itemId)) {
            return yield* new ThreadChecklistError({ code: "item_not_found" });
          }
        }
        const children = items.filter(
          (item) => item.parentId != null && removeSet.has(item.parentId),
        );
        if (single) {
          const expected = new Set(single.expectedSubtaskIds);
          if (
            (single.expectedSubtaskIds === undefined &&
              items.some((item) => removeSet.has(item.id) && item.parentId != null)) ||
            children.length !== expected.size ||
            children.some((child) => !expected.has(child.id))
          ) {
            return yield* new ThreadChecklistError({
              code: "invalid_input",
              reason: "subtasks_changed",
            });
          }
        }
        for (const child of children) removeSet.add(child.id);
        const written = yield* writeChecklistInTx({
          threadId: input.threadId,
          target,
          title: header.title,
          items: items.filter((item) => !removeSet.has(item.id)),
          legacyRemoval:
            single?.legacyUndoItemId === undefined
              ? undefined
              : existing.get(single.legacyUndoItemId),
          now: yield* nowIso(),
        });
        return { ...written, removedItemIds: [...removeSet] };
      }),
    );
  });

  const removeItem = Effect.fn("ThreadChecklistService.removeItem")(function* (
    input: ThreadChecklistRemoveItemInput,
    options?: { readonly legacyUndo: boolean },
  ) {
    const result = yield* removeItems(
      {
        threadId: input.threadId,
        ...(input.checklistId !== undefined ? { checklistId: input.checklistId } : {}),
        itemIds: [input.itemId],
      },
      options || input.expectedSubtaskIds !== undefined
        ? {
            ...(input.expectedSubtaskIds !== undefined
              ? { expectedSubtaskIds: input.expectedSubtaskIds }
              : {}),
            ...(options?.legacyUndo ? { legacyUndoItemId: input.itemId } : {}),
          }
        : undefined,
    );
    return result.checklist;
  });

  const reorderItems = Effect.fn("ThreadChecklistService.reorderItems")(function* (
    input: ThreadChecklistReorderItemsInput,
  ) {
    return yield* runWrite(
      Effect.gen(function* () {
        const { target, header, items } = yield* readExistingForWrite(
          input.threadId,
          input.checklistId,
        );
        const existingById = byId(items);
        const now = yield* nowIso();
        const seen = new Set<string>();
        const reordered: Array<ThreadChecklistItem> = [];

        for (const entry of input.order) {
          if (seen.has(entry.itemId)) {
            return yield* new ThreadChecklistError({ code: "duplicate_item_id" });
          }
          const item = existingById.get(entry.itemId);
          if (item === undefined) {
            return yield* new ThreadChecklistError({ code: "item_not_found" });
          }
          seen.add(entry.itemId);
          const nextSection =
            entry.section !== undefined ? normalizeOptionalText(entry.section) : item.section;
          reordered.push({
            ...item,
            section: nextSection,
            updatedAt: nextSection !== item.section ? now : item.updatedAt,
          });
        }

        // Keep any concurrently added items not present in `order` so concurrent edits never drop items.
        for (const item of items) {
          if (!seen.has(item.id)) {
            reordered.push(item);
          }
        }

        return yield* writeChecklistInTx({
          threadId: input.threadId,
          target,
          title: header.title,
          items: settleListedThreadChecklistOrder(reordered, existingById),
          now,
        });
      }),
    );
  });

  const setTitle = Effect.fn("ThreadChecklistService.setTitle")(function* (
    input: ThreadChecklistSetTitleInput,
  ) {
    return yield* runWrite(
      Effect.gen(function* () {
        yield* requireActiveThread(input.threadId);
        const now = yield* nowIso();
        const target = yield* resolveWriteTarget(input.threadId, input.checklistId, {
          create: true,
        });
        const existingItems =
          target.existingHeader === null
            ? []
            : yield* readItems(input.threadId, target.checklistId);
        return yield* writeChecklistInTx({
          threadId: input.threadId,
          target,
          title: input.title.trim(),
          items: existingItems,
          now,
        });
      }),
    );
  });

  const clear = Effect.fn("ThreadChecklistService.clear")(function* (
    threadId: ThreadId,
    checklistId?: string,
  ) {
    const cleared = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireActiveThread(threadId);
          const header = findHeader(yield* readHeaders(threadId), checklistId);
          if (header === null) {
            return null;
          }
          yield* sql`
            DELETE FROM jones_thread_checklist_items
            WHERE thread_id = ${threadId} AND checklist_id = ${header.checklist_id}
          `;
          yield* sql`
            DELETE FROM jones_thread_checklists
            WHERE thread_id = ${threadId} AND checklist_id = ${header.checklist_id}
          `;
          return header.checklist_id;
        }),
      )
      .pipe(Effect.mapError(mapStorageError));

    if (cleared !== null) {
      recentlyRemoved.delete(recoveryKey(threadId, cleared));
      yield* publish(threadId);
      return { threadId, cleared: true, checklistId: cleared } satisfies ThreadChecklistClearResult;
    }
    return { threadId, cleared: false } satisfies ThreadChecklistClearResult;
  });

  return ThreadChecklistService.of({
    get,
    list,
    listForExistingThread,
    getForExistingThread,
    subscribe,
    create,
    upsert,
    addItem,
    addItems,
    updateItem,
    updateItems,
    removeItem,
    removeItems,
    reorderItems,
    setTitle,
    clear,
  });
});

export const layer = Layer.effect(ThreadChecklistService, make);
