import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  personalThreadKey,
  visiblePersonalWorkstreamId,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { activeThreadAnchorTimestampMs } from "@t3tools/client-runtime/state/thread-sort";

type LanePosition = {
  readonly membership: string | null;
  readonly lanes: readonly string[];
  readonly orderKeyOrAnchor: string | number;
  readonly pinned: boolean;
  readonly snoozed: boolean;
};

export function personalPlacementLane(kind: "visible" | "saved", group: string | null) {
  return `${kind}:${group ?? ""}`;
}

export function personalPlacementLanePositions(
  roster: readonly EnvironmentThreadShell[],
  saved: PersonalWorkstreamsState,
  visible: PersonalWorkstreamsState,
  now: string,
  hiddenByWorkstream: (row: EnvironmentThreadShell) => boolean = () => false,
) {
  return new Map(
    roster.map((row): [string, LanePosition] => {
      const id = scopedThreadKey(scopeThreadRef(row.environmentId, row.id));
      return [
        id,
        {
          membership:
            saved.assignmentsByThreadKey.get(personalThreadKey(row))?.workstreamId ?? null,
          lanes: [
            personalPlacementLane("visible", visiblePersonalWorkstreamId(visible, row)),
            personalPlacementLane("saved", visiblePersonalWorkstreamId(saved, row)),
          ],
          // Keyless rows sort before stored keys, even a stored copy of the same implied key.
          orderKeyOrAnchor: row.activeOrderKey ?? activeThreadAnchorTimestampMs(row),
          pinned: row.pinnedAt != null,
          snoozed: effectiveSnoozed(row, { now }) || hiddenByWorkstream(row),
        },
      ];
    }),
  );
}

export function assertPersonalPlacementLanes(
  affected: ReadonlySet<string>,
  expected: ReadonlyMap<string, LanePosition>,
  current: ReadonlyMap<string, LanePosition>,
) {
  const relevant = (position: LanePosition | undefined) =>
    position?.lanes.some((lane) => affected.has(lane)) ?? false;
  for (const [id, before] of expected) {
    const after = current.get(id);
    if (
      (relevant(before) || relevant(after)) &&
      (after === undefined ||
        after.membership !== before.membership ||
        after.lanes.some((lane, index) => lane !== before.lanes[index]) ||
        after.orderKeyOrAnchor !== before.orderKeyOrAnchor ||
        after.pinned !== before.pinned ||
        after.snoozed !== before.snoozed)
    ) {
      throw new Error("The lane changed elsewhere. Refresh before retrying.");
    }
  }
  for (const [id, after] of current) {
    if (relevant(after) && !expected.has(id))
      throw new Error("The lane changed elsewhere. Refresh before retrying.");
  }
}
