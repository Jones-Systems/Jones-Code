import { shallow } from "zustand/shallow";
import { useStableCallback } from "../../hooks/useStableCallback";
import { T, useGT } from "gt-react";
import { useClientSettings } from "../../hooks/useSettings";
import "../../jones/sidebarAppearance/sidebarAppearance.workstreams.css";
import { pickSnoozePreset, resolveSnoozePresets, type SnoozePreset } from "../Sidebar.snooze";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import {
  memo,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  getPersonalWorkstreamRoutedUnseenArrivals,
  openPersonalWorkstreams,
  type PersonalResult,
  type PersonalThreadRef,
  type PersonalWorkstreamsController,
  type PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import {
  AlarmClockIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  FilterIcon,
  PencilIcon,
  PlusIcon,
  TrashIcon,
} from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  Menu,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubTrigger,
  MenuSubPopup,
  MenuTrigger,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
} from "../ui/menu";
import {
  AlertDialog,
  AlertDialogPopup,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
} from "../ui/alert-dialog";
import { NewWorkstreamProfilePicker } from "../../jones/sidebarProfiles/NewWorkstreamProfilePicker";
import { useNewWorkstreamProfile } from "../../jones/sidebarProfiles/useNewWorkstreamProfile";
import { createWorkstreamsIn } from "../../jones/sidebarProfiles/workstreamMembership";
import { WorkstreamProfileMenu } from "../../jones/sidebarProfiles/WorkstreamProfileMenu";
import { WorkstreamProfileDisclosure } from "../../jones/sidebarProfiles/WorkstreamProfileDisclosure";
import type {
  AllWorkstreamProfiles,
  WorkstreamProfileGroup,
} from "../../jones/sidebarProfiles/useAllWorkstreamProfiles";
import { ClosedWorkstreams } from "../../jones/workstreams/ClosedWorkstreams";
import { showPersonalFailure } from "../../jones/workstreams/personalNotifications";
import * as Schema from "effect/Schema";
import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "../../hooks/useLocalStorage";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { PersonalWorkstreamVisibleThreads } from "../../jones/workstreams/PersonalWorkstreamDisplayControls";
import {
  PersonalSidebarGroupHeader,
  PersonalStatusFilterIcon,
  personalStatusFilterLabels,
  WorkstreamRailToggle,
} from "../../jones/workstreams/PersonalSidebarGroupHeader";
import { useSidebarAppearancePresentation } from "../../jones/sidebarAppearance/SidebarAppearanceContext";
import { useStoredThreadBoardAppearance } from "../../jones/sidebarAppearance/useThreadBoardAppearance";
import {
  formatPersonalThreadCount,
  type PersonalThreadSummary,
} from "../../jones/workstreams/personalPresentation";
import {
  personalWorkstreamAutomaticColors,
  personalWorkstreamGroupColors,
} from "../../jones/workstreams/personalRail";
import { PersonalWorkstreamColorMenu } from "../../jones/workstreams/PersonalWorkstreamColorMenu";
import { PersonalWorkstreamTitleEditor } from "../../jones/workstreams/PersonalWorkstreamTitleEditor";
import {
  WorkstreamNameIconMenu,
  WorkstreamNameIconPicker,
  type WorkstreamNameIconProject,
} from "../../jones/workstreams/WorkstreamNameIconPicker";
import { ProjectFavicon } from "../ProjectFavicon";
import { PersonalWorkstreamsHeader } from "../../jones/workstreams/PersonalWorkstreamsHeader";
import type { WorkstreamThreadAction } from "../../jones/workstreams/useStartWorkstreamThread";

import {
  personalRecentAction,
  usePersonalStatusFilter,
  useSharedPersonalStatusFilter,
  type PersonalStatusFilter,
} from "../../jones/workstreams/personalStatusFilter";
import {
  personalGroupCollapsedKey,
  personalNamedGroupsHiddenKey,
  setPersonalGroupsCollapsed,
} from "../../jones/workstreams/personalSidebarOrder";
import {
  personalThreadExpandedKey,
  projectPersonalThreadWindow,
  readPersonalThreadWindow,
  usePersonalThreadWindow,
  type RetainedPersonalThreadPeek,
} from "../../jones/workstreams/personalThreadWindow";
import {
  finishWorkstreamReferenceDrag,
  startWorkstreamReferenceDrag,
  workstreamDragType,
} from "../../jones/workstreams/workstreamReferenceDrop";
import { useRegisterNamedWorkstreamsReveal } from "../../jones/workstreams/workstreamSidebarFocus";
import { useRegisterWorkstreamThreadReveal } from "../../jones/threadSidebarFocus/threadSidebarFocus";
import { createSidebarDragAutoScroll } from "../../jones/workstreams/sidebarDragAutoScroll";
import {
  createWorkstreamInsertionStore,
  WorkstreamInsertionLine,
} from "../../jones/workstreams/WorkstreamInsertionLine";

const headerControlClassName =
  "pointer-events-none grid size-5 cursor-pointer place-items-center rounded-sm text-sidebar-muted-foreground opacity-0 outline-none group-hover/ws-header:pointer-events-auto group-hover/ws-header:opacity-100 group-focus-within/ws-header:pointer-events-auto group-focus-within/ws-header:opacity-100 hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function currentSnoozePresets(
  timestampFormat: Parameters<typeof resolveSnoozePresets>[1],
  environmentId: Parameters<typeof resolveSnoozePresets>[2],
) {
  return resolveSnoozePresets(new Date(), timestampFormat, environmentId);
}

const lifecycles = ["planned", "active", "paused", "completed", "deferred", "abandoned"] as const;
const lifecycleLabel = (value: string) => value[0]!.toUpperCase() + value.slice(1);
const menuStatusFilters = ["working", "hide-working", "input", "done", "pinned"] as const;

function useHeaderContextMenu(onOpen?: () => void) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ getBoundingClientRect: () => DOMRect }>();
  const onOpenChange = (next: boolean) => {
    if (next) onOpen?.();
    setOpen(next);
  };
  const openFromHeader = (
    event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>,
    point?: { x: number; y: number },
  ) => {
    if (event.target instanceof Element && event.target.closest("input")) return;
    event.preventDefault();
    event.stopPropagation();
    const bounds = event.currentTarget.getBoundingClientRect();
    const { x, y } = point ?? { x: bounds.left, y: bounds.bottom };
    setAnchor({ getBoundingClientRect: () => new DOMRect(x, y, 0, 0) });
    onOpenChange(true);
  };
  return {
    open,
    onOpenChange,
    anchor,
    onContextMenu: (event: MouseEvent<HTMLElement>) =>
      openFromHeader(
        event,
        event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined,
      ),
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        openFromHeader(event);
      }
    },
  };
}

