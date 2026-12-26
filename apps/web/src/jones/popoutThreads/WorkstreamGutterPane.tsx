import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { PanelLeftIcon } from "lucide-react";
import { useState } from "react";

import { filterSidebarV2VisibleThreads } from "../../components/Sidebar.logic";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useNowMinute } from "../../hooks/useNowMinute";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { useDelegatedUnderParent, useQuietThreadShells } from "../../state/entities";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import { useThreadPopout } from "../../threadPopoutStore";
import { useFocusModeLayout } from "../focusMode/FocusModeLayoutContext";
import {
  PopoutPaneFrame,
  PopoutPaneHeader,
  PopoutPaneNotice,
  PopoutParkedNotice,
  PopoutThreadBody,
  PopoutWindowedNotice,
  threadDropScope,
  usePopoutThreadController,
  type PopoutDropScope,
} from "./PopoutThreadPane";
import { useWorkstreamGutterTraversal } from "./gutterThreadTraversal";
import { usePopoutSlot, usePopoutSlotStore } from "./popoutSlotStore";
import {
  isSameThread,
  popoutSlotThreadRef,
  type PopoutSlotName,
  type WorkstreamPopoutSlot,
} from "./popoutSlots";
import { usePopoutPaneDrop, type PopoutPaneDrop } from "./useThreadPaneDrop";
import { useWorkstreamGutterFilter } from "./workstreamGutterFilter";
import {
  buildWorkstreamGutterRoster,
  isWorkstreamListKnown,
  resolveGutterThread,
} from "./workstreamGutterModel";
import { WorkstreamGutterSidebar } from "./WorkstreamGutterSidebar";

/** From this width the Workstream's sidebar sits beside the chat; below it, it slides over it. */
export const WORKSTREAM_GUTTER_WIDE_PX = 540;

/** Takes keyboard focus into the drawer when it opens, so Escape closes it. */
const focusOnMount = (node: HTMLElement | null) => node?.focus({ preventScroll: true });

/** Scopes the drop listeners of a Workstream pane that shows no thread of its own. */
const WORKSTREAM_DROP_SCOPE = EnvironmentId.make("jones-popout-workstream");

/**
 * A Workstream workspace in a Focus Mode gutter: the Workstream's sidebar beside the live thread
 * picked in it, under the top bar a pop-out thread has. Picking a thread changes only this pane.
 * With no valid pick it shows the Workstream's top thread.
 */
