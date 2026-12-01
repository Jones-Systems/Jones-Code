import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  groupPersonalThreads,
  openPersonalWorkstreams,
  visiblePersonalWorkstreamId,
  type PersonalWorkstreamsController,
  type PersonalWorkstreamsFailure,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  activeThreadSortKey,
  sortActiveThreadsByOrderKey,
} from "@t3tools/client-runtime/state/thread-sort";

import { planWorkstreamThreadReorder } from "./personalThreadReorder";

export interface PersonalThreadPlacementInput {
  readonly thread: EnvironmentThreadShell;
  readonly destinationId: string | null;
  readonly neighbor: EnvironmentThreadShell | null;
  readonly after: boolean;
  readonly state: PersonalWorkstreamsState;
  readonly savedOrder: {
    readonly state: PersonalWorkstreamsState;
    readonly readRoster: () => readonly EnvironmentThreadShell[];
  };
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly orderRoster: readonly EnvironmentThreadShell[];
  readonly activeKeysById: ReadonlyMap<string, string | null | undefined>;
  readonly reorderableKeys: ReadonlySet<string>;
  readonly allowReorder: boolean;
  readonly controller: Pick<PersonalWorkstreamsController, "assign" | "canAssign">;
  readonly canOperate: (threads: readonly EnvironmentThreadShell[]) => boolean;
  readonly unpin?: (() => Promise<boolean>) | undefined;
  readonly reorder: (thread: EnvironmentThreadShell, orderKey: string) => Promise<boolean>;
  /** Current state, read again before each write so a lane changed elsewhere aborts the rest. */
  readonly live: {
    readonly thread: (row: EnvironmentThreadShell) => EnvironmentThreadShell | null;
    readonly state: () => PersonalWorkstreamsState;
  };
  readonly onAssignmentFailure: (failure: PersonalWorkstreamsFailure) => void;
  readonly onPositionRejected: () => void;
  readonly onPositionFailure: (assignmentSaved: boolean, cause: unknown) => void;
}

const shellKey = (thread: EnvironmentThreadShell): string =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

type OrderWrites = NonNullable<ReturnType<typeof planWorkstreamThreadReorder>>;

const SAFE_WRITE_ORDER_STATE_CAP = 2_048;

/**
 * Replays a plan over every lane it can disturb, hidden rows included, and returns the writes in
 * an order whose every prefix leaves each lane in its starting or its final order. Null when the
 * final order moves a stationary row, misses the requested slot, or no such write order exists.
 */
export function orderSafeWrites(input: {
  /** Every unsettled row, pinned and snoozed included; the moved row as it sorts once unpinned. */
  readonly roster: readonly EnvironmentThreadShell[];
  /** Lane ids a row belongs to, one per grouping (visible and saved). */
  readonly lanesOf: (row: EnvironmentThreadShell) => readonly string[];
  readonly movedId: string;
  readonly slot: {
    readonly lane: string;
    readonly visible: ReadonlySet<string>;
    readonly neighborId: string;
    readonly after: boolean;
  };
  readonly plan: OrderWrites;
}): OrderWrites | null {
  const { plan, movedId } = input;
  const written = new Map(plan.map((write, index) => [write.id, index]));
  const rosterIds = new Set(input.roster.map(shellKey));
  if (plan.some((write) => !rosterIds.has(write.id))) return null;
  const lanes = new Map<string, EnvironmentThreadShell[]>();
  for (const row of input.roster) {
    for (const lane of new Set(input.lanesOf(row))) {
      const rows = lanes.get(lane);
      if (rows) rows.push(row);
      else lanes.set(lane, [row]);
    }
  }
  const orderAt = (rows: readonly EnvironmentThreadShell[], applied: ReadonlySet<number>) =>
    sortActiveThreadsByOrderKey(
      rows.map((row) => {
        const index = written.get(shellKey(row));
        return index !== undefined && applied.has(index)
          ? { ...row, activeOrderKey: plan[index]!.orderKey }
          : row;
      }),
    ).map(shellKey);
  const all = new Set(plan.keys());
  // Only lanes holding a written row can change.
  const bounds = [...lanes]
    .filter(([, rows]) => rows.some((row) => written.has(shellKey(row))))
    .map(([lane, rows]) => ({
      lane,
      rows,
      start: orderAt(rows, new Set()),
      final: orderAt(rows, all),
    }));
  const stationary = (ids: readonly string[]) => ids.filter((id) => id !== movedId).join("\n");
  for (const { lane, start, final } of bounds) {
    if (stationary(start) !== stationary(final)) return null;
    if (lane !== input.slot.lane) continue;
    const shown = final.filter((id) => id === movedId || input.slot.visible.has(id));
    const at = shown.indexOf(movedId);
    if (at === -1 || shown[at + (input.slot.after ? -1 : 1)] !== input.slot.neighborId) return null;
  }
  if (plan.length < 2) return plan;

  const edges = bounds.map(({ rows, start, final }) => ({
    rows,
    start: start.join("\n"),
    final: final.join("\n"),
  }));
  const valid = (applied: ReadonlySet<number>) =>
    edges.every(({ rows, start, final }) => {
      const order = orderAt(rows, applied).join("\n");
      return order === start || order === final;
    });
  // Validity depends on which writes landed, not their order: search subsets depth first,
  // trying the planner's own order first so a safe plan keeps it.
  const seen = new Set<string>();
  let capped = false;
  const applied = new Set<number>();
  const path: number[] = [];
  const search = (): boolean => {
    if (path.length === plan.length) return true;
    for (let index = 0; index < plan.length; index += 1) {
      if (applied.has(index)) continue;
      applied.add(index);
      const key = [...applied].sort((a, b) => a - b).join(",");
      if (!seen.has(key)) {
        seen.add(key);
        if (seen.size > SAFE_WRITE_ORDER_STATE_CAP) capped = true;
        else if (applied.size === plan.length || valid(applied)) {
          path.push(index);
          if (search()) return true;
          path.pop();
        }
      }
      applied.delete(index);
      if (capped) return false;
    }
    return false;
  };
  return search() ? path.map((index) => plan[index]!) : null;
}

