import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem, ContextMenuSource } from "@t3tools/contracts/ipc";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { useFocusModeSessionStore } from "../focusMode/focusModeSession";
import { reclaimPopoutForActiveGutter } from "./focusGutterPopoutBridge";
import { usePopoutSlotStore } from "./popoutSlotStore";
import { isSameThread, popoutSlotThreadRef, type PopoutSlotName } from "./popoutSlots";

export const POPOUT_LEFT_MENU_ID = "jones:popout-left" as const;
export const POPOUT_RIGHT_MENU_ID = "jones:popout-right" as const;
export type ThreadPopoutMenuId = typeof POPOUT_LEFT_MENU_ID | typeof POPOUT_RIGHT_MENU_ID;

const MENU_ID_BY_SLOT: Record<PopoutSlotName, ThreadPopoutMenuId> = {
  left: POPOUT_LEFT_MENU_ID,
  right: POPOUT_RIGHT_MENU_ID,
};

export function isThreadPopoutMenuId(id: string): id is ThreadPopoutMenuId {
  return id === POPOUT_LEFT_MENU_ID || id === POPOUT_RIGHT_MENU_ID;
}

function slotOfMenuId(id: ThreadPopoutMenuId): PopoutSlotName {
  return id === POPOUT_LEFT_MENU_ID ? "left" : "right";
}

function menuLabel(slot: PopoutSlotName, open: boolean): string {
  if (slot === "left") {
    return open ? m(msg("Close from Left Gutter")) : m(msg("Open in Left Gutter"));
  }
  return open ? m(msg("Close from Right Gutter")) : m(msg("Open in Right Gutter"));
}

/**
 * Adds the gutter actions to a one-thread menu: open the thread in a gutter, or close it from the
 * gutter it is in. They sit before Copy and need no operate access, since they only change what
 * this device shows. The sidebar's menu and the chat header's, which reuses it, both come here.
 */
export function withThreadPopoutMenu<T extends string>(
  items: ReadonlyArray<ContextMenuItem<T>>,
  threadRef: ScopedThreadRef,
): ReadonlyArray<ContextMenuItem<T | ThreadPopoutMenuId>> {
  const slots = usePopoutSlotStore.getState();
  const copy = items.findIndex((item) => item.id === "copy");
  // In the sidebar row menu, Stop thread starts its own section directly above the gutter actions.
  const stopIndex = items.findIndex(
    (item) => item.id === "stop-thread" && item.separatorBefore === true && item.icon === undefined,
  );
  const afterStop = stopIndex !== -1 && (copy === -1 || stopIndex < copy);
  const availableSlots: ReadonlyArray<PopoutSlotName> =
    useFocusModeSessionStore.getState().activeArrangement === "left-aligned"
      ? ["right"]
      : ["left", "right"];
  const popoutItems: ReadonlyArray<ContextMenuItem<ThreadPopoutMenuId>> = availableSlots.map(
    (slot, index) => ({
      id: MENU_ID_BY_SLOT[slot],
      label: menuLabel(slot, isSameThread(popoutSlotThreadRef(slots[slot]), threadRef)),
      ...(index === 0 && !afterStop ? { separatorBefore: true } : {}),
    }),
  );
  const at = afterStop ? stopIndex + 1 : copy === -1 ? items.length : copy;
  return [...items.slice(0, at), ...popoutItems, ...items.slice(at)];
}

/**
 * Shows a one-thread menu with the gutter actions added. It takes the call's place in the sidebar,
 * so the menu that file already builds keeps its own lines.
 */
export function showThreadContextMenu<T extends string>(
  contextMenu: {
    readonly show: <U extends string>(
      items: readonly ContextMenuItem<U>[],
      position?: { x: number; y: number },
      source?: ContextMenuSource,
      options?: { minWidth: number },
    ) => Promise<U | null>;
  },
  threadRef: ScopedThreadRef,
  items: ReadonlyArray<ContextMenuItem<T>>,
  position: { x: number; y: number },
  source: ContextMenuSource,
  options?: { minWidth: number },
): Promise<T | ThreadPopoutMenuId | null> {
  return contextMenu.show(withThreadPopoutMenu(items, threadRef), position, source, options);
}

/** Runs the chosen gutter action; opening in the other gutter moves the thread there. */
export function runThreadPopoutMenuAction(
  threadRef: ScopedThreadRef,
  id: ThreadPopoutMenuId,
): void {
  const slot = slotOfMenuId(id);
  const store = usePopoutSlotStore.getState();
  if (isSameThread(popoutSlotThreadRef(store[slot]), threadRef)) {
    store.closeSlot(slot);
  } else {
    reclaimPopoutForActiveGutter(slot, threadRef);
    store.openThreadInSlot(slot, threadRef);
  }
}
