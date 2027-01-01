import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  ThreadChecklistError,
  threadChecklistsFromSnapshot,
  type ThreadChecklist,
  type ThreadChecklistAddItemInput,
  type ThreadChecklistItemDraft,
  type ThreadChecklistItem,
  type ThreadChecklistItemStatus,
  type ThreadChecklistRemoveItemInput,
} from "@t3tools/contracts/jones/threadChecklist";
import {
  applyThreadChecklistItemChange,
  settleThreadChecklistOrder,
} from "@t3tools/contracts/jones/threadChecklistOrdering";
import { THREAD_CHECKLIST_RPC_METHODS } from "@t3tools/contracts/jones/threadChecklistRpc";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Stream from "effect/Stream";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { requestGuarded } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createEnvironmentRpcCommand } from "../state/runtime.ts";
import { createLiveEnvironmentRpcSubscriptionAtomFamily } from "./liveSubscription.ts";

export const supportsThreadChecklists = (
  environment: Pick<ExecutionEnvironmentDescriptor, "capabilities"> | null | undefined,
): boolean => environment?.capabilities?.supportsThreadChecklists === true;

/** Several named checklists per thread, `threadChecklist.create` and chat checklist cards. */
export const supportsMultipleThreadChecklists = (
  environment: Pick<ExecutionEnvironmentDescriptor, "capabilities"> | null | undefined,
): boolean =>
  supportsThreadChecklists(environment) &&
  environment?.capabilities?.supportsMultipleThreadChecklists === true;

export const supportsEnhancedThreadChecklists = (
  environment: Pick<ExecutionEnvironmentDescriptor, "capabilities"> | null | undefined,
): boolean =>
  supportsThreadChecklists(environment) &&
  environment?.capabilities?.supportsEnhancedThreadChecklists === true;

export const supportsThreadChecklistSubtasks = (
  environment: Pick<ExecutionEnvironmentDescriptor, "capabilities"> | null | undefined,
): boolean =>
  supportsEnhancedThreadChecklists(environment) &&
  environment?.capabilities?.supportsThreadChecklistSubtasks === true;

const unavailable = () => new ThreadChecklistError({ code: "storage_unavailable" });

const validateChecklistSession =
  (supports: typeof supportsThreadChecklists) => (session: RpcSession) =>
    session.initialConfig.pipe(
      Effect.mapError(unavailable),
      Effect.flatMap(({ environment }) =>
        supports(environment) ? Effect.void : Effect.fail(unavailable()),
      ),
    );

const validateSession = validateChecklistSession(supportsThreadChecklists);
const validateSubtaskSession = validateChecklistSession(supportsThreadChecklistSubtasks);
const validateEnhancedSession = validateChecklistSession(supportsEnhancedThreadChecklists);

// A reconnect can replace the server between opening an editor and saving.
// Do not let an older decoder silently discard a details-only edit.
const requiresEnhanced = (item: Pick<ThreadChecklistItemDraft, "status" | "details">) =>
  item.status === "needs_you" || item.details !== undefined;

const validateItems = (
  items: readonly Pick<ThreadChecklistItemDraft, "parentId" | "status" | "details">[],
) =>
  items.some((item) => item.parentId !== undefined)
    ? validateSubtaskSession
    : items.some(requiresEnhanced)
      ? validateEnhancedSession
      : validateSession;

export function indexChecklistSubtasks(items: readonly ThreadChecklistItem[]) {
  const children = new Map<string, ThreadChecklistItem[]>();
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const item of items) {
    if (item.parentId == null) continue;
    const siblings = children.get(item.parentId) ?? [];
    siblings.push(item);
    children.set(item.parentId, siblings);
  }
  return { children, byId };
}

export type ThreadChecklistFilter = "all" | ThreadChecklistItemStatus;

export const checklistStatusOrder: ReadonlyArray<ThreadChecklistItemStatus> = [
  "needs_you",
  "blocked",
  "open",
  "waiting",
  "done",
];

export interface ThreadChecklistSectionGroup {
  readonly key: string;
  readonly section: string | null;
  readonly items: ReadonlyArray<ThreadChecklistItem>;
  readonly doneCount: number;
}

export function nextToggledChecklistStatus(
  status: ThreadChecklistItemStatus,
): ThreadChecklistItemStatus {
  return status === "done" ? "open" : "done";
}

