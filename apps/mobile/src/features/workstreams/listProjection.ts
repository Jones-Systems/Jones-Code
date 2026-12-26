import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useStableCallback } from "../../lib/useStableCallback";
import type { ThreadListRowItem, ThreadListThreadRow } from "../threads/threadList";
import type { ThreadMoveDestination } from "../threads/threadOrder";

export interface MobileWorkstreamGroup {
  readonly key: string;
  readonly name: string;
  readonly color: string;
  readonly borderColor?: string;
  readonly threadKeys: ReadonlySet<string>;
}

export interface MobileWorkstreamProjection {
  readonly enabled: boolean;
  readonly groups: readonly MobileWorkstreamGroup[];
  readonly collapsedKeys: ReadonlySet<string>;
  readonly secondaryLabelsByKey: ReadonlyMap<string, readonly string[]>;
  /**
   * Rows a complete, live assignment index confirms as Unassigned. When given, every other
   * ungrouped row is shown under "Assignment unknown" instead.
   */
  readonly confirmedUnassignedKeys?: ReadonlySet<string>;
  readonly selectedThreadKey?: string | null;
  readonly routedUnseenThreadKeys?: ReadonlySet<string>;
  readonly alwaysShowThreadKeys?: ReadonlySet<string>;
  readonly searching?: boolean;
}

export function projectMobileWorkstreamList(
  items: readonly ThreadListRowItem[],
  projection: MobileWorkstreamProjection,
): ThreadListRowItem[] {
  const working: ThreadListRowItem[] = [];
  const inbox: ThreadListRowItem[] = [];
  const tail: ThreadListRowItem[] = [];
  let section = inbox;
  for (const item of items) {
    if (item.type === "list-working-shelf") section = working;
    if (item.type === "list-snoozed-shelf" || item.type === "list-settled-shelf") section = tail;
    section.push(item);
  }
  if (!projection.enabled) return [...working, ...inbox, ...tail];
  const active: ThreadListThreadRow[] = [];
  const pinned: ThreadListRowItem[] = [];
  const otherInboxItems: ThreadListRowItem[] = [];
  for (const item of inbox) {
    if (item.type === "list-thread" && item.item.variant === "card" && !item.item.snoozed) {
      if (item.item.pinned) pinned.push(item);
      else active.push(item);
    } else otherInboxItems.push(item);
  }
  const groupForKey = new Map<string, MobileWorkstreamGroup | null>();
  for (const group of projection.groups) {
    for (const key of group.threadKeys) {
      groupForKey.set(key, groupForKey.has(key) ? null : group);
    }
  }
  const buckets = new Map<string, ThreadListThreadRow[]>();
  const unassigned: ThreadListThreadRow[] = [];
  const unknown: ThreadListThreadRow[] = [];
  for (const item of active) {
    const key = personalThreadKey(item.item.thread);
    const group = groupForKey.get(key);
    if (!group)
      (!projection.confirmedUnassignedKeys || projection.confirmedUnassignedKeys.has(key)
        ? unassigned
        : unknown
      ).push(item);
    else {
      const bucket = buckets.get(group.key) ?? [];
      bucket.push(item);
      buckets.set(group.key, bucket);
    }
  }
  const result: ThreadListRowItem[] = [...working, ...pinned];
  const append = (group: MobileWorkstreamGroup, rows: readonly ThreadListThreadRow[]) => {
    if (rows.length === 0) return;
    const expanded = projection.searching === true || !projection.collapsedKeys.has(group.key);
    result.push({
      type: "list-workstream",
      key: `list-workstream:${group.key}`,
      groupKey: group.key,
      name: group.name,
      color: group.color,
      ...(group.borderColor ? { borderColor: group.borderColor } : {}),
      count: rows.length,
      expanded,
    });
    const visible = expanded
      ? rows
      : rows.filter(
          (item) =>
            `${item.item.thread.environmentId}:${item.item.thread.id}` ===
              projection.selectedThreadKey ||
            projection.routedUnseenThreadKeys?.has(personalThreadKey(item.item.thread)) ||
            projection.alwaysShowThreadKeys?.has(personalThreadKey(item.item.thread)),
        );
    result.push(
      ...visible.map((item, index) => ({
        ...item,
        canMoveUp: item.canMoveUp && expanded && index > 0,
        canMoveDown: item.canMoveDown && expanded && index < visible.length - 1,
      })),
    );
  };
  append(
    { key: "unassigned", name: "Unassigned", color: "#737373", threadKeys: new Set() },
    unassigned,
  );
  for (const group of projection.groups) append(group, buckets.get(group.key) ?? []);
  append(
    {
      key: "assignment-unknown",
      name: "Assignment unknown",
      color: "#737373",
      threadKeys: new Set(),
    },
    unknown,
  );
  result.push(...otherInboxItems, ...tail);
  return result.map((item, index) => {
    if (item.type !== "list-thread" && item.type !== "list-pending") return item;
    const next = result[index + 1];
    const showTrailingDivider =
      next?.type === "list-thread" || (next?.type === "list-pending" && !next.showPendingDivider);
    return {
      ...item,
      showTrailingDivider,
      ...(item.type === "list-thread"
        ? {
            secondaryWorkstreamLabel: (
              projection.secondaryLabelsByKey.get(personalThreadKey(item.item.thread)) ?? []
            ).join(" · "),
          }
        : {}),
    };
  });
}

export function mobileWorkstreamMoveDestination(
  items: readonly ThreadListRowItem[],
  thread: EnvironmentThreadShell,
  direction: ThreadMoveDestination,
): ThreadMoveDestination | null {
  if (typeof direction !== "string" || thread.pinnedAt != null) return direction;
  const index = items.findIndex(
    (item) =>
      item.type === "list-thread" &&
      item.item.thread.environmentId === thread.environmentId &&
      item.item.thread.id === thread.id,
  );
  const neighbor = items[index + (direction === "up" ? -1 : 1)];
  if (
    index < 0 ||
    neighbor?.type !== "list-thread" ||
    neighbor.item.pinned ||
    neighbor.item.variant !== "card" ||
    neighbor.item.snoozed
  )
    return null;
  return {
    targetId: `${neighbor.item.thread.environmentId}:${neighbor.item.thread.id}`,
    placement: direction === "up" ? "before" : "after",
  };
}

/**
 * The list keeps an unchanged row as first drawn, together with its handlers. Its move must find
 * the neighbor among the rows shown now, not among those of that first draw.
 */
export function useMobileWorkstreamMove(
  enabled: boolean,
  items: readonly ThreadListRowItem[],
  moveThread: (thread: EnvironmentThreadShell, direction: ThreadMoveDestination) => unknown,
) {
  return useStableCallback((thread: EnvironmentThreadShell, direction: ThreadMoveDestination) => {
    const target = enabled ? mobileWorkstreamMoveDestination(items, thread, direction) : direction;
    if (target !== null) void moveThread(thread, target);
  });
}