export function WorkstreamGutterPane(props: {
  readonly slot: PopoutSlotName;
  readonly entry: WorkstreamPopoutSlot;
  /** The thread the main chat shows, which this pane never mounts a second chat for. */
  readonly mainThreadRef: ScopedThreadRef | null;
}) {
  const { slot, entry, mainThreadRef } = props;
  const { workstreamId } = entry;
  const gt = useGT();
  const paneDrop = usePopoutPaneDrop(slot);
  const closeSlot = usePopoutSlotStore((state) => state.closeSlot);
  const selectThread = usePopoutSlotStore((state) => state.selectWorkstreamThread);
  const setSidebarOpen = usePopoutSlotStore((state) => state.setWorkstreamSidebarOpen);
  const { layout } = useFocusModeLayout();
  const otherEntry = usePopoutSlot(slot === "left" ? "right" : "left");
  const otherGutterMounted = slot === "left" || layout.leftGutterWidth > 0;
  const { state } = usePersonalWorkstreams();
  const shells = useQuietThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const nowMinute = useNowMinute();
  const { filter } = useWorkstreamGutterFilter(slot, workstreamId);
  const roster = buildWorkstreamGutterRoster({
    state,
    workstreamId,
    threads: filterSidebarV2VisibleThreads(shells, null, delegatedUnderParent),
    filter,
    nowMs: Date.parse(nowMinute),
  });
  const workstream = roster.workstream;
  const activeThreadRef =
    workstream === null
      ? null
      : resolveGutterThread({
          selected: entry.selectedThreadRef,
          roster,
          loadedKeys: new Set(shells.map(personalThreadKey)),
        });
  useWorkstreamGutterTraversal(slot, {
    shown: activeThreadRef,
    listed: roster.members.map((thread) => scopeThreadRef(thread.environmentId, thread.id)),
  });
  // One thread has one composer, one draft and one read watermark: it stays out of this pane
  // while a desktop pop-out window, the main chat, or a mounted pop-out of the other gutter shows it.
  const poppedOutInWindow = useThreadPopout(activeThreadRef) !== undefined;
  const parked =
    activeThreadRef !== null &&
    (poppedOutInWindow ||
      isSameThread(activeThreadRef, mainThreadRef) ||
      (otherGutterMounted && isSameThread(activeThreadRef, popoutSlotThreadRef(otherEntry))));
  const controller = usePopoutThreadController(slot, activeThreadRef);
  const live = controller.live && !parked;

  const [wide, setWide] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Measured before paint, so the sidebar never shows in the wrong place for a frame.
  const observeBody = (host: HTMLDivElement | null) => {
    if (host === null) return undefined;
    const measure = () => setWide(host.clientWidth >= WORKSTREAM_GUTTER_WIDE_PX);
    measure();
    return observeResize(host, measure);
  };
  const docked = workstream !== null && wide && (entry.sidebarOpen ?? true);
  const drawer = workstream !== null && !wide && drawerOpen;
  const sidebarOpen = docked || drawer;
  const toggleSidebar = () => {
    if (wide) setSidebarOpen(slot, workstreamId, !docked);
    else setDrawerOpen((open) => !open);
  };
  const selectInSidebar = (threadRef: ScopedThreadRef) => {
    selectThread(slot, workstreamId, threadRef);
    // Choosing a thread is what the drawer was opened for.
    setDrawerOpen(false);
  };

  const drop: PopoutPaneDrop = {
    ...paneDrop,
    dropThread: (dropped) => {
      // A member is shown inside its Workstream; taking the slot would close the Workstream.
      const key = personalThreadKey({ environmentId: dropped.environmentId, id: dropped.threadId });
      if (roster.memberKeys.has(key)) selectInSidebar(dropped);
      else paneDrop.dropThread(dropped);
    },
  };
  const dropScope: PopoutDropScope =
    activeThreadRef === null
      ? { environmentId: WORKSTREAM_DROP_SCOPE, key: `workstream:${slot}:${workstreamId}` }
      : threadDropScope(activeThreadRef);
  const noticeHint = gt`Drag a Workstream here to switch it`;
  const rail =
    workstream === null ? null : (
      <WorkstreamGutterSidebar
        slot={slot}
        roster={roster}
        activeThreadRef={activeThreadRef}
        onSelect={selectInSidebar}
      />
    );
  const sidebarLabel = sidebarOpen ? gt`Hide Workstream sidebar` : gt`Show Workstream sidebar`;

  return (
    <PopoutPaneFrame slot={slot} state={parked ? "parked" : "live"} kind="workstream">
      <PopoutPaneHeader
        slot={slot}
        threadRef={activeThreadRef}
        dropScope={dropScope}
        projectId={controller.projectId}
        title={activeThreadRef !== null ? controller.title : (workstream?.name ?? gt`Workstream`)}
        mountHeader={live ? controller.mountHeader : undefined}
        leading={
          workstream === null ? undefined : (
            <div
              className="flex shrink-0 items-center [-webkit-app-region:no-drag]"
              data-jones-popout-header-controls=""
              data-jones-workstream-sidebar-toggle=""
            >
              <SharedTooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={sidebarLabel}
                    aria-expanded={sidebarOpen}
                    onClick={toggleSidebar}
                  >
                    <PanelLeftIcon className="size-4" />
                  </Button>
                }
                label={sidebarLabel}
                side="bottom"
              />
            </div>
          )
        }
        drop={drop}
        onOpenInMain={live ? controller.openInMain : undefined}
        onClose={() => closeSlot(slot)}
      />
      <div
        ref={observeBody}
        className="relative flex min-h-0 min-w-0 flex-1"
        data-jones-workstream-body={workstreamId}
      >
        {docked ? (
          <aside
            aria-label={gt`Workstream sidebar`}
            className="flex min-h-0 w-[17rem] max-w-[50%] shrink-0 flex-col border-r border-border bg-sidebar"
            data-jones-workstream-rail="docked"
          >
            {rail}
          </aside>
        ) : null}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-jones-workstream-main="">
          {workstream === null ? (
            <PopoutPaneNotice
              kind={isWorkstreamListKnown(state) ? "missing" : "loading"}
              dropScope={dropScope}
              drop={drop}
              hint={noticeHint}
              title={
                isWorkstreamListKnown(state)
                  ? gt`Workstream not found`
                  : gt`Loading the Workstream…`
              }
              description={
                isWorkstreamListKnown(state)
                  ? gt`This Workstream was closed or deleted.`
                  : undefined
              }
            />
          ) : activeThreadRef === null ? (
            <PopoutPaneNotice
              kind="empty"
              dropScope={dropScope}
              drop={drop}
              hint={noticeHint}
              title={gt`No active threads`}
              description={gt`This Workstream has no active threads right now. Start one from its sidebar.`}
            />
          ) : poppedOutInWindow ? (
            <PopoutWindowedNotice threadRef={activeThreadRef} drop={drop} hint={noticeHint} />
          ) : parked ? (
            <PopoutParkedNotice threadRef={activeThreadRef} drop={drop} hint={noticeHint} />
          ) : (
            // A thread of its own for each pick: nothing of the last chat carries over.
            <PopoutThreadBody
              key={scopedThreadKey(activeThreadRef)}
              slot={slot}
              threadRef={activeThreadRef}
              controller={controller}
              drop={drop}
              noticeHint={noticeHint}
            />
          )}
        </div>
        {drawer ? (
          <>
            <button
              type="button"
              aria-label={gt`Close Workstream sidebar`}
              className="absolute inset-0 z-10 cursor-default bg-black/30"
              data-jones-workstream-scrim=""
              onClick={() => setDrawerOpen(false)}
            />
            <aside
              aria-label={gt`Workstream sidebar`}
              className={cn(
                "absolute inset-y-0 left-0 z-20 flex w-[17rem] max-w-[85%] flex-col border-r border-border bg-sidebar shadow-lg",
              )}
              data-jones-workstream-rail="drawer"
              ref={focusOnMount}
              tabIndex={-1}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.stopPropagation();
                setDrawerOpen(false);
              }}
            >
              {rail}
            </aside>
          </>
        ) : null}
      </div>
    </PopoutPaneFrame>
  );
}