// Placements in one environment share its lanes; overlapping plans would read each other's
// partial writes. Acquired synchronously before the first await, released when the sequence ends.
const placingEnvironments = new Set<string>();

// Assignment exceptions propagate to the caller: their membership outcome is unknown.
// Order failures report only membership confirmed by a successful assignment response.
export async function placePersonalThread(input: PersonalThreadPlacementInput): Promise<boolean> {
  const { thread, destinationId, neighbor, controller } = input;
  if (!input.canOperate(neighbor ? [thread, neighbor] : [thread])) return false;
  if (
    destinationId !== null &&
    !openPersonalWorkstreams(input.state).some((workstream) => workstream.id === destinationId)
  )
    return false;
  // A placement in flight would make this plan read its partial writes: refuse without a notice.
  if (placingEnvironments.has(thread.environmentId)) return false;

  const movedId = shellKey(thread);
  const isVisible = (id: string) => input.activeThreads.some((member) => shellKey(member) === id);
  if (thread.pinnedAt == null && !isVisible(movedId)) return false;
  const currentGroup = visiblePersonalWorkstreamId(input.state, thread);
  const changesGroup = currentGroup !== destinationId;
  if (changesGroup && !controller.canAssign(thread)) return false;
  const confirmUnpin = thread.pinnedAt == null ? undefined : input.unpin;

  let assignments: OrderWrites = [];
  let membersByKey: ReadonlyMap<string, EnvironmentThreadShell> | undefined;
  if (neighbor !== null) {
    if (
      !input.allowReorder ||
      neighbor.pinnedAt != null ||
      (thread.pinnedAt != null && (!confirmUnpin || !input.reorderableKeys.has(movedId)))
    )
      return false;
    // Order keys outlive filters. Keep hidden active siblings in the plan.
    const roster = input.orderRoster.filter(
      (member) => member.pinnedAt == null && (!confirmUnpin || shellKey(member) !== movedId),
    );
    // Unpin preserves the active sort fields. Plan its resulting position before any writes.
    if (confirmUnpin) roster.push(thread);
    const activeMembers = sortActiveThreadsByOrderKey(roster);
    membersByKey = new Map(activeMembers.map((member) => [shellKey(member), member]));
    const grouping = groupPersonalThreads(input.state, activeMembers);
    const groupIdByKey = new Map(
      grouping.groups.flatMap((group) =>
        group.threads.map((member) => [shellKey(member), group.workstream.id] as const),
      ),
    );
    const neighborId = shellKey(neighbor);
    if (
      neighborId === movedId ||
      !isVisible(neighborId) ||
      !membersByKey.has(neighborId) ||
      (groupIdByKey.get(neighborId) ?? null) !== destinationId
    )
      return false;

    const writable = new Set(
      [...membersByKey].flatMap(([key, member]) =>
        input.reorderableKeys.has(key) && input.canOperate([member]) ? [key] : [],
      ),
    );
    if (confirmUnpin) writable.add(movedId);
    if (!writable.has(movedId) || !writable.has(neighborId)) return false;
    // The roster sorts by implied keys. Plan each member, visible or not, with the key it sorts by;
    // the caller's map still reserves keys held by rows outside the plan.
    const keysById = new Map(input.activeKeysById);
    for (const [key, member] of membersByKey) keysById.set(key, activeThreadSortKey(member));
    const plan = planWorkstreamThreadReorder({
      activeOrder: [...membersByKey.keys()],
      keysById,
      movedId,
      neighborId,
      after: input.after,
      writableKeys: writable,
      groupIdByKey,
      destinationGroupId: destinationId,
    });
    // Replay the plan over every lane it can disturb: snoozed, pinned and filtered members of the
    // visible and the saved grouping, so neither the final order nor any partial save moves them.
    const laneOf = (state: PersonalWorkstreamsState, row: EnvironmentThreadShell) =>
      changesGroup && shellKey(row) === movedId
        ? destinationId
        : visiblePersonalWorkstreamId(state, row);
    const safe =
      plan === null
        ? null
        : orderSafeWrites({
            roster: [
              ...input.savedOrder.readRoster().filter((row) => shellKey(row) !== movedId),
              thread,
            ],
            lanesOf: (row) => [
              `visible:${laneOf(input.state, row) ?? ""}`,
              `saved:${laneOf(input.savedOrder.state, row) ?? ""}`,
            ],
            movedId,
            slot: {
              lane: `visible:${destinationId ?? ""}`,
              visible: new Set(input.activeThreads.map(shellKey)),
              neighborId,
              after: input.after,
            },
            plan,
          });
    if (safe === null) {
      input.onPositionRejected();
      return false;
    }
    assignments = safe;
  }

  const snapshots = new Map<string, EnvironmentThreadShell>([[movedId, thread]]);
  for (const { id } of assignments) {
    const member = membersByKey?.get(id);
    if (member && id !== movedId) snapshots.set(id, member);
  }
  if (neighbor !== null) snapshots.set(shellKey(neighbor), neighbor);
  const environments = new Set([...snapshots.values()].map((row) => row.environmentId));
  for (const environmentId of environments)
    if (placingEnvironments.has(environmentId)) return false;
  // Nothing above awaits, so acquiring here is atomic with the checks.
  for (const environmentId of environments) placingEnvironments.add(environmentId);
  try {
    // Captured before any await: the live state may change in place while writes are in flight.
    const plannedLane = new Map(
      [...snapshots].map(
        ([id, row]) => [id, visiblePersonalWorkstreamId(input.savedOrder.state, row)] as const,
      ),
    );
    const pending = new Set(snapshots.keys());
    const assertLaneUnchanged = () => {
      const liveState = input.live.state();
      for (const id of pending) {
        const planned = snapshots.get(id)!;
        const current = input.live.thread(planned);
        // The moved row's own assignment and unpin may still be propagating; check its key only.
        if (
          current === null ||
          activeThreadSortKey(current) !== activeThreadSortKey(planned) ||
          (id !== movedId &&
            (current.pinnedAt != null ||
              visiblePersonalWorkstreamId(liveState, current) !== plannedLane.get(id)))
        )
          throw new Error("The lane changed elsewhere. Refresh before retrying.");
      }
    };

    let assignmentSaved = false;
    if (changesGroup) {
      const result = await controller.assign(thread, destinationId);
      if (!result.ok) {
        input.onAssignmentFailure(result.failure);
        return false;
      }
      assignmentSaved = true;
    }
    // Active reorder rejects a pinned arrival. Wait for the unpin receipt before touching any keys.
    if (confirmUnpin && !(await confirmUnpin())) return false;
    for (const assignment of assignments) {
      try {
        const target = assignment.id === movedId ? thread : membersByKey?.get(assignment.id);
        if (!target || !input.canOperate([target]))
          throw new Error("The drop position is no longer writable. Refresh before retrying.");
        assertLaneUnchanged();
        if (!(await input.reorder(target, assignment.orderKey)))
          throw new Error("The drop position may not have been saved. Refresh before retrying.");
        pending.delete(assignment.id);
      } catch (cause) {
        input.onPositionFailure(assignmentSaved, cause);
        return false;
      }
    }
    return true;
  } finally {
    for (const environmentId of environments) placingEnvironments.delete(environmentId);
  }
}
