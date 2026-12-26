import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import {
  PanelLeftCloseIcon,
  PanelLeftIcon,
  PanelRightCloseIcon,
  PanelRightIcon,
} from "lucide-react";

import {
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
} from "../../components/CommandPalette.logic";
import { useFocusModeSessionStore } from "../focusMode/focusModeSession";
import { reclaimPopoutForActiveGutter } from "./focusGutterPopoutBridge";
import { usePopoutSlotStore } from "./popoutSlotStore";
import { isSameThread, popoutSlotThreadRef, type PopoutSlotName } from "./popoutSlots";

const SEARCH_TERMS = ["pop out", "popout", "gutter", "side", "pin", "focus", "thread"];

/**
 * The palette's gutter actions: pop the open thread out to a gutter, and close an occupied
 * gutter. An open row needs a thread open and is left out for the gutter that already holds it;
 * a close row appears only while its gutter holds a thread or a Workstream.
 */
export function usePopoutCommandPaletteItems(
  activeThreadRef: ScopedThreadRef | null,
): ReadonlyArray<CommandPaletteActionItem> {
  const gt = useGT();
  const activeArrangement = useFocusModeSessionStore((state) => state.activeArrangement);
  const left = usePopoutSlotStore((state) => state.left);
  const right = usePopoutSlotStore((state) => state.right);
  const openThreadInSlot = usePopoutSlotStore((state) => state.openThreadInSlot);
  const closeSlot = usePopoutSlotStore((state) => state.closeSlot);
  const slots = { left, right };
  const availableSlots: ReadonlyArray<PopoutSlotName> =
    activeArrangement === "left-aligned" ? ["right"] : ["left", "right"];

  const openItem = (slot: PopoutSlotName): CommandPaletteActionItem | null => {
    if (
      activeThreadRef === null ||
      isSameThread(popoutSlotThreadRef(slots[slot]), activeThreadRef)
    ) {
      return null;
    }
    return {
      kind: "action",
      value: `action:popout-thread:${slot}`,
      searchTerms: SEARCH_TERMS,
      title:
        slot === "left"
          ? gt`Open current thread in Left Gutter`
          : gt`Open current thread in Right Gutter`,
      description: gt`Keeps it beside the main chat when you open another thread`,
      icon:
        slot === "left" ? (
          <PanelLeftIcon className={ITEM_ICON_CLASS} />
        ) : (
          <PanelRightIcon className={ITEM_ICON_CLASS} />
        ),
      run: async () => {
        reclaimPopoutForActiveGutter(slot, activeThreadRef);
        openThreadInSlot(slot, activeThreadRef);
      },
    };
  };
  const closeItem = (slot: PopoutSlotName): CommandPaletteActionItem | null => {
    if (slots[slot] === null) return null;
    return {
      kind: "action",
      value: `action:popout-close:${slot}`,
      searchTerms: SEARCH_TERMS,
      title: slot === "left" ? gt`Close Left Gutter` : gt`Close Right Gutter`,
      icon:
        slot === "left" ? (
          <PanelLeftCloseIcon className={ITEM_ICON_CLASS} />
        ) : (
          <PanelRightCloseIcon className={ITEM_ICON_CLASS} />
        ),
      run: async () => closeSlot(slot),
    };
  };

  return [
    ...availableSlots.map((slot) => openItem(slot)),
    ...availableSlots.map((slot) => closeItem(slot)),
  ].flatMap((item) => item ?? []);
}
