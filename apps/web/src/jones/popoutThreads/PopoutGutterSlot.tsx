import { scopedThreadKey } from "@t3tools/client-runtime/environment";

import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { useThreadPopout } from "../../threadPopoutStore";
import { PopoutGutterDropZone } from "./PopoutGutterDropZone";
import { PopoutParkedPane, PopoutThreadPane, PopoutWindowedPane } from "./PopoutThreadPane";
import { usePopoutSlot } from "./popoutSlotStore";
import { resolvePopoutSlotPresence, type PopoutSlotName } from "./popoutSlots";
import { ProfileGutterPane } from "./ProfileGutterPane";
import { useMainThreadRef } from "./useMainThreadRef";
import { WorkstreamGutterPane } from "./WorkstreamGutterPane";

/**
 * What a Focus Mode gutter holds: its slot's thread, a parked marker while that thread is the
 * main chat's, a Workstream or profile workspace, or nothing but a black place to drop one of them
 * onto. The shell renders it only while the gutter is visible, so a gutter the right panel covers
 * mounts no chat and takes no drop, and the slot waits in storage until the panel closes.
 */
export function PopoutGutterSlot({ slot }: { readonly slot: PopoutSlotName }) {
  const entry = usePopoutSlot(slot);
  const mainThreadRef = useMainThreadRef();
  const poppedOutInWindow =
    useThreadPopout(entry?.kind === "thread" ? entry.ref : null) !== undefined;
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
      {entry.kind === "workstream" ? (
        <WorkstreamGutterPane
          // A different Workstream is a different workspace, so nothing carries over to it.
          key={entry.workstreamId}
          slot={slot}
          entry={entry}
          mainThreadRef={mainThreadRef}
        />
      ) : entry.kind === "profile" ? (
        <ProfileGutterPane
          key={entry.profileId}
          slot={slot}
          entry={entry}
          mainThreadRef={mainThreadRef}
        />
      ) : poppedOutInWindow ? (
        <PopoutWindowedPane slot={slot} threadRef={entry.ref} />
      ) : presence === "parked" ? (
        <PopoutParkedPane slot={slot} threadRef={entry.ref} />
      ) : (
        <PopoutThreadPane key={scopedThreadKey(entry.ref)} slot={slot} threadRef={entry.ref} />
      )}
    </div>
  );
}
