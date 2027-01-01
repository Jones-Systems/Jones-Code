import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  personalThreadKey,
  type PersonalWorkstreamsController,
  type PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useGT } from "gt-react";
import { Fragment, type ReactNode } from "react";

import { WorkstreamGroup } from "../../components/workstreams/WorkstreamSidebarSection";
import { useThreadTitleDrag } from "../threadTitleDrag/threadTitleDrag";
import type { PersonalStatusFilter } from "../workstreams/personalStatusFilter";
import type { WorkstreamThreadAction } from "../workstreams/useStartWorkstreamThread";
import type { WorkstreamNameIconProject } from "../workstreams/WorkstreamNameIconPicker";
import { startWorkstreamReferenceDrag } from "../workstreams/workstreamReferenceDrop";
import type { WorkstreamGutterRoster } from "./workstreamGutterModel";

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

/** Rows of one group, pins first with a divider under them. */
export function GutterThreadList({
  label,
  threads,
  renderRow,
}: {
  readonly label: string;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly renderRow: (thread: EnvironmentThreadShell) => ReactNode;
}) {
  const gt = useGT();
  return (
    <ul
      data-personal-thread-list
      aria-label={label}
      // Named members sit a fixed 8 CSS px in, as in the sidebar.
      style={{ paddingLeft: "8px" }}
    >
      {threads.length === 0 ? (
        <li className="relative px-3 pb-3 text-xs text-sidebar-muted-foreground">
          {gt`No threads match the current filters`}
        </li>
      ) : null}
      {threads.map((thread, index) => (
        <Fragment key={personalThreadKey(thread)}>
          {thread.pinnedAt == null && threads[index - 1]?.pinnedAt != null ? (
            <li
              aria-hidden
              role="separator"
              data-personal-pinned-divider
              className="my-1.5 list-none border-t border-sidebar-border/60"
            />
          ) : null}
          <GutterThreadItem thread={thread}>{renderRow(thread)}</GutterThreadItem>
        </Fragment>
      ))}
    </ul>
  );
}

/** The main sidebar's card for one Workstream, as a gutter shows it. */
export function GutterWorkstreamCard({
  roster,
  workstream,
  nameIconProjects,
  newThreadAction,
  controller,
  filter,
  onFilterChange,
  dropTarget,
  renderRow,
}: {
  readonly roster: WorkstreamGutterRoster;
  readonly workstream: PersonalWorkstreamView;
  readonly nameIconProjects: readonly WorkstreamNameIconProject[];
  readonly newThreadAction: WorkstreamThreadAction;
  readonly controller: PersonalWorkstreamsController;
  readonly filter: PersonalStatusFilter;
  readonly onFilterChange: (filter: PersonalStatusFilter | null) => void;
  readonly dropTarget: boolean;
  readonly renderRow: (thread: EnvironmentThreadShell) => ReactNode;
}) {
  const gt = useGT();
  return (
    <WorkstreamGroup
      item={workstream}
      automaticColor={roster.automaticColor}
      nameIconProjects={nameIconProjects}
      newThreadAction={newThreadAction}
      controller={controller}
      summary={roster.summary}
      rosterTotal={roster.rosterTotal}
      members={roster.members}
      retainedThreadKey={null}
      onMinimize={noop}
      snoozedIds={NO_SNOOZED_WORKSTREAMS}
      sharedFilter={null}
      gutter={{ statusFilter: filter, onStatusFilterChange: onFilterChange }}
      dragging={false}
      dropTarget={dropTarget}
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
        <GutterThreadList
          label={gt`${{ name: workstream.name }} threads`}
          threads={members}
          renderRow={renderRow}
        />
      )}
    </WorkstreamGroup>
  );
}
