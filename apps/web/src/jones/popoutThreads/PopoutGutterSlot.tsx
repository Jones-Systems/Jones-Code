import { scopedThreadKey } from "@t3tools/client-runtime/environment";

import { cn } from "../../lib/utils";
import { PopoutParkedPane, PopoutThreadPane } from "./PopoutThreadPane";
import { usePopoutSlot } from "./popoutSlotStore";
import { resolvePopoutSlotPresence, type PopoutSlotName } from "./popoutSlots";
import { useMainThreadRef } from "./useMainThreadRef";

/**
 * What a Focus Mode gutter holds: its slot's thread, a parked marker while that thread is the
 * main chat's, or nothing, which leaves the gutter black. The shell renders it only while the
 * gutter is visible, so a gutter the right panel covers mounts no chat at all.
 */
export function PopoutGutterSlot({ slot }: { readonly slot: PopoutSlotName }) {
  const entry = usePopoutSlot(slot);
  const mainThreadRef = useMainThreadRef();
  const presence = resolvePopoutSlotPresence(entry, mainThreadRef);
  if (entry === null || presence === "empty") return null;
  return (
    <div
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col",
        slot === "left" ? "border-r border-border" : "border-l border-border",
      )}
      data-jones-popout-gutter={slot}
    >
      {presence === "parked" ? (
        <PopoutParkedPane slot={slot} threadRef={entry.ref} />
      ) : (
        <PopoutThreadPane key={scopedThreadKey(entry.ref)} slot={slot} threadRef={entry.ref} />
      )}
    </div>
  );
}
