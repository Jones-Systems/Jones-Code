import { scopedThreadKey } from "@t3tools/client-runtime/environment";

import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { PopoutGutterDropZone } from "./PopoutGutterDropZone";
import { PopoutParkedPane, PopoutThreadPane } from "./PopoutThreadPane";
import { usePopoutSlot } from "./popoutSlotStore";
import { resolvePopoutSlotPresence, type PopoutSlotName } from "./popoutSlots";
import { useMainThreadRef } from "./useMainThreadRef";

/**
 * What a Focus Mode gutter holds: its slot's thread, a parked marker while that thread is the
 * main chat's, or nothing but a black place to drop a thread onto. The shell renders it only while
 * the gutter is visible, so a gutter the right panel covers mounts no chat and takes no drop.
 */
export function PopoutGutterSlot({ slot }: { readonly slot: PopoutSlotName }) {
  const entry = usePopoutSlot(slot);
  const mainThreadRef = useMainThreadRef();
  const presence = resolvePopoutSlotPresence(entry, mainThreadRef);
  if (entry === null || presence === "empty") {
    return (
      <>
        {/* An empty gutter is bare window chrome, so its top strip drags the window. A pane's own
            header does that once the gutter holds one. */}
        {isElectron ? (
          <div
            aria-hidden
            className="drag-region h-3 w-full shrink-0"
            data-jones-gutter-drag-strip={slot}
          />
        ) : null}
        <PopoutGutterDropZone slot={slot} />
      </>
    );
  }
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
