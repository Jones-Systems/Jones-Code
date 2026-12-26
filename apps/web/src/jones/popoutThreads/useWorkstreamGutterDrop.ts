import {
  personalThreadKey,
  visiblePersonalWorkstreamId,
  type PersonalWorkstreamsController,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useRef, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { readThreadShell } from "../../state/entities";
import { showSidebarTitlePlacement } from "../threadTitleDrag/sidebarTitlePlacement";
import { registerThreadTitleSidebar } from "../threadTitleDrag/threadTitleDrag";
import { showPersonalFailure } from "../workstreams/personalNotifications";
import { readWorkstreamThreadPlacement } from "../workstreams/workstreamThreadPlacement";

type Point = { readonly x: number; readonly y: number };

interface GutterDropTarget {
  /** The row the thread lands beside, or `null` when the drop only joins the Workstream. */
  readonly beside: {
    readonly row: HTMLElement;
    readonly neighbor: EnvironmentThreadShell;
    readonly after: boolean;
  } | null;
}

function locateRow(
  rail: HTMLElement,
  point: Point,
  thread: EnvironmentThreadShell,
  members: readonly EnvironmentThreadShell[],
): GutterDropTarget["beside"] {
  const row = rail.ownerDocument
    .elementFromPoint(point.x, point.y)
    ?.closest<HTMLElement>("[data-personal-thread]");
  if (!row || !rail.contains(row)) return null;
  const index = members.findIndex(
    (member) => personalThreadKey(member) === row.dataset.personalThread,
  );
  const neighbor = members[index];
  if (!neighbor) return null;
  const bounds = row.getBoundingClientRect();
  const after = point.y >= (bounds.top + bounds.bottom) / 2;
  const source = members.findIndex(
    (member) => personalThreadKey(member) === personalThreadKey(thread),
  );
  // Both edges of the dragged row are where it already is.
  const slot = index + Number(after);
  if (source !== -1 && (slot === source || slot === source + 1)) return null;
  return { row, neighbor, after };
}

/**
 * Makes a Workstream gutter's sidebar a place to drop a thread dragged from a gutter row or a chat
 * title: a member moves to the row edge it is dropped on, and any other thread joins the
 * Workstream. Returns the ref for the sidebar element and whether a drop would join it.
 */
export function useWorkstreamGutterDrop(input: {
  readonly workstreamId: string | null;
  readonly members: readonly EnvironmentThreadShell[];
  readonly state: PersonalWorkstreamsState;
  readonly controller: Pick<PersonalWorkstreamsController, "canAssign">;
}) {
  const [joining, setJoining] = useState(false);
  const indicator = useRef<HTMLElement | null>(null);

  const locate = (
    rail: HTMLElement,
    point: Point,
    thread: EnvironmentThreadShell,
  ): GutterDropTarget | null => {
    const { workstreamId, members, state, controller } = input;
    const placement = readWorkstreamThreadPlacement();
    if (!placement || workstreamId === null || !placement.canMove(thread)) return null;
    const beside = locateRow(rail, point, thread, members);
    const positioned = beside && placement.canPosition(thread, beside.neighbor) ? beside : null;
    // A settled member is not listed, so the drop brings it back instead of moving it.
    if (
      thread.settledOverride !== "settled" &&
      visiblePersonalWorkstreamId(state, thread) === workstreamId
    )
      return positioned && { beside: positioned };
    if (!controller.canAssign(thread)) return null;
    // A pin joins without a place: its order among another Workstream's pins is set there.
    return { beside: thread.pinnedAt == null ? positioned : null };
  };

  const clear = useStableCallback(() => {
    indicator.current = showSidebarTitlePlacement(indicator.current, null);
    setJoining(false);
  });
  const move = useStableCallback((rail: HTMLElement, point: Point, ref: ScopedThreadRef) => {
    const thread = readThreadShell(ref);
    const target = thread && locate(rail, point, thread);
    indicator.current = showSidebarTitlePlacement(indicator.current, target?.beside ?? null);
    setJoining(
      thread != null &&
        target !== null &&
        (thread.settledOverride === "settled" ||
          visiblePersonalWorkstreamId(input.state, thread) !== input.workstreamId),
    );
  });
  const drop = useStableCallback((rail: HTMLElement, point: Point, ref: ScopedThreadRef) => {
    const thread = readThreadShell(ref);
    const target = thread && locate(rail, point, thread);
    const placement = readWorkstreamThreadPlacement();
    clear();
    if (!thread || !target || !placement) return;
    const { beside } = target;
    const saved =
      beside && thread.pinnedAt != null
        ? placement.reorderPinned(thread, input.workstreamId, beside.neighbor, beside.after)
        : placement.place(
            thread,
            input.workstreamId,
            beside?.neighbor ?? null,
            beside?.after ?? false,
          );
    // A refused move has already told the user why; only a thrown one has not.
    void saved.catch(() =>
      showPersonalFailure({
        action: "reorder",
        reason: "failed",
        environmentId: thread.environmentId,
        dedupeKey: `reorder:${personalThreadKey(thread)}:failed`,
      }),
    );
  });
  const attach = useStableCallback((rail: HTMLElement | null) => {
    if (rail === null) return undefined;
    return registerThreadTitleSidebar(rail, {
      move: (point, ref) => move(rail, point, ref),
      drop: (point, ref) => drop(rail, point, ref),
      clear,
    });
  });
  return { attach, joining };
}
