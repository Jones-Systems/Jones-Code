import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { Fragment, type ReactNode } from "react";

import { WorkstreamGroup } from "../../components/workstreams/WorkstreamSidebarSection";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { useQuietThreadShell } from "../../state/entities";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import {
  SidebarAppearanceProvider,
  useSidebarAppearanceHost,
} from "../sidebarAppearance/useSidebarAppearanceHost";
import { useThreadTitleDrag } from "../threadTitleDrag/threadTitleDrag";
import { PersonalStatusPill } from "../workstreams/PersonalStatusPill";
import { useStartWorkstreamThread } from "../workstreams/useStartWorkstreamThread";
import {
  finishWorkstreamReferenceDrag,
  startWorkstreamReferenceDrag,
} from "../workstreams/workstreamReferenceDrop";
import type { PopoutSlotName } from "./popoutSlots";
import { useWorkstreamGutterDrop } from "./useWorkstreamGutterDrop";
import { useWorkstreamGutterFilter } from "./workstreamGutterFilter";
import { WorkstreamGutterPicker } from "./WorkstreamGutterPicker";
import type { WorkstreamGutterRoster } from "./workstreamGutterModel";
import { useWorkstreamGutterRows } from "./useWorkstreamGutterRows";

const NO_SNOOZED_WORKSTREAMS: ReadonlySet<string> = new Set();
const noop = () => {};

/** One row that drags like the main sidebar's: to another place here, a sidebar, a pane or a composer. */
function GutterThreadItem({
  thread,
  children,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly children: ReactNode;
}) {
  const startDrag = useThreadTitleDrag(
    scopeThreadRef(thread.environmentId, thread.id),
    thread.title,
  );
  return (
    <li
      data-personal-thread={personalThreadKey(thread)}
      className="relative cursor-grab active:cursor-grabbing"
      onPointerDown={(event) => {
        const target = event.target as Element;
        // A portaled popup's presses also reach this row through React.
        if (!event.currentTarget.contains(target)) return;
        if (target.closest("button,a,input,textarea,select")) return;
        startDrag(event);
      }}
    >
      <ul>{children}</ul>
    </li>
  );
}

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
  const projectGroups = useSidebarProjectGroups();
  const nameIconProjects = pickableProjectGroups(projectGroups).filter(
    (project) => !project.isScratch,
  );
  const { handleNewThread, defaultProjectRef } = useHandleNewThread();
  const activeShell = useQuietThreadShell(activeThreadRef);
  const newThreadAction = useStartWorkstreamThread(
    nameIconProjects,
    state,
    activeThreadRef?.environmentId ?? null,
    handleNewThread,
    [
      activeShell ? scopeProjectRef(activeShell.environmentId, activeShell.projectId) : null,
      defaultProjectRef,
    ],
  );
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
          <WorkstreamGroup
            item={workstream}
            automaticColor={roster.automaticColor}
            nameIconProjects={nameIconProjects}
            newThreadAction={newThreadAction(workstream)}
            controller={controller}
            summary={roster.summary}
            rosterTotal={roster.rosterTotal}
            members={roster.members}
            retainedThreadKey={null}
            onMinimize={noop}
            snoozedIds={NO_SNOOZED_WORKSTREAMS}
            sharedFilter={null}
            gutter={{ statusFilter: filter, onStatusFilterChange: setFilter }}
            dragging={false}
            dropTarget={joining}
            confirmingDelete={false}
            onDeleteRequested={noop}
            onDragStart={(event) => {
              if (
                event.target instanceof Element &&
                event.target.closest("[data-workstream-header-control]")
              ) {
                event.preventDefault();
                return;
              }
              // Dragging the header carries the Workstream to the other gutter or a composer.
              startWorkstreamReferenceDrag(event, workstream.id, {
                id: workstream.id,
                name: workstream.name,
              });
            }}
          >
            {(members) => (
              <ul
                data-personal-thread-list
                aria-label={gt`${{ name: workstream.name }} threads`}
                // Named members sit a fixed 8 CSS px in, as in the sidebar.
                style={{ paddingLeft: "8px" }}
              >
                {members.length === 0 ? (
                  <li className="relative px-3 pb-3 text-xs text-sidebar-muted-foreground">
                    {gt`No threads match the current filters`}
                  </li>
                ) : null}
                {members.map((thread, index) => {
                  const key = personalThreadKey(thread);
                  return (
                    <Fragment key={key}>
                      {thread.pinnedAt == null && members[index - 1]?.pinnedAt != null ? (
                        <li
                          aria-hidden
                          role="separator"
                          data-personal-pinned-divider
                          className="my-1.5 list-none border-t border-sidebar-border/60"
                        />
                      ) : null}
                      <GutterThreadItem thread={thread}>{renderRow(thread)}</GutterThreadItem>
                    </Fragment>
                  );
                })}
              </ul>
            )}
          </WorkstreamGroup>
        </div>
      </div>
    </SidebarAppearanceProvider>
  );
}
