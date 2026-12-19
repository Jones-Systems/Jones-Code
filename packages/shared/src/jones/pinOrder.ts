import { generateSpreadPinOrderKeys, pinOrderKeyBetween } from "../pinOrderKey.ts";

export { pinOrderKeyBetween };

/**
 * Key for a newly pinned thread at the bottom of the keyed pinned run: after
 * the largest existing key, or a fresh key when there is none. Null when the
 * largest key is corrupt; callers then send no key (the pin sorts below every
 * keyed pin, still at the bottom).
 */
export function bottomOfPinnedRunOrderKey(
  existingKeys: Iterable<string | null | undefined>,
): string | null {
  let lastKey: string | null = null;
  for (const key of existingKeys) {
    if (key == null) continue;
    if (lastKey === null || key > lastKey) lastKey = key;
  }
  return pinOrderKeyBetween(lastKey, null);
}

export function toSortableTimestamp(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Keyed/absent neighbors require one write to the moved thread. A keyless legacy neighbor triggers
 * one-time section-wide materialization of spread keys; later moves are single-write.
 * Active ordering uses this planner with activeOrderKey values.
 */
export function planPinnedReorder(input: {
  /** Thread ids in the desired visual order (after the move). */
  readonly orderedIds: readonly string[];
  /** Include retained keys from hidden rows; only orderedIds receive writes. */
  readonly keysById: ReadonlyMap<string, string | null | undefined>;
  readonly movedId: string;
  readonly writableIds?: ReadonlySet<string>;
  readonly topKey?: string | null;
}): ReadonlyArray<{ readonly id: string; readonly orderKey: string }> {
  const { orderedIds, keysById, movedId, writableIds, topKey } = input;
  const visibleIds = new Set(orderedIds);
  const reservedKeys = new Set(
    [...keysById].flatMap(([id, key]) => (!visibleIds.has(id) && key != null ? [key] : [])),
  );
  const movedIndex = orderedIds.indexOf(movedId);
  if (movedIndex === -1) return [];
  const beforeId = movedIndex > 0 ? orderedIds[movedIndex - 1] : null;
  const afterId = movedIndex < orderedIds.length - 1 ? orderedIds[movedIndex + 1] : null;
  const beforeKey = beforeId != null ? (keysById.get(beforeId) ?? null) : null;
  const afterKey = afterId != null ? (keysById.get(afterId) ?? null) : null;
  const beforeUsable = beforeId === null || beforeKey != null;
  const afterUsable = afterId === null || afterKey != null;
  const between = (before: string | null, after: string | null) => {
    const lower = before === null && topKey && (after === null || topKey < after) ? topKey : before;
    let key = pinOrderKeyBetween(lower, after);
    while (key !== null && reservedKeys.has(key)) key = pinOrderKeyBetween(key, after);
    return key;
  };
  if (beforeUsable && afterUsable) {
    const key = between(beforeKey, afterKey);
    if (key !== null) return [{ id: movedId, orderKey: key }];
  }
  // Independent environments can give their pins the same key. Split just the smaller
  // writable side of that tie, so an unrelated offline row can't block the move.
  if (writableIds && beforeKey !== null && beforeKey === afterKey) {
    const at = (index: number) => keysById.get(orderedIds[index]!) ?? null;
    let left = movedIndex - 1;
    let right = movedIndex + 1;
    while (left > 0 && at(left - 1) === beforeKey) left--;
    while (right + 1 < orderedIds.length && at(right + 1) === beforeKey) right++;
    const sides = [
      { start: left, end: movedIndex },
      { start: movedIndex, end: right },
    ];
    if (right - movedIndex < movedIndex - left) sides.reverse();
    for (const { start, end } of sides) {
      let lower = start === 0 ? null : at(start - 1);
      const upper = end + 1 === orderedIds.length ? null : at(end + 1);
      const assignments = [];
      for (let i = start; i <= end; i++) {
        const id = orderedIds[i]!;
        if (!writableIds.has(id)) break;
        const orderKey = between(lower, upper);
        if (orderKey === null) break;
        assignments.push({ id, orderKey });
        lower = orderKey;
      }
      if (assignments.length === end - start + 1) return assignments;
    }
  }
  // Keyless neighbor (or corrupt keys): rewrite the section in the new order.
  const keys = generateSpreadPinOrderKeys(orderedIds.length + reservedKeys.size)
    .filter((key) => !reservedKeys.has(key))
    .slice(0, orderedIds.length);
  return orderedIds.flatMap((id, index) => {
    const key = keys[index]!;
    return keysById.get(id) === key ? [] : [{ id, orderKey: key }];
  });
}

/**
 * Pinned block order: user-arranged keys first (string comparison, id
 * tiebreak), then keyless threads newest-created first — so threads on
 * servers that predate reordering keep the static creation order at the
 * bottom of the block instead of breaking the section.
 */
export function sortPinnedThreadsByOrderKey<
  T extends {
    readonly id: string;
    readonly createdAt: string;
    readonly pinOrderKey?: string | null | undefined;
    /** Thread ids are only unique within an environment, and the pinned
        block merges environments — the tiebreak needs both parts or two
        clients could render equal-key threads in stream-arrival order. */
    readonly environmentId?: string | undefined;
  } & GroupedOrderRow,
>(threads: readonly T[]): T[] {
  if (threads.length < 2) return [...threads];
  const memberKeys = groupMemberKeys(threads, threads, (thread) => thread.pinOrderKey ?? null);
  const keyOf = (thread: T) =>
    memberKeys.has(thread) ? memberKeys.get(thread)! : (thread.pinOrderKey ?? null);
  const keyed: T[] = [];
  const keyless: T[] = [];
  const keys = new Map<T, string>();
  for (const thread of threads) {
    const key = keyOf(thread);
    if (key === null) keyless.push(thread);
    else {
      keys.set(thread, key);
      keyed.push(thread);
    }
  }
  const identityTiebreak = (left: T, right: T) =>
    left.id.localeCompare(right.id) ||
    (left.environmentId ?? "").localeCompare(right.environmentId ?? "");
  keyed.sort((left, right) => {
    const leftKey = keys.get(left)!;
    const rightKey = keys.get(right)!;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : identityTiebreak(left, right);
  });
  const timestamps = new Map(
    keyless.map((thread) => [thread, toSortableTimestamp(thread.createdAt) ?? 0]),
  );
  // Newest first, but a group's keyless members list oldest first at its oldest member's place.
  const groupTimes = new Map<string, number>();
  for (const thread of keyless) {
    if (thread.group)
      groupTimes.set(
        thread.group.id,
        Math.min(groupTimes.get(thread.group.id) ?? Infinity, timestamps.get(thread)!),
      );
  }
  const placeOf = (thread: T) =>
    thread.group ? groupTimes.get(thread.group.id)! : timestamps.get(thread)!;
  keyless.sort(
    (left, right) =>
      placeOf(right) - placeOf(left) ||
      (left.group?.id ?? "").localeCompare(right.group?.id ?? "") ||
      timestamps.get(left)! - timestamps.get(right)! ||
      identityTiebreak(left, right),
  );
  return [...keyed, ...keyless];
}

export interface GroupedOrderRow {
  readonly id: string;
  readonly environmentId?: string | undefined;
  readonly createdAt: string;
  readonly archivedAt?: string | null | undefined;
  readonly group?: { readonly id: string } | null | undefined;
}

/**
 * Keys that hold each group at its first member's place. A member without its own key lists below
 * members created before it and members moved before it was created, so a later move does not
 * drag it along. `context` adds members outside `threads`, so one that leaves does not move them.
 */
export function groupMemberKeys<T extends GroupedOrderRow>(
  threads: readonly T[],
  context: readonly T[],
  /** `formedAt` is set for a group's first member: when its second member was created. */
  ownKey: (thread: T, formedAt?: number) => string | null,
  firstKey: (thread: T, formedAt: number) => string | null = ownKey,
  ownKeyAt: (thread: T) => number = () => -Infinity,
): Map<T, string | null> {
  const keys = new Map<T, string | null>();
  if (!threads.some((thread) => thread.group)) return keys;
  const rowKey = (thread: T) => `${thread.environmentId ?? ""}:${thread.id}`;
  // A listed copy wins over its context copy: it can carry an unsaved group change.
  const rows = new Map<string, T>();
  if (context !== threads) {
    for (const thread of context) {
      if (thread.group && thread.archivedAt == null) rows.set(rowKey(thread), thread);
    }
  }
  for (const thread of threads) rows.set(rowKey(thread), thread);
  const groups = new Map<string, T[]>();
  for (const thread of rows.values()) {
    if (!thread.group) continue;
    const members = groups.get(thread.group.id);
    if (members) members.push(thread);
    else groups.set(thread.group.id, [thread]);
  }
  const listed = new Set(threads);
  const createdAtMs = new Map<T, number>();
  for (const members of groups.values()) {
    let hasListed = false;
    for (const member of members) {
      if (listed.has(member)) {
        hasListed = true;
        break;
      }
    }
    if (!hasListed) continue;
    for (const member of members) {
      createdAtMs.set(member, toSortableTimestamp(member.createdAt) ?? 0);
    }
    if (members.length > 1) {
      members.sort(
        (left, right) =>
          (createdAtMs.get(left) ?? 0) - (createdAtMs.get(right) ?? 0) ||
          left.id.localeCompare(right.id) ||
          (left.environmentId ?? "").localeCompare(right.environmentId ?? ""),
      );
    }
    const first = members[0]!;
    const formedAt =
      members.length > 1 ? (createdAtMs.get(members[1]!) ?? 0) : Number.POSITIVE_INFINITY;
    const own: Array<{ readonly thread: T; readonly key: string; readonly at: number }> = [];
    const memberOwnKeys = new Array<string | null>(members.length);
    let firstHasOwn = false;
    for (let i = 0; i < members.length; i += 1) {
      const thread = members[i]!;
      const key = i === 0 ? ownKey(thread, formedAt) : ownKey(thread);
      memberOwnKeys[i] = key;
      if (key !== null) {
        if (i === 0) firstHasOwn = true;
        own.push({ thread, key, at: ownKeyAt(thread) });
      }
    }
    const firstPlace = firstHasOwn ? memberOwnKeys[0]! : firstKey(first, formedAt);
    let floor = firstPlace;
    if (firstHasOwn && floor !== null) {
      for (const row of own) {
        if (row.key < floor) floor = row.key;
      }
    }
    for (let i = 0; i < members.length; i += 1) {
      const thread = members[i]!;
      let key = i === 0 ? firstPlace : memberOwnKeys[i]!;
      // A first member with no place of its own lists like the rest: below the keyed members.
      if (key === null) {
        const threadCreatedAt = createdAtMs.get(thread) ?? 0;
        let base = floor;
        for (const row of own) {
          if (row.at < threadCreatedAt && (base === null || row.key > base)) {
            base = row.key;
          }
        }
        // "n" sorts the key just after `base`, with room on both sides for a later drop.
        key = floor = base === null ? null : `${base}n`;
      }
      if (listed.has(thread)) keys.set(thread, key);
    }
  }
  return keys;
}
