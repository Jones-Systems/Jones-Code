import type {
  ThreadChecklistItemStatus,
  ThreadChecklistRestorePlacement,
} from "./threadChecklist.ts";

/**
 * Ordering rules shared by the server, clients' optimistic updates and test harnesses.
 *
 * Within a section, unfinished items come first and done items sit at the bottom. Completing an
 * item moves it to the bottom of its section and remembers where it was; reopening it puts it
 * back there. Items keep their sections' slots in the stored order, so sections never jump.
 */
export interface OrderableThreadChecklistItem {
  readonly id: string;
  readonly parentId?: string | null;
  readonly status: ThreadChecklistItemStatus;
  readonly section: string | null;
  readonly restorePlacement?: ThreadChecklistRestorePlacement | null | undefined;
}

const siblings = (a: OrderableThreadChecklistItem, b: OrderableThreadChecklistItem) =>
  a.parentId != null ? a.parentId === b.parentId : b.parentId == null && a.section === b.section;

const isDone = (item: OrderableThreadChecklistItem) => item.status === "done";

const withPlacement = <T extends OrderableThreadChecklistItem>(
  item: T,
  restorePlacement: ThreadChecklistRestorePlacement | null,
): T => ({ ...item, restorePlacement });

/**
 * Stable-partitions every section so its unfinished items precede its done items, keeping the
 * slots each section occupies.
 */
export function settleThreadChecklistOrder<T extends OrderableThreadChecklistItem>(
  items: ReadonlyArray<T>,
): Array<T> {
  const children = new Map<string, Array<T>>();
  const roots = items.filter((item) => {
    if (item.parentId == null) return true;
    const group = children.get(item.parentId) ?? [];
    group.push(item);
    children.set(item.parentId, group);
    return false;
  });
  if (!children.size) return settleSections(roots);
  const result = settleSections(roots).flatMap((root) => {
    const group = children.get(root.id) ?? [];
    const ordered = [...group.filter((child) => !isDone(child)), ...group.filter(isDone)];
    return [
      root,
      ...ordered.map((child) =>
        child.section === root.section ? child : { ...child, section: root.section },
      ),
    ];
  });
  // Keep malformed input intact so the transaction rejects it instead of losing orphan rows.
  return result.length === items.length ? result : [...items];
}

function settleSections<T extends OrderableThreadChecklistItem>(items: ReadonlyArray<T>): Array<T> {
  const slotsBySection = new Map<string | null, Array<number>>();
  const membersBySection = new Map<string | null, Array<T>>();
  items.forEach((item, index) => {
    const slots = slotsBySection.get(item.section);
    if (slots === undefined) {
      slotsBySection.set(item.section, [index]);
      membersBySection.set(item.section, [item]);
    } else {
      slots.push(index);
      membersBySection.get(item.section)!.push(item);
    }
  });
  const result: Array<T> = [...items];
  for (const [section, slots] of slotsBySection) {
    const members = membersBySection.get(section)!;
    const ordered = [...members.filter((item) => !isDone(item)), ...members.filter(isDone)];
    slots.forEach((slot, index) => {
      result[slot] = ordered[index]!;
    });
  }
  return result;
}

/** The placement to remember for an item about to be completed, read from its current spot. */
export function captureThreadChecklistRestorePlacement(
  items: ReadonlyArray<OrderableThreadChecklistItem>,
  itemId: string,
): ThreadChecklistRestorePlacement | null {
  const item = items.find((entry) => entry.id === itemId);
  if (item === undefined) return null;
  const sectionItems = items.filter((entry) => siblings(entry, item));
  const index = sectionItems.findIndex((entry) => entry.id === itemId);
  return { afterItemId: index > 0 ? sectionItems[index - 1]!.id : null, index };
}

/** The stored positions a section's items occupy. */
function sectionSlots(
  items: ReadonlyArray<OrderableThreadChecklistItem>,
  sibling: OrderableThreadChecklistItem,
): Array<number> {
  const slots: Array<number> = [];
  items.forEach((entry, index) => {
    if (siblings(entry, sibling)) slots.push(index);
  });
  return slots;
}

/** Writes a section's members back into the slots the section already occupies. */
function writeSectionOrder<T extends OrderableThreadChecklistItem>(
  items: ReadonlyArray<T>,
  sibling: OrderableThreadChecklistItem,
  ordered: ReadonlyArray<T>,
): Array<T> {
  const result = [...items];
  sectionSlots(items, sibling).forEach((slot, index) => {
    result[slot] = ordered[index]!;
  });
  return result;
}

/**
 * Moves an item after the other items of its section, within the slots the section already
 * occupies, so other sections keep their place.
 */
function moveThreadChecklistItemToSectionEnd<T extends OrderableThreadChecklistItem>(
  items: ReadonlyArray<T>,
  itemId: string,
): Array<T> {
  const item = items.find((entry) => entry.id === itemId);
  if (item === undefined) return [...items];
  const members = items.filter((entry) => siblings(entry, item));
  return writeSectionOrder(items, item, [...members.filter((entry) => entry.id !== itemId), item]);
}

/**
 * Moves an item that has just joined another section after that section's last item. An item
 * whose new section has no other items stays where it is.
 */
function moveThreadChecklistItemIntoSection<T extends OrderableThreadChecklistItem>(
  items: ReadonlyArray<T>,
  itemId: string,
): Array<T> {
  const index = items.findIndex((entry) => entry.id === itemId);
  if (index === -1) return [...items];
  const item = items[index]!;
  const rest = items.filter((_, position) => position !== index);
  let lastIndex = -1;
  rest.forEach((entry, position) => {
    if (siblings(entry, item)) lastIndex = position;
  });
  if (lastIndex === -1) return [...items];
  rest.splice(lastIndex + 1, 0, item);
  return rest;
}

