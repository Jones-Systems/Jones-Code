import {
  IsoDateTime,
  THREAD_CHECKLIST_MAX_ITEMS,
  ThreadChecklist,
  type ThreadChecklistAddItemInput,
  type ThreadChecklistClearResult,
  ThreadChecklistError,
  type ThreadChecklistEvent,
  type ThreadChecklistItem,
  type ThreadChecklistItemDraft,
  type ThreadChecklistItemStatus,
  type ThreadChecklistReorderItemsInput,
  type ThreadChecklistSetTitleInput,
  type ThreadChecklistUpdateItemInput,
  type ThreadChecklistUpsertInput,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

const DEFAULT_CHECKLIST_TITLE = "Checklist";

interface ChecklistRow {
  readonly thread_id: string;
  readonly title: string;
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface ChecklistItemRow {
  readonly thread_id: string;
  readonly item_id: string;
  readonly text: string;
  readonly status: ThreadChecklistItemStatus;
  readonly section: string | null;
  readonly note: string | null;
  readonly position: number;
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
}

export interface ThreadChecklistBatchAddInput {
  readonly threadId: ThreadId;
  readonly title?: string;
  readonly items: ReadonlyArray<ThreadChecklistItemDraft>;
}

export interface ThreadChecklistBatchUpdateInput {
  readonly threadId: ThreadId;
  readonly updates: ReadonlyArray<ThreadChecklistItemPatch>;
}

export interface ThreadChecklistBatchRemoveInput {
  readonly threadId: ThreadId;
  readonly itemIds: ReadonlyArray<string>;
}

export class ThreadChecklistService extends Context.Service<
  ThreadChecklistService,
  {
    readonly get: (
      threadId: ThreadId,
    ) => Effect.Effect<ThreadChecklist | null, ThreadChecklistError>;
    readonly getForExistingThread: (
      threadId: ThreadId,
    ) => Effect.Effect<ThreadChecklist | null, ThreadChecklistError>;
    readonly subscribe: (
      threadId: ThreadId,
    ) => Stream.Stream<ThreadChecklistEvent, ThreadChecklistError>;
    readonly upsert: (
      input: ThreadChecklistUpsertInput,
    ) => Effect.Effect<ThreadChecklist, ThreadChecklistError>;
    readonly addItem: (
      input: ThreadChecklistAddItemInput,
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
    readonly removeItem: (input: {
      readonly threadId: ThreadId;
      readonly itemId: string;
    }) => Effect.Effect<ThreadChecklist, ThreadChecklistError>;
    readonly removeItems: (
      input: ThreadChecklistBatchRemoveInput,
    ) => Effect.Effect<ThreadChecklist, ThreadChecklistError>;
    readonly reorderItems: (
      input: ThreadChecklistReorderItemsInput,
    ) => Effect.Effect<ThreadChecklist, ThreadChecklistError>;
    readonly setTitle: (
      input: ThreadChecklistSetTitleInput,
    ) => Effect.Effect<ThreadChecklist, ThreadChecklistError>;
    readonly clear: (
      threadId: ThreadId,
    ) => Effect.Effect<ThreadChecklistClearResult, ThreadChecklistError>;
  }
>()("t3/jones/threadChecklists/ThreadChecklistService") {}

const isThreadChecklistError = Schema.is(ThreadChecklistError);
const encodeChecklistSnapshot = Schema.encodeSync(
  Schema.fromJsonString(Schema.NullOr(ThreadChecklist)),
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
  text: row.text,
  status: row.status,
  section: row.section,
  note: row.note,
  position: row.position,
  createdAt: IsoDateTime.make(row.created_at),
  updatedAt: IsoDateTime.make(row.updated_at),
  completedAt: row.completed_at === null ? null : IsoDateTime.make(row.completed_at),
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const events = yield* PubSub.sliding<ThreadId>(256);

  const generateItemId = Effect.fnUntraced(function* () {
    const id = yield* random.uuidV4();
    return `cli_${id.replace(/-/g, "").slice(0, 16)}`;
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

  const readChecklistRow = Effect.fnUntraced(function* (threadId: ThreadId) {
    const rows = yield* sql<ChecklistRow>`
      SELECT thread_id, title, revision, created_at, updated_at
      FROM jones_thread_checklists
      WHERE thread_id = ${threadId}
      LIMIT 1
    `;
    return rows[0] ?? null;
  });

  const readChecklistItems = Effect.fnUntraced(function* (threadId: ThreadId) {
    const rows = yield* sql<ChecklistItemRow>`
      SELECT thread_id, item_id, text, status, section, note, position, created_at, updated_at, completed_at
      FROM jones_thread_checklist_items
      WHERE thread_id = ${threadId}
      ORDER BY position ASC, item_id ASC
    `;
    return rows.map(rowToItem);
  });

  const readChecklistInTx = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (!(yield* hasActiveThread(threadId))) {
      return null;
    }
    const header = yield* readChecklistRow(threadId);
    if (header === null) {
      return null;
    }
    const items = yield* readChecklistItems(threadId);
    return {
      threadId,
      title: header.title,
      items,
      revision: header.revision,
      createdAt: IsoDateTime.make(header.created_at),
      updatedAt: IsoDateTime.make(header.updated_at),
    } satisfies ThreadChecklist;
  });

  const writeChecklistInTx = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly title: string;
    readonly existingHeader: ChecklistRow | null;
    readonly items: ReadonlyArray<ThreadChecklistItem>;
    readonly now: IsoDateTime;
  }) {
    if (input.items.length > THREAD_CHECKLIST_MAX_ITEMS) {
      return yield* new ThreadChecklistError({ code: "max_items_exceeded" });
    }
    const revision = input.existingHeader === null ? 1 : input.existingHeader.revision + 1;
    const createdAt =
      input.existingHeader === null ? input.now : IsoDateTime.make(input.existingHeader.created_at);

    if (input.existingHeader === null) {
      yield* sql`
        INSERT INTO jones_thread_checklists (thread_id, title, revision, created_at, updated_at)
        VALUES (${input.threadId}, ${input.title}, ${revision}, ${createdAt}, ${input.now})
      `;
    } else {
      yield* sql`
        UPDATE jones_thread_checklists
        SET title = ${input.title}, revision = ${revision}, updated_at = ${input.now}
        WHERE thread_id = ${input.threadId}
      `;
    }

    yield* sql`DELETE FROM jones_thread_checklist_items WHERE thread_id = ${input.threadId}`;
    const normalizedItems: Array<ThreadChecklistItem> = [];
    const seenIds = new Set<string>();
    for (let index = 0; index < input.items.length; index += 1) {
      const item = input.items[index]!;
      if (seenIds.has(item.id)) {
        return yield* new ThreadChecklistError({ code: "duplicate_item_id" });
      }
      seenIds.add(item.id);
      const normalized: ThreadChecklistItem = {
        ...item,
        position: index,
      };
      normalizedItems.push(normalized);
      yield* sql`
        INSERT INTO jones_thread_checklist_items (
          thread_id,
          item_id,
          text,
          status,
          section,
          note,
          position,
          created_at,
          updated_at,
          completed_at
        )
        VALUES (
          ${input.threadId},
          ${normalized.id},
          ${normalized.text},
          ${normalized.status},
          ${normalized.section},
          ${normalized.note},
          ${normalized.position},
          ${normalized.createdAt},
          ${normalized.updatedAt},
          ${normalized.completedAt}
        )
      `;
    }

    return {
      threadId: input.threadId,
      title: input.title,
      items: normalizedItems,
      revision,
      createdAt,
      updatedAt: input.now,
    } satisfies ThreadChecklist;
  });

  const publish = (threadId: ThreadId) => PubSub.publish(events, threadId);

  const get = Effect.fn("ThreadChecklistService.get")(function* (threadId: ThreadId) {
    return yield* sql
      .withTransaction(readChecklistInTx(threadId))
      .pipe(NodeSqliteClient.readOnly, Effect.mapError(mapStorageError));
  });

  const getForExistingThread = Effect.fn("ThreadChecklistService.getForExistingThread")(function* (
    threadId: ThreadId,
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireActiveThread(threadId);
          const header = yield* readChecklistRow(threadId);
          if (header === null) {
            return null;
          }
          const items = yield* readChecklistItems(threadId);
          return {
            threadId,
            title: header.title,
            items,
            revision: header.revision,
            createdAt: IsoDateTime.make(header.created_at),
            updatedAt: IsoDateTime.make(header.updated_at),
          } satisfies ThreadChecklist;
        }),
      )
      .pipe(NodeSqliteClient.readOnly, Effect.mapError(mapStorageError));
  });

  const subscribe = (
    threadId: ThreadId,
  ): Stream.Stream<ThreadChecklistEvent, ThreadChecklistError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading the initial snapshot so mutations committed during startup are never dropped.
        const subscription = yield* PubSub.subscribe(events);
        const initial = yield* get(threadId);
        let lastSerialized = encodeChecklistSnapshot(initial);

        const updates = Stream.fromSubscription(subscription).pipe(
          Stream.filter((changedThreadId) => changedThreadId === threadId),
          // Re-read authoritative state on every notification so clear-then-recreate or sliding drops never leave viewers stale.
          Stream.mapEffect(() => get(threadId)),
          Stream.filter((next) => {
            const serialized = encodeChecklistSnapshot(next);
            if (serialized === lastSerialized) {
              return false;
            }
            lastSerialized = serialized;
            return true;
          }),
          Stream.map((checklist): ThreadChecklistEvent => ({
            type: "snapshot" as const,
            threadId,
            checklist,
          })),
        );

        const initialEvent: ThreadChecklistEvent = {
          type: "snapshot",
          threadId,
          checklist: initial,
        };
        return Stream.concat(Stream.make(initialEvent), updates);
      }),
    );

  const upsert = Effect.fn("ThreadChecklistService.upsert")(function* (
    input: ThreadChecklistUpsertInput,
  ) {
    const checklist = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireActiveThread(input.threadId);
          const now = yield* nowIso();
          const existingHeader = yield* readChecklistRow(input.threadId);
          const existingItems =
            existingHeader === null ? [] : yield* readChecklistItems(input.threadId);
          const existingById = new Map(existingItems.map((item) => [item.id, item] as const));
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
                (candidate) =>
                  !usedExistingIds.has(candidate.id) && !seenDraftIds.has(candidate.id),
              );
              if (matched !== undefined) {
                usedExistingIds.add(matched.id);
              }
            }

            let itemId = draft.id ?? matched?.id;
            if (itemId === undefined) {
              do {
                itemId = yield* generateItemId();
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

            nextItems.push({
              id: itemId,
              text,
              status,
              section,
              note,
              position: index,
              createdAt: matched?.createdAt ?? now,
              updatedAt: now,
              completedAt,
            });
          }

          const title = input.title?.trim() || existingHeader?.title || DEFAULT_CHECKLIST_TITLE;
          return yield* writeChecklistInTx({
            threadId: input.threadId,
            title,
            existingHeader,
            items: nextItems,
            now,
          });
        }),
      )
      .pipe(Effect.mapError(mapStorageError));

    yield* publish(input.threadId);
    return checklist;
  });

  const addItems = Effect.fn("ThreadChecklistService.addItems")(function* (
    input: ThreadChecklistBatchAddInput,
  ) {
    const checklist = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireActiveThread(input.threadId);
          const now = yield* nowIso();
          const existingHeader = yield* readChecklistRow(input.threadId);
          const existingItems =
            existingHeader === null ? [] : yield* readChecklistItems(input.threadId);
          const existingIds = new Set(existingItems.map((item) => item.id));

          const appended: Array<ThreadChecklistItem> = [];
          for (const draft of input.items) {
            const itemId = draft.id ?? (yield* generateItemId());
            if (existingIds.has(itemId)) {
              return yield* new ThreadChecklistError({ code: "duplicate_item_id" });
            }
            existingIds.add(itemId);
            const status: ThreadChecklistItemStatus = draft.status ?? "open";
            appended.push({
              id: itemId,
              text: draft.text.trim(),
              status,
              section: normalizeOptionalText(draft.section),
              note: normalizeOptionalText(draft.note),
              position: existingItems.length + appended.length,
              createdAt: now,
              updatedAt: now,
              completedAt: status === "done" ? now : null,
            });
          }

          const title = input.title?.trim() || existingHeader?.title || DEFAULT_CHECKLIST_TITLE;
          return yield* writeChecklistInTx({
            threadId: input.threadId,
            title,
            existingHeader,
            items: [...existingItems, ...appended],
            now,
          });
        }),
      )
      .pipe(Effect.mapError(mapStorageError));

    yield* publish(input.threadId);
    return checklist;
  });

  const addItem = Effect.fn("ThreadChecklistService.addItem")(function* (
    input: ThreadChecklistAddItemInput,
  ) {
    const checklist = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireActiveThread(input.threadId);
          const now = yield* nowIso();
          const existingHeader = yield* readChecklistRow(input.threadId);
          const existingItems =
            existingHeader === null ? [] : yield* readChecklistItems(input.threadId);
          const itemId = input.id ?? (yield* generateItemId());
          if (existingItems.some((item) => item.id === itemId)) {
            return yield* new ThreadChecklistError({ code: "duplicate_item_id" });
          }
          const status: ThreadChecklistItemStatus = input.status ?? "open";
          const newItem: ThreadChecklistItem = {
            id: itemId,
            text: input.text.trim(),
            status,
            section: normalizeOptionalText(input.section),
            note: normalizeOptionalText(input.note),
            position: existingItems.length,
            createdAt: now,
            updatedAt: now,
            completedAt: status === "done" ? now : null,
          };
          const nextItems = [...existingItems];
          const insertAt =
            input.position === undefined
              ? nextItems.length
              : Math.min(Math.max(0, input.position), nextItems.length);
          nextItems.splice(insertAt, 0, newItem);

          const title = input.title?.trim() || existingHeader?.title || DEFAULT_CHECKLIST_TITLE;
          return yield* writeChecklistInTx({
            threadId: input.threadId,
            title,
            existingHeader,
            items: nextItems,
            now,
          });
        }),
      )
      .pipe(Effect.mapError(mapStorageError));

    yield* publish(input.threadId);
    return checklist;
  });

  const updateItems = Effect.fn("ThreadChecklistService.updateItems")(function* (
    input: ThreadChecklistBatchUpdateInput,
  ) {
    const checklist = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireActiveThread(input.threadId);
          const existingHeader = yield* readChecklistRow(input.threadId);
          if (existingHeader === null) {
            return yield* new ThreadChecklistError({ code: "checklist_not_found" });
          }
          const existingItems = yield* readChecklistItems(input.threadId);
          const now = yield* nowIso();
          const patchById = new Map<string, ThreadChecklistItemPatch>();
          for (const patch of input.updates) {
            patchById.set(patch.itemId, patch);
          }

          const existingIds = new Set(existingItems.map((item) => item.id));
          for (const itemId of patchById.keys()) {
            if (!existingIds.has(itemId)) {
              return yield* new ThreadChecklistError({ code: "item_not_found" });
            }
          }

          const nextItems = existingItems.map((item) => {
            const patch = patchById.get(item.id);
            if (patch === undefined) return item;
            const nextStatus = patch.status ?? item.status;
            const nextCompletedAt =
              nextStatus === "done"
                ? item.status === "done" && item.completedAt !== null
                  ? item.completedAt
                  : now
                : null;
            return {
              ...item,
              text: patch.text !== undefined ? patch.text.trim() : item.text,
              status: nextStatus,
              section:
                patch.section !== undefined ? normalizeOptionalText(patch.section) : item.section,
              note: patch.note !== undefined ? normalizeOptionalText(patch.note) : item.note,
              updatedAt: now,
              completedAt: nextCompletedAt,
            };
          });

          return yield* writeChecklistInTx({
            threadId: input.threadId,
            title: existingHeader.title,
            existingHeader,
            items: nextItems,
            now,
          });
        }),
      )
      .pipe(Effect.mapError(mapStorageError));

    yield* publish(input.threadId);
    return checklist;
  });

  const updateItem = Effect.fn("ThreadChecklistService.updateItem")(function* (
    input: ThreadChecklistUpdateItemInput,
  ) {
    return yield* updateItems({
      threadId: input.threadId,
      updates: [
        {
          itemId: input.itemId,
          ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.section !== undefined ? { section: input.section } : {}),
          ...(input.note !== undefined ? { note: input.note } : {}),
        },
      ],
    });
  });

  const removeItems = Effect.fn("ThreadChecklistService.removeItems")(function* (
    input: ThreadChecklistBatchRemoveInput,
  ) {
    const checklist = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireActiveThread(input.threadId);
          const existingHeader = yield* readChecklistRow(input.threadId);
          if (existingHeader === null) {
            return yield* new ThreadChecklistError({ code: "checklist_not_found" });
          }
          const existingItems = yield* readChecklistItems(input.threadId);
          const removeSet = new Set(input.itemIds);
          const existingIds = new Set(existingItems.map((item) => item.id));
          for (const itemId of removeSet) {
            if (!existingIds.has(itemId)) {
              return yield* new ThreadChecklistError({ code: "item_not_found" });
            }
          }
          const now = yield* nowIso();
          const remaining = existingItems.filter((item) => !removeSet.has(item.id));
          return yield* writeChecklistInTx({
            threadId: input.threadId,
            title: existingHeader.title,
            existingHeader,
            items: remaining,
            now,
          });
        }),
      )
      .pipe(Effect.mapError(mapStorageError));

    yield* publish(input.threadId);
    return checklist;
  });

  const removeItem = Effect.fn("ThreadChecklistService.removeItem")(function* (input: {
    readonly threadId: ThreadId;
    readonly itemId: string;
  }) {
    return yield* removeItems({ threadId: input.threadId, itemIds: [input.itemId] });
  });

  const reorderItems = Effect.fn("ThreadChecklistService.reorderItems")(function* (
    input: ThreadChecklistReorderItemsInput,
  ) {
    const checklist = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireActiveThread(input.threadId);
          const existingHeader = yield* readChecklistRow(input.threadId);
          if (existingHeader === null) {
            return yield* new ThreadChecklistError({ code: "checklist_not_found" });
          }
          const existingItems = yield* readChecklistItems(input.threadId);
          const byId = new Map(existingItems.map((item) => [item.id, item] as const));
          const now = yield* nowIso();
          const seen = new Set<string>();
          const reordered: Array<ThreadChecklistItem> = [];

          for (const entry of input.order) {
            if (seen.has(entry.itemId)) {
              return yield* new ThreadChecklistError({ code: "duplicate_item_id" });
            }
            const item = byId.get(entry.itemId);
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
          for (const item of existingItems) {
            if (!seen.has(item.id)) {
              reordered.push(item);
            }
          }

          return yield* writeChecklistInTx({
            threadId: input.threadId,
            title: existingHeader.title,
            existingHeader,
            items: reordered,
            now,
          });
        }),
      )
      .pipe(Effect.mapError(mapStorageError));

    yield* publish(input.threadId);
    return checklist;
  });

  const setTitle = Effect.fn("ThreadChecklistService.setTitle")(function* (
    input: ThreadChecklistSetTitleInput,
  ) {
    const checklist = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireActiveThread(input.threadId);
          const now = yield* nowIso();
          const existingHeader = yield* readChecklistRow(input.threadId);
          const existingItems =
            existingHeader === null ? [] : yield* readChecklistItems(input.threadId);
          return yield* writeChecklistInTx({
            threadId: input.threadId,
            title: input.title.trim(),
            existingHeader,
            items: existingItems,
            now,
          });
        }),
      )
      .pipe(Effect.mapError(mapStorageError));

    yield* publish(input.threadId);
    return checklist;
  });

  const clear = Effect.fn("ThreadChecklistService.clear")(function* (threadId: ThreadId) {
    const cleared = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireActiveThread(threadId);
          const existingHeader = yield* readChecklistRow(threadId);
          if (existingHeader === null) {
            return false;
          }
          yield* sql`DELETE FROM jones_thread_checklist_items WHERE thread_id = ${threadId}`;
          yield* sql`DELETE FROM jones_thread_checklists WHERE thread_id = ${threadId}`;
          return true;
        }),
      )
      .pipe(Effect.mapError(mapStorageError));

    if (cleared) {
      yield* publish(threadId);
    }
    return { threadId, cleared } satisfies ThreadChecklistClearResult;
  });

  return ThreadChecklistService.of({
    get,
    getForExistingThread,
    subscribe,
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
