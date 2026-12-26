import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import {
  isSameThread,
  openThreadInSlot,
  popoutSlotThreadRef,
  slotHoldingThread,
  threadSlot,
  type PopoutSlotName,
  type PopoutSlots,
} from "./popoutSlots";

/**
 * Where a dragged thread was released. `slot` is a pop-out slot, empty or not: an empty one is a
 * gutter that opens the thread, an occupied one swaps (a Workstream gutter gives way to the
 * thread). `main` is the main chat's transcript.
 */
export type ThreadPaneDropTarget =
  | { readonly kind: "slot"; readonly slot: PopoutSlotName }
  | { readonly kind: "main" };

export interface ThreadPaneDropResult {
  /** The slots after the drop; the very object passed in when nothing changes. */
  readonly slots: PopoutSlots;
  /** A thread the main chat must now show, or `null` when the main chat stays where it is. */
  readonly openInMain: ScopedThreadRef | null;
}

export interface ThreadPaneDropInput {
  readonly slots: PopoutSlots;
  /** The server thread the main chat shows, or `null` for a draft or a page without one. */
  readonly mainThreadRef: ScopedThreadRef | null;
  readonly target: ThreadPaneDropTarget;
  /** The first thread of the drag. A multi-thread drag opens one pane, so the rest are ignored. */
  readonly dropped: ScopedThreadRef;
}

/**
 * Decides what dropping `dropped` on a pane does. A thread never ends up in two places: it takes
 * the place it was dropped on and hands that place's thread to the spot it came from, so a drop
 * is a swap. A drop that would change nothing, such as the main chat's own thread onto an empty
 * gutter, changes nothing.
 */
export function resolveThreadPaneDrop(input: ThreadPaneDropInput): ThreadPaneDropResult {
  const { slots, mainThreadRef, target, dropped } = input;
  return target.kind === "main"
    ? dropOnMain(slots, mainThreadRef, dropped)
    : dropOnSlot(slots, mainThreadRef, target.slot, dropped);
}

function dropOnSlot(
  slots: PopoutSlots,
  mainThreadRef: ScopedThreadRef | null,
  slot: PopoutSlotName,
  dropped: ScopedThreadRef,
): ThreadPaneDropResult {
  // A Workstream has no single thread of its own to hand back, so it counts as no occupant.
  const occupant = popoutSlotThreadRef(slots[slot]);
  if (isSameThread(occupant, dropped)) return { slots, openInMain: null };
  // A thread already in the other slot trades places with this one, so the slots never repeat it,
  // even when that other slot is only parked behind the main chat.
  if (slotHoldingThread(slots, dropped) === null && isSameThread(mainThreadRef, dropped)) {
    // The main chat's thread beside itself would be a parked pane with nothing to show, so it
    // changes places with the pane's thread; an empty or Workstream gutter has none to hand over.
    if (occupant === null) return { slots, openInMain: null };
    return { slots: { ...slots, [slot]: threadSlot(dropped) }, openInMain: occupant };
  }
  return { slots: openThreadInSlot(slots, slot, dropped), openInMain: null };
}

function dropOnMain(
  slots: PopoutSlots,
  mainThreadRef: ScopedThreadRef | null,
  dropped: ScopedThreadRef,
): ThreadPaneDropResult {
  if (isSameThread(mainThreadRef, dropped)) return { slots, openInMain: null };
  // The thread leaves its pop-out for the main chat, and the thread the main chat shows takes the
  // pane in its place. When that thread already has a pane, or there is none, the pane keeps the
  // dropped thread as a parked marker and returns it when the main chat moves on.
  const from = slotHoldingThread(slots, dropped);
  const takesPane =
    from !== null && mainThreadRef !== null && slotHoldingThread(slots, mainThreadRef) === null;
  return {
    slots: takesPane ? { ...slots, [from]: threadSlot(mainThreadRef) } : slots,
    openInMain: dropped,
  };
}