type ThreadWindow = ReturnType<typeof usePersonalThreadWindow>;

function ThreadWindowFooter({
  name,
  showMoreCount,
  threadWindow,
}: {
  name: string;
  showMoreCount: number;
  threadWindow: ThreadWindow;
}) {
  const gt = useGT();
  const { expanded, limit, setExpanded } = threadWindow;
  if (showMoreCount === 0 && !expanded) return null;
  return (
    <button
      data-workstream-window-footer
      type="button"
      className="flex h-4 w-full cursor-pointer items-center justify-center gap-1 rounded-sm px-2 text-2xs leading-none font-normal whitespace-nowrap text-sidebar-muted-foreground outline-hidden before:me-1 before:h-px before:min-w-0 before:flex-1 before:bg-sidebar-border/30 after:ms-1 after:h-px after:min-w-0 after:flex-1 after:bg-sidebar-border/30 hover:text-sidebar-foreground focus-visible:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-6"
      aria-expanded={expanded}
      aria-label={
        expanded
          ? gt`Show only ${{ limit }} threads in ${{ name }}`
          : showMoreCount === 1
            ? gt`Show 1 more thread in ${{ name }}`
            : gt`Show ${{ count: showMoreCount }} more threads in ${{ name }}`
      }
      onClick={() => setExpanded((value) => !value)}
    >
      <ChevronDownIcon
        aria-hidden
        className={`size-2.5 shrink-0 ${expanded ? "rotate-180" : ""}`}
      />
      {expanded ? gt`Show fewer` : gt`Show ${{ count: showMoreCount }} more`}
    </button>
  );
}

