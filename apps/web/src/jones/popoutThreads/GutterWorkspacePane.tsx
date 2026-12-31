import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { PanelLeftIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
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
import { useWorkspaceGutterTraversal } from "./gutterThreadTraversal";
import { usePopoutSlot, usePopoutSlotStore } from "./popoutSlotStore";
import {
  isSameThread,
  popoutSlotThreadRef,
  type PopoutSlotName,
  type ProfilePopoutSlot,
  type WorkstreamPopoutSlot,
} from "./popoutSlots";
import { useWorkspaceChatParked } from "./shownGutterThread";
import { usePopoutPaneDrop, type PopoutPaneDrop } from "./useThreadPaneDrop";
import { resolveGutterThread, type WorkstreamGutterRoster } from "./workstreamGutterModel";

/** From this width a workspace's sidebar sits beside the chat; below it, it slides over it. */
export const WORKSTREAM_GUTTER_WIDE_PX = 540;

/** Takes keyboard focus into the drawer when it opens, so Escape closes it. */
const focusOnMount = (node: HTMLElement | null) => node?.focus({ preventScroll: true });

/** Scopes the drop listeners of a workspace pane that shows no thread. */
const WORKSPACE_DROP_SCOPE = EnvironmentId.make("jones-popout-workspace");

/** What the pane calls its contents, so a Workstream and a profile each read as themselves. */
export interface GutterWorkspaceLabels {
  readonly sidebar: string;
  readonly showSidebar: string;
  readonly hideSidebar: string;
  readonly closeSidebar: string;
  readonly loading: string;
  readonly missing: string;
  readonly missingDescription: string;
  readonly emptyDescription: string;
  readonly dropHint: string;
}

/**
 * A workspace in a Focus Mode gutter: the sidebar of a Workstream or a profile beside the live
 * thread picked in it, under the top bar a pop-out thread has. Picking a thread changes only this
 * pane. With no valid pick it shows the workspace's top thread.
 */
export function GutterWorkspacePane(props: {
  readonly slot: PopoutSlotName;
  readonly entry: WorkstreamPopoutSlot | ProfilePopoutSlot;
  /** The Workstream's or the profile's ID. */
  readonly workspaceId: string;
  /** Its name, or `null` when it is gone or not loaded. */
  readonly name: string | null;
  /** Whether a `null` name means it is gone, not that it has yet to load. */
  readonly listKnown: boolean;
  readonly roster: Pick<WorkstreamGutterRoster, "members" | "eligible" | "memberKeys">;
  /** Every loaded thread shell, to tell a missing shell from a departed thread. */
  readonly shells: readonly EnvironmentThreadShell[];
  /** The thread the main chat shows, which this pane never mounts a second chat for. */
  readonly mainThreadRef: ScopedThreadRef | null;
  readonly labels: GutterWorkspaceLabels;
  readonly onSelectThread: (threadRef: ScopedThreadRef) => void;
  readonly onSidebarOpenChange: (open: boolean) => void;
  readonly renderSidebar: (
    activeThreadRef: ScopedThreadRef | null,
    onSelect: (threadRef: ScopedThreadRef) => void,
  ) => ReactNode;
}) {
  const { slot, entry, workspaceId, name, listKnown, roster, shells, mainThreadRef, labels } =
    props;
  const gt = useGT();
  const paneDrop = usePopoutPaneDrop(slot);
  const closeSlot = usePopoutSlotStore((state) => state.closeSlot);
  const { layout } = useFocusModeLayout();
  const otherEntry = usePopoutSlot(slot === "left" ? "right" : "left");
  const otherGutterMounted = slot === "left" || layout.leftGutterWidth > 0;
  const activeThreadRef =
    name === null
      ? null
      : resolveGutterThread({
          selected: entry.selectedThreadRef,
          roster,
          loadedKeys: new Set(shells.map(personalThreadKey)),
        });
  useWorkspaceGutterTraversal(slot, {
    shown: activeThreadRef,
    listed: roster.members.map((thread) => scopeThreadRef(thread.environmentId, thread.id)),
  });
  // One thread has one composer, one draft and one read watermark: it stays out of this pane
  // while a desktop pop-out window, the main chat, or a mounted pop-out of the other gutter shows it.
  const poppedOutInWindow = useThreadPopout(activeThreadRef) !== undefined;
  const parkedForWorkspace = useWorkspaceChatParked(
    slot,
    activeThreadRef,
    otherGutterMounted && otherEntry !== null && otherEntry.kind !== "thread",
  );
  const inMain = isSameThread(activeThreadRef, mainThreadRef);
  const parked =
    activeThreadRef !== null &&
    (poppedOutInWindow ||
      inMain ||
      parkedForWorkspace ||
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
  const docked = name !== null && wide && (entry.sidebarOpen ?? true);
  const drawer = name !== null && !wide && drawerOpen;
  const sidebarOpen = docked || drawer;
  const toggleSidebar = () => {
    if (wide) props.onSidebarOpenChange(!docked);
    else setDrawerOpen((open) => !open);
  };
  const selectInSidebar = (threadRef: ScopedThreadRef) => {
    props.onSelectThread(threadRef);
    // Choosing a thread is what the drawer was opened for.
    setDrawerOpen(false);
  };

  const drop: PopoutPaneDrop = {
    ...paneDrop,
    dropThread: (dropped) => {
      // A member is shown inside its workspace; taking the slot would close the workspace.
      const key = personalThreadKey({ environmentId: dropped.environmentId, id: dropped.threadId });
      if (roster.memberKeys.has(key)) selectInSidebar(dropped);
      else paneDrop.dropThread(dropped);
    },
  };
  const dropScope: PopoutDropScope =
    activeThreadRef === null
      ? { environmentId: WORKSPACE_DROP_SCOPE, key: `${entry.kind}:${slot}:${workspaceId}` }
      : threadDropScope(activeThreadRef);
  const rail = name === null ? null : props.renderSidebar(activeThreadRef, selectInSidebar);
  const sidebarLabel = sidebarOpen ? labels.hideSidebar : labels.showSidebar;

  return (
    <PopoutPaneFrame slot={slot} state={parked ? "parked" : "live"} kind={entry.kind}>
      <PopoutPaneHeader
        slot={slot}
        threadRef={activeThreadRef}
        dropScope={dropScope}
        projectId={controller.projectId}
        title={activeThreadRef !== null ? controller.title : (name ?? labels.missing)}
        mountHeader={live ? controller.mountHeader : undefined}
        leading={
          name === null ? undefined : (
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
        data-jones-workstream-body={workspaceId}
      >
        {docked ? (
          <aside
            aria-label={labels.sidebar}
            className="flex min-h-0 w-[17rem] max-w-[50%] shrink-0 flex-col border-r border-border bg-sidebar"
            data-jones-workstream-rail="docked"
          >
            {rail}
          </aside>
        ) : null}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-jones-workstream-main="">
          {name === null ? (
            <PopoutPaneNotice
              kind={listKnown ? "missing" : "loading"}
              dropScope={dropScope}
              drop={drop}
              hint={labels.dropHint}
              title={listKnown ? labels.missing : labels.loading}
              description={listKnown ? labels.missingDescription : undefined}
            />
          ) : activeThreadRef === null ? (
            <PopoutPaneNotice
              kind="empty"
              dropScope={dropScope}
              drop={drop}
              hint={labels.dropHint}
              title={gt`No active threads`}
              description={labels.emptyDescription}
            />
          ) : poppedOutInWindow ? (
            <PopoutWindowedNotice threadRef={activeThreadRef} drop={drop} hint={labels.dropHint} />
          ) : parked ? (
            <PopoutParkedNotice
              threadRef={activeThreadRef}
              drop={drop}
              hint={labels.dropHint}
              inOtherGutter={!inMain}
            />
          ) : (
            // A thread of its own for each pick: nothing of the last chat carries over.
            <PopoutThreadBody
              key={scopedThreadKey(activeThreadRef)}
              slot={slot}
              threadRef={activeThreadRef}
              controller={controller}
              drop={drop}
              noticeHint={labels.dropHint}
            />
          )}
        </div>
        {drawer ? (
          <>
            <button
              type="button"
              aria-label={labels.closeSidebar}
              className="absolute inset-0 z-10 cursor-default bg-black/30"
              data-jones-workstream-scrim=""
              onClick={() => setDrawerOpen(false)}
            />
            <aside
              aria-label={labels.sidebar}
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