export function filterThreadChecklistItems(
  items: ReadonlyArray<ThreadChecklistItem>,
  filter: ThreadChecklistFilter,
): ReadonlyArray<ThreadChecklistItem> {
  return filter === "all" ? items : items.filter((item) => item.status === filter);
}

export function groupChecklistByStatus(items: ReadonlyArray<ThreadChecklistItem>) {
  return checklistStatusOrder.flatMap((status) => {
    const members = filterThreadChecklistItems(items, status);
    return members.length ? [{ key: `status:${status}`, status, items: members }] : [];
  });
}

export function groupThreadChecklistItems(
  items: ReadonlyArray<ThreadChecklistItem>,
): ReadonlyArray<ThreadChecklistSectionGroup> {
  const groups = new Map<string, { section: string | null; items: Array<ThreadChecklistItem> }>();
  for (const item of items) {
    const key = item.section === null ? "__unsectioned__" : `section:${item.section}`;
    const existing = groups.get(key);
    if (existing !== undefined) {
      existing.items.push(item);
    } else {
      groups.set(key, { section: item.section, items: [item] });
    }
  }
  const result: Array<ThreadChecklistSectionGroup> = [];
  for (const [key, group] of groups) {
    result.push({
      key,
      section: group.section,
      items: group.items,
      doneCount: group.items.filter((item) => item.status === "done").length,
    });
  }
  return result;
}

export function distinctChecklistSections(
  items: ReadonlyArray<ThreadChecklistItem>,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const sections: Array<string> = [];
  for (const item of items) {
    if (item.section !== null && !seen.has(item.section)) {
      seen.add(item.section);
      sections.push(item.section);
    }
  }
  return sections;
}

/** Items in on-screen order: sections in first-seen order, each section's items in stored order. */
function threadChecklistVisualOrder<T extends ThreadChecklistItem>(
  items: ReadonlyArray<T>,
): Array<T> {
  return groupThreadChecklistItems(items).flatMap((group) => group.items as ReadonlyArray<T>);
}

const isDone = (item: ThreadChecklistItem) => item.status === "done";

/**
 * One keyboard step for an item. Unfinished items move among the unfinished items of their
 * section and done items among the done items, so a step never lands a done item above work
 * still to do. Past the edge of its section an item crosses into the neighbouring section.
 * Returns null when the item cannot move that way.
 */
export function moveThreadChecklistItem<T extends ThreadChecklistItem>(
  items: ReadonlyArray<T>,
  itemId: string,
  direction: -1 | 1,
): Array<T> | null {
  const groups = groupThreadChecklistItems(items).map((group) => ({
    section: group.section,
    items: [...(group.items as ReadonlyArray<T>)],
  }));
  const groupIndex = groups.findIndex((group) => group.items.some((item) => item.id === itemId));
  if (groupIndex === -1) return null;
  const group = groups[groupIndex]!;
  const item = group.items.find((entry) => entry.id === itemId)!;
  const lane = group.items.filter(
    (entry) =>
      (entry.parentId ?? null) === (item.parentId ?? null) && isDone(entry) === isDone(item),
  );
  const laneTarget = lane.findIndex((entry) => entry.id === itemId) + direction;

  if (laneTarget >= 0 && laneTarget < lane.length) {
    const from = group.items.indexOf(item);
    const to = group.items.indexOf(lane[laneTarget]!);
    group.items[from] = group.items[to]!;
    group.items[to] = item;
    return settleThreadChecklistOrder(groups.flatMap((entry) => entry.items));
  }

  if (item.parentId != null) return null;
  const neighbour = groups[groupIndex + direction];
  if (neighbour === undefined) return null;
  group.items = group.items.filter((entry) => entry.id !== itemId);
  const moved = { ...item, section: neighbour.section };
  const roots = neighbour.items.filter((entry) => entry.parentId == null);
  const unfinished = roots.filter((entry) => !isDone(entry));
  const done = roots.filter(isDone);
  const targetLane = isDone(item) ? done : unfinished;
  if (direction === 1) targetLane.unshift(moved);
  else targetLane.push(moved);
  neighbour.items = [
    ...unfinished,
    ...done,
    ...neighbour.items.filter((entry) => entry.parentId != null),
  ];
  return settleThreadChecklistOrder(groups.flatMap((entry) => entry.items));
}

