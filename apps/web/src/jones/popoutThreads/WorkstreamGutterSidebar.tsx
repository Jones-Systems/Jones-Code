import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";

import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import {
  SidebarAppearanceProvider,
  useSidebarAppearanceHost,
} from "../sidebarAppearance/useSidebarAppearanceHost";
import { PersonalStatusPill } from "../workstreams/PersonalStatusPill";
import { finishWorkstreamReferenceDrag } from "../workstreams/workstreamReferenceDrop";
import { GutterWorkstreamCard } from "./GutterWorkstreamCard";
import type { PopoutSlotName } from "./popoutSlots";
import { useGutterNewThread } from "./useGutterNewThread";
import { useWorkstreamGutterDrop } from "./useWorkstreamGutterDrop";
import { useWorkstreamGutterFilter } from "./workstreamGutterFilter";
import { WorkstreamGutterPicker } from "./WorkstreamGutterPicker";
import type { WorkstreamGutterRoster } from "./workstreamGutterModel";
import { useWorkstreamGutterRows } from "./useWorkstreamGutterRows";

/**
 * The Workstream-only sidebar of a gutter: the main sidebar's own card for one Workstream. The
 * picker and status pill sit above the card so its narrow header stays on one row. Rows drag and
 * dropped threads land here; picking a thread or Workstream never moves the main chat.
 */
export function WorkstreamGutterSidebar(props: {
  readonly slot: PopoutSlotName;
  readonly roster: WorkstreamGutterRoster;
  /** The thread the gutter shows; its row is the active one. */
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly onSelect: (threadRef: ScopedThreadRef) => void;
}) {
  const { slot, roster, activeThreadRef, onSelect } = props;
  const gt = useGT();
  const appearance = useSidebarAppearanceHost();
  const { controller, state } = usePersonalWorkstreams();
  const renderRow = useWorkstreamGutterRows({ activeThreadRef, onSelect });
  const workstream = roster.workstream;
  const { attach: attachThreadDrop, joining } = useWorkstreamGutterDrop({
    workstreamId: workstream?.id ?? null,
    members: roster.members,
    state,
    controller,
  });
  const { filter, setFilter } = useWorkstreamGutterFilter(slot, workstream?.id ?? "");
  const { nameIconProjects, newThreadAction } = useGutterNewThread(state, activeThreadRef);
  if (workstream === null) return null;
  return (
    <SidebarAppearanceProvider host={appearance}>
      <div
        {...appearance.scopeProps}
        ref={attachThreadDrop}
        data-thread-title-sidebar=""
        data-jones-popout-workstream-sidebar=""
        data-jones-thread-board=""
        aria-label={gt`Workstream`}
        className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-y-auto px-2 py-1 text-sidebar-foreground"
        onDragEnd={finishWorkstreamReferenceDrag}
      >
        <div
          data-jones-gutter-toolbar=""
          className="flex shrink-0 items-center justify-between gap-2 pe-2 pt-1"
        >
          <WorkstreamGutterPicker
            slot={slot}
            workstream={workstream}
            state={state}
            nameIconProjects={nameIconProjects}
          />
          <PersonalStatusPill
            summary={roster.summary}
            statusFilter={filter}
            onStatusFilterChange={setFilter}
          />
        </div>
        <div data-workstream-group-slot={workstream.id} className="relative py-1">
          <GutterWorkstreamCard
            roster={roster}
            workstream={workstream}
            nameIconProjects={nameIconProjects}
            newThreadAction={newThreadAction(workstream)}
            controller={controller}
            filter={filter}
            onFilterChange={setFilter}
            dropTarget={joining}
            renderRow={renderRow}
          />
        </div>
      </div>
    </SidebarAppearanceProvider>
  );
}
