import type { ActiveThreadExpectedPosition } from "@t3tools/contracts/jones/activeThreadExpectedPosition";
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
  activeThreadAnchorTimestampMs,
  activeThreadSortKey,
  sortActiveThreadsByOrderKey,
} from "@t3tools/client-runtime/state/thread-sort";
import { LEADING_ORDER_TIER } from "@t3tools/shared/pinOrderKey";

import {
  assertPersonalPlacementLanes,
  personalPlacementLane,
  personalPlacementLanePositions,
} from "./personalPlacementLanes";
import { personalPlacementPending, runPersonalPlacement } from "./personalPlacementOperation";
import { orderPersonalUnassignedThreads } from "./personalPresentation";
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
  readonly supportsExpectedPosition: (thread: EnvironmentThreadShell) => boolean;
  readonly reorder: (
    thread: EnvironmentThreadShell,
    orderKey: string,
    expectedPosition?: ActiveThreadExpectedPosition,
  ) => Promise<boolean>;
  /** Current state, read again before each write so a lane changed elsewhere aborts the rest. */
  readonly live: {
    readonly state: () => PersonalWorkstreamsState;
    readonly visibility?: (
      state: PersonalWorkstreamsState,
      now: string,
    ) => {
      readonly visibleState: PersonalWorkstreamsState;
      readonly hidesThread: (row: EnvironmentThreadShell) => boolean;
    };
  };
  readonly onWaiting?: () => void;
  readonly onAssignmentFailure: (failure: PersonalWorkstreamsFailure) => void;
  readonly onPositionRejected: () => void;
  readonly onPositionFailure: (assignmentSaved: boolean, cause: unknown) => void;
}

const shellKey = (thread: EnvironmentThreadShell): string =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

type OrderWrites = NonNullable<ReturnType<typeof planWorkstreamThreadReorder>>;

const SAFE_WRITE_ORDER_STATE_CAP = 2_048;

/**
 * Replays a plan over every lane it can disturb, hidden rows included. Each prefix preserves
 * stationary order. Unassigned can move progressively while materializing keyless rows.
 */