/**
 * The order a drag produces when `activeId` is dropped on `overId`: it joins the target's
 * section, and done items stay below unfinished ones. Null when nothing would change.
 */
export function planThreadChecklistDrop<T extends ThreadChecklistItem>(
  items: ReadonlyArray<T>,
  activeId: string,
  overId: string,
): Array<T> | null {
  if (activeId === overId) return null;
  const visual = threadChecklistVisualOrder(items);
  const from = visual.findIndex((entry) => entry.id === activeId);
  const target = visual.find((entry) => entry.id === overId);
  if (from === -1 || !target) return null;
  const parentId = visual[from]!.parentId;
  if (parentId != null && parentId !== target.parentId) return null;
  const to =
    parentId == null && target.parentId != null
      ? visual.findIndex((entry) => entry.id === target.parentId)
      : visual.indexOf(target);
  if (to === -1 || from === to) return null;
  const moved = [...visual];
  const [active] = moved.splice(from, 1);
  moved.splice(to, 0, { ...active!, section: visual[to]!.section });
  const settled = settleThreadChecklistOrder(moved);
  const unchanged =
    settled.length === visual.length &&
    settled.every(
      (entry, index) => entry.id === visual[index]!.id && entry.section === visual[index]!.section,
    );
  return unchanged ? null : settled;
}

/**
 * Applies pending check/uncheck choices on top of the last synced items with the server's
 * ordering rules, so a checked item drops to the bottom of its section right away.
 */
export function applyOptimisticThreadChecklistStatuses<T extends ThreadChecklistItem>(
  items: ReadonlyArray<T>,
  statuses: ReadonlyMap<string, ThreadChecklistItemStatus>,
): ReadonlyArray<T> {
  let working: ReadonlyArray<T> = items;
  for (const [itemId, status] of statuses) {
    const item = working.find((entry) => entry.id === itemId);
    if (item === undefined || item.status === status) continue;
    working = applyThreadChecklistItemChange(working, { ...item, status });
  }
  return working;
}

/** Picks the selected checklist, falling back to the primary (first) one. */
export function selectThreadChecklist(
  checklists: ReadonlyArray<ThreadChecklist>,
  checklistId: string | null | undefined,
): ThreadChecklist | null {
  return (
    (checklistId == null
      ? undefined
      : checklists.find((checklist) => checklist.checklistId === checklistId)) ??
    checklists[0] ??
    null
  );
}

/** Longer than a double press, shorter than moving a finger to another row. */
const CHECKLIST_REPEAT_PRESS_MS = 400;

/**
 * Ticking or removing an item moves the rows below it up, so the second half of a double press
 * lands on a different item. Drops presses that come that soon after a press or a row leaving.
 */
export function createChecklistRowPresses(now: () => number = () => performance.now()) {
  let repeatsUntil = -Infinity;
  const rowsMoved = () => {
    repeatsUntil = now() + CHECKLIST_REPEAT_PRESS_MS;
  };
  return {
    /** Whether a press is one of its own, not the rest of a double press. */
    accept: (): boolean => {
      if (now() < repeatsUntil) return false;
      rowsMoved();
      return true;
    },
    rowsMoved,
  };
}

/** The checklist a write named, as the server holds it now; fails with `error` when there is none. */
const currentThreadChecklist = Effect.fnUntraced(function* (
  input: {
    readonly threadId: ThreadId;
    readonly checklistId?: string;
    readonly acceptsEnhancedChecklist?: boolean;
  },
  error: ThreadChecklistError,
) {
  const snapshot = yield* requestGuarded(
    THREAD_CHECKLIST_RPC_METHODS.get,
    {
      threadId: input.threadId,
      ...(input.acceptsEnhancedChecklist ? { acceptsEnhancedChecklist: true } : {}),
    },
    { validateSession },
  );
  const checklists = threadChecklistsFromSnapshot(snapshot);
  const checklist =
    input.checklistId === undefined
      ? checklists[0]
      : checklists.find((entry) => entry.checklistId === input.checklistId);
  return checklist ?? (yield* error);
});

const newItemId = Effect.map(
  Effect.all([Clock.currentTimeMillis, Random.next]),
  ([now, random]) => `${now.toString(36)}-${random.toString(36).slice(2, 10)}`,
);

