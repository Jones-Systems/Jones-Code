import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import type { PopoutSlotName } from "./popoutSlots";

/**
 * Which pop-out panes show their Thread Details popover. Each slot remembers the thread it was
 * opened for, so a thread swapped into the slot starts closed. This is the pane's own state: the
 * main view's thread details visibility, in the right panel store, is never read or written for a
 * pop-out, so opening details beside the chat never opens or closes the main view's.
 */
interface PopoutThreadDetailsState {
  readonly openThreadKeyBySlot: Readonly<Record<PopoutSlotName, string | null>>;
}

export const usePopoutThreadDetailsStore = create<PopoutThreadDetailsState>(() => ({
  openThreadKeyBySlot: { left: null, right: null },
}));

export function setPopoutThreadDetailsOpen(
  slot: PopoutSlotName,
  threadRef: ScopedThreadRef,
  open: boolean,
): void {
  const key = scopedThreadKey(threadRef);
  usePopoutThreadDetailsStore.setState((state) => {
    const current = state.openThreadKeyBySlot[slot];
    const next = open ? key : current === key ? null : current;
    return next === current
      ? state
      : { openThreadKeyBySlot: { ...state.openThreadKeyBySlot, [slot]: next } };
  });
}

export function usePopoutThreadDetailsOpen(
  slot: PopoutSlotName,
  threadRef: ScopedThreadRef,
): boolean {
  const key = scopedThreadKey(threadRef);
  return usePopoutThreadDetailsStore((state) => state.openThreadKeyBySlot[slot] === key);
}