export function orderSafeWrites(input: {
  /** Every unsettled row, pinned and snoozed included; the moved row as it sorts once unpinned. */
  readonly roster: readonly EnvironmentThreadShell[];
  /** Lane ids a row belongs to, one per grouping (visible and saved). */
  readonly lanesOf: (row: EnvironmentThreadShell) => readonly string[];
  readonly unassignedLanes?: ReadonlySet<string>;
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
      if (input.unassignedLanes?.has(lane) && row.pinnedAt != null && shellKey(row) !== movedId)
        continue;
      const rows = lanes.get(lane);
      if (rows) rows.push(row);
      else lanes.set(lane, [row]);
    }
  }
  const orderAt = (
    lane: string,
    rows: readonly EnvironmentThreadShell[],
    applied: ReadonlySet<number>,
  ) => {
    const projected = rows.map((row) => {
      const id = shellKey(row);
      const index = written.get(id);
      const active = id === movedId && row.pinnedAt != null ? { ...row, pinnedAt: null } : row;
      return index !== undefined && applied.has(index)
        ? { ...active, activeOrderKey: plan[index]!.orderKey }
        : active;
    });
    const sort = input.unassignedLanes?.has(lane)
      ? orderPersonalUnassignedThreads
      : sortActiveThreadsByOrderKey;
    return sort(projected).map(shellKey);
  };
  const all = new Set(plan.keys());
  // Only lanes holding a written row can change.
  const bounds = [...lanes]
    .filter(
      ([lane, rows]) => lane === input.slot.lane || rows.some((row) => written.has(shellKey(row))),
    )
    .map(([lane, rows]) => ({
      lane,
      rows,
      start: orderAt(lane, rows, new Set()),
      final: orderAt(lane, rows, all),
    }));
  const pinned = new Set(input.roster.filter((row) => row.pinnedAt != null).map(shellKey));
  const stationary = (ids: readonly string[]) => ids.filter((id) => id !== movedId).join("\n");
  for (const { lane, start, final } of bounds) {
    if (stationary(start) !== stationary(final)) return null;
    if (lane !== input.slot.lane) continue;
    const visible = final.filter((id) => id === movedId || input.slot.visible.has(id));
    // Named groups append pins to the active rows. Their saved order still includes pin keys.
    const shown = [
      ...visible.filter((id) => id === movedId || !pinned.has(id)),
      ...visible.filter((id) => id !== movedId && pinned.has(id)),
    ];
    const at = shown.indexOf(movedId);
    if (at === -1 || shown[at + (input.slot.after ? -1 : 1)] !== input.slot.neighborId) return null;
  }
  if (plan.length < 2) return plan;

  const edges = bounds.map(({ lane, rows, start, final }) => {
    const indices = [start.indexOf(movedId), final.indexOf(movedId)];
    return {
      lane,
      rows,
      start: start.join("\n"),
      final: final.join("\n"),
      stationary: stationary(start),
      first: Math.min(...indices),
      last: Math.max(...indices),
      materializing:
        input.unassignedLanes?.has(lane) &&
        rows.some(
          (row) =>
            written.has(shellKey(row)) &&
            (row.activeOrderKey == null || row.activeOrderKey.startsWith(LEADING_ORDER_TIER)),
        ),
    };
  });
  const valid = (applied: ReadonlySet<number>) =>
    edges.every(
      ({ lane, rows, start, final, stationary: original, first, last, materializing }) => {
        const order = orderAt(lane, rows, applied);
        if (materializing) {
          const index = order.indexOf(movedId);
          return index >= first && index <= last && stationary(order) === original;
        }
        const key = order.join("\n");
        return key === start || key === final;
      },
    );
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
  if (personalPlacementPending(neighbor ? [thread, neighbor] : [thread])) return false;

  const movedId = shellKey(thread);
  const isVisible = (id: string) => input.activeThreads.some((member) => shellKey(member) === id);
  if (thread.pinnedAt == null && !isVisible(movedId)) return false;
  const currentGroup = visiblePersonalWorkstreamId(input.state, thread);
  const changesGroup = currentGroup !== destinationId;
  if (changesGroup && !controller.canAssign(thread)) return false;
  const confirmUnpin = thread.pinnedAt == null ? undefined : input.unpin;
  const guardsLane = neighbor !== null || confirmUnpin !== undefined;

  let assignments: OrderWrites = [];
  const savedRoster = guardsLane ? input.savedOrder.readRoster() : [];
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
    if (confirmUnpin) roster.push({ ...thread, pinnedAt: null });
    const activeMembers =
      destinationId === null
        ? orderPersonalUnassignedThreads(roster)
        : sortActiveThreadsByOrderKey(roster);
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
    // At an Unassigned leading slot the planner materializes the affected tail with plain keys,
    // leaving the leading tier available for keyless arrivals. Legacy leading keys join that tail.
    const keysById = new Map(input.activeKeysById);
    for (const [key, member] of membersByKey) {
      const sortKey = activeThreadSortKey(member);
      keysById.set(
        key,
        destinationId === null && sortKey.startsWith(LEADING_ORDER_TIER) ? null : sortKey,
      );
    }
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
            roster: [...savedRoster.filter((row) => shellKey(row) !== movedId), thread],
            unassignedLanes: new Set([
              personalPlacementLane("visible", null),
              personalPlacementLane("saved", null),
            ]),
            // Snoozing removes group definitions from the visible projection. On the complete
            // roster each saved lane is a subsequence of a visible lane, even when former
            // groups share the visible Unassigned lane.
            lanesOf: (row) => [
              personalPlacementLane("visible", laneOf(input.state, row)),
              personalPlacementLane("saved", laneOf(input.savedOrder.state, row)),
            ],
            movedId,
            slot: {
              lane: personalPlacementLane("visible", destinationId),
              visible: new Set(input.activeThreads.map(shellKey)),
              neighborId,
              after: input.after,
            },
            plan,
          });
    if (
      safe === null ||
      (safe.length > 1 &&
        safe.some(({ id }) => !input.supportsExpectedPosition(membersByKey!.get(id)!)))
    ) {
      input.onPositionRejected();
      return false;
    }
    assignments = safe;
  }

  const writeTargets = assignments.map(({ id }) => membersByKey!.get(id)!);
  return runPersonalPlacement(
    [thread, ...writeTargets, ...(neighbor === null ? [] : [neighbor])],
    input.onWaiting ?? (() => {}),
    async (write) => {
      const now = new Date().toISOString();
      const expected = personalPlacementLanePositions(
        savedRoster,
        input.savedOrder.state,
        input.state,
        now,
        input.live.visibility?.(input.savedOrder.state, now).hidesThread,
      );
      const destinationLanes = [
        personalPlacementLane("visible", destinationId),
        personalPlacementLane("saved", destinationId),
      ];
      const affected = new Set(destinationLanes);
      for (const row of [thread, ...writeTargets]) {
        for (const lane of expected.get(shellKey(row))?.lanes ?? []) affected.add(lane);
      }
      const assertLaneUnchanged = () => {
        if (!guardsLane) return;
        const saved = input.live.state();
        const now = new Date().toISOString();
        const visibility = input.live.visibility?.(saved, now);
        assertPersonalPlacementLanes(
          affected,
          expected,
          personalPlacementLanePositions(
            input.savedOrder.readRoster(),
            saved,
            visibility?.visibleState ?? { ...saved, workstreams: input.state.workstreams },
            now,
            visibility?.hidesThread,
          ),
        );
      };

      let assignmentSaved = false;
      if (changesGroup) {
        try {
          assertLaneUnchanged();
        } catch (cause) {
          input.onPositionFailure(false, cause);
          return false;
        }
        const result = await write(() => controller.assign(thread, destinationId));
        if (result === undefined) return false;
        if (!result.ok) {
          input.onAssignmentFailure(result.failure);
          return false;
        }
        assignmentSaved = true;
        const moved = expected.get(movedId);
        if (moved) {
          expected.set(movedId, { ...moved, membership: destinationId, lanes: destinationLanes });
        }
      }

      try {
        // Active reorder rejects a pinned arrival. Wait for the unpin receipt before changing keys.
        if (confirmUnpin) {
          assertLaneUnchanged();
          if (!(await write(confirmUnpin))) return false;
          const moved = expected.get(movedId);
          if (moved) expected.set(movedId, { ...moved, pinned: false });
        }
        for (const [index, assignment] of assignments.entries()) {
          const target = writeTargets[index]!;
          if (!input.canOperate([target]))
            throw new Error("The drop position is no longer writable. Refresh before retrying.");
          assertLaneUnchanged();
          const supported = input.supportsExpectedPosition(target);
          if (!supported && assignments.length > 1)
            throw new Error("The server can no longer confirm the expected thread position.");
          const expectedPosition = supported
            ? target.activeOrderKey == null
              ? { orderKey: null, anchorEpochMs: activeThreadAnchorTimestampMs(target) }
              : { orderKey: target.activeOrderKey }
            : undefined;
          const saved = await write(() =>
            input.reorder(target, assignment.orderKey, expectedPosition),
          );
          if (saved === undefined) return false;
          if (!saved)
            throw new Error("The drop position may not have been saved. Refresh before retrying.");
          const position = expected.get(assignment.id)!;
          expected.set(assignment.id, { ...position, orderKey: assignment.orderKey });
        }
      } catch (cause) {
        input.onPositionFailure(assignmentSaved, cause);
        return false;
      }
      return true;
    },
  );
}
