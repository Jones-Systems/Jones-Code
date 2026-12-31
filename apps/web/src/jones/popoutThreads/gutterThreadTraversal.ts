import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect } from "react";

import { resolveAdjacentThreadId } from "../../components/Sidebar.logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { threadTraversalDirectionFromCommand } from "../../keybindings";
import { usePopoutSlotStore } from "./popoutSlotStore";
import { popoutSlotThreadRef, type PopoutSlotName } from "./popoutSlots";

type Direction = NonNullable<ReturnType<typeof threadTraversalDirectionFromCommand>>;

/** What a mounted Workstream or profile gutter lists and shows, which the slot store alone does not know. */
interface WorkspaceGutterThreads {
  readonly shown: ScopedThreadRef | null;
  readonly listed: readonly ScopedThreadRef[];
}

const workspaceGutters = new Map<PopoutSlotName, () => WorkspaceGutterThreads>();

/** Lets the next and previous thread shortcuts step through this gutter's own rows. */
export function useWorkspaceGutterTraversal(
  slot: PopoutSlotName,
  threads: WorkspaceGutterThreads,
) {
  const read = useStableCallback(() => threads);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish the mounted gutter's rows to the window shortcut handler; retire only this registration.
  useEffect(() => {
    workspaceGutters.set(slot, read);
    return () => {
      if (workspaceGutters.get(slot) === read) workspaceGutters.delete(slot);
    };
  }, [slot, read]);
}

function hoveredGutter(): PopoutSlotName | null {
  const pane = document.querySelector<HTMLElement>("[data-jones-popout-slot]:hover");
  const slot = pane?.dataset.jonesPopoutSlot;
  return slot === "left" || slot === "right" ? slot : null;
}

function threadShownIn(slot: PopoutSlotName): ScopedThreadRef | null {
  if (document.querySelector(`[data-jones-popout-slot="${slot}"]`) === null) return null;
  return (
    popoutSlotThreadRef(usePopoutSlotStore.getState()[slot]) ??
    workspaceGutters.get(slot)?.().shown ??
    null
  );
}

/**
 * The thread one step from `current`, passing over threads in `taken`, which would only park the
 * pane. A thread that is not listed, such as one a filter hides, steps in from the list's end.
 */
function adjacentGutterThread(input: {
  readonly listed: readonly ScopedThreadRef[];
  readonly current: ScopedThreadRef | null;
  readonly taken: readonly (ScopedThreadRef | null)[];
  readonly direction: Direction;
}): ScopedThreadRef | null {
  const currentKey = input.current && scopedThreadKey(input.current);
  const takenKeys = new Set(input.taken.map((ref) => ref && scopedThreadKey(ref)));
  const byKey = new Map(input.listed.map((ref) => [scopedThreadKey(ref), ref] as const));
  const keys = [...byKey.keys()].filter((key) => key === currentKey || !takenKeys.has(key));
  const index = currentKey === null ? -1 : keys.indexOf(currentKey);
  // The main chat's own list wraps around at its ends; a gutter stops there.
  if (index !== -1 && index === (input.direction === "previous" ? 0 : keys.length - 1)) return null;
  const target = resolveAdjacentThreadId({
    threadIds: keys,
    currentThreadId: index === -1 ? null : currentKey,
    direction: input.direction,
  });
  return target === null ? null : (byKey.get(target) ?? null);
}

/**
 * Steps the gutter under the mouse to its next or previous thread, and reports whether there was
 * one to step. A Workstream or profile gutter walks its own rows and a thread gutter walks the sidebar's. At
 * the end of a list nothing moves: the main chat never answers for a gutter.
 */
export function tryStepHoveredGutterThread(
  direction: Direction,
  sidebarThreads: () => readonly ScopedThreadRef[],
  mainThreadRef: ScopedThreadRef | null,
): boolean {
  const slot = hoveredGutter();
  if (slot === null) return false;
  const store = usePopoutSlotStore.getState();
  const entry = store[slot];
  if (entry === null) return false;
  const target = adjacentGutterThread({
    listed: entry.kind === "thread" ? sidebarThreads() : (workspaceGutters.get(slot)?.().listed ?? []),
    current: threadShownIn(slot),
    taken: [mainThreadRef, threadShownIn(slot === "left" ? "right" : "left")],
    direction,
  });
  if (target === null) return true;
  if (entry.kind === "profile") store.selectProfileThread(slot, entry.profileId, target);
  else if (entry.kind === "workstream")
    store.selectWorkstreamThread(slot, entry.workstreamId, target);
  else store.openThreadInSlot(slot, target);
  return true;
}