const collapsedSchema = Schema.Boolean;
const emptySummary: PersonalThreadSummary = {
  total: 0,
  running: 0,
  attention: 0,
  failed: 0,
  done: 0,
};
export function WorkstreamCreateForm({
  controller,
  nameIconProjects = [],
  canSetNameIcon = false,
  open,
  onClose,
  onPendingChange,
}: {
  controller: PersonalWorkstreamsController;
  nameIconProjects?: readonly WorkstreamNameIconProject[] | undefined;
  canSetNameIcon?: boolean;
  open: boolean;
  onClose: () => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const [name, setName] = useState("");
  const [nameIconProjectKey, setNameIconProjectKey] = useState<string | null>(null);
  const profile = useNewWorkstreamProfile();
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const nameRowRef = useRef<HTMLDivElement | null>(null);
  const profileRowRef = useRef<HTMLDivElement | null>(null);
  const gt = useGT();
  if (!open) return null;
  const showIcon = canSetNameIcon || nameIconProjectKey !== null;
  return (
    <form
      className="flex flex-col gap-1.5 p-2"
      onSubmit={async (event) => {
        event.preventDefault();
        if (pendingRef.current || !name.trim() || (nameIconProjectKey && !canSetNameIcon)) return;
        pendingRef.current = true;
        setPending(true);
        onPendingChange(true);
        try {
          const result = await createWorkstreamsIn(controller, () => profile.membershipProfileId, {
            announceHidden: true,
          }).create({
            name: name.trim(),
            ...(nameIconProjectKey ? { nameIconProjectKey } : {}),
          });
          if (result.ok) {
            setName("");
            setNameIconProjectKey(null);
            profile.reset();
            onClose();
          } else showPersonalFailure(result.failure);
        } catch (error) {
          setPending(false);
          onPendingChange(false);
          pendingRef.current = false;
          throw error;
        }
        setPending(false);
        onPendingChange(false);
        pendingRef.current = false;
      }}
    >
      <div
        ref={nameRowRef}
        className={showIcon ? "grid grid-cols-[--spacing(7.5)_minmax(0,1fr)] gap-1" : "grid"}
      >
        {showIcon ? (
          <WorkstreamNameIconPicker
            projects={nameIconProjects}
            value={nameIconProjectKey}
            onChange={setNameIconProjectKey}
            disabled={pending}
            rowRef={nameRowRef}
          />
        ) : null}
        <Input
          autoFocus
          size="compact"
          aria-label={gt`Workstream name`}
          placeholder={gt`Workstream name`}
          maxLength={160}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </div>
      <div ref={profileRowRef} className="flex items-center gap-1">
        <NewWorkstreamProfilePicker
          value={profile.profileId}
          onChange={profile.pick}
          disabled={pending}
          rowRef={profileRowRef}
        />
        <div className="ms-auto flex shrink-0 gap-1">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={pending}
            onClick={() => {
              setNameIconProjectKey(null);
              profile.reset();
              onClose();
            }}
          >
            {gt`Cancel`}
          </Button>
          <Button
            type="submit"
            size="xs"
            disabled={pending || !name.trim() || Boolean(nameIconProjectKey && !canSetNameIcon)}
          >
            {gt`Create`}
          </Button>
        </div>
      </div>
    </form>
  );
}
/**
 * A Workstream card shown outside the sidebar, such as in a Focus Mode gutter that holds one
 * Workstream. It keeps its own status filter and collapsed state instead of the sidebar's, lists
 * every member it is given instead of a window of them, leaves the status pill to its host, and
 * leaves the actions that need the whole sidebar (reordering, deleting, visible-thread limits) to it.
 */
export interface WorkstreamGroupGutter {
  readonly statusFilter: PersonalStatusFilter | null;
  readonly onStatusFilterChange: (filter: PersonalStatusFilter | null) => void;
}

/** One Workstream: its header, status pill, actions and the member rows `children` renders. */
export function WorkstreamGroup<T extends PersonalThreadRef>({
  item,
  automaticColor,
  nameIconProjects,
  newThreadAction,
  controller,
  children,
  summary,
  rosterTotal,
  dragging,
  dropTarget,
  onDragStart,
  confirmingDelete,
  onDeleteRequested,
  members,
  retainedThreadKey,
  onMinimize,
  snoozedIds,
  reorderIds,
  sharedFilter,
  onShowRecent,
  gutter,
}: {
  item: PersonalWorkstreamView;
  automaticColor: string | undefined;
  nameIconProjects: readonly WorkstreamNameIconProject[];
  newThreadAction: WorkstreamThreadAction | undefined;
  controller: PersonalWorkstreamsController;
  children: (members: readonly T[], collapsed: boolean) => ReactNode;
  members: readonly T[];
  retainedThreadKey: string | null;
  onMinimize: (arrivals: ReturnType<typeof getPersonalWorkstreamRoutedUnseenArrivals>) => void;
  snoozedIds: ReadonlySet<string>;
  reorderIds?: readonly string[] | undefined;
  sharedFilter: PersonalStatusFilter | null;
  onShowRecent?: (() => void) | undefined;
  gutter?: WorkstreamGroupGutter | undefined;
  summary: PersonalThreadSummary;
  rosterTotal: number;
  dragging: boolean;
  dropTarget: boolean;
  onDragStart: (event: DragEvent<HTMLDivElement>) => void;
  confirmingDelete: boolean;
  onDeleteRequested: () => void;
}) {
  const state = useAtomValue(controller.state);
  const colors = personalWorkstreamGroupColors(item, automaticColor);
  const { clickRailToCollapse } = useStoredThreadBoardAppearance();
  const accentLine = useSidebarAppearancePresentation()?.workstreamAccentLine;
  const railToggleEnabled = clickRailToCollapse !== false && accentLine !== "hidden";
  const [storedCollapsed, setStoredCollapsed] = useLocalStorage(
    personalGroupCollapsedKey(item.id),
    false,
    collapsedSchema,
  );
  const [gutterCollapsed, setGutterCollapsed] = useState(false);
  const collapsed = gutter ? gutterCollapsed : storedCollapsed;
  const setCollapsed = (update: boolean | ((value: boolean) => boolean)) =>
    gutter ? setGutterCollapsed(update) : setStoredCollapsed(update);
  const [editing, setEditing] = useState<"name" | null>(null);
  const threadWindow = usePersonalThreadWindow(item.id);
  const projected = gutter
    ? { visibleThreads: collapsed ? [] : members, showMoreCount: 0 }
    : projectPersonalThreadWindow(
        members,
        { ...threadWindow, collapsed },
        {
          state,
          retainedThreadKey,
        },
      );
  const routedArrivals = getPersonalWorkstreamRoutedUnseenArrivals(state, item.id);
  const sidebarFilter = usePersonalStatusFilter(item.id);
  const statusFilter = gutter ? gutter.statusFilter : sidebarFilter.filter;
  const setStatusFilter: (filter: PersonalStatusFilter | null) => void = gutter
    ? gutter.onStatusFilterChange
    : sidebarFilter.setFilter;
  const activeFilter = statusFilter === "all" ? null : statusFilter;
  const clearFilter = () => setStatusFilter(gutter || sharedFilter === "all" ? null : "all");
  const setNameIcon = controller.setNameIcon;
  const nameIconProject = nameIconProjects.find(
    (project) => project.projectKey === item.nameIcon?.projectKey,
  );
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const run = async (operation: () => Promise<PersonalResult<unknown>>) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    return Promise.resolve()
      .then(operation)
      .then((result) => {
        if (!result.ok) showPersonalFailure(result.failure);
        return result;
      })
      .finally(() => {
        pendingRef.current = false;
        setPending(false);
      });
  };
  const closing = state.pendingCloseWorkstreamIds?.has(item.id) === true;
  const canEdit = state.canCreate && !closing;
  const sectionRef = useRef<HTMLElement>(null);
  const finishRename = (restoreFocus = true) => {
    setEditing(null);
    if (restoreFocus)
      requestAnimationFrame(() =>
        sectionRef.current
          ?.querySelector<HTMLButtonElement>("[data-workstream-header] button")
          ?.focus(),
      );
  };
  const startRename = () => {
    if (!canEdit || pendingRef.current || confirmingDelete) return;
    setEditing("name");
  };
  const saveRename = (name: string) => {
    if (!canEdit || pendingRef.current) return Promise.reject(new Error("Rename is unavailable."));
    pendingRef.current = true;
    setPending(true);
    return Promise.resolve()
      .then(() => controller.rename(item.id, name))
      .then((result) => {
        if (!result.ok) {
          showPersonalFailure(result.failure);
          throw new Error("Rename could not be saved.");
        }
        // A blur save must preserve the field the user moved to, including
        // when focus changed while an Enter save was still pending.
        finishRename(sectionRef.current?.querySelector("input") === document.activeElement);
      })
      .finally(() => {
        pendingRef.current = false;
        setPending(false);
      });
  };
  const orderedIds =
    reorderIds ??
    openPersonalWorkstreams(state)
      .filter((entry) => !snoozedIds.has(entry.id))
      .map((entry) => entry.id);
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const snoozeEnvironmentId = state.environments.find(
    (entry) => entry.status === "ready",
  )?.environmentId;
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [snoozePresets, setSnoozePresets] = useState<readonly SnoozePreset[]>([]);
  const refreshSnoozePresets = () => {
    if (snoozeEnvironmentId)
      setSnoozePresets(currentSnoozePresets(timestampFormat, snoozeEnvironmentId));
  };
  const contextMenu = useHeaderContextMenu(refreshSnoozePresets);
  const canSnooze = state.canSnooze && !closing && !pending && Boolean(snoozeEnvironmentId);
  const newThreadLabel = gt`New thread in ${{ name: item.name }}`;
  const snooze = async (preset: SnoozePreset | "custom") => {
    if (!controller.setSnoozedUntil || !snoozeEnvironmentId) return;
    const choice =
      preset === "custom"
        ? await requestCustomSnooze("workstream")
        : pickSnoozePreset(snoozePresets, preset.id, timestampFormat, snoozeEnvironmentId);
    if (!choice) return;
    await run(async () => {
      const result = await controller.setSnoozedUntil!(item.id, choice.snoozedUntil);
      return result.ok ? { ok: true, value: undefined } : result;
    });
  };
  const snoozeItems = (
    <>
      {snoozePresets.map((preset) => (
        <MenuItem key={preset.id} onClick={() => void snooze(preset)}>
          {preset.label} ({preset.whenLabel})
        </MenuItem>
      ))}
      <MenuSeparator />
      <MenuItem onClick={() => void snooze("custom")}>
        <T>Custom…</T>
      </MenuItem>
    </>
  );
  const toggleCollapsed = () => {
    if (!collapsed) onMinimize(routedArrivals);
    // The sidebar's row window is its own; a gutter's toggle never touches it.
    if (!gutter) threadWindow.setExpanded(false);
    setCollapsed((value) => !value);
    return () => {
      setCollapsed(collapsed);
      if (!gutter) threadWindow.setExpanded(threadWindow.expanded);
    };
  };
  const index = orderedIds.indexOf(item.id);
  return (
    <section
      ref={sectionRef}
      data-native-workstream={JSON.stringify(item.id)}
      data-jones-board-section="workstream"
      data-thread-drop-target={dropTarget ? "" : undefined}
      className={`min-w-0 rounded-lg ${dragging ? "opacity-50" : ""} ${dropTarget ? "ring-2 ring-inset ring-primary/70 forced-colors:outline forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-current" : ""}`}
      style={
        {
          "--jones-board-section-rail": colors.rail,
          "--jones-board-section-accent": dropTarget && collapsed ? "transparent" : colors.color,
          backgroundColor:
            dropTarget && collapsed
              ? "color-mix(in oklab, var(--primary) 3.25%, transparent)"
              : undefined,
        } as CSSProperties
      }
    >
      <div
        data-workstream-header
        className="flex min-w-0 cursor-pointer"
        draggable={!pending && !confirmingDelete && !editing}
        onDragStart={onDragStart}
        onContextMenu={contextMenu.onContextMenu}
        onKeyDown={contextMenu.onKeyDown}
      >
        <PersonalSidebarGroupHeader
          name={item.name}
          hasContextMenu
          nameIcon={nameIconProject ? <ProjectFavicon project={nameIconProject} /> : null}
          collapsed={collapsed}
          deferTitleToggle={!collapsed && (routedArrivals.length > 0 || retainedThreadKey !== null)}
          onToggle={toggleCollapsed}
          summary={summary}
          rosterTotal={rosterTotal}
          filterButtonsElsewhere={gutter !== undefined}
          statusFilter={statusFilter}
          onStatusFilterChange={setStatusFilter}
          recent={onShowRecent && personalRecentAction(item.id, onShowRecent)}
          snoozeControl={
            canSnooze ? (
              <Menu
                open={snoozeOpen}
                onOpenChange={(open) => {
                  setSnoozeOpen(open);
                  if (open) refreshSnoozePresets();
                }}
              >
                <MenuTrigger
                  render={
                    <button
                      type="button"
                      aria-label={gt`Snooze ${{ name: item.name }}`}
                      draggable={false}
                      data-workstream-header-control
                      data-snooze-open={snoozeOpen ? "" : undefined}
                      className={`${headerControlClassName} data-snooze-open:pointer-events-auto data-snooze-open:opacity-100`}
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => event.stopPropagation()}
                      onDoubleClick={(event) => event.stopPropagation()}
                      onDragStart={(event) => {
                        event.stopPropagation();
                        event.preventDefault();
                      }}
                    />
                  }
                >
                  <AlarmClockIcon aria-hidden="true" className="size-3.5" />
                </MenuTrigger>
                <MenuPopup aria-label={gt`Snooze ${{ name: item.name }}`} align="end">
                  {snoozeItems}
                </MenuPopup>
              </Menu>
            ) : null
          }
          newThreadControl={
            newThreadAction && !closing && !pending ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label={newThreadLabel}
                      aria-disabled={"disabledReason" in newThreadAction || undefined}
                      aria-description={
                        "disabledReason" in newThreadAction
                          ? newThreadAction.disabledReason
                          : undefined
                      }
                      draggable={false}
                      data-workstream-header-control
                      className={`${headerControlClassName} aria-disabled:cursor-not-allowed aria-disabled:hover:bg-transparent aria-disabled:hover:text-sidebar-muted-foreground group-hover/ws-header:aria-disabled:opacity-40 group-focus-within/ws-header:aria-disabled:opacity-40`}
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation();
                        if ("run" in newThreadAction) newThreadAction.run();
                      }}
                      onDoubleClick={(event) => event.stopPropagation()}
                      onDragStart={(event) => {
                        event.stopPropagation();
                        event.preventDefault();
                      }}
                    />
                  }
                >
                  <PlusIcon aria-hidden="true" className="size-3.5" />
                </TooltipTrigger>
                <TooltipPopup side="top">
                  {"disabledReason" in newThreadAction ? (
                    newThreadAction.disabledReason
                  ) : (
                    <>
                      <span className="block">{newThreadLabel}</span>
                      {newThreadAction.targetLabel ? (
                        <span className="block">{newThreadAction.targetLabel}</span>
                      ) : null}
                    </>
                  )}
                </TooltipPopup>
              </Tooltip>
            ) : null
          }
          {...(canEdit && !pending && !confirmingDelete ? { onRenameRequested: startRename } : {})}
          nameEditor={
            editing === "name" ? (
              <PersonalWorkstreamTitleEditor
                name={item.name}
                pending={pending}
                onSave={saveRename}
                onCancel={finishRename}
              />
            ) : null
          }
        />
      </div>
      {railToggleEnabled ? (
        <WorkstreamRailToggle name={item.name} collapsed={collapsed} onToggle={toggleCollapsed} />
      ) : null}
      <Menu open={contextMenu.open} onOpenChange={contextMenu.onOpenChange}>
        <MenuPopup
          aria-label={`Workstream actions for ${item.name}`}
          align="start"
          {...(contextMenu.anchor ? { anchor: contextMenu.anchor } : {})}
        >
          {newThreadAction ? (
            <>
              <MenuItem
                disabled={"disabledReason" in newThreadAction}
                onClick={"run" in newThreadAction ? newThreadAction.run : undefined}
                aria-label="New thread"
                aria-description={
                  "disabledReason" in newThreadAction ? newThreadAction.disabledReason : undefined
                }
              >
                <PlusIcon aria-hidden />
                <span>
                  New thread
                  {"disabledReason" in newThreadAction ? (
                    <span className="block max-w-48 text-xs text-muted-foreground">
                      {newThreadAction.disabledReason}
                    </span>
                  ) : null}
                </span>
              </MenuItem>
              <MenuSeparator />
            </>
          ) : null}
          <MenuItem disabled={!canEdit || pending} onClick={startRename}>
            <PencilIcon aria-hidden /> Rename
          </MenuItem>
          <PersonalWorkstreamColorMenu
            color={item.color}
            automaticColor={colors.automaticColor}
            disabled={!canEdit || pending}
            onSelect={(color) => void run(() => controller.setColor(item.id, color))}
          />
          <WorkstreamProfileMenu workstream={item} />
          <MenuSub>
            <MenuSubTrigger disabled={!canSnooze}>
              <AlarmClockIcon aria-hidden /> Snooze
            </MenuSubTrigger>
            <MenuSubPopup>{snoozeItems}</MenuSubPopup>
          </MenuSub>
          <MenuSub>
            <MenuSubTrigger>
              <FilterIcon aria-hidden="true" /> <T>Filter</T>
              {activeFilter ? (
                <MenuItemDetail>{personalStatusFilterLabels[activeFilter]}</MenuItemDetail>
              ) : null}
            </MenuSubTrigger>
            <MenuSubPopup aria-label={gt`Filter`}>
              <MenuRadioGroup value={activeFilter ?? "all"}>
                <MenuRadioItem value="all" closeOnClick onClick={clearFilter}>
                  <span className="flex items-center gap-2">
                    <T>All</T>
                    <MenuRadioItemIndicator className="ms-auto" />
                  </span>
                </MenuRadioItem>
                {menuStatusFilters.map((filter) => (
                  <MenuRadioItem
                    key={filter}
                    value={filter}
                    closeOnClick
                    onClick={() =>
                      activeFilter === filter ? clearFilter() : setStatusFilter(filter)
                    }
                  >
                    <span className="flex items-center gap-2">
                      <PersonalStatusFilterIcon filter={filter} />
                      {personalStatusFilterLabels[filter]}
                      <MenuRadioItemIndicator className="ms-auto" />
                    </span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuSubPopup>
          </MenuSub>
          <MenuSeparator />
          <MenuSub>
            <MenuSubTrigger disabled={!canEdit || pending}>
              Workstream state <MenuItemDetail>{lifecycleLabel(item.lifecycle)}</MenuItemDetail>
            </MenuSubTrigger>
            <MenuSubPopup>
              <MenuRadioGroup value={item.lifecycle} aria-label="Workstream state">
                {lifecycles.map((lifecycle) => (
                  <MenuRadioItem
                    key={lifecycle}
                    value={lifecycle}
                    disabled={!canEdit || pending}
                    closeOnClick
                    onClick={() => {
                      if (item.lifecycle === lifecycle) return;
                      void run(async () => {
                        const result = await controller.setLifecycle(item.id, lifecycle);
                        return result.ok ? { ok: true, value: undefined } : result;
                      });
                    }}
                  >
                    <span className="flex items-center justify-between gap-4">
                      {lifecycleLabel(lifecycle)}
                      <MenuRadioItemIndicator />
                    </span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuSubPopup>
          </MenuSub>
          {setNameIcon ? (
            <WorkstreamNameIconMenu
              projects={nameIconProjects}
              value={item.nameIcon?.projectKey ?? null}
              unavailableReason={
                pending || closing
                  ? "A Workstream change is being saved."
                  : !state.canSetNameIcon
                    ? "A writable connection with Workstream icon support is required."
                    : undefined
              }
              onChange={(projectKey) => void run(() => setNameIcon(item.id, projectKey))}
            />
          ) : null}
          {gutter ? null : (
            <>
              <MenuSeparator />
              <PersonalWorkstreamVisibleThreads
                limit={threadWindow.limit}
                onChange={threadWindow.setLimit}
              />
              <MenuSeparator />
            </>
          )}
          {gutter ? null : (
            <>
              <MenuItem
                disabled={!canEdit || pending || index === 0}
                onClick={() =>
                  void run(async () => {
                    const result = await controller.reorder(item.id, {
                      afterId: orderedIds[index - 1]!,
                      beforeId: orderedIds[index - 2] ?? null,
                    });
                    return result.ok ? { ok: true, value: undefined } : result;
                  })
                }
              >
                <ArrowUpIcon aria-hidden /> Move up
              </MenuItem>
              <MenuItem
                disabled={!canEdit || pending || index === orderedIds.length - 1}
                onClick={() =>
                  void run(async () => {
                    const result = await controller.reorder(item.id, {
                      beforeId: orderedIds[index + 1]!,
                      afterId: orderedIds[index + 2] ?? null,
                    });
                    return result.ok ? { ok: true, value: undefined } : result;
                  })
                }
              >
                <ArrowDownIcon aria-hidden /> Move down
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                variant="destructive"
                disabled={!canEdit || pending}
                onClick={onDeleteRequested}
              >
                <TrashIcon aria-hidden /> Delete Workstream…
              </MenuItem>
            </>
          )}
        </MenuPopup>
      </Menu>
      {(!collapsed || projected.visibleThreads.length > 0) &&
        children(projected.visibleThreads, collapsed)}
      {!collapsed && !gutter && (
        <ThreadWindowFooter
          name={item.name}
          showMoreCount={projected.showMoreCount}
          threadWindow={threadWindow}
        />
      )}
    </section>
  );
}
// Compare the small derived collections by contents. Event handlers below
// stay current through the committed render even on a memo hit.
const MemoGroup = memo(WorkstreamGroup, (previous, next) => {
  const { members, summary, snoozedIds, nameIconProjects, newThreadAction, ...rest } = previous;
  const {
    members: rows,
    summary: counts,
    snoozedIds: hidden,
    nameIconProjects: projects,
    newThreadAction: action,
    ...other
  } = next;
  return (
    shallow(rest, other) &&
    shallow(summary, counts) &&
    shallow(newThreadAction, action) &&
    shallow(nameIconProjects, projects) &&
    shallow(members, rows) &&
    shallow(snoozedIds, hidden)
  );
}) as typeof WorkstreamGroup;

function SidebarWorkstream<T extends PersonalThreadRef>({
  renderMembers,
  ...props
}: Omit<Parameters<typeof WorkstreamGroup<T>>[0], "children"> & {
  renderMembers: (id: string | null, members: readonly T[], collapsed: boolean) => ReactNode;
}) {
  const { item, newThreadAction } = props;
  const render = (members: readonly T[], collapsed: boolean) =>
    renderMembers(item.id, members, collapsed);
  const run = useStableCallback(() => {
    if (newThreadAction && "run" in newThreadAction) newThreadAction.run();
  });
  return (
    <MemoGroup
      {...props}
      newThreadAction={
        newThreadAction && "run" in newThreadAction ? { ...newThreadAction, run } : newThreadAction
      }
      onMinimize={useStableCallback(props.onMinimize)}
      onDeleteRequested={useStableCallback(props.onDeleteRequested)}
      onDragStart={useStableCallback(props.onDragStart)}
    >
      {render}
    </MemoGroup>
  );
}

export function WorkstreamSidebarSection<T extends PersonalThreadRef>({
  interactive = true,
  controller,
  nameIconProjects = [],
  newThreadAction,
  drafts,
  afterHeader,
  renderMembers,
  onOpenHistoryThread,
  summaries,
  rosterTotals,
  unassignedSummary = emptySummary,
  membersByGroup,
  retainedPeek,
  clearRetainedPeek,
  onShowRecent,
  dropTargetId,
  snoozedIds = new Set<string>(),
  profileWorkstreams,
}: {
  controller: PersonalWorkstreamsController;
  interactive?: boolean;
  nameIconProjects?: readonly WorkstreamNameIconProject[] | undefined;
  newThreadAction?: ((workstream: PersonalWorkstreamView) => WorkstreamThreadAction) | undefined;
  drafts?: ReactNode;
  afterHeader?: ReactNode;
  onShowRecent?: (() => void) | undefined;
  dropTargetId?: string | null | undefined;
  /** Not listed here: snoozed, or outside the selected sidebar profile. */
  snoozedIds?: ReadonlySet<string>;
  profileWorkstreams?: AllWorkstreamProfiles | undefined;
  onOpenHistoryThread?: ((thread: PersonalThreadRef) => void) | undefined;
  renderMembers: (id: string | null, members: readonly T[], collapsed: boolean) => ReactNode;
  membersByGroup: ReadonlyMap<string | null, readonly T[]>;
  retainedPeek?: RetainedPersonalThreadPeek | null | undefined;
  clearRetainedPeek?: ((ids: readonly string[]) => void) | undefined;
  summaries?: ReadonlyMap<string, PersonalThreadSummary>;
  rosterTotals?: ReadonlyMap<string, number>;
  unassignedSummary?: PersonalThreadSummary;
}) {
  const state = useAtomValue(controller.state);
  const [unassignedCollapsed, setUnassignedCollapsed] = useLocalStorage(
    personalGroupCollapsedKey(null),
    false,
    collapsedSchema,
  );
  const unassignedWindow = usePersonalThreadWindow(null);
  const unassigned = projectPersonalThreadWindow(
    membersByGroup.get(null) ?? [],
    {
      ...unassignedWindow,
      collapsed: unassignedCollapsed,
    },
    {
      state,
      retainedThreadKey: null,
      includeRoutedUnseen: false,
    },
  );
  const unassignedMenu = useHeaderContextMenu();
  // Hiding is separate from each group's own collapsed state so showing again restores it exactly.
  const [namedHidden, setNamedHidden] = useLocalStorage(
    personalNamedGroupsHiddenKey,
    false,
    collapsedSchema,
  );
  useRegisterNamedWorkstreamsReveal((workstreamId) => {
    setNamedHidden(false);
    profileWorkstreams?.reveal(workstreamId);
  }, interactive);
  const gt = useGT();
  const namedGroupsId = useId();
  const allOpenWorkstreams = openPersonalWorkstreams(state);
  const openWorkstreams = allOpenWorkstreams.filter((entry) => !snoozedIds.has(entry.id));
  useRegisterWorkstreamThreadReveal((threadKey) => {
    const matchesThread = (member: T) =>
      scopedThreadKey(scopeThreadRef(member.environmentId, member.id)) === threadKey;
    const unassignedMembers = membersByGroup.get(null) ?? [];
    const unassignedIndex = unassignedMembers.findIndex(matchesThread);
    if (unassignedIndex !== -1) {
      if (unassignedCollapsed) setUnassignedCollapsed(false);
      if (!unassignedWindow.expanded && unassignedIndex >= unassignedWindow.limit) {
        unassignedWindow.setExpanded(true);
      }
      return;
    }
    for (const item of openWorkstreams) {
      const members = membersByGroup.get(item.id) ?? [];
      const memberIndex = members.findIndex(matchesThread);
      if (memberIndex === -1) continue;
      if (namedHidden) setNamedHidden(false);
      profileWorkstreams?.reveal(item.id);
      const collapsedKey = personalGroupCollapsedKey(item.id);
      if (readLocalStorageValue(collapsedKey, false, collapsedSchema)) {
        writeLocalStorageValue(collapsedKey, false, false, collapsedSchema);
      }
      const groupWindow = readPersonalThreadWindow(item.id);
      if (!groupWindow.expanded && memberIndex >= groupWindow.limit) {
        writeLocalStorageValue(personalThreadExpandedKey(item.id), true, false, Schema.Boolean);
      }
      return;
    }
  }, interactive);
  const automaticColors = personalWorkstreamAutomaticColors(allOpenWorkstreams);
  const namedIds = openWorkstreams.map((entry) => entry.id);
  const groupsByWorkstreamId = new Map(
    profileWorkstreams?.groups.flatMap((group) =>
      group.workstreamIds.map((id) => [id, group] as const),
    ),
  );
  const dismissRoutedPeeks = (
    ids: readonly string[],
    arrivals: ReturnType<typeof getPersonalWorkstreamRoutedUnseenArrivals>,
  ) => {
    clearRetainedPeek?.(ids);
    if (arrivals.length > 0) void controller.acknowledgeRouted?.(arrivals);
  };
  const sharedStatus = useSharedPersonalStatusFilter(namedIds);
  const namedSummary = openWorkstreams.reduce(
    (total, entry) => {
      const summary = summaries?.get(entry.id) ?? emptySummary;
      return {
        running: total.running + summary.running,
        attention: total.attention + summary.attention,
        done: total.done + summary.done,
      };
    },
    { running: 0, attention: 0, done: 0 },
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const deletePendingRef = useRef(false);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const removedRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restore failure focus after the committed DOM has enabled Cancel.
  useLayoutEffect(() => {
    if (deleteFailed && !deletePending) cancelDeleteRef.current?.focus();
  }, [deleteFailed, deletePending]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Dismiss an idle confirmation when its live target disappears; pending optimistic removal retains ownership here.
  useEffect(() => {
    if (
      deleteTarget &&
      !deletePending &&
      !state.workstreams.some((entry) => entry.id === deleteTarget.id)
    ) {
      removedRef.current = true;
      // oxlint-disable-next-line react/set-state-in-effect -- External controller removal invalidates the independent confirmation target.
      setDeleteTarget(null);
    }
  }, [deleteTarget, deletePending, state.workstreams]);
  const draggedRef = useRef<string | null>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [insertion] = useState(createWorkstreamInsertionStore);
  const reorderPending = useRef(false);
  const clearDrag = () => {
    finishWorkstreamReferenceDrag();
    draggedRef.current = null;
    setDraggedId(null);
    insertion.set(null);
  };
  const destination = (target: HTMLElement, targetId: string, y: number) => {
    const source = draggedRef.current;
    if (!source || !state.canCreate || reorderPending.current) return null;
    const profileGroup = groupsByWorkstreamId.get(targetId);
    if (profileWorkstreams && (profileGroup === undefined || !profileGroup.expanded)) return null;
    const ids = profileGroup?.workstreamIds ?? namedIds;
    const sourceIndex = ids.indexOf(source);
    if (sourceIndex < 0) return null;
    const others = ids.filter((id) => id !== source);
    if (targetId === source) return null;
    const header = target.querySelector("[data-workstream-header]");
    if (!header) return null;
    // Rows can make a group very tall. Header halves must remain reachable
    // drop targets in both directions regardless of the group's member count.
    const rect = header.getBoundingClientRect();
    const index = others.indexOf(targetId);
    if (index < 0) return null;
    const slot = index + (y >= rect.top + rect.height / 2 ? 1 : 0);
    if (slot === sourceIndex) return null;
    return {
      beforeId: others[slot - 1] ?? null,
      afterId: others[slot] ?? null,
      profileId: profileGroup?.profile.id ?? null,
    };
  };
  const updateScrolledInsertion = useEffectEvent(({ x, y }: { x: number; y: number }) => {
    const slot = containerRef.current?.ownerDocument
      .elementFromPoint(x, y)
      ?.closest<HTMLElement>("[data-workstream-group-slot]");
    const id = slot?.dataset.workstreamGroupSlot;
    insertion.set(
      id && slot && containerRef.current?.contains(slot) ? destination(slot, id, y) : null,
    );
  });
  const canScrollDrag =
    state.canCreate && !namedHidden && openWorkstreams.some((entry) => entry.id === draggedId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Bind native drag listeners and the scroll animation to the active Workstream reorder.
  useEffect(() => {
    if (!canScrollDrag) return;
    const viewport = containerRef.current?.closest<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    );
    if (!viewport) return;
    const scroll = createSidebarDragAutoScroll(
      viewport,
      (point) => updateScrolledInsertion(point),
      { nativeDrag: true },
    );
    const listeners = new AbortController();
    const { signal } = listeners;
    const { ownerDocument } = viewport;
    let last: { x: number; y: number } | null = null;
    // Listen on the document: past the edge, the pointer is over the header or footer, not the list.
    ownerDocument.addEventListener(
      "dragover",
      (event) => {
        if (event.dataTransfer?.types.includes(workstreamDragType)) {
          last = { x: event.clientX, y: event.clientY };
          scroll.move(last);
        }
      },
      { capture: true, signal },
    );
    ownerDocument.addEventListener(
      "dragleave",
      ({ relatedTarget }) => {
        if (relatedTarget instanceof Node) return;
        // No more dragover arrives outside the window. Keep going only if it left past an edge.
        const bounds = viewport.getBoundingClientRect();
        if (!last || (last.y >= bounds.top && last.y <= bounds.bottom)) scroll.dispose();
      },
      { capture: true, signal },
    );
    return () => {
      listeners.abort();
      scroll.dispose();
    };
  }, [canScrollDrag, containerRef]);
  const dragOver = (event: DragEvent<HTMLDivElement>, targetId: string) => {
    if (!draggedRef.current) return;
    event.stopPropagation();
    const next = event.dataTransfer.types.includes(workstreamDragType)
      ? destination(event.currentTarget, targetId, event.clientY)
      : null;
    if (next) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
    }
    insertion.set(next);
  };
  const drop = (event: DragEvent<HTMLDivElement>, targetId: string) => {
    if (!draggedRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    const source = draggedRef.current;
    const next = event.dataTransfer.types.includes(workstreamDragType)
      ? destination(event.currentTarget, targetId, event.clientY)
      : null;
    clearDrag();
    if (!next) return;
    reorderPending.current = true;
    void Promise.resolve()
      .then(() => controller.reorder(source, { beforeId: next.beforeId, afterId: next.afterId }))
      .then((result) => {
        if (!result.ok) showPersonalFailure(result.failure);
      })
      .finally(() => {
        reorderPending.current = false;
      });
  };
  const focusAfterRemoval = (id: string) => {
    const index = openWorkstreams.findIndex((entry) => entry.id === id);
    const following = openWorkstreams.slice(index + 1).map((entry) => entry.id);
    requestAnimationFrame(() => {
      const sections = containerRef.current?.querySelectorAll<HTMLElement>(
        "[data-native-workstream]",
      );
      const target =
        following
          .map((candidate) =>
            Array.from(sections ?? []).find(
              (section) => section.dataset.nativeWorkstream === JSON.stringify(candidate),
            ),
          )
          .find(Boolean) ??
        Array.from(sections ?? []).find((section) => section.dataset.nativeWorkstream === "null");
      target?.querySelector<HTMLButtonElement>("button")?.focus();
    });
  };
  const confirmDeletion = async () => {
    if (
      !deleteTarget ||
      deletePendingRef.current ||
      !state.canCreate ||
      !state.workstreams.some((entry) => entry.id === deleteTarget.id)
    )
      return;
    deletePendingRef.current = true;
    setDeletePending(true);
    setDeleteFailed(false);
    return Promise.resolve()
      .then(() => controller.remove(deleteTarget.id))
      .then((result) => {
        if (result.ok) {
          removedRef.current = true;
          setDeleteTarget(null);
          focusAfterRemoval(deleteTarget.id);
        } else {
          showPersonalFailure(result.failure);
          setDeleteFailed(true);
        }
      })
      .finally(() => {
        deletePendingRef.current = false;
        setDeletePending(false);
      });
  };
  const openWorkstreamsById = new Map(openWorkstreams.map((item) => [item.id, item]));
  const renderWorkstream = (item: PersonalWorkstreamView, group?: WorkstreamProfileGroup) => (
    <div
      key={item.id}
      data-workstream-group-slot={item.id}
      className="relative py-1 [content-visibility:auto]"
      style={{
        containIntrinsicBlockSize: `auto ${34 + 76 * Math.min(membersByGroup.get(item.id)?.length ?? 0, 5)}px`,
      }}
      onDragOver={(event) => dragOver(event, item.id)}
      onDrop={(event) => drop(event, item.id)}
    >
      <WorkstreamInsertionLine
        store={insertion}
        afterId={item.id}
        profileId={group?.profile.id ?? null}
      />
      <SidebarWorkstream
        renderMembers={renderMembers}
        item={item}
        automaticColor={automaticColors.get(item.id)}
        nameIconProjects={nameIconProjects}
        newThreadAction={newThreadAction?.(item)}
        controller={controller}
        summary={summaries?.get(item.id) ?? emptySummary}
        rosterTotal={rosterTotals?.get(item.id) ?? summaries?.get(item.id)?.total ?? 0}
        members={membersByGroup.get(item.id) ?? []}
        retainedThreadKey={retainedPeek?.workstreamId === item.id ? retainedPeek.threadKey : null}
        onMinimize={(arrivals) => dismissRoutedPeeks([item.id], arrivals)}
        snoozedIds={snoozedIds}
        reorderIds={group?.workstreamIds}
        sharedFilter={sharedStatus.filter}
        onShowRecent={onShowRecent}
        dragging={draggedId === item.id}
        dropTarget={dropTargetId === item.id}
        confirmingDelete={deleteTarget?.id === item.id}
        onDeleteRequested={() => {
          removedRef.current = false;
          setDeleteTarget({ id: item.id, name: item.name });
        }}
        onDragStart={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest("[data-workstream-header-control]")
          ) {
            event.preventDefault();
            return;
          }
          startWorkstreamReferenceDrag(event, item.id, {
            id: item.id,
            name: item.name,
          });
          draggedRef.current = item.id;
          setDraggedId(item.id);
          insertion.set(null);
        }}
      />
    </div>
  );
  return (
    <div
      ref={containerRef}
      aria-label="Workstreams"
      data-jones-thread-board
      onDragEnd={clearDrag}
      onDragOver={() => {
        if (draggedRef.current) insertion.set(null);
      }}
      onDrop={clearDrag}
      onKeyDown={(event) => {
        if (event.key === "Escape") clearDrag();
      }}
      onPointerDownCapture={(event) => {
        // Alert dialogs ignore outside presses by default; this flow allows cancel until submitted.
        const target = event.target;
        if (
          deleteTarget &&
          !deletePendingRef.current &&
          target instanceof Element &&
          target.closest(
            '[data-slot="alert-dialog-viewport"], [data-slot="alert-dialog-backdrop"]',
          ) &&
          !target.closest('[data-slot="alert-dialog-popup"]')
        )
          setDeleteTarget(null);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) insertion.set(null);
      }}
    >
      {openWorkstreams.length > 0 ? (
        <PersonalWorkstreamsHeader
          summary={namedSummary}
          hidden={namedHidden}
          onHiddenChange={setNamedHidden}
          onExpandAll={() => setPersonalGroupsCollapsed(namedIds, false)}
          onCollapseAll={() => {
            dismissRoutedPeeks(
              namedIds,
              namedIds.flatMap((id) => getPersonalWorkstreamRoutedUnseenArrivals(state, id)),
            );
            setPersonalGroupsCollapsed(namedIds, true);
          }}
          statusFilter={sharedStatus.filter}
          onStatusFilterChange={sharedStatus.setFilter}
          recent={onShowRecent && personalRecentAction(null, onShowRecent)}
          controlsId={namedGroupsId}
        />
      ) : null}
      {afterHeader}
      {drafts ? (
        <ul role="presentation" className="flex flex-col gap-px">
          {drafts}
        </ul>
      ) : null}
      <div data-workstream-group-slot="" className="relative py-1">
        <section
          data-native-workstream="null"
          data-jones-board-section="unassigned"
          style={{
            backgroundColor:
              dropTargetId === null && unassignedCollapsed
                ? "color-mix(in oklab, var(--primary) 3.25%, transparent)"
                : undefined,
          }}
          data-thread-drop-target={dropTargetId === null ? "" : undefined}
          className={`min-w-0 rounded-md ${dropTargetId === null ? "ring-2 ring-inset ring-primary/70 forced-colors:outline forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-current" : ""}`}
        >
          <button
            type="button"
            data-jones-board-unassigned-header
            aria-label={`${unassignedCollapsed ? "Expand" : "Collapse"} Unassigned`}
            aria-description={formatPersonalThreadCount(unassignedSummary.total)}
            aria-expanded={!unassignedCollapsed}
            aria-keyshortcuts="Shift+F10"
            onClick={() => {
              if (!unassignedCollapsed) unassignedWindow.setExpanded(false);
              setUnassignedCollapsed((value) => !value);
            }}
            onContextMenu={unassignedMenu.onContextMenu}
            onKeyDown={unassignedMenu.onKeyDown}
            className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ChevronDownIcon
              aria-hidden
              className={`size-4 shrink-0 ${unassignedCollapsed ? "-rotate-90" : ""}`}
            />
            <span className="truncate">Unassigned</span>
            <span data-jones-board-count className="ml-auto shrink-0 text-xs tabular-nums">
              {formatPersonalThreadCount(unassignedSummary.total)}
            </span>
          </button>
          <Menu open={unassignedMenu.open} onOpenChange={unassignedMenu.onOpenChange}>
            <MenuPopup
              aria-label={gt`Unassigned actions`}
              align="start"
              {...(unassignedMenu.anchor ? { anchor: unassignedMenu.anchor } : {})}
            >
              <PersonalWorkstreamVisibleThreads
                limit={unassignedWindow.limit}
                onChange={unassignedWindow.setLimit}
              />
            </MenuPopup>
          </Menu>
          {!unassignedCollapsed || unassigned.visibleThreads.length > 0 ? (
            <>
              {renderMembers(null, unassigned.visibleThreads, unassignedCollapsed)}
              {!unassignedCollapsed ? (
                <ThreadWindowFooter
                  name="Unassigned"
                  showMoreCount={unassigned.showMoreCount}
                  threadWindow={unassignedWindow}
                />
              ) : null}
            </>
          ) : null}
        </section>
      </div>
      {/* The container stays mounted so the disclosure's aria-controls always resolves. */}
      <div id={namedGroupsId} hidden={namedHidden} className="relative">
        {!namedHidden &&
          (profileWorkstreams === undefined ? (
            <>
              {openWorkstreams.map((item) => renderWorkstream(item))}
              <WorkstreamInsertionLine store={insertion} afterId={null} />
            </>
          ) : (
            profileWorkstreams.groups.map((group) => (
              <WorkstreamProfileDisclosure
                key={group.profile.id}
                group={group}
                onToggle={profileWorkstreams.toggle}
              >
                {group.workstreamIds.map((id) => {
                  const item = openWorkstreamsById.get(id);
                  return item === undefined ? null : renderWorkstream(item, group);
                })}
                <WorkstreamInsertionLine
                  store={insertion}
                  afterId={null}
                  profileId={group.profile.id}
                />
              </WorkstreamProfileDisclosure>
            ))
          ))}
      </div>
      <ClosedWorkstreams
        controller={controller}
        state={{
          ...state,
          workstreams: state.workstreams.filter((entry) => !snoozedIds.has(entry.id)),
        }}
        onOpenThread={onOpenHistoryThread}
      />
      {deleteTarget ? (
        <AlertDialog
          open
          onOpenChange={(open, details) => {
            if (!open && deletePendingRef.current) details.cancel();
            else if (!open) setDeleteTarget(null);
          }}
        >
          <AlertDialogPopup
            initialFocus={cancelDeleteRef}
            finalFocus={() => {
              if (removedRef.current) return false;
              const section = Array.from(
                containerRef.current?.querySelectorAll<HTMLElement>("[data-native-workstream]") ??
                  [],
              ).find((entry) => entry.dataset.nativeWorkstream === JSON.stringify(deleteTarget.id));
              return section?.querySelector<HTMLButtonElement>("button") ?? false;
            }}
          >
            <AlertDialogHeader>
              <AlertDialogTitle>Delete “{deleteTarget.name}”?</AlertDialogTitle>
              <AlertDialogDescription>
                Threads move to Unassigned. No threads are deleted. This cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <Button
                ref={cancelDeleteRef}
                variant="outline"
                disabled={deletePending}
                onClick={() => setDeleteTarget(null)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                disabled={
                  deletePending ||
                  !state.canCreate ||
                  !state.workstreams.some((entry) => entry.id === deleteTarget.id)
                }
                onClick={() => void confirmDeletion()}
              >
                {deletePending ? "Deleting…" : "Delete Workstream"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      ) : null}
    </div>
  );
}
