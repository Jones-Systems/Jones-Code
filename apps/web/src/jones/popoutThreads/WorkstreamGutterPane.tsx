import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";

import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import { GutterWorkspacePane } from "./GutterWorkspacePane";
import { usePopoutSlotStore } from "./popoutSlotStore";
import type { PopoutSlotName, WorkstreamPopoutSlot } from "./popoutSlots";
import { useGutterThreads } from "./useGutterThreads";
import { useWorkstreamGutterFilter } from "./workstreamGutterFilter";
import { buildWorkstreamGutterRoster, isWorkstreamListKnown } from "./workstreamGutterModel";
import { WorkstreamGutterSidebar } from "./WorkstreamGutterSidebar";

/** One Workstream's workspace in a Focus Mode gutter. */
export function WorkstreamGutterPane({
  slot,
  entry,
  mainThreadRef,
}: {
  readonly slot: PopoutSlotName;
  readonly entry: WorkstreamPopoutSlot;
  readonly mainThreadRef: ScopedThreadRef | null;
}) {
  const { workstreamId } = entry;
  const gt = useGT();
  const selectThread = usePopoutSlotStore((state) => state.selectWorkstreamThread);
  const setSidebarOpen = usePopoutSlotStore((state) => state.setWorkstreamSidebarOpen);
  const { state } = usePersonalWorkstreams();
  const { shells, threads, nowMs } = useGutterThreads();
  const { filter } = useWorkstreamGutterFilter(slot, workstreamId);
  const roster = buildWorkstreamGutterRoster({ state, workstreamId, threads, filter, nowMs });
  return (
    <GutterWorkspacePane
      slot={slot}
      entry={entry}
      workspaceId={workstreamId}
      name={roster.workstream?.name ?? null}
      listKnown={isWorkstreamListKnown(state)}
      roster={roster}
      shells={shells}
      mainThreadRef={mainThreadRef}
      labels={{
        sidebar: gt`Workstream sidebar`,
        showSidebar: gt`Show Workstream sidebar`,
        hideSidebar: gt`Hide Workstream sidebar`,
        closeSidebar: gt`Close Workstream sidebar`,
        loading: gt`Loading the Workstream…`,
        missing: gt`Workstream not found`,
        missingDescription: gt`This Workstream was closed or deleted.`,
        emptyDescription: gt`This Workstream has no active threads right now. Start one from its sidebar.`,
        dropHint: gt`Drag a Workstream here to switch it`,
      }}
      onSelectThread={(threadRef) => selectThread(slot, workstreamId, threadRef)}
      onSidebarOpenChange={(open) => setSidebarOpen(slot, workstreamId, open)}
      renderSidebar={(activeThreadRef, onSelect) => (
        <WorkstreamGutterSidebar
          slot={slot}
          roster={roster}
          activeThreadRef={activeThreadRef}
          onSelect={onSelect}
        />
      )}
    />
  );
}