type RestoreTarget =
  | { readonly kind: "start" }
  | { readonly kind: "after"; readonly itemId: string }
  | { readonly kind: "index"; readonly index: number }
  | { readonly kind: "end-of-open" };

/**
 * Puts a reopened item back after its remembered neighbour, following neighbours completed since
 * to their own placements; else at the remembered index; else after the section's unfinished
 * items. The section keeps its slots.
 */
function restoreThreadChecklistItemPlacement<T extends OrderableThreadChecklistItem>(
  items: ReadonlyArray<T>,
  itemId: string,
): Array<T> {
  const item = items.find((entry) => entry.id === itemId);
  if (item === undefined) return [...items];
  const sectionRest = items.filter((entry) => siblings(entry, item) && entry.id !== itemId);
  if (sectionRest.length === 0) return [...items];
  const byId = new Map(sectionRest.map((entry) => [entry.id, entry] as const));
  const openInSection = sectionRest.filter((entry) => !isDone(entry));

  const own = item.restorePlacement ?? null;
  let target: RestoreTarget = { kind: "end-of-open" };
  if (own !== null) {
    let placement = own;
    const visited = new Set<string>([item.id]);
    for (;;) {
      if (placement.afterItemId === null) {
        target = { kind: "start" };
        break;
      }
      const anchor = byId.get(placement.afterItemId);
      if (anchor === undefined || visited.has(anchor.id)) {
        target = { kind: "index", index: own.index };
        break;
      }
      if (!isDone(anchor)) {
        target = { kind: "after", itemId: anchor.id };
        break;
      }
      visited.add(anchor.id);
      const next = anchor.restorePlacement ?? null;
      if (next === null) {
        target = { kind: "index", index: own.index };
        break;
      }
      placement = next;
    }
  }

  if (target.kind === "index") {
    const count = Math.min(target.index, openInSection.length);
    target =
      count === 0 ? { kind: "start" } : { kind: "after", itemId: openInSection[count - 1]!.id };
  } else if (target.kind === "end-of-open") {
    target =
      openInSection.length === 0
        ? { kind: "start" }
        : { kind: "after", itemId: openInSection.at(-1)!.id };
  }

  const ordered = [...sectionRest];
  const insertAt =
    target.kind === "after" ? ordered.findIndex((entry) => entry.id === target.itemId) + 1 : 0;
  ordered.splice(insertAt, 0, item);
  return writeSectionOrder(items, item, ordered);
}

/**
 * Applies one item's new state (status, section or both) to an ordered list: completion moves
 * it to the bottom of its section and remembers its placement, reopening restores that
 * placement, and a section change puts it at the end of the new section's matching items.
 * The returned order is settled.
 */
export function applyThreadChecklistItemChange<T extends OrderableThreadChecklistItem>(
  items: ReadonlyArray<T>,
  next: T,
): Array<T> {
  const previous = items.find((entry) => entry.id === next.id);
  if (previous === undefined) return [...items];
  const sectionChanged = !siblings(previous, next);
  const wasDone = isDone(previous);
  const nowDone = isDone(next);
  const replace = (list: ReadonlyArray<T>, item: T) =>
    list.map((entry) => (entry.id === item.id ? item : entry));

  let working: Array<T>;
  if (!wasDone && nowDone) {
    const placement = sectionChanged
      ? null
      : captureThreadChecklistRestorePlacement(items, previous.id);
    const move = sectionChanged
      ? moveThreadChecklistItemIntoSection
      : moveThreadChecklistItemToSectionEnd;
    working = move(replace(items, withPlacement(next, placement)), next.id);
  } else if (wasDone && !nowDone) {
    if (sectionChanged) {
      working = moveThreadChecklistItemIntoSection(
        replace(items, withPlacement(next, null)),
        next.id,
      );
    } else {
      const restored = restoreThreadChecklistItemPlacement(
        replace(items, withPlacement(next, previous.restorePlacement ?? null)),
        next.id,
      );
      working = replace(restored, withPlacement(next, null));
    }
  } else if (nowDone) {
    working = sectionChanged
      ? moveThreadChecklistItemIntoSection(replace(items, withPlacement(next, null)), next.id)
      : replace(items, withPlacement(next, previous.restorePlacement ?? null));
  } else {
    working = sectionChanged
      ? moveThreadChecklistItemIntoSection(replace(items, withPlacement(next, null)), next.id)
      : replace(items, withPlacement(next, null));
  }
  return settleThreadChecklistOrder(working);
}

/**
 * Settles an order a caller listed (a full `set`, an insertion or a reorder). Items that were
 * already done in the same section keep their remembered placement; items completed by this
 * write remember their spot in the listed order; unfinished items carry none.
 */
export function settleListedThreadChecklistOrder<T extends OrderableThreadChecklistItem>(
  listed: ReadonlyArray<T>,
  previousById: ReadonlyMap<string, OrderableThreadChecklistItem>,
): Array<T> {
  const withPlacements = listed.map((item) => {
    if (!isDone(item)) return withPlacement(item, null);
    const previous = previousById.get(item.id);
    if (previous !== undefined && isDone(previous)) {
      return withPlacement(
        item,
        siblings(previous, item) ? (previous.restorePlacement ?? null) : null,
      );
    }
    return withPlacement(item, captureThreadChecklistRestorePlacement(listed, item.id));
  });
  return settleThreadChecklistOrder(withPlacements);
}