/**
 * Adds an item under an ID chosen here. An add that failed keeps its ID, because its reply may be
 * all that was lost: the same add again names the same item, so the server cannot hold it twice.
 */
export function makeThreadChecklistAddItem() {
  const unconfirmedIds = new Map<string, string>();
  return Effect.fnUntraced(function* (input: ThreadChecklistAddItemInput) {
    // A multiline note may contain the delimiter and look like another field.
    const key = Object.entries(input)
      .map(([name, value]) => `${name}:${String(value).length}:${value}`)
      .join("");
    const id = input.id ?? unconfirmedIds.get(key) ?? (yield* newItemId);
    unconfirmedIds.set(key, id);
    const checklist = yield* requestGuarded(
      THREAD_CHECKLIST_RPC_METHODS.addItem,
      { ...input, id },
      { validateSession: validateItems([input]) },
    ).pipe(
      Effect.catchTags({
        ThreadChecklistError: (error) =>
          error.code === "duplicate_item_id" ? currentThreadChecklist(input, error) : error,
      }),
    );
    unconfirmedIds.delete(key);
    return checklist;
  });
}

/** Removes an item. One that is already gone, by a second press or a lost reply, counts as removed. */
export const removeThreadChecklistItem = (input: ThreadChecklistRemoveItemInput) =>
  requestGuarded(THREAD_CHECKLIST_RPC_METHODS.removeItem, input, {
    validateSession:
      input.expectedSubtaskIds !== undefined ? validateSubtaskSession : validateSession,
  }).pipe(
    Effect.catchTags({
      ThreadChecklistError: (error) =>
        error.code === "item_not_found" ? currentThreadChecklist(input, error) : error,
    }),
  );

export function createThreadChecklistAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    subscription: createLiveEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "jones:thread-checklist:subscribe",
      tag: THREAD_CHECKLIST_RPC_METHODS.subscribe,
      idleTtlMs: 30_000,
      transform: (events) =>
        events.pipe(
          Stream.map((event): ReadonlyArray<ThreadChecklist> =>
            threadChecklistsFromSnapshot(event),
          ),
        ),
    }),
    create: createEnvironmentRpcCommand(runtime, {
      label: "jones:thread-checklist:create",
      tag: THREAD_CHECKLIST_RPC_METHODS.create,
      execute: (input) =>
        requestGuarded(THREAD_CHECKLIST_RPC_METHODS.create, input, {
          validateSession: validateItems(input.items ?? []),
        }),
    }),
    addItem: createEnvironmentRpcCommand(runtime, {
      label: "jones:thread-checklist:add-item",
      tag: THREAD_CHECKLIST_RPC_METHODS.addItem,
      execute: makeThreadChecklistAddItem(),
    }),
    updateItem: createEnvironmentRpcCommand(runtime, {
      label: "jones:thread-checklist:update-item",
      tag: THREAD_CHECKLIST_RPC_METHODS.updateItem,
      execute: (input) =>
        requestGuarded(THREAD_CHECKLIST_RPC_METHODS.updateItem, input, {
          validateSession: validateItems([input]),
        }),
    }),
    removeItem: createEnvironmentRpcCommand(runtime, {
      label: "jones:thread-checklist:remove-item",
      tag: THREAD_CHECKLIST_RPC_METHODS.removeItem,
      execute: removeThreadChecklistItem,
    }),
    reorderItems: createEnvironmentRpcCommand(runtime, {
      label: "jones:thread-checklist:reorder-items",
      tag: THREAD_CHECKLIST_RPC_METHODS.reorderItems,
      execute: (input) =>
        requestGuarded(THREAD_CHECKLIST_RPC_METHODS.reorderItems, input, { validateSession }),
    }),
    setTitle: createEnvironmentRpcCommand(runtime, {
      label: "jones:thread-checklist:set-title",
      tag: THREAD_CHECKLIST_RPC_METHODS.setTitle,
      execute: (input) =>
        requestGuarded(THREAD_CHECKLIST_RPC_METHODS.setTitle, input, { validateSession }),
    }),
    clear: createEnvironmentRpcCommand(runtime, {
      label: "jones:thread-checklist:clear",
      tag: THREAD_CHECKLIST_RPC_METHODS.clear,
      execute: (input) =>
        requestGuarded(THREAD_CHECKLIST_RPC_METHODS.clear, input, { validateSession }),
    }),
  };
}
