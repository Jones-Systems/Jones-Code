import { sidebarRowsAreHeld, useSteadySidebarThreads } from "../jones/navigation/steadySidebar";
import { projectWorkstreamSnoozes } from "../jones/workstreams/personalSnooze";
import { useStartWorkstreamThread } from "../jones/workstreams/useStartWorkstreamThread";
import { SnoozedWorkstreamRow } from "../jones/workstreams/SnoozedWorkstreamRow";
import { SidebarAppearanceLauncher } from "../jones/sidebarAppearance/SidebarAppearanceLauncher";
import {
  personalSidebarRoster,
  personalSidebarSummaryThreads,
  personalSidebarUnsettledThreads,
} from "../jones/workstreams/personalPresentation";
import {
  registerThreadMenuOwner,
  type HeaderThreadMenuActions,
} from "../jones/workstreams/threadMenuBridge";
import {
  SidebarAppearanceProvider,
  useSidebarAppearanceHost,
} from "../jones/sidebarAppearance/useSidebarAppearanceHost";
import { publishWorkQueueLocalNames } from "@t3tools/client-runtime/work-queue-metadata";
import { ensureEnvironmentScope } from "../state/session";
import { SIDEBAR_DRAG_DISTANCE } from "./Sidebar.pointer";
import { usePendingSidebarThreads } from "../jones/pendingSends/sidebar";
import { nextThreadStatusWakeAt } from "../jones/threadStatusFilter/model";
import {
  recentThreadRoster,
  recentWorkstreamName,
} from "../jones/threadStatusFilter/recentThreads";
import { useThreadStatusFilter } from "../jones/threadStatusFilter/useThreadStatusFilter";
import { filterSidebarEnvironmentThreads } from "../jones/environmentFilters/model";
import { SidebarEnvironmentEmptyState } from "../jones/environmentFilters/SidebarEnvironmentEmptyState";
import { useSidebarEnvironmentFilter } from "../jones/environmentFilters/useSidebarEnvironmentFilter";
import { SidebarProfileEmptyState } from "../jones/sidebarProfiles/SidebarProfileBar";
import { ProfilePanes } from "../jones/sidebarProfiles/ProfilePanes";
import { useListedSidebarProfile, useSidebarProfiles } from "../jones/sidebarProfiles/state";
import { useAllWorkstreamProfiles } from "../jones/sidebarProfiles/useAllWorkstreamProfiles";
import { threadProfileMenu } from "../jones/sidebarProfiles/threadProfileMenu";
import {
  useProfileDraftIds,
  useSidebarProfileFilter,
} from "../jones/sidebarProfiles/useSidebarProfileFilter";
import {
  isThreadPopoutMenuId,
  runThreadPopoutMenuAction,
  showThreadContextMenu,
} from "../jones/popoutThreads/popoutThreadMenu";
import { tryStepHoveredGutterThread } from "../jones/popoutThreads/gutterThreadTraversal";
import { SETTLEMENT_RESTORE_MENU_ID } from "../jones/settlementRestore/menu";
import {
  undoSettleFromMenu,
  withThreadSettlementRestore,
} from "../jones/settlementRestore/threadMenu";
import { isEditableFocused } from "../lib/editableFocus";
import { isScopedSelectAllEvent } from "../lib/selectAll";
import { useSearchQueryHistoryStore } from "../searchQueryHistoryStore";
import { attachSidebarTree } from "../lib/sidebarTree";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import type { KeybindingCommand } from "@t3tools/contracts/keybindings";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import {
  type SidebarServers,
  useSidebarServers,
} from "../jones/navigation/sidebarServerCapabilities";
import { registerThreadTitleSidebar } from "../jones/threadTitleDrag/threadTitleDrag";
import {
  locateSidebarTitlePlacement,
  showSidebarTitlePlacement,
} from "../jones/threadTitleDrag/sidebarTitlePlacement";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag as moveThreadContextDragGhost,
} from "./chat/threadContextDrag";
import { discardComposerDraft } from "../lib/discardComposerDraft";
import { WorkstreamCreateForm } from "./workstreams/WorkstreamSidebarSection";
import {
  DispatcherSidebarCard,
  SidebarDispatcher,
} from "../jones/dispatcher/DispatcherSidebarCard";
import {
  collectBoundDispatcherThreadKeys,
  filterOutBoundDispatcherThreads,
  selectBoundDispatcherThreads,
} from "../jones/dispatcher/model";
import { useDispatcherHosts } from "../jones/dispatcher/useDispatcherHosts";
import {
  dropPinnedThreadOnWorkstream,
  isWorkstreamDropLane,
  reorderPersonalGroupPin,
} from "../jones/workstreams/sidebarThreadDrop";
import {
  useHiddenPersonalSidebarNeighbor,
  usePersonalSidebarActiveThreads,
} from "../jones/workstreams/personalSidebarOrder";
import { usePersonalStatusSelection } from "../jones/workstreams/personalStatusFilter";
import { resolveSendAndAdvanceTarget } from "../jones/workstreams/sendAndAdvance";
import { placePersonalThread } from "../jones/workstreams/personalThreadPlacement";
import { restoreSettledThread } from "../jones/workstreams/settledThreadPlacement";
import { registerWorkstreamThreadPlacement } from "../jones/workstreams/workstreamThreadPlacement";
import { usePersonalWorkstreams } from "../state/workstreamsPersonal";
import {
  personalThreadAssignmentMenu,
  resolvePersonalWorkstreamMenuIcons,
} from "../jones/workstreams/personalThreadAssignmentMenu";
import { WorkstreamPicker } from "../jones/workstreams/WorkstreamPicker";
import {
  environmentSupportsPersonalAlwaysShow,
  groupPersonalThreads,
  isPersonalThreadAlwaysShow,
  personalThreadKey,
  isPersonalThreadRoutedUnseen,
  visiblePersonalWorkstreamId,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { togglePersonalThreadAlwaysShow } from "../jones/workstreams/personalAlwaysShowAction";
import {
  showPersonalFailure,
  showPersonalPositionRejected,
  showPersonalPositionUnconfirmed,
  showPersonalPositionWaiting,
  showPinnedUnpinFailure,
} from "../jones/workstreams/personalNotifications";
import {
  WorkstreamNativeSidebar,
  type NativeThreadExternalDrop,
} from "./workstreams/WorkstreamNativeSidebar";
import { requestCustomSnooze } from "./customSnoozeDialogStore";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import {
  DndContext,
  useSensor,
  useSensors,
  type AutoScrollOptions,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type Modifier,
  type UniqueIdentifier,
} from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  canSnooze,
  effectiveSnoozed,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  asLaunchingThread,
  createInboxReturnTracker,
  inboxActiveOrder,
  isThreadWorking,
} from "@t3tools/client-runtime/state/thread-inbox";
import {
  createMemoizedSettledThreadSorter,
  deriveThreadListShelves,
  partitionThreadList,
  PROJECT_FOLDER_PREVIEW_COUNT,
  resolveOlderSettledScopes,
  canLeadThreadList,
  searchThreadList,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
} from "@t3tools/client-runtime/state/thread-list";
import { availableSelectedKeys } from "@t3tools/client-runtime/state/thread-selection";
import { activeSortKeys, sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import {
  pinnedThreadsByGroup,
  threadGroupDestinations,
  threadGroupPinTargets,
} from "@t3tools/client-runtime/state/thread-groups";
import {
  filterSearchableThreads,
  groupProjectIdsByEnvironment,
  leadFor,
  nextShownOrder,
  threadSearchMatchKey,
  threadSearchSubject,
  type ShownOrder,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { findForMessageMatch, openThreadFindOnQuery } from "./chat/threadFindStore";
import {
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { resolveListedAncestorThreadRef } from "@t3tools/client-runtime/state/threads";

import { ChevronDownIcon, ListFilterIcon, PlusIcon, XIcon } from "lucide-react";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { useStore } from "zustand";
import { type AnyRouter, type HistoryState, useMatches, useRouter } from "@tanstack/react-router";

import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { isElectron } from "../env";
import { tryHandleFocusedQuestionTraversal } from "../jones/questionAnswer/questionNavigation";
import { shortcutAcceleratorForCommand } from "../jones/contextMenuShortcuts/contextMenuShortcuts";
import { groupIconColor } from "../projectIconColors";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadTraversalDirectionFromCommand,
} from "../keybindings";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { isMacPlatform } from "~/lib/utils";
import { readLocalApi } from "../localApi";
import { configuredHostedAppUrl } from "../hostedPairing";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import { SidebarFolderDrop } from "./sidebar/SidebarFolderDrop";
import {
  pickableProjectGroups,
  projectDisplayNamesByKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  buildSidebarProjectPickerEntries,
  projectGroupsSpanEnvironments,
  resolveSidebarProjectScope,
  resolveSidebarProjectScopeKey,
  getSidebarProjectSettingsKey,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import { resolveProjectExpanded, useUiStateStore } from "../uiStateStore";
import {
  getThreadKeysToDeselectAfterDelete,
  useThreadSelectionStore,
} from "../threadSelectionStore";
import {
  canTurnThreadIntoProject,
  useMarkThreadVisited,
  useThreadActions,
} from "../hooks/useThreadActions";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { newThreadOnBranch } from "../hooks/useThreadActionMenu";
import { useProjectPin } from "../hooks/useProjectGroupUpdate";
import { SidebarProjectScopePicker } from "../jones/projects/SidebarProjectScopePicker";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { registerAdvanceToNextThread } from "../advanceToNextThread";
import { registerSettleAndAdvance, registerSnoozeAndAdvance } from "../settleAndAdvance";
import { resolveThreadActionProjectRef, startNewThreadFromContext } from "../lib/chatThreadActions";
import { readNewThreadProjectRef } from "../lib/newThreadProject";
import { useClientSettings } from "../hooks/useSettings";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useNowMinute } from "../hooks/useNowMinute";
import {
  useEnvironmentIdentities,
  useConnectedEnvironmentIds,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../state/environments";
import {
  readDelegatedUnderParent,
  readEnvironmentSupportsGuardedActiveReorder,
  readEnvironmentSupportsSettlement,
  readThreadShell,
  readThreadShells,
  readVisibleThreadShells,
  useAllEnvironmentProjectSnapshotsReady,
  useDelegatedUnderParent,
  useProjects,
  readEnvironmentThreadGroupsEnabled,
} from "../state/entities";
import { usePagePanelRef } from "../state/pagePanel";
import { environmentPresentations } from "../state/presentation";
import { primaryServerKeybindingsAtom } from "../state/server";
import { environmentProjects, projectIconFallbacksByKeyAtom } from "../state/projects";
import { isLatestPendingTriage, threadEnvironment } from "../state/threads";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../state/olderSettledShelf";
import { useThreadSearch } from "../state/queries";
import { threadTriagePermitted, useOrchestrationCommand } from "../state/use-orchestration-command";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "../state/session";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { canShareWithGuestAtom } from "./chat/guestShareAvailability";
import { openGuestShareDialog } from "./chat/guestShareDialogState";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import { canMoveThreadWorkspace, openThreadWorkspaceDialog } from "../state/threadWorkspace";
import { openThreadHandoffDialog, readCanMoveThreads } from "../state/threadHandoff";
import {
  buildThreadRouteParams,
  resolveActiveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../threadRoutes";
import type { SidebarThreadSummary } from "../types";
import { resolveSidebarRowLayout } from "./sidebar/sidebarRowLayout";
import { cn } from "~/lib/utils";
import {
  buildDraftActionMenuItems,
  buildGroupMenuItems,
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  canMarkLatestRunUnread,
  joinMenuGroups,
  isThreadTriageAction,
  threadActionRequiresOperate,
} from "./threadActionMenu.logic";
import { closeThreadPopout, isThreadPoppedOut, threadPopoutsSupported } from "../threadPopoutStore";
import { popOutThread } from "../threadPopoutActions";
import {
  applySidebarThreadDrop,
  groupSidebarThreadsByProject,
  sidebarFolderExpansionKeys,
  buildBulkTitleRegenerationContextMenuItem,
  buildBulkUnpinContextMenuItem,
  deleteSelectedThreadEntries,
  isSidebarNestedLinkClick,
  isTrailingDoubleClick,
  orderItemsByPreferredIds,
  planSidebarGroupMove,
  planSidebarThreadDrop,
  resolveAdjacentThreadId,
  resolveSidebarSweepKeys,
  resolveSidebarDropTarget,
  resolveSidebarDropVerb,
  resolveSidebarReorderableThreadKeys,
  resolveThreadLastVisitedAt,
  shouldCreateNewThreadInCurrentProject,
  resolveScopedNewThreadProjectRef,
  shouldNavigateAfterThreadPark,
  sidebarListItemId,
  sidebarThreadKeyAtY,
  useSnoozeWakeClock,
  threadShortcutContext,
  useThreadJumpHintsVisible,
  type SidebarListItem,
  type SidebarSection,
  filterSidebarV2VisibleThreads,
} from "./Sidebar.logic";
import {
  createSidebarCollisionDetection,
  createSidebarSortingStrategy,
  restrictBelowSidebarLabel,
  restrictCarriedRowsToScrollContent,
} from "./Sidebar.drag";
import { SidebarPointerSensor } from "./Sidebar.pointer";
import { createSidebarListMotion } from "./Sidebar.motion";
import { createSidebarShiftGuard } from "./Sidebar.shiftGuard";
import { pickSnoozePreset, resolveSnoozePresets, type SnoozePreset } from "./Sidebar.snooze";
import { deriveProviderEntriesByEnvironment } from "../providerInstances";
import { useStableCallback } from "../hooks/useStableCallback";
import {
  resolveSidebarRouteReveal,
  type SidebarRouteReveal,
  useActiveRowReveal,
} from "./sidebar/routeReveal";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { titleRegenerationToast } from "./threadTitleRegenerationToast";
import { copyThreadReference } from "../lib/copyThreadReference";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { SIDEBAR_THREAD_JUMP_ENABLED } from "../jones/navigation/threadJumpPolicy";
import { blockConfirmationShortcut, isInsideKeybindingCapture } from "../shortcuts/dispatcher";
import { Button } from "./ui/button";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { SidebarContent, SidebarGroup, useSidebar, useSidebarMobile } from "./ui/sidebar";
import {
  joinableGroups,
  openThreadGroupDialog,
  ungrouped,
  useSetThreadGroups,
} from "./ThreadGroupDialog";
import {
  outlineGroupId,
  outlineSection,
  SidebarThreadGroup,
  useSidebarOutlines,
} from "./sidebar/SidebarThreadGroup";
import { useWorkstreamSidebarReveal } from "../jones/workstreams/workstreamSidebarFocus";
import { useThreadSidebarReveal } from "../jones/threadSidebarFocus/threadSidebarFocus";
import { SidebarChromeFooter, SidebarChromeHeader } from "./sidebar/SidebarChrome";
import { isSidebarUtilityPage } from "./sidebar/mainAppLocation";
import { onNavigationBlocked } from "../lib/navigationBlockers";
import { restoreFocusOnThreadReenter } from "../lib/terminalFocus";
import { SidebarThreadHeader } from "./sidebar/SidebarThreadHeader";
import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
  usePromotingDraftThreadKeys,
} from "../composerDraftStore";
import { useComposerHandleContext } from "../composerHandleContext";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import {
  activeSearchResultIndex,
  createSearchHighlight,
  SidebarRecentSearches,
  SidebarThreadSearchResults,
} from "./sidebar/SidebarSearchResults";
import {
  NonSortableThreadRow,
  SortableThreadRow,
  type SidebarProviderEntry,
  type SidebarSweepAction,
} from "./sidebar/SidebarThreadRow";
import {
  draftTerminalLabel,
  SidebarDraftBlock,
  useDraftTerminalLabels,
  useSidebarDrafts,
} from "./sidebar/SidebarDraftBlock";
import {
  SidebarProjectFolderHeader,
  sidebarFolderRowId,
} from "./sidebar/SidebarProjectFolderHeader";
import {
  SidebarDragBoundary,
  SidebarSectionHeader,
  SidebarSectionPlaceholder,
} from "./sidebar/SidebarListMarkers";
import { type M, msg, part, plural, T, useGT, useMessages } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { TooltipProvider } from "./ui/tooltip";

declare module "@tanstack/react-router" {
  interface HistoryState {
    sidebarFileDropId?: string;
  }
}

let nextFileDropNavigationId = 0;

function sameSidebarProviderEntries(
  left: ReadonlyMap<string, SidebarProviderEntry>,
  right: ReadonlyMap<string, SidebarProviderEntry>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [instanceId, entry] of right) {
    const other = left.get(instanceId);
    if (
      other === undefined ||
      other.driverKind !== entry.driverKind ||
      other.enabled !== entry.enabled ||
      other.displayName !== entry.displayName ||
      other.accentColor !== entry.accentColor ||
      other.acpRegistryAgentId !== entry.acpRegistryAgentId ||
      other.acpRegistryIconUrl !== entry.acpRegistryIconUrl ||
      other.models !== entry.models
    ) {
      return false;
    }
  }
  return true;
}

// Resolve providers per environment because default instance ids collide across environments.
export const sidebarProviderEntriesAtom = Atom.make((get) => {
  const providersByEnvironment = get(environmentPresentations.providersByEnvironmentAtom);
  const derived = deriveProviderEntriesByEnvironment(
    [...get(environmentPresentations.serverConfigsAtom)].map(
      ([environmentId, config]) =>
        [environmentId, providersByEnvironment.get(environmentId) ?? [], config.settings] as const,
    ),
  );
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<string, ReadonlyMap<string, SidebarProviderEntry>>>(),
  );
  const next = new Map<string, ReadonlyMap<string, SidebarProviderEntry>>();
  let changed = previous === null || previous.size !== derived.size;
  for (const [environmentId, entries] of derived) {
    const prior = previous?.get(environmentId);
    if (prior !== undefined && sameSidebarProviderEntries(prior, entries)) {
      next.set(environmentId, prior);
    } else {
      next.set(environmentId, entries);
      changed = true;
    }
  }
  return !changed && previous !== null ? previous : next;
}).pipe(Atom.withLabel("sidebar-provider-entries"));

// Most sidebar renders, such as each environment's reconnect, leave a row's props unchanged.
const MemoSortableThreadRow = memo(SortableThreadRow);
const MemoNonSortableThreadRow = memo(NonSortableThreadRow);

// Rows call the strategy only while dragging, so between drags one fixed strategy keeps them still.
const IDLE_SORTING_STRATEGY = () => null;

// A new strategy changes SortableContext's value, which re-renders every row. React Compiler can't
// memoize one built in the sidebar body from the derived drag order, but it memoizes one built here.
function SidebarSortableContext({
  children,
  items: freshItems,
  dragging,
  enabled,
  settledOrder,
  settledExpanded,
  settledVisibleCount,
  routeThreadKey,
  snoozedThreadCount,
}: Required<
  Omit<Parameters<typeof createSidebarSortingStrategy>[0], "cardHeight" | "slimHeight">
> & {
  dragging: boolean;
  children: ReactNode;
}) {
  // Keep each pane's sortable identifiers stable. Switching the active
  // controller between two different orders must not refresh either context.
  const { items } = useSidebarListItems(freshItems);
  const strategy = dragging
    ? createSidebarSortingStrategy({
        items,
        enabled,
        settledOrder,
        settledExpanded,
        settledVisibleCount,
        routeThreadKey,
        snoozedThreadCount,
      })
    : IDLE_SORTING_STRATEGY;
  return (
    <SortableContext items={items.map(sidebarListItemId)} strategy={strategy}>
      {children}
    </SortableContext>
  );
}

const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();
const EMPTY_THREADS: readonly EnvironmentThreadShell[] = [];
const EMPTY_DRAFT_IDS: readonly DraftId[] = [];

const SETTLED_SHELF_EXPANDED_KEY = "t3code:sidebar:settled-expanded";
const SNOOZED_SHELF_EXPANDED_KEY = "t3code:sidebar:snoozed-expanded";
const WORKING_SHELF_EXPANDED_KEY = "t3code:sidebar:working-expanded";

const inboxReturns = createInboxReturnTracker();
const sortSettled = createMemoizedSettledThreadSorter<EnvironmentThreadShell>();

type SidebarOptimisticDrop = {
  readonly key: string;
  readonly sourceSection: SidebarSection;
  readonly section: "pinned" | "active" | "settled";
  readonly occurredAt: string;
  readonly clearsSnooze: boolean;
  readonly order: readonly string[] | null;
  readonly keysAtDrop: ReadonlyMap<string, string | null>;
  readonly assignedKeys: ReadonlyMap<string, string>;
  /** Set when the drop moves the thread to another group (`to`), or out of its group. */
  readonly group?: { readonly from: string | null; readonly to: ThreadGroup | null };
};

/** Stays in the section its rename began in, so a run or a settle does not take the typed title. */
interface SidebarRenamingRow {
  readonly key: string;
  readonly section: SidebarSection;
}

interface SidebarThreadPartitionInput {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly visibleThreads: readonly EnvironmentThreadShell[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  /** Tasks linked environments run for a listed thread; they show under it. */
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly serverConfigs: SidebarServers;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly renamingRow: SidebarRenamingRow | null;
  readonly workingShelfEnabled: boolean;
  /** Boring mode: folders list active threads by the user's latest message. */
  readonly sortActiveBySend: boolean;
  // Snooze wakes and the Working shelf's exit grace depend on the clock, so the
  // precise snooze-wake tick and the inbox tracker's expiry version are inputs:
  // a new key repartitions without waking the root on every wall-clock minute.
  readonly clockKey: string;
}

const EMPTY_ORDER_KEYS: ReadonlyMap<string, string | null> = new Map();
const EMPTY_REORDERABLE_KEYS: ReadonlySet<string> = new Set();

function deriveSidebarReorderKeys(input: {
  readonly enabled: boolean;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly visibleThreads: readonly EnvironmentThreadShell[];
  readonly workingShelfEnabled: boolean;
  readonly inboxReturnAt: (thread: EnvironmentThreadShell) => number | undefined;
  readonly draggableThreadKeys: ReadonlySet<string>;
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly operableEnvironments: ReadonlySet<EnvironmentId>;
}) {
  if (!input.enabled) {
    return {
      pinnedKeysById: EMPTY_ORDER_KEYS,
      activeKeysById: EMPTY_ORDER_KEYS,
      reorderableKeys: EMPTY_REORDERABLE_KEYS,
    };
  }
  const pinnedKeysById = new Map(
    input.threads.map((thread) => [threadShellKey(thread), thread.pinOrderKey ?? null] as const),
  );
  const activeKeysById = new Map<string, string | null>(
    input.threads.map((thread) => [threadShellKey(thread), thread.activeOrderKey ?? null] as const),
  );
  for (const [thread, key] of activeSortKeys(
    input.activeThreads,
    input.workingShelfEnabled ? inboxActiveOrder(input.inboxReturnAt) : undefined,
    input.visibleThreads,
  )) {
    activeKeysById.set(threadShellKey(thread), key);
  }
  const reorderableKeys = new Set<string>();
  for (const key of input.draggableThreadKeys) {
    const thread = input.threadByKey.get(key);
    if (thread && input.operableEnvironments.has(thread.environmentId)) {
      reorderableKeys.add(key);
    }
  }
  return { pinnedKeysById, activeKeysById, reorderableKeys };
}

function scrollSidebarToTop(content: HTMLElement | null) {
  content?.closest("[data-slot=scroll-area-viewport]")?.scrollTo({ top: 0 });
}

function threadShellKey(thread: Pick<SidebarThreadSummary, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

/** A selected thread can lose its row, as in a collapsed group. Bulk actions must leave it alone. */
function selectedListedThreadKeys(listedThreadKeys: readonly string[]): string[] {
  const { selectedThreadKeys } = useThreadSelectionStore.getState();
  return [...availableSelectedKeys(selectedThreadKeys, new Set(listedThreadKeys))];
}

const NO_DRAGGED_ORDER: readonly string[] = [];
function resolveDraggedSettledOrder(
  drag: { readonly activeKey: string; readonly occurredAt: string },
  threadByKey: ReadonlyMap<string, EnvironmentThreadShell>,
  settledThreads: readonly EnvironmentThreadShell[],
) {
  const thread = threadByKey.get(drag.activeKey);
  if (thread === undefined) return NO_DRAGGED_ORDER;
  return sortSettledThreads([
    ...settledThreads.filter((candidate) => threadShellKey(candidate) !== drag.activeKey),
    applySidebarThreadDrop(thread, "settled", drag.occurredAt),
  ]).map(threadShellKey);
}

function routeThreadOnly(
  threads: readonly EnvironmentThreadShell[],
  routeThreadKey: string | null,
): readonly EnvironmentThreadShell[] {
  if (routeThreadKey === null) return EMPTY_THREADS;
  const routeThread = threads.find((thread) => threadShellKey(thread) === routeThreadKey);
  return routeThread === undefined ? EMPTY_THREADS : [routeThread];
}

// Separate hooks cache maps independently of later Sidebar hooks and preserve dnd-kit inputs.
function useSidebarThreads(input: {
  readonly profileId: string | null;
  readonly excludedEnvironmentIds: ReadonlySet<string>;
  readonly excludedEnvironmentKey: string;
  readonly projectScopeKey: string | null;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly serverConfigs: SidebarServers;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly renamingRow: SidebarRenamingRow | null;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly boundDispatcherThreadKeys: ReadonlySet<string>;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly routeRowThreadKey: string | null;
  readonly departingThreadKey: string | null;
  readonly personalWorkstreams: ReturnType<typeof usePersonalWorkstreams>["state"];
  readonly workstreamsEnabled: boolean;
  // Set in boring mode: the project groups to fold active threads into, in order.
  readonly folderGroups: readonly SidebarProjectSnapshot[] | null;
  // Keeps folders with no active threads, so a project the user filtered to or pinned can start one.
  readonly keepEmptyFolders: (group: SidebarProjectSnapshot) => boolean;
}) {
  const {
    projectScopeKey,
    scopedProjectKeys,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    renamingRow,
    threads,
    delegatedUnderParent,
    routeRowThreadKey,
    departingThreadKey,
    folderGroups,
    keepEmptyFolders: keepEmpty,
  } = input;
  const shelfRouteThreadKey = routeRowThreadKey === departingThreadKey ? null : routeRowThreadKey;
  // Folders already separate the work, so boring mode has no Working shelf.
  const workingShelfEnabled =
    useClientSettings((s) => s.sidebarWorkingShelfEnabled) && folderGroups === null;
  const inboxReturnsVersion = useSyncExternalStore(
    inboxReturns.subscribe,
    inboxReturns.getSnapshot,
  );
  const nowMinute = useNowMinute();
  const environmentThreads = filterSidebarEnvironmentThreads(threads, input.excludedEnvironmentIds);
  const v2VisibleThreads = filterSidebarV2VisibleThreads(
    environmentThreads,
    scopedProjectKeys,
    delegatedUnderParent,
  );
  const scopedThreads = filterOutBoundDispatcherThreads(
    v2VisibleThreads,
    input.boundDispatcherThreadKeys,
  );
  const hiddenDispatcherThreads = selectBoundDispatcherThreads(
    v2VisibleThreads,
    input.boundDispatcherThreadKeys,
  );

  // Minute-quantized clocks would delay second-precise snooze wakes by up to a minute.
  const snoozeWakeClock = useSnoozeWakeClock([
    ...threads,
    ...input.personalWorkstreams.workstreams,
  ]);
  const workstreamSnooze = projectWorkstreamSnoozes(input.personalWorkstreams, {
    utcMinute: nowMinute,
    wakeClockMs: snoozeWakeClock,
  });
  const applyWorkstreamSnoozes = (roster: readonly EnvironmentThreadShell[]) =>
    !input.workstreamsEnabled || workstreamSnooze.snoozed.length === 0
      ? roster
      : roster.filter((thread) => !workstreamSnooze.hidesThread(thread));
  const [statusWakeAt, setStatusWakeAt] = useState(() => new Date().toISOString());
  const unprofiledThreads = applyWorkstreamSnoozes(scopedThreads);
  const settledResetKey = JSON.stringify([projectScopeKey, input.excludedEnvironmentKey]);
  const {
    statusFilter,
    cycleStatusFilter,
    hideWorkingThreads,
    showRecentThreads,
    showAllThreads,
    classified,
    counts: allCounts,
    threads: globallyVisibleThreads,
  } = useThreadStatusFilter(unprofiledThreads, "current", statusWakeAt, routeRowThreadKey);
  // Jones: the selected profile limits every section below; with All selected it changes nothing.
  const profileFilter = useSidebarProfileFilter({
    profileId: input.profileId,
    roster: unprofiledThreads,
    currentRoster: scopedThreads,
    heldThreads: threads,
    excludedEnvironmentIds: input.excludedEnvironmentIds,
    workstreams: input.personalWorkstreams,
    visibleWorkstreams: workstreamSnooze.visibleState,
    snoozedWorkstreams: workstreamSnooze.snoozed,
    classified,
  });

  const statusCounts = input.profileId === null ? allCounts : profileFilter.counts;
  const { threads: personalVisibleThreads, filters: workstreamStatusFilters } =
    usePersonalStatusSelection(
      unprofiledThreads,
      profileFilter.visibleWorkstreams,
      globallyVisibleThreads,
      statusWakeAt,
      routeRowThreadKey,
    );
  // Jones: Recent replaces groups, pins, folders and the Working shelf with one computed list.
  const recentView = statusFilter === "recent";
  const visibleThreads =
    input.workstreamsEnabled && !recentView ? personalVisibleThreads : globallyVisibleThreads;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules the status roster's precise snooze wake, including filtered rows
  useEffect(() => {
    const now = Math.max(Date.now(), Date.parse(statusWakeAt));
    const next = nextThreadStatusWakeAt(scopedThreads, now);
    if (next === null) return;
    return scheduleSnoozeWake(new Date(next).toISOString(), () =>
      setStatusWakeAt(new Date().toISOString()),
    );
  }, [scopedThreads, statusWakeAt]);

  const [settledShelfExpanded, setSettledShelfExpanded] = useLocalStorage(
    SETTLED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [snoozedShelfExpanded, setSnoozedShelfExpanded] = useLocalStorage(
    SNOOZED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [workingShelfExpanded, setWorkingShelfExpanded] = useLocalStorage(
    WORKING_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  // Shared with the old per-project sidebar, so folders keep their open state.
  const projectExpandedById = useUiStateStore((store) => store.projectExpandedById);
  const setProjectExpanded = useUiStateStore((store) => store.setProjectExpanded);
  const [showAllFolderKeys, setShowAllFolderKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [settledTail, setSettledTail] = useState({
    scopeKey: settledResetKey,
    counts: new Map<string | null, number>(),
  });
  if (settledTail.scopeKey !== settledResetKey) {
    setSettledTail({ scopeKey: settledResetKey, counts: new Map() });
  }
  const settledLimitFor = (id: string | null) =>
    (settledTail.scopeKey === settledResetKey ? settledTail.counts.get(id) : undefined) ??
    THREAD_LIST_SETTLED_INITIAL_COUNT;
  const settledVisibleCount = settledLimitFor(input.profileId);

  const allSections = partitionSidebarThreads({
    threads,
    visibleThreads,
    scopedProjectKeys,
    delegatedUnderParent,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    renamingRow,
    workingShelfEnabled,
    sortActiveBySend: folderGroups !== null,
    clockKey: `${nowMinute}:${snoozeWakeClock}:${statusWakeAt}:${inboxReturnsVersion}`,
  });

  // Older settled threads load in pages; the shelf lists them only as far as they are loaded.
  const allOlderSettled = useOlderSettledShelf({
    scopes: resolveOlderSettledScopes({
      environmentIds: [...serverConfigs.keys()].filter(
        (id) => !input.excludedEnvironmentIds.has(id),
      ),
      scopedProjectKeys,
    }),
    expanded: settledShelfExpanded,
    visibleCount: settledVisibleCount,
  });
  // Status, snooze, ordering and the server shelf are shared. Split each ordered
  // section once, before windowing it independently for each prepared profile.
  const pins = profileFilter.splitThreads(allSections.pinnedThreads);
  const active = profileFilter.splitThreads(allSections.activeThreads);
  const working = profileFilter.splitThreads(allSections.workingThreads);
  const snoozed = profileFilter.splitThreads(allSections.snoozedThreads);
  const settled = profileFilter.splitThreads(allSections.settledThreads);
  const visible = profileFilter.splitThreads(allSections.visibleThreads);
  const summaries = profileFilter.splitThreads(
    personalSidebarSummaryThreads(unprofiledThreads, allSections.snoozeNow),
  );
  const unloaded = allOlderSettled.unloadedCount(unprofiledThreads);
  const rosterFor = (id: string | null) => {
    const profile = profileFilter.forProfile(id);
    const partition = {
      ...allSections,
      pinnedThreads: pins(id),
      activeThreads: active(id),
      workingThreads: working(id),
      snoozedThreads: snoozed(id),
      settledThreads: settled(id),
      visibleThreads: visible(id),
    };
    const { snoozedThreads, settledThreads } = partition;
    const { pinnedThreads, activeThreads, workingThreads } = recentView
      ? recentThreadRoster(partition)
      : input.workstreamsEnabled
        ? personalSidebarRoster(
            profileFilter.visibleWorkstreams,
            partition,
            workstreamSnooze.keepsAwakeMemberUnassigned,
          )
        : partition;
    // Nothing of the profile is left to load, so stop reading other profiles' pages.
    const olderSettledShelf =
      profile.unheldCount === 0 ? { ...allOlderSettled, visibleCount: 0 } : allOlderSettled;
    const shelves = deriveThreadListShelves({
      workingThreads,
      snoozedThreads,
      settledThreads,
      workingShelfExpanded,
      snoozedShelfExpanded,
      settledShelfExpanded,
      workingRouteThreadKey: routeRowThreadKey,
      parkedRouteThreadKey: shelfRouteThreadKey,
      settledLimit: settledLimitFor(id),
      isListedSettled: olderSettledShelf.isListed,
      unloadedSettledCount:
        profile.unheldCount === null
          ? olderSettledShelf.unloadedCount(partition.visibleThreads)
          : Math.min(profile.unheldCount, unloaded),
    });
    const { renderedSettledThreads, visibleSnoozedThreads, visibleWorkingThreads } = shelves;
    const projectFolders =
      folderGroups === null || recentView
        ? null
        : groupSidebarThreadsByProject(folderGroups, activeThreads, keepEmpty).map((folder) => {
            const collapsed = !resolveProjectExpanded(
              projectExpandedById,
              sidebarFolderExpansionKeys(folder.group),
            );
            const showAll = !collapsed && showAllFolderKeys.has(folder.group.projectKey);
            // A closed folder previews nothing; either way the open thread stays listed.
            const previewCount = collapsed ? 0 : PROJECT_FOLDER_PREVIEW_COUNT;
            const tail = folder.threads.slice(previewCount);
            const hidden = tail.filter((thread) => threadShellKey(thread) !== routeRowThreadKey);
            const listsAll = showAll || hidden.length === 0;
            return {
              group: folder.group,
              collapsed,
              threads: listsAll
                ? folder.threads
                : [
                    ...folder.threads.slice(0, previewCount),
                    ...routeThreadOnly(tail, routeRowThreadKey),
                  ],
              hiddenThreads: listsAll ? EMPTY_THREADS : hidden,
              canShowLess: showAll && hidden.length > 0,
            };
          });
    const orderedThreads = [
      ...pinnedThreads,
      ...(projectFolders === null
        ? activeThreads
        : projectFolders.flatMap((folder) => folder.threads)),
      ...visibleWorkingThreads,
      ...visibleSnoozedThreads,
      ...renderedSettledThreads,
    ];
    const sectionByThreadKey = new Map<string, SidebarSection>();
    for (const [list, section] of [
      [pinnedThreads, "pinned"],
      [activeThreads, "active"],
      [workingThreads, "working"],
      [snoozedThreads, "snoozed"],
      [settledThreads, "settled"],
    ] as const) {
      for (const thread of list) sectionByThreadKey.set(threadShellKey(thread), section);
    }

    return {
      ...profile,
      ...partition,
      ...shelves,
      pinnedThreads,
      activeThreads,
      workingThreads,
      projectFolders,
      workstreamSummaryThreads: summaries(id),
      olderSettledShelf,
      orderedThreadKeys: orderedThreads.map(threadShellKey),
      threadByKey: new Map(
        orderedThreads.map((thread) => [threadShellKey(thread), thread] as const),
      ),
      settledThreadKeys: new Set(settledThreads.map(threadShellKey)),
      snoozedThreadKeys: new Set(snoozedThreads.map(threadShellKey)),
      sectionByThreadKey,
      pinnedKeys: pinnedThreads.map(threadShellKey),
      activeKeys: activeThreads.map(threadShellKey),
    };
  };
  const selected = rosterFor(input.profileId);
  const {
    pinnedThreads,
    activeThreads,
    workingThreads,
    snoozedThreads,
    settledThreads,
    olderSettledShelf,
  } = selected;
  const olderSettledFailed = useOlderSettledShelfGrowth(
    olderSettledShelf,
    selected.listedSettledThreads,
  );
  const readWorkstreamPlacementThreads = () => {
    const delegated = readDelegatedUnderParent();
    const roster = filterSidebarV2VisibleThreads(readThreadShells(), null, delegated);
    // A filter can hide a continuation while leaving its source row in the sidebar.
    const scoped = filterSidebarV2VisibleThreads(
      filterSidebarEnvironmentThreads(readVisibleThreadShells(), input.excludedEnvironmentIds),
      scopedProjectKeys,
      delegated,
    );
    const keys = new Set(roster.map(threadShellKey));
    return [...roster, ...scoped.filter((thread) => !keys.has(threadShellKey(thread)))];
  };
  return {
    ...selected,
    rosterFor,
    allProfilesSummaryThreads: summaries(null),
    recentView,
    delegatedUnderParent,
    threads,
    environmentThreads,
    readWorkstreamPlacementThreads,
    readWorkstreamOrderRoster: () =>
      personalSidebarSummaryThreads(
        applyWorkstreamSnoozes(readWorkstreamPlacementThreads()),
        allSections.snoozeNow,
      ),
    profileMarksKey: profileFilter.marksKey,
    profileGroupAttentionThreads: classified,
    workstreamStatusFilters,
    // Menus offer every Workstream, so work can move out of the selected profile.
    visibleWorkstreamState: workstreamSnooze.visibleState,
    statusFilter,
    cycleStatusFilter,
    hideWorkingThreads,
    showRecentThreads,
    showAllThreads,
    statusCounts,
    currentThreadCount: profileFilter.currentThreadCount,
    workingShelfEnabled,
    searchableThreads: [
      ...pinnedThreads,
      ...activeThreads,
      ...workingThreads,
      ...snoozedThreads,
      ...settledThreads,
      ...hiddenDispatcherThreads,
    ],
    settledVisibleCount,
    olderSettledFailed,
    showMoreSettled: () =>
      setSettledTail((current) => ({
        scopeKey: current.scopeKey,
        counts: new Map(current.counts).set(
          input.profileId,
          settledVisibleCount + THREAD_LIST_SETTLED_PAGE_COUNT,
        ),
      })),
    settledShelfExpanded,
    toggleSettledShelf: () => setSettledShelfExpanded((value) => !value),
    snoozedShelfExpanded,
    setSnoozedShelfExpanded,
    toggleSnoozedShelf: () => setSnoozedShelfExpanded((value) => !value),
    workingShelfExpanded,
    toggleWorkingShelf: () => setWorkingShelfExpanded((value) => !value),
    toggleProjectFolder: (group: SidebarProjectSnapshot) => {
      const keys = sidebarFolderExpansionKeys(group);
      setProjectExpanded(keys, !resolveProjectExpanded(projectExpandedById, keys));
    },
    toggleProjectFolderShowAll: (projectKey: string) =>
      setShowAllFolderKeys((current) => {
        const next = new Set(current);
        if (!next.delete(projectKey)) next.add(projectKey);
        return next;
      }),
  };
}

function sidebarItemOrder(sidebarListItemsFresh: readonly SidebarListItem[]) {
  return sidebarListItemsFresh
    .map((item) =>
      item.kind === "marker"
        ? item.marker
        : item.section +
          ":" +
          item.key +
          (item.kind === "thread" && item.group
            ? ":" + item.group + (item.hidden ? ":hidden" : "")
            : item.kind === "group" && item.collapsed
              ? ":collapsed"
              : ""),
    )
    .join("\n");
}
export function useSidebarListItems(sidebarListItemsFresh: readonly SidebarListItem[]) {
  // Thread shells update on every streamed event without moving rows. Keep the
  // list's identity until its order changes, so the sorting strategy, the
  // sortable context and every sortable row stay memoized meanwhile.
  const sidebarListItemsKey = sidebarItemOrder(sidebarListItemsFresh);
  const [sidebarListItems, setSidebarListItems] = useState(sidebarListItemsFresh);
  const [sidebarListItemsKeyState, setSidebarListItemsKeyState] = useState(sidebarListItemsKey);
  if (sidebarListItemsKeyState !== sidebarListItemsKey) {
    setSidebarListItemsKeyState(sidebarListItemsKey);
    setSidebarListItems(sidebarListItemsFresh);
  }
  // Updating state schedules another render; this render must already use rows
  // from the current partition so every key exists in the current thread map.
  return {
    items:
      sidebarListItemsKeyState === sidebarListItemsKey ? sidebarListItems : sidebarListItemsFresh,
    key: sidebarListItemsKey,
  };
}

function partitionSidebarThreads(input: SidebarThreadPartitionInput) {
  const {
    threads,
    scopedProjectKeys,
    delegatedUnderParent,
    serverConfigs,
    optimisticDrop,
    renamingRow,
    workingShelfEnabled,
    sortActiveBySend,
  } = input;
  const preciseNow = new Date().toISOString();
  const inboxObservation = inboxReturns.observe(workingShelfEnabled ? threads : null);
  // Availability gates dragging only; sorting stays consistent across clients.
  const partition = partitionThreadList({
    // The status filter and environment filter narrow the roster before it is sectioned.
    threads: input.visibleThreads,
    now: preciseNow,
    scopedProjectKeys,
    delegatedUnderParent,
    workingShelfEnabled,
    sortActiveBySend,
    isWorking: inboxObservation.isWorking,
    inboxReturnAt: inboxObservation.returnedAt,
    sortSettled,
    heldRow: renamingRow,
    overrideThread:
      optimisticDrop === null
        ? undefined
        : (thread, threadKey) => {
            if (optimisticDrop.key !== threadKey) {
              // A drop can pin a member of the thread's group. Hold it in Pinned until that lands.
              const orderKey = optimisticDrop.assignedKeys.get(threadKey);
              return optimisticDrop.section === "pinned" &&
                orderKey !== undefined &&
                thread.pinnedAt == null
                ? {
                    section: "pinned",
                    thread: {
                      ...thread,
                      pinnedAt: optimisticDrop.occurredAt,
                      pinOrderKey: orderKey,
                    },
                  }
                : null;
            }
            const projected = applySidebarThreadDrop(
              thread,
              optimisticDrop.section,
              optimisticDrop.occurredAt,
              optimisticDrop.assignedKeys.get(threadKey),
            );
            const grouped = optimisticDrop.group
              ? { ...projected, group: optimisticDrop.group.to }
              : projected;
            const section: SidebarSection =
              optimisticDrop.section === "pinned"
                ? "pinned"
                : optimisticDrop.section === "settled"
                  ? "settled"
                  : workingShelfEnabled && !grouped.group && isThreadWorking(projected)
                    ? "working"
                    : "active";
            return {
              section,
              thread: optimisticDrop.clearsSnooze
                ? grouped
                : { ...grouped, snoozedAt: thread.snoozedAt, snoozedUntil: thread.snoozedUntil },
            };
          },
  });
  const { draggableThreadKeys, activeReorderableThreadKeys } = resolveSidebarReorderableThreadKeys({
    threads: partition.visibleThreads,
    serverConfigs,
    connectedEnvironmentIds: input.connectedEnvironmentIds,
  });

  return {
    pinnedThreads:
      optimisticDrop?.section !== "pinned" || optimisticDrop.order === null
        ? partition.pinnedThreads
        : orderItemsByPreferredIds({
            items: partition.pinnedThreads,
            preferredIds: optimisticDrop.order,
            getId: threadShellKey,
          }),
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads:
      optimisticDrop?.section !== "active" || optimisticDrop.order === null
        ? partition.activeThreads
        : orderItemsByPreferredIds({
            items: partition.activeThreads,
            preferredIds: optimisticDrop.order,
            getId: threadShellKey,
          }),
    workingThreads: partition.workingThreads,
    snoozedThreads: partition.snoozedThreads,
    settledThreads: partition.settledThreads,
    visibleThreads: partition.visibleThreads,
    searchableThreads: partition.searchableThreads,
    snoozeNow: preciseNow,
    inboxReturnAt: inboxObservation.returnedAt,
  };
}

function isOptimisticDropReleased(input: {
  readonly optimisticDrop: SidebarOptimisticDrop;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly pinnedKeys: readonly string[];
  readonly activeKeys: readonly string[];
  readonly now: string;
}): boolean {
  const { optimisticDrop, threads, pinnedKeys, activeKeys, now } = input;
  const canonicalByKey = new Map(
    threads.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread,
    ]),
  );
  const thread = canonicalByKey.get(optimisticDrop.key);
  if (thread === undefined || thread.archivedAt !== null) {
    return true;
  }
  const canonicalSection = effectiveSnoozed(thread, { now })
    ? "snoozed"
    : thread.settledOverride === "settled"
      ? "settled"
      : thread.pinnedAt != null
        ? "pinned"
        : "active";
  if (
    canonicalSection !== optimisticDrop.sourceSection &&
    canonicalSection !== optimisticDrop.section
  ) {
    return true;
  }
  // The group write goes last, so the drop holds its place until that write lands.
  // With thread groups off the shells list no group, so the write could never show here.
  if (
    optimisticDrop.group &&
    (thread.group?.id ?? null) === optimisticDrop.group.from &&
    readEnvironmentThreadGroupsEnabled(thread.environmentId)
  )
    return false;
  if (optimisticDrop.order === null) {
    // Settle emits unpin/unsnooze too; hold projected fields and sort times until the whole move completes.
    if (
      canonicalSection === optimisticDrop.section &&
      thread.pinnedAt == null &&
      (!optimisticDrop.clearsSnooze || thread.snoozedUntil == null)
    ) {
      return true;
    }
    return false;
  }
  if (canonicalSection !== optimisticDrop.section) return false;
  if (optimisticDrop.clearsSnooze && thread.snoozedUntil != null) return false;
  const destinationKeys = optimisticDrop.section === "pinned" ? pinnedKeys : activeKeys;
  const canonicalDestination = destinationKeys.flatMap((key) => {
    const canonical = canonicalByKey.get(key);
    return canonical === undefined ? [] : [canonical];
  });
  const keyByThread = new Map(
    canonicalDestination.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      (optimisticDrop.section === "pinned" ? thread.pinOrderKey : thread.activeOrderKey) ?? null,
    ]),
  );
  const heldOrder = optimisticDrop.order;
  const heldKeys = new Set(heldOrder);
  const membershipChanged =
    destinationKeys.length !== heldOrder.length ||
    destinationKeys.some((key) => !heldKeys.has(key));
  const foreignKeyLanded = destinationKeys.some((threadKey) => {
    const currentKey = keyByThread.get(threadKey) ?? null;
    if (currentKey === (optimisticDrop.keysAtDrop.get(threadKey) ?? null)) return false;
    return currentKey !== optimisticDrop.assignedKeys.get(threadKey);
  });
  const allAssignmentsLanded = [...optimisticDrop.assignedKeys].every(
    ([threadKey, orderKey]) => keyByThread.get(threadKey) === orderKey,
  );
  return membershipChanged || foreignKeyLanded || allAssignmentsLanded;
}

// Build maps in a hook so the compiler can prove they are frozen and cache them.
function useSidebarLookups(excludedEnvironmentIds: ReadonlySet<EnvironmentId>) {
  const projects = useProjects();
  const environments = useEnvironmentIdentities();
  const allServerConfigs = useSidebarServers();
  const serverConfigs =
    excludedEnvironmentIds.size === 0
      ? allServerConfigs
      : new Map([...allServerConfigs].filter(([id]) => !excludedEnvironmentIds.has(id)));
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const projectGroups = useSidebarProjectGroups(excludedEnvironmentIds);
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const projectIconFallbacksByKey = useAtomValue(projectIconFallbacksByKeyAtom(groupingSettings));
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  const projectDisplayNameByKey = projectDisplayNamesByKey(
    projects,
    projectGroups.map((group) => ({
      key: group.projectKey,
      label: group.displayName,
      memberProjectRefs: group.memberProjectRefs,
    })),
  );
  return {
    environments,
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    projectIconFallbacksByKey,
  };
}

function canOperateThreads(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
  triage = false,
): boolean {
  return threads.every((thread) =>
    triage
      ? threadTriagePermitted(thread.environmentId)
      : readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
  );
}

function checkThreadOperations(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
  triage = false,
  m: M,
): boolean {
  if (canOperateThreads(threads, triage)) return true;
  toastManager.add({
    type: "error",
    title: m(msg("Thread action unavailable")),
    description: m(msg("This connection cannot change one or more selected threads.")),
  });
  return false;
}

// Start before the pointer reaches the very edge, with gentle acceleration for precise placement.
const SIDEBAR_AUTO_SCROLL: AutoScrollOptions = { threshold: { x: 0, y: 0.15 }, acceleration: 3 };

const SIDEBAR_DRAG_LABEL_HEIGHT = 24;

// Continuations that outlive a render read the open thread from the router.
function readRouteThreadKey(router: AnyRouter): string | null {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const draft =
    target?.kind === "draft"
      ? useComposerDraftStore.getState().getDraftSession(target.draftId)
      : null;
  const ref = resolveActiveThreadRouteRef(target, draft);
  return ref === null ? null : scopedThreadKey(ref);
}

export default function Sidebar({ routeReveal }: { routeReveal: SidebarRouteReveal }) {
  const activeProfile = useListedSidebarProfile();
  const sidebarProfiles = useSidebarProfiles();
  const { profiles } = sidebarProfiles;
  const gt = useGT();
  const messages = useMessages();
  const sidebarAppearance = useSidebarAppearanceHost();
  const excludedIds = useUiStateStore((store) => store.sidebarExcludedEnvironmentIds);
  const excludedEnvironmentIds = new Set(excludedIds);
  const {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    projectIconFallbacksByKey,
  } = useSidebarLookups(excludedEnvironmentIds);
  const delegatedUnderParent = useDelegatedUnderParent();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const { setOpen: setSidebarOpen } = useSidebar();
  const composerRef = useComposerHandleContext();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const confirmThreadArchive = useClientSettings((s) => s.confirmThreadArchive);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const threadPopoutWindowsEnabled = useClientSettings((s) => s.threadPopoutWindowsEnabled);
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    confirmAndUnpinThread,
    requestThreadGroupUnpinConfirmation,
    setThreadAutoSettle,
    requestThreadsUnpinConfirmation,
    turnThreadIntoProject,
    reorderPinnedThread,
    reorderActiveThread,
    markThreadUnread,
    archiveThread,
    deleteThread,
  } = useThreadActions();
  const stopThread = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const regenerateThreadTitle = useOrchestrationCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const setThreadGroup = useOrchestrationCommand(threadEnvironment.setGroup, {
    reportFailure: false,
  });
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{ path: string }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to copy path`,
          description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
        }),
      );
    },
  });
  const { copyToClipboard: copyBranchToClipboard } = useCopyToClipboard<{ branch: string }>({
    target: {
      target: "branch name",
      unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
      failureMessage: msg("Failed to copy branch name to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to copy branch`,
          description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
        }),
      );
    },
  });
  const { copyToClipboard: copyThreadIdToClipboard } = useCopyToClipboard<{ threadId: ThreadId }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to copy thread ID`,
          description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
        }),
      );
    },
  });
  const boringSidebarEnabled = useClientSettings((settings) => settings.boringSidebarEnabled);
  const manualProjectOrder = useClientSettings(
    (settings) => settings.sidebarProjectSortOrder === "manual",
  );
  const folderRowsMultiline = useClientSettings((settings) => settings.boringSidebarMultilineRows);
  const groupTintEnabled = useClientSettings((settings) => settings.sidebarThreadGroupTint);
  const storedRowLayout = useClientSettings((settings) => settings.sidebarRowLayout);
  const newThreadContext = useHandleNewThread();
  // Row callbacks capture only the handler; the rest of the context changes with the route.
  const { handleNewThread } = newThreadContext;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const toggleThreadSelection = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const acknowledgeWoke = useMarkThreadVisited();
  // A Settings or Usage modal keeps the thread behind it current.
  const routeTarget = useShownThreadRouteTarget().shownTarget;
  // Read matches, not location, so this agrees with the params routeTarget reads.
  const routeUtilityPathname = useMatches({
    select: (matches) =>
      matches.find((match) => isSidebarUtilityPage(match.pathname))?.pathname ?? null,
  });
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeDraftRedirect = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getPromotedDraftRedirect(routeTarget.draftId) : null,
  );
  const environmentMachineById = useEnvironmentMachines();
  const projectGroupsRef = useRef(projectGroups);
  const persistedProjectScopeKeys = useUiStateStore((store) => store.sidebarProjectScopeKeys);
  const setPersistedProjectScopeKeys = useUiStateStore((store) => store.setSidebarProjectScopeKeys);
  const allProjectSnapshotsReady = useAllEnvironmentProjectSnapshotsReady();
  const allProjectConfigsReady = useAtomValue(environmentProjects.projectConfigsReadyAtom);
  // Hold dropped rows until server placement is confirmed; block another pickup from replacing the hold.
  const [optimisticDrop, setOptimisticDrop] = useState<SidebarOptimisticDrop | null>(null);
  const threadSearchInputRef = useRef<HTMLInputElement>(null);
  const clearSearchHistoryRef = useRef<HTMLButtonElement>(null);
  const projectScopeTriggerRef = useRef<HTMLButtonElement>(null);
  const [searchFocused, setSearchFocused] = useState(false);
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const recentSearches = useSearchQueryHistoryStore((state) => state.queries);
  const [searchHighlight] = useState(createSearchHighlight);
  const isSearchHighlightMoved = useStore(searchHighlight, ({ key }) => key !== null);
  const [lostSearchHighlightKey, setLostSearchHighlightKey] = useState<string | null>(null);
  const clearSearchHighlight = () => searchHighlight.setState({ key: null, scrollIntoView: true });
  const connectedEnvironmentIds = useConnectedEnvironmentIds().filter(
    (id) => !excludedEnvironmentIds.has(id),
  );
  const queuePendingFileDrop = useSidebarPendingFileDropStore((s) => s.queuePendingFileDrop);
  const clearPendingFileDrop = useSidebarPendingFileDropStore((s) => s.clearPendingFileDrop);
  const [renamingThreadRef, setRenamingThreadRef] = useState<ScopedThreadRef | null>(null);
  const canOperateRenamingThread = useEnvironmentScope(
    renamingThreadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  // Losing operate access cancels the rename without committing the title, so
  // the editor does not return and take focus when access comes back.
  if (renamingThreadRef !== null && !canOperateRenamingThread) setRenamingThreadRef(null);
  const renamingThreadKey =
    renamingThreadRef !== null && canOperateRenamingThread
      ? scopedThreadKey(renamingThreadRef)
      : null;
  const [renamingSection, setRenamingSection] = useState<SidebarSection>("active");
  const [renamingTitle, setRenamingTitle] = useState("");
  const renamingOriginalTitleRef = useRef("");
  const threadListRef = useRef<HTMLUListElement | null>(null);
  const searchResultsListRef = useRef<HTMLUListElement | null>(null);
  const sidebarContentRef = useRef<HTMLDivElement | null>(null);
  const dragLabelOffsetRef = useRef(0);
  const dragCarriedRef = useRef<{ height: number; contentHeight: number } | null>(null);
  const listMotionRef = useRef<ReturnType<typeof createSidebarListMotion> | null>(null);
  const shiftGuardRef = useRef<ReturnType<typeof createSidebarShiftGuard> | null>(null);
  const [dragState, setDragState] = useState<{
    readonly activeKey: string;
    readonly activeSection: SidebarSection;
    readonly occurredAt: string;
    readonly activationY: number | null;
    readonly targetSection: SidebarSection | null;
    /** The group the dragged thread would join or stay in. */
    readonly targetGroup: string | null;
    readonly contextDrag: boolean;
    /** The pointer is on a project folder the thread can move to. */
    readonly overFolder: boolean;
    /** How far drop hints and a row turning into a card can reach past the list end. */
    readonly reach: number;
  } | null>(null);
  const dragSensorRef = useRef<SidebarPointerSensor | null>(null);
  const contextDragKeyRef = useRef<string | null>(null);
  const contextDragKeysRef = useRef<readonly string[]>([]);
  const folderMoveRowRef = useRef<HTMLElement | null>(null);
  const dragScrollRef = useRef<{
    readonly viewport: Element;
    readonly top: number;
    readonly labelHeight: number;
    outside: boolean;
  } | null>(null);
  const [actionSweep, setActionSweep] = useState<{
    action: SidebarSweepAction;
    keys: ReadonlySet<string>;
  } | null>(null);
  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);
  const openAddProjectCommandPalette = useStableCallback(() => {
    if (isMobile) setOpenMobile(false);
    openCommandPalette({ open: "add-project" });
  });
  const routeThreadRef = resolveActiveThreadRouteRef(
    routeTarget,
    routeDraftThread,
    routeDraftRedirect,
  );
  const routeThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;
  const pagePanelRef = usePagePanelRef();
  const shortcutPanelRef = routeThreadRef ?? pagePanelRef;

  // A selection made under one scope can hold threads the next scope hides.
  // The viewport outlives the scope and does not anchor, so a new list starts at the top.
  const setProjectScopeKeys = useStableCallback((keys: readonly string[]) => {
    clearSelection();
    setPersistedProjectScopeKeys(keys);
    scrollSidebarToTop(sidebarContentRef.current);
  });
  // A scope whose project is gone reads as all projects once every snapshot has
  // loaded. The stored keys are left alone, so the scope returns with its project.
  // An archived project's scope reads as all projects, matching the menu.
  const scopeGroups = pickableProjectGroups(projectGroups);
  const nameIconProjects = scopeGroups.filter((project) => !project.isScratch);
  const resolveProjectScope = (keys: readonly string[]) =>
    resolveSidebarProjectScope({
      groups: projectGroups,
      keys,
      settings: projectGroupingSettings,
      canClearMissingScope: allProjectSnapshotsReady && allProjectConfigsReady,
    });
  const chosenProjectScope = resolveProjectScope(persistedProjectScopeKeys);
  const isSearchingThreads = threadSearchQuery.trim().length > 0;
  const showRecentSearches = searchFocused && !isSearchingThreads && recentSearches.length > 0;
  const showThreadList = !isSearchingThreads && !showRecentSearches;
  const steadyThreads = usePendingSidebarThreads(useSteadySidebarThreads(isSearchingThreads));
  const threads =
    excludedEnvironmentIds.size === 0
      ? steadyThreads
      : steadyThreads.filter((thread) => !excludedEnvironmentIds.has(thread.environmentId));
  // Jones: the sidebar's environment filters hide rows; upstream's project-picker filter above
  // has no control in the Jones picker, so it stays empty unless an older store carries it.
  const {
    excludedEnvironmentIds: jonesExcludedEnvironmentIds,
    excludedEnvironmentKey: jonesExcludedEnvironmentKey,
  } = useSidebarEnvironmentFilter();
  const draftExcludedEnvironmentIds: ReadonlySet<string> =
    excludedEnvironmentIds.size === 0
      ? jonesExcludedEnvironmentIds
      : new Set([...excludedEnvironmentIds, ...jonesExcludedEnvironmentIds]);
  const promotingDraftThreadKeys = usePromotingDraftThreadKeys();
  const listedThreads =
    promotingDraftThreadKeys.length === 0
      ? threads
      : threads.map((thread) =>
          promotingDraftThreadKeys.includes(threadShellKey(thread))
            ? asLaunchingThread(thread)
            : thread,
        );
  const routeRowThreadKey =
    routeThreadRef === null
      ? null
      : scopedThreadKey(resolveListedAncestorThreadRef(routeThreadRef, threads));
  // The open draft's first send names its thread in place; a finalized draft reached by
  // navigation resolves through its redirect instead, and still reveals.
  const routeKeyInPlace = routeDraftThread?.promotedTo != null;
  // An unsent draft or a utility page such as Pull Requests lists no row but is
  // still a route, so returning to the previous thread counts as a new route;
  // null is left for Settings' gap.
  const routeRevealKey =
    routeRowThreadKey ??
    (routeTarget?.kind === "draft"
      ? `draft:${routeTarget.draftId}`
      : routeUtilityPathname === null
        ? null
        : `page:${routeUtilityPathname}`);

  // History, the palette and links can open a thread the scope hides or the list
  // scrolled away; a remount starts at the top, so each mount scrolls to the open
  // thread once. Render decides the widening, so the first frame of the new route
  // already lists the row; the active row's ref callback scrolls to it.
  const { hiddenThread: revealHiddenThread } = resolveSidebarRouteReveal({
    reveal: routeReveal,
    routeKey: routeRevealKey,
    routeKeyInPlace,
    isSearching: !showThreadList,
    scopedProjectKeys: chosenProjectScope.scopedProjectKeys,
    delegatedUnderParent,
    // An unsent draft's key names no thread, so it never scans the list.
    findThread: (key) =>
      key === routeRowThreadKey
        ? threads.find((candidate) => threadShellKey(candidate) === key)
        : undefined,
  });
  const revealProjectGroup =
    revealHiddenThread === null
      ? undefined
      : scopeGroups.find((group) =>
          group.memberProjectRefs.some(
            (ref) =>
              ref.environmentId === revealHiddenThread.environmentId &&
              ref.projectId === revealHiddenThread.projectId,
          ),
        );
  // A thread of an archived or missing project has no scope to add, so all projects show.
  const widenedProjectScopeKeys =
    revealHiddenThread === null
      ? null
      : revealProjectGroup === undefined
        ? []
        : [...persistedProjectScopeKeys, revealProjectGroup.projectKey];
  const {
    projectScopeKeys,
    projectGroups: scopedProjectGroups,
    scopedProjectKeys,
  } = widenedProjectScopeKeys === null
    ? chosenProjectScope
    : resolveProjectScope(widenedProjectScopeKeys);
  const projectScopeKey = JSON.stringify([projectScopeKeys, excludedIds]);
  const toggleProjectScopeKey = useStableCallback((key: string) =>
    setProjectScopeKeys(
      projectScopeKeys.includes(key)
        ? persistedProjectScopeKeys.filter(
            (candidate) =>
              resolveSidebarProjectScopeKey({
                groups: projectGroups,
                key: candidate,
                settings: projectGroupingSettings,
              }) !== key,
          )
        : [...persistedProjectScopeKeys, key],
    ),
  );
  // The widened scope outlives the reveal, so it is written back to the persisted
  // scope. Route changes arrive from history, links and the palette, and only this
  // component holds the project groups that decide a widening, so no single
  // navigation handler can make the write.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes a route reveal's widened project scope back to the persisted sidebar scope and clears selection
  useEffect(() => {
    if (widenedProjectScopeKeys === null) return;
    clearSelection();
    setPersistedProjectScopeKeys(widenedProjectScopeKeys);
  }, [clearSelection, widenedProjectScopeKeys, setPersistedProjectScopeKeys]);
  const revealActiveRow = useStableCallback(
    useActiveRowReveal(routeReveal, routeRevealKey, routeKeyInPlace),
  );
  const [departingThreadKey, setDepartingThreadKey] = useState<string | null>(null);
  if (departingThreadKey !== null && departingThreadKey !== routeThreadKey) {
    setDepartingThreadKey(null);
  }
  const departRouteThread = (threadKey: string) => setDepartingThreadKey(threadKey);
  const stayOnRouteThread = (threadKey: string) =>
    setDepartingThreadKey((current) => (current === threadKey ? null : current));
  const showProjectEnvironments = projectGroupsSpanEnvironments(projectGroups);
  const rowLayout =
    Object.keys(storedRowLayout).length === 0
      ? undefined
      : resolveSidebarRowLayout(storedRowLayout);
  const archivedProjectGroups = projectGroups.filter(
    (project) => project.archived && !project.isScratch,
  );
  const scopedProjectRefs = scopedProjectGroups.flatMap((project) => project.memberProjectRefs);
  const searchEnvironmentLabels =
    environmentLabelById.size > 1
      ? Object.fromEntries(
          connectedEnvironmentIds.flatMap((environmentId) => {
            const label = environmentLabelById.get(environmentId);
            return label === undefined ? [] : [[environmentId, label]];
          }),
        )
      : undefined;
  const threadSearch = useThreadSearch(connectedEnvironmentIds, threadSearchQuery, {
    ...(scopedProjectGroups.length === 0
      ? {}
      : { projectIdsByEnvironment: groupProjectIdsByEnvironment(scopedProjectRefs) }),
    ...(searchEnvironmentLabels === undefined
      ? {}
      : { environmentLabels: searchEnvironmentLabels }),
  });
  const routeDraftIdForRows = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const draftTerminalLabels = useDraftTerminalLabels();

  const openProjectSettings = useStableCallback(
    (projectGroup: SidebarProjectSnapshot, projectRef?: ScopedProjectRef) => {
      if (isMobile) {
        setOpenMobile(false);
      }
      void router.navigate({
        to: "/projects/$projectKey",
        params: {
          projectKey: getSidebarProjectSettingsKey(
            projectGroup,
            projectGroupingSettings,
            projects,
            projectRef,
          ),
        },
      });
    },
  );
  const {
    canPinProjectGroup: canPinProject,
    setProjectGroupPinned,
    setProjectGroupArchived,
  } = useProjectPin();
  const [draggedProjectKey, setDraggedProjectKey] = useState<string | null>(null);
  const draggedProject =
    draggedProjectKey === null
      ? undefined
      : projectGroups.find((group) => group.projectKey === draggedProjectKey);
  const dropProject = useStableCallback((target: SidebarProjectSnapshot) => {
    if (!draggedProject) return;
    useUiStateStore
      .getState()
      .reorderProjects(
        projectGroups,
        projectGroups.indexOf(draggedProject),
        projectGroups.indexOf(target),
      );
    setDraggedProjectKey(null);
  });
  const startThreadInProjectFolder = useStableCallback((group: SidebarProjectSnapshot) => {
    if (isMobile) setOpenMobile(false);
    const [entry] = buildSidebarProjectPickerEntries({
      groups: [group],
      preferredProjectRef: resolveThreadActionProjectRef({
        ...newThreadContext,
        activeThread: newThreadContext.activeThread ?? undefined,
      }),
    });
    const target = entry?.targetProject ?? group;
    void handleNewThread(readNewThreadProjectRef(scopeProjectRef(target.environmentId, target.id)));
  });
  const handleProjectFolderContextMenu = useStableCallback(
    (
      group: SidebarProjectSnapshot,
      position: { x: number; y: number },
      source: ContextMenuSource,
    ) => {
      const api = readLocalApi();
      if (!api) return;
      void (async () => {
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              { id: "new-thread", label: gt`New thread` },
              { id: "copy-path", label: gt`Copy path` },
              ...(canPinProject(group)
                ? [
                    group.pinned
                      ? { id: "unpin", label: gt`Unpin project`, icon: "pin-off" }
                      : { id: "pin", label: gt`Pin project`, icon: "pin" },
                    group.archived
                      ? { id: "unhide", label: gt`Unhide project` }
                      : { id: "hide", label: gt`Hide project` },
                  ]
                : []),
              { id: "project-settings", label: gt`Project settings`, icon: "settings" },
            ],
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "new-thread":
            startThreadInProjectFolder(group);
            return;
          case "copy-path":
            copyPathToClipboard(group.workspaceRoot, { path: group.workspaceRoot });
            return;
          case "pin":
          case "unpin":
            setProjectGroupPinned(group, clicked.value === "pin");
            return;
          case "hide":
          case "unhide":
            setProjectGroupArchived(group, clicked.value === "hide");
            return;
          case "project-settings":
            openProjectSettings(group);
            return;
        }
      })();
    },
  );

  const workstreamController = usePersonalWorkstreams();
  const newWorkstreamThreadAction = useStartWorkstreamThread(
    nameIconProjects,
    workstreamController.state,
    routeThreadRef?.environmentId ?? null,
    handleNewThread,
    [
      resolveThreadActionProjectRef({
        activeDraftThread: newThreadContext.activeDraftThread,
        activeThread: newThreadContext.activeThread ?? undefined,
        defaultProjectRef: newThreadContext.defaultProjectRef,
        handleNewThread,
      }),
      newThreadContext.defaultProjectRef,
    ],
  );
  const workstreamsEnabled = workstreamController.state.environments.some(
    (entry) => entry.status !== "update_required",
  );
  // Workstreams own grouping when enabled, so the Boring folder setting applies only in Project mode.
  // Resolve that before folders, shelves, ordering and traversal so it never hides the Working shelf.
  const projectFoldersEnabled = boringSidebarEnabled && !workstreamsEnabled;
  const { hosts: dispatcherHosts } = useDispatcherHosts();
  const boundDispatcherThreadKeys = collectBoundDispatcherThreadKeys(dispatcherHosts);
  const dispatcherThreadTitleByKey =
    boundDispatcherThreadKeys.size === 0
      ? undefined
      : new Map(
          listedThreads.flatMap((thread) => {
            const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
            return boundDispatcherThreadKeys.has(key) ? ([[key, thread.title]] as const) : [];
          }),
        );
  const sidebarRoster = useSidebarThreads({
    profileId: activeProfile?.id ?? null,
    excludedEnvironmentIds: jonesExcludedEnvironmentIds,
    excludedEnvironmentKey: jonesExcludedEnvironmentKey,
    projectScopeKey,
    scopedProjectKeys,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    renamingRow:
      renamingThreadKey === null ? null : { key: renamingThreadKey, section: renamingSection },
    threads: listedThreads,
    boundDispatcherThreadKeys,
    delegatedUnderParent,
    routeRowThreadKey,
    departingThreadKey,
    personalWorkstreams: workstreamController.state,
    workstreamsEnabled,
    folderGroups: projectFoldersEnabled
      ? scopedProjectGroups.length === 0
        ? // An archived project keeps a folder for its active threads, below the rest.
          [...scopeGroups, ...projectGroups.filter((project) => project.archived)]
        : scopedProjectGroups
      : null,
    keepEmptyFolders: (group) =>
      scopedProjectGroups.length > 0 || (group.pinned && !group.archived),
  });

  const {
    recentView,
    workingShelfEnabled,
    pinnedThreads,
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads,
    workingThreads,
    snoozedThreads,
    settledThreads,
    visibleThreads,
    inboxReturnAt,
    snoozeNow,
    searchableThreads,
    workstreamSummaryThreads,
    allProfilesSummaryThreads,
    readWorkstreamPlacementThreads,
    readWorkstreamOrderRoster,
    snoozedWorkstreams,
    profileMarksKey,
    profileGroupAttentionThreads,
    workstreamStatusFilters,
    visibleWorkstreamState,
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    olderSettledFailed,
    showMoreSettled,
    settledShelfExpanded,
    toggleSettledShelf,
    snoozedShelfExpanded,
    setSnoozedShelfExpanded,
    toggleSnoozedShelf,
    workingShelfExpanded,
    toggleWorkingShelf,
    projectFolders,
    toggleProjectFolder,
    renderedSettledThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    orderedThreadKeys: fallbackOrderedThreadKeys,
    threadByKey: fallbackThreadByKey,
    settledThreadKeys,
    snoozedThreadKeys,
    sectionByThreadKey,
    pinnedKeys,
    activeKeys,
    statusFilter,
    cycleStatusFilter,
    hideWorkingThreads,
    showRecentThreads,
    showAllThreads,
    statusCounts,
    currentThreadCount,
  } = sidebarRoster;

  // Workstreams stay enabled in Recent, for menus and snoozes, but no group is drawn.
  const workstreamLayout = workstreamsEnabled && !recentView;

  useWorkstreamSidebarReveal({
    openSidebar: () => {
      if (recentView) showAllThreads();
      if (isMobile) setOpenMobile(true);
      else setSidebarOpen(true);
    },
    clearSearch: () => {
      if (threadSearchQuery.length > 0) setThreadSearchQuery("");
    },
    isSnoozedWorkstream: (workstreamId) =>
      snoozedWorkstreams.some((entry) => entry.id === workstreamId),
    expandSnoozedShelf: () => {
      if (!snoozedShelfExpanded) setSnoozedShelfExpanded(true);
    },
  });

  useThreadSidebarReveal({
    openSidebar: () => {
      if (isMobile) setOpenMobile(true);
      else setSidebarOpen(true);
    },
    clearSearch: () => {
      if (threadSearchQuery.length > 0) setThreadSearchQuery("");
    },
    snoozedWorkstreamIdForThread: (threadKey) => {
      if (!workstreamsEnabled) return null;
      const parsed = parseScopedThreadKey(threadKey);
      if (parsed === null) return null;
      const workstreamId =
        workstreamController.state.assignmentsByThreadKey.get(
          personalThreadKey({ environmentId: parsed.environmentId, id: parsed.threadId }),
        )?.workstreamId ?? null;
      if (workstreamId === null) return null;
      return snoozedWorkstreams.some((entry) => entry.id === workstreamId) ? workstreamId : null;
    },
    expandSnoozedShelf: () => {
      if (!snoozedShelfExpanded) setSnoozedShelfExpanded(true);
    },
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publishes personal definition labels while Sidebar owns the work-queue label publisher.
  useEffect(() => {
    if (!primaryEnvironmentId) return;
    return publishWorkQueueLocalNames(
      primaryEnvironmentId,
      workstreamController.state.workstreams.map((item) => ({
        workstreamId: item.id,
        name: item.name,
      })),
    );
  }, [primaryEnvironmentId, workstreamController.state.workstreams]);
  const [assignmentPicker, setAssignmentPicker] = useState<{
    thread: EnvironmentThreadShell;
    additionalThreads?: readonly EnvironmentThreadShell[];
  } | null>(null);
  const workstreamExternalDropRef = useRef<NativeThreadExternalDrop | null>(null);
  const [workstreamCreateOpen, setWorkstreamCreateOpen] = useState(false);
  const [workstreamCreatePending, setWorkstreamCreatePending] = useState(false);
  const closeWorkstreamCreate = useStableCallback(() => setWorkstreamCreateOpen(false));
  const workstreamGrouping = groupPersonalThreads(visibleWorkstreamState, activeThreads);
  const workstreamRouteThread = routeRowThreadKey ? parseScopedThreadKey(routeRowThreadKey) : null;
  const routedWorkstreamId =
    workstreamRouteThread === null
      ? undefined
      : (workstreamController.state.assignmentsByThreadKey.get(
          personalThreadKey({
            environmentId: workstreamRouteThread.environmentId,
            id: workstreamRouteThread.threadId,
          }),
        )?.workstreamId ?? undefined);
  const namedFilters = [...workstreamStatusFilters].filter(
    ([, filter]) => filter !== null && filter !== "all",
  );
  const profileWorkstreamsFor = useAllWorkstreamProfiles({
    profiles: sidebarProfiles,
    attentionThreads: profileGroupAttentionThreads,
    filterKey:
      statusFilter === "all" && namedFilters.length === 0
        ? null
        : JSON.stringify([statusFilter, namedFilters]),
    routeKey: routeRevealKey,
    routedWorkstreamId,
    revealRoutes: workstreamLayout && activeProfile === null,
  });
  const listedProfileWorkstreams =
    workstreamLayout && activeProfile === null
      ? profileWorkstreamsFor(workstreamGrouping.groups)
      : undefined;
  const workstreamActiveThreads = usePersonalSidebarActiveThreads(
    visibleWorkstreamState,
    workstreamGrouping,
    workstreamRouteThread === null
      ? null
      : { environmentId: workstreamRouteThread.environmentId, id: workstreamRouteThread.threadId },
    workstreamsEnabled && routeThreadRef
      ? { environmentId: routeThreadRef.environmentId, id: routeThreadRef.threadId }
      : null,
    listedProfileWorkstreams?.groups,
  );
  const orderedShelfThreads = [
    ...pinnedThreads,
    ...visibleWorkingThreads,
    ...visibleSnoozedThreads,
    ...renderedSettledThreads,
  ];
  const orderedThreads = workstreamLayout
    ? [...workstreamActiveThreads.visible, ...orderedShelfThreads]
    : null;
  const listedThreadKeys = orderedThreads?.map(threadShellKey) ?? fallbackOrderedThreadKeys;
  const traversalThreadKeys = workstreamLayout
    ? [...workstreamActiveThreads.traversal, ...orderedShelfThreads].map(threadShellKey)
    : fallbackOrderedThreadKeys;
  const threadByKey = orderedThreads
    ? new Map([
        ...fallbackThreadByKey,
        ...activeThreads.map((thread) => [threadShellKey(thread), thread] as const),
      ])
    : fallbackThreadByKey;
  const setThreadGroups = useSetThreadGroups();
  const {
    outlines,
    outlinesFor,
    groupOutlines,
    groupOutlinesByGroup,
    toggleGroup,
    orderedThreadKeys,
  } = useSidebarOutlines({
    sections: [
      ["pinned", pinnedThreads],
      ["active", projectFolders === null && !recentView ? activeThreads : []],
      ["working", workingShelfExpanded ? visibleWorkingThreads : []],
      ["snoozed", snoozedShelfExpanded ? visibleSnoozedThreads : []],
      ["settled", settledShelfExpanded ? renderedSettledThreads : []],
    ],
    routeKey: routeRowThreadKey,
    threadKeys: listedThreadKeys,
    settledThreads,
    loadedThreads: threads,
  });
  // An archived, deleted or filtered row takes its editor along without a blur. End the rename, or
  // the editor would take focus when the row returns.
  if (renamingThreadKey !== null && !orderedThreadKeys.includes(renamingThreadKey)) {
    setRenamingThreadRef(null);
  }
  const pinnedByGroup = pinnedThreadsByGroup(threads);
  const groupPinTargets = (outline: Parameters<typeof SidebarThreadGroup>[0]["outline"]) =>
    threadGroupPinTargets(
      { section: outline.section, groupId: outline.group.id },
      outline.members,
      pinnedByGroup,
    );
  // Ranked across environments as the palette ranks them, so one
  // environment's list does not sit above another's better matches; rows
  // lock in place once multi-environment responses settle or the user navigates.
  const searchCandidates = isSearchingThreads
    ? filterSearchableThreads(searchableThreads)
    : searchableThreads;
  const searchProjectTitleOf = (thread: EnvironmentThreadShell) => {
    const key = `${thread.environmentId}:${thread.projectId}` as const;
    const project = projectByKey.get(key);
    return project && !project.isScratch
      ? (projectDisplayNameByKey.get(key) ?? project.title)
      : null;
  };
  const searchEnvironmentLabelOf =
    environmentLabelById.size > 1
      ? (thread: EnvironmentThreadShell) => environmentLabelById.get(thread.environmentId) ?? null
      : undefined;
  const threadByMatchKey =
    threadSearch.matches.length === 0
      ? null
      : new Map(
          searchCandidates.map((thread) => [
            threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
            thread,
          ]),
        );
  const searchSubjectOf = (key: string) => {
    const thread = threadByMatchKey?.get(key);
    return thread
      ? threadSearchSubject(
          thread,
          searchProjectTitleOf(thread),
          searchEnvironmentLabelOf?.(thread),
        )
      : undefined;
  };
  // oxlint-disable-next-line react/purity -- Recency ranking samples the clock when the search matches change; the compiler recomputes it only then.
  const searchRankedAt = Date.now();
  const rankedServerMatches =
    threadByMatchKey === null
      ? []
      : rankMessageMatches(
          threadSearch.matches,
          (match) => searchSubjectOf(threadSearchMatchKey(match)),
          foldSearchQuery(threadSearchQuery),
          searchRankedAt,
          // A list filter, as on mobile: a pick would move rows unexplained.
          { picks: false },
        );
  const serverMatchByKey = new Map(
    rankedServerMatches.map((match) => [threadSearchMatchKey(match), match] as const),
  );
  const [shownMessageOrder, setShownMessageOrder] = useState<ShownOrder | null>(null);
  const messageOrder = nextShownOrder(
    shownMessageOrder,
    threadSearch.query,
    [...serverMatchByKey.keys()],
    Number.POSITIVE_INFINITY,
    {
      locked: isSearchHighlightMoved || threadSearch.isSettled,
      canLead: (key) =>
        canLeadThreadList({
          match: serverMatchByKey.get(key),
          subject: searchSubjectOf(key),
          openThreadKey: routeRowThreadKey,
          query: threadSearch.query,
          now: searchRankedAt,
        }),
    },
  );
  if (messageOrder !== shownMessageOrder) setShownMessageOrder(messageOrder);
  const leadKey = leadFor(messageOrder, threadSearchQuery);
  const { results: threadSearchResults, contentMatches: threadContentResults } = searchThreadList(
    searchCandidates,
    threadSearchQuery,
    new Map(messageOrder.keys.map((key) => [key, { leads: key === leadKey }])),
    undefined,
    {
      projectTitleOf: searchProjectTitleOf,
      ...(searchEnvironmentLabelOf === undefined
        ? {}
        : { environmentLabelOf: searchEnvironmentLabelOf }),
      // Keep the unvirtualized sidebar search list bounded when a query matches a large project name.
      titleLimit: 50,
    },
  );
  // Only rows listed for their messages show one, and open find on it.
  const threadSearchMatchByKey = new Map(
    threadContentResults.flatMap((thread) => {
      const key = threadSearchMatchKey({
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      const match = serverMatchByKey.get(key);
      return match ? [[key, match] as const] : [];
    }),
  );
  const searchResultKeys = showRecentSearches
    ? recentSearches
    : threadSearchResults.map((thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      );

  // Reads the highlight without following it, so a move does not render the sidebar.
  const missingSearchHighlightKey = useStore(searchHighlight, ({ key }) =>
    key === null || searchResultKeys.includes(key) ? null : key,
  );
  if (missingSearchHighlightKey !== null && missingSearchHighlightKey !== lostSearchHighlightKey) {
    setLostSearchHighlightKey(missingSearchHighlightKey);
  }
  const readActiveSearchResultIndex = () =>
    activeSearchResultIndex(searchResultKeys, searchHighlight.getState().key, showRecentSearches);
  const highlightSearchResult = (index: number, isKeyboard: boolean) => {
    // Setting the same null again can still render the sidebar once.
    if (lostSearchHighlightKey !== null) setLostSearchHighlightKey(null);
    searchHighlight.setState({
      key: searchResultKeys[index] ?? null,
      isKeyboard,
      scrollIntoView: isKeyboard,
    });
  };
  const highlightHoveredSearchResult = useStableCallback((index: number) => {
    if (readActiveSearchResultIndex() !== index) highlightSearchResult(index, false);
  });

  const orderedThreadKeysRef = useRef(orderedThreadKeys);
  // Read changing maps/sets through refs so streamed events preserve row callbacks.
  const threadByKeyRef = useRef(threadByKey);
  const readDragSelection = useStableCallback((keys: readonly string[]) => {
    if (sidebarRowsAreHeld()) return null;
    const threads = keys.flatMap((key) => {
      const ref = threadByKeyRef.current.has(key) ? parseScopedThreadKey(key) : null;
      const thread = ref === null ? undefined : readThreadShell(ref);
      return thread ? [thread] : [];
    });
    return threads.length === keys.length ? threads : null;
  });
  const settledThreadKeysRef = useRef(settledThreadKeys);
  const snoozedThreadKeysRef = useRef(snoozedThreadKeys);

  const { draftIds, routeDraftComposer } = useSidebarDrafts(
    scopedProjectKeys,
    routeDraftIdForRows,
    draftTerminalLabels,
    draftExcludedEnvironmentIds,
  );
  const draftsFor = useProfileDraftIds(draftIds);
  const profileDraftIds = draftsFor(activeProfile?.id ?? null);
  const listedDraftIds = showThreadList ? profileDraftIds : EMPTY_DRAFT_IDS;
  const draftIdByRowKey = new Map<string, DraftId>(listedDraftIds.map((id) => [`draft:${id}`, id]));
  const draftRowKeys = [...draftIdByRowKey.keys()];
  const orderedRowKeys = [...draftRowKeys, ...orderedThreadKeys];
  const traversalRowKeys = [...draftRowKeys, ...traversalThreadKeys];
  const routeDraftRowKey = `draft:${routeDraftIdForRows}`;
  const routeRowKey = draftIdByRowKey.has(routeDraftRowKey) ? routeDraftRowKey : routeRowThreadKey;
  const hiddenRowNeighbor = useHiddenPersonalSidebarNeighbor(
    workstreamLayout ? routeRowKey : null,
    traversalRowKeys,
    () => [
      ...draftRowKeys,
      ...workstreamActiveThreads.groups.flatMap((group) => group.threads.map(threadShellKey)),
      ...orderedShelfThreads.map(threadShellKey),
    ],
  );

  const jumpLabelByKey = (() => {
    const mapping = new Map<string, string>();
    if (!SIDEBAR_THREAD_JUMP_ENABLED) return mapping;
    for (const [index, rowKey] of orderedRowKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(index);
      if (!jumpCommand) break;
      const label = shortcutLabelForCommand(keybindings, jumpCommand);
      if (label) mapping.set(rowKey, label);
    }
    return mapping;
  })();

  const navigateToThread = (threadRef: ScopedThreadRef, state?: HistoryState) => {
    if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
      clearSelection();
    }
    if (isMobile) {
      setOpenMobile(false);
    }
    return router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
      ...(state ? { state } : {}),
    });
  };

  const navigateToDraft = (draftId: DraftId, state?: HistoryState) => {
    clearSelection();
    if (isMobile) {
      setOpenMobile(false);
    }
    return router.navigate({
      to: "/draft/$draftId",
      params: { draftId },
      ...(state ? { state } : {}),
    });
  };

  const handleFileDrop = async (target: ScopedThreadRef | DraftId, files: File[]) => {
    const location =
      typeof target === "string"
        ? ({ to: "/draft/$draftId", params: { draftId: target } } as const)
        : ({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(target) } as const);
    const landedBefore = router.buildLocation(location).pathname === router.state.location.pathname;
    if (landedBefore) {
      queuePendingFileDrop({ target, files });
      return;
    }

    // Hand files to the composer only once this drop's own history entry commits. Wait on that
    // entry, not navigate: TanStack leaves navigate pending when a blocker declines the push,
    // and settles it early when a later navigation starts.
    const navigationId = `sidebar-file-drop-${(nextFileDropNavigationId += 1)}`;
    const settled = Promise.withResolvers<void>();
    let queuedId: string | null = null;
    const unsubscribeCommit = router.history.subscribe(({ location }) => {
      if (location.state.sidebarFileDropId !== navigationId) return;
      if (queuedId === null) queuedId = queuePendingFileDrop({ target, files });
      settled.resolve();
    });
    const unsubscribeBlocked = onNavigationBlocked(router.history, (state) => {
      if (state.sidebarFileDropId === navigationId) settled.resolve();
    });
    const state = { sidebarFileDropId: navigationId };
    const navigation =
      typeof target === "string" ? navigateToDraft(target, state) : navigateToThread(target, state);
    navigation.catch(() => {
      if (queuedId !== null) clearPendingFileDrop(queuedId);
      settled.resolve();
    });
    await settled.promise;
    unsubscribeCommit();
    unsubscribeBlocked();
  };

  const changeThreadSearch = (query: string) => {
    setThreadSearchQuery(query);
    searchHighlight.setState({ key: null, isKeyboard: false, scrollIntoView: true });
  };
  const clearThreadSearch = () => {
    useSearchQueryHistoryStore.getState().remember(threadSearchQuery);
    changeThreadSearch("");
  };
  const selectThreadSearchResult = useStableCallback((thread: EnvironmentThreadShell) => {
    useSearchQueryHistoryStore.getState().remember(threadSearchQuery);
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    // A row listed for a message match opens find on it, as the palette does.
    const match = threadSearchMatchByKey.get(
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
    );
    const query = threadSearch.query;
    navigateToThread(ref);
    if (match) openThreadFindOnQuery(scopedThreadKey(ref), findForMessageMatch(match, query));
  });
  const handleThreadSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    if (event.key === "Escape") {
      const hasQuery = threadSearchQuery.length > 0;
      const isModified = event.metaKey || event.ctrlKey || event.altKey || event.shiftKey;
      // After a held Escape clears the field, its repeats must not close the sheet or page behind it.
      if (showThreadList && !hasQuery && (isModified || !event.repeat)) return;
      event.stopPropagation();
      if (isModified) return;
      event.preventDefault();
      if (event.repeat) return;
      if (hasQuery) clearThreadSearch();
      else event.currentTarget.blur();
      return;
    }
    const count = searchResultKeys.length;
    if (count === 0) {
      if (event.key === "Enter" && isSearchingThreads)
        useSearchQueryHistoryStore.getState().remember(threadSearchQuery);
      return;
    }
    const activeIndex = readActiveSearchResultIndex();
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const from = activeIndex < 0 && step < 0 ? 0 : activeIndex;
      highlightSearchResult((from + step + count) % count, true);
      return;
    }
    if (event.key === "Enter" && activeIndex >= 0) {
      event.preventDefault();
      if (showRecentSearches) {
        changeThreadSearch(recentSearches[activeIndex]!);
        return;
      }
      const result = threadSearchResults[activeIndex];
      if (result) selectThreadSearchResult(result);
    }
  };

  // The ref write stops the compiler memoizing this, and every row receives it.
  const startThreadRename = useStableCallback((threadRef: ScopedThreadRef, title: string) => {
    if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
    setRenamingThreadRef(threadRef);
    setRenamingSection(sectionByThreadKey.get(scopedThreadKey(threadRef)) ?? "active");
    setRenamingTitle(title);
    renamingOriginalTitleRef.current = title;
  });
  const cancelThreadRename = () => setRenamingThreadRef(null);
  const commitThreadRename = (threadRef: ScopedThreadRef, title: string) => {
    const originalTitle = renamingOriginalTitleRef.current;
    void (async () => {
      if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
      const trimmed = title.trim();
      setRenamingThreadRef(null);
      if (trimmed.length === 0) {
        toastManager.add({ type: "warning", title: gt`Thread title cannot be empty` });
        return;
      }
      if (trimmed === originalTitle) return;
      const result = await updateThreadMetadata({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, title: trimmed },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to rename thread`,
            description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
          }),
        );
      }
    })();
  };

  const readOpensPullRequestsInRightPanel = useStableCallback(() => routeThreadRef !== null);
  const handleThreadClick = (event: ReactMouseEvent, threadRef: ScopedThreadRef) => {
    if (isSidebarNestedLinkClick(event.target)) return;
    const isMac = isMacPlatform(navigator.platform);
    const isModClick = isMac ? event.metaKey : event.ctrlKey;
    const threadKey = scopedThreadKey(threadRef);
    const openThreadKey =
      routeRowThreadKey !== null && orderedThreadKeysRef.current.includes(routeRowThreadKey)
        ? routeRowThreadKey
        : null;
    if (isModClick) {
      event.preventDefault();
      toggleThreadSelection(threadKey, openThreadKey);
      return;
    }
    if (event.shiftKey) {
      event.preventDefault();
      rangeSelectTo(threadKey, orderedThreadKeysRef.current, openThreadKey);
      return;
    }
    // macOS keeps counting quick clicks across rows, so only the open row's trailing click is a double-click.
    if (routeThreadKey === threadKey) {
      if (isTrailingDoubleClick(event.detail)) return;
      // Staying on the same route skips the usual thread-entry focus effect.
      if (event.detail === 1 && !isMobile && !window.matchMedia("(pointer: coarse)").matches) {
        const { terminalOpen } = selectThreadTerminalUiState(
          useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
          threadRef,
        );
        if (!terminalOpen) composerRef?.current?.focusAtEnd();
      }
    }
    navigateToThread(threadRef);
    if (routeThreadKey !== threadKey) return;
    const doc = event.currentTarget.ownerDocument;
    restoreFocusOnThreadReenter(threadRef, doc);
    if (renamingThreadKey === threadKey) return;
    // Focus left the row, so its own F2 rename cannot see the key; honour F2 as the next key.
    const disarm = () => {
      doc.removeEventListener("keydown", onNextKey, true);
      doc.removeEventListener("pointerdown", disarm, true);
    };
    const onNextKey = (keyEvent: KeyboardEvent) => {
      disarm();
      const thread = threadByKeyRef.current.get(threadKey);
      if (
        keyEvent.key !== "F2" ||
        keyEvent.defaultPrevented ||
        keyEvent.isComposing ||
        keyEvent.metaKey ||
        keyEvent.ctrlKey ||
        keyEvent.altKey ||
        keyEvent.shiftKey ||
        !thread
      ) {
        return;
      }
      // Focus may be back in a terminal, which must not also send F2 to its program.
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      startThreadRename(threadRef, thread.title);
    };
    doc.addEventListener("keydown", onNextKey, true);
    doc.addEventListener("pointerdown", disarm, true);
  };
  const handleThreadClickStable = useStableCallback(handleThreadClick);

  // Snapshot navigation before partition mutation; background parks use a null plan.
  const planForwardNavigation = (
    threadKey: string,
    coParkingKeys?: ReadonlySet<string>,
    wrap = true,
  ): (() => void) | null => {
    if (readRouteThreadKey(router) !== threadKey) return null;
    const shell = threadByKeyRef.current.get(threadKey);
    const orderedKeys = orderedThreadKeysRef.current;
    const settledKeys = settledThreadKeysRef.current;
    const snoozedKeys = snoozedThreadKeysRef.current;
    const anchorKey = routeThreadKey === threadKey ? routeRowThreadKey : null;
    const currentIndex = orderedKeys.indexOf(anchorKey ?? threadKey);
    const nextCardRefs =
      currentIndex === -1
        ? []
        : [
            ...orderedKeys.slice(currentIndex + 1),
            ...(wrap ? orderedKeys.slice(0, currentIndex) : []),
          ].flatMap((key) => {
            const thread = threadByKeyRef.current.get(key);
            return thread &&
              !settledKeys.has(key) &&
              !snoozedKeys.has(key) &&
              !coParkingKeys?.has(key)
              ? [scopeThreadRef(thread.environmentId, thread.id)]
              : [];
          });
    return () => {
      // Another client can delete, settle or snooze a candidate while the park is pending.
      const now = new Date().toISOString();
      const nextRef = nextCardRefs.find((ref) => {
        const thread = readThreadShell(ref);
        return (
          thread !== null &&
          thread.settledOverride !== "settled" &&
          !effectiveSnoozed(thread, { now })
        );
      });
      if (nextRef) navigateToThread(nextRef);
      else if (shell) {
        void handleNewThread(
          readNewThreadProjectRef(scopeProjectRef(shell.environmentId, shell.projectId)),
        );
      } else void router.navigate({ to: "/" });
    };
  };

  const attemptSettle = (
    threadRef: ScopedThreadRef,
    opts: { coSettlingKeys?: ReadonlySet<string> } = {},
  ) => {
    void (async () => {
      const threadKey = scopedThreadKey(threadRef);
      if (isLatestPendingTriage(threadRef, "settle")) return;
      const navigateAfterSettle = planForwardNavigation(threadKey, opts.coSettlingKeys);
      if (navigateAfterSettle) departRouteThread(threadKey);
      const result = await settleThread(threadRef);
      if (result._tag === "Failure") {
        stayOnRouteThread(threadKey);
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Failed to settle thread`,
              description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
            }),
          );
        }
        return;
      }
      if (
        shouldNavigateAfterThreadPark({
          threadKey,
          currentThreadKey: readRouteThreadKey(router),
          action: "settle",
          now: new Date().toISOString(),
          thread: readThreadShell(threadRef),
        })
      ) {
        navigateAfterSettle?.();
      } else {
        stayOnRouteThread(threadKey);
      }
    })();
  };
  const attemptSettleStable = useStableCallback(attemptSettle);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's settle handler in the module-level settleAndAdvance registry
  useEffect(() => registerSettleAndAdvance(attemptSettleStable), [attemptSettleStable]);
  // Send-and-next follows the order this sidebar shows, with its pins, status filter, and hidden
  // groups applied. It stops at the end of the list (new thread) instead of wrapping to the top.
  const planNextThreadStable = useStableCallback((threadRef: ScopedThreadRef) => {
    const threadKey = scopedThreadKey(threadRef);
    if (readRouteThreadKey(router) !== threadKey) return () => {};
    const shell = threadByKeyRef.current.get(threadKey);
    const targetKey = resolveSendAndAdvanceTarget({
      currentKey:
        routeThreadKey === threadKey && routeRowThreadKey !== null ? routeRowThreadKey : threadKey,
      traversalKeys: traversalRowKeys,
      hiddenNeighbor: hiddenRowNeighbor,
      isCandidate: (key) => {
        const thread = threadByKeyRef.current.get(key);
        return (
          thread !== undefined &&
          !settledThreadKeysRef.current.has(key) &&
          !snoozedThreadKeysRef.current.has(key)
        );
      },
    });
    const targetThread = targetKey === null ? undefined : threadByKeyRef.current.get(targetKey);
    const targetRef = targetThread && scopeThreadRef(targetThread.environmentId, targetThread.id);
    return () => {
      // Another client can delete, settle or snooze the target while the send is pending.
      const target = targetRef ? readThreadShell(targetRef) : null;
      if (
        targetRef &&
        target !== null &&
        target.settledOverride !== "settled" &&
        !effectiveSnoozed(target, { now: new Date().toISOString() })
      ) {
        navigateToThread(targetRef);
      } else if (shell) {
        void handleNewThread(scopeProjectRef(shell.environmentId, shell.projectId));
      } else {
        void router.navigate({ to: "/" });
      }
    };
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's list order in the module-level advanceToNextThread registry
  useEffect(() => registerAdvanceToNextThread(planNextThreadStable), [planNextThreadStable]);
  const settleThreads = (threadKeys: readonly string[]) => {
    const coSettlingKeys = new Set(threadKeys);
    for (const threadKey of threadKeys) {
      const thread = threadByKeyRef.current.get(threadKey);
      if (!thread || thread.settledOverride === "settled") continue;
      attemptSettle(scopeThreadRef(thread.environmentId, thread.id), { coSettlingKeys });
    }
  };
  const attemptUnsettle = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsettleThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to un-settle thread`,
            description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
          }),
        );
      }
    })();
  };
  const attemptUnsnooze = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsnoozeThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to wake thread`,
            description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
          }),
        );
      }
    })();
  };
  const restrictBelowPins: Modifier = (args) =>
    restrictBelowSidebarLabel(args, dragLabelOffsetRef.current);
  const restrictCarriedRows: Modifier = (args) =>
    restrictCarriedRowsToScrollContent(args, dragCarriedRef.current);
  const dndModifiers = [
    restrictToVerticalAxis,
    restrictBelowPins,
    restrictToFirstScrollableAncestor,
    // Last: keeping the heading on screen must not push its members past the content end.
    restrictCarriedRows,
  ];
  const attachListMotionRef = (node: HTMLUListElement) => {
    threadListRef.current = node;
    const motion = createSidebarListMotion(node);
    listMotionRef.current = motion;
    motion.update(false);
    const shiftGuard = createSidebarShiftGuard(node);
    shiftGuardRef.current = shiftGuard;
    return () => {
      // Search replaces this list while the Sidebar stays mounted, and a drag
      // whose rows are gone can never drop. attachTreeRef keeps this ref's
      // identity stable, so the cleanup runs only when the list unmounts.
      dragSensorRef.current?.cancel();
      motion.dispose();
      shiftGuard.dispose();
      if (listMotionRef.current === motion) listMotionRef.current = null;
      if (shiftGuardRef.current === shiftGuard) shiftGuardRef.current = null;
      if (threadListRef.current === node) threadListRef.current = null;
    };
  };

  // A fresh ref callback detaches and reattaches the list, and its cleanup cancels the drag sensor. The
  // compiler no longer memoizes this closure, so keep its identity stable for the list's lifetime.
  const attachTreeRef = useStableCallback((node: HTMLUListElement) => {
    const detachMotion = attachListMotionRef(node);
    const detachTree = attachSidebarTree(node);
    return () => {
      detachTree?.();
      detachMotion();
    };
  });

  // Declared before the drag callbacks that read it, so React Compiler can compile the sidebar.
  const sectionByThreadKeyRef = useRef(sectionByThreadKey);
  // Folder rows drag out to the composer or onto another project's folder. Folders own their
  // order, so only Pinned sorts in the list. Recent keeps its computed order.
  const isContextDrag =
    recentView ||
    (projectFolders !== null && dragState?.activeSection !== "pinned") ||
    dragState?.contextDrag === true ||
    dragState?.activeSection === "working";
  // Over a folder that takes the thread, the lifted row goes home so it does not cover the folder.
  // The section labels stay, or the folder would move away from the pointer.
  const rowsAtRest = isContextDrag || dragState?.overFolder === true;
  const dragTargetSection = rowsAtRest ? null : (dragState?.targetSection ?? null);
  const finishThreadDrag = (started: boolean) => {
    workstreamExternalDropRef.current?.clear();
    dragSensorRef.current = null;
    contextDragKeyRef.current = null;
    contextDragKeysRef.current = [];
    const scroll = dragScrollRef.current;
    dragScrollRef.current = null;
    endThreadContextDrag();
    showFolderMoveTarget(null);
    if (started) {
      listMotionRef.current?.release(scroll && !scroll.outside ? scroll.labelHeight : 0);
      setDragState(null);
    }
  };
  const attachDragSensor = (sensor: SidebarPointerSensor) => {
    dragSensorRef.current = sensor;
  };
  const cancelThreadDrag = () => {
    dragSensorRef.current?.cancel();
    workstreamExternalDropRef.current?.clear();
  };
  // A dragged heading carries the listed threads of its group. The callbacks below read refs
  // only: a render value here would stop the compiler from caching them.
  const groupDragThreads = (key: string) => {
    const groupId = outlineGroupId(key);
    const section = outlineSection(key);
    // A group can list in two sections. The heading carries the rows under it only.
    return groupId === undefined
      ? []
      : [...threadByKeyRef.current.values()].filter(
          (thread) =>
            thread.group?.id === groupId &&
            sectionByThreadKeyRef.current.get(threadShellKey(thread)) === section,
        );
  };
  const contextDragThreads = (): ReadonlyArray<ScopedThreadRef> => {
    const key = contextDragKeyRef.current;
    if (key === null) return [];
    const members = groupDragThreads(key);
    if (members.length > 0)
      return members.map((member) => scopeThreadRef(member.environmentId, member.id));
    return contextDragKeysRef.current.flatMap((candidate) => {
      const ref = parseScopedThreadKey(candidate);
      return ref ? [ref] : [];
    });
  };
  // The folder a lone thread would move to, opened in the menu's "Move to project" dialog.
  const resolveFolderMove = (point: { x: number; y: number }) => {
    const key = contextDragKeyRef.current;
    const thread = key === null ? undefined : threadByKeyRef.current.get(key);
    if (
      !thread ||
      contextDragThreads().length !== 1 ||
      !canMoveThreadWorkspace(thread) ||
      !threadRuntimeCanArchive(thread.runtime)
    ) {
      return null;
    }
    // A lifted pinned row lies between the pointer and the folder.
    const row = document
      .elementsFromPoint(point.x, point.y)
      .find((element) => element.closest("[data-project-folder]"))
      ?.closest<HTMLElement>("[data-project-folder]");
    const group = row
      ? projectGroupsRef.current.find((group) => group.projectKey === row.dataset.projectFolder)
      : undefined;
    const members = group?.memberProjects.filter(
      (member) => member.environmentId === thread.environmentId,
    );
    if (!row || !members || members.some((member) => member.id === thread.projectId)) return null;
    const project = members.find((member) => !member.archivedAt && !member.isScratch);
    return project ? { row, thread, projectId: project.id } : null;
  };
  const showFolderMoveTarget = (row: HTMLElement | null) => {
    if (folderMoveRowRef.current === row) return;
    folderMoveRowRef.current?.removeAttribute("data-thread-move-over");
    row?.setAttribute("data-thread-move-over", "");
    folderMoveRowRef.current = row;
  };
  const pointerOutsideThreadList = (point: { x: number; y: number }) => {
    // Search results replace the thread list, so only one of them is mounted.
    const bounds = (threadListRef.current ?? searchResultsListRef.current)?.getBoundingClientRect();
    return bounds !== undefined && (point.x < bounds.left || point.x > bounds.right);
  };
  // The path out of the list often crosses dnd-kit's edge zone, which autoscrolls the sidebar.
  const restoreDragScroll = () => {
    const scroll = dragScrollRef.current;
    if (!scroll) return;
    scroll.outside = true;
    if (scroll.viewport.scrollTop !== scroll.top) scroll.viewport.scrollTop = scroll.top;
  };
  const moveThreadContextDrag = (point: { x: number; y: number }) => {
    // Search results cannot reorder, so their context preview starts inside the list.
    const contextDrag = searchResultsListRef.current !== null || pointerOutsideThreadList(point);
    const bulkWorkstreamDrag =
      workstreamLayout &&
      searchResultsListRef.current === null &&
      contextDragKeysRef.current.length > 1;
    const draggingContext = contextDrag || bulkWorkstreamDrag;
    const folderMove = draggingContext ? null : resolveFolderMove(point);
    const overFolder = folderMove !== null;
    const scroll = dragScrollRef.current;
    const updateDragState = () =>
      setDragState((current) =>
        current === null ||
        (current.contextDrag === draggingContext && current.overFolder === overFolder)
          ? current
          : { ...current, contextDrag: draggingContext, overFolder },
      );
    // The list regains the labels' room before the scroll back, or a short list clamps it.
    if (!contextDrag && !bulkWorkstreamDrag && scroll?.outside) flushSync(updateDragState);
    else updateDragState();
    showFolderMoveTarget(folderMove?.row ?? null);
    if (!contextDrag) {
      if (scroll?.outside) {
        scroll.outside = false;
        scroll.viewport.scrollTop = scroll.top + scroll.labelHeight;
      }
      if (bulkWorkstreamDrag) {
        workstreamExternalDropRef.current?.moveSelection?.(
          point,
          contextDragKeysRef.current,
          false,
        );
        const source = threadByKeyRef.current.get(contextDragKeyRef.current ?? "");
        moveThreadContextDragGhost(point, {
          title: source?.title || gt`Thread`,
          count: contextDragKeysRef.current.length,
          sidebarCard: true,
        });
        return true;
      }
      if (folderMove === null) {
        endThreadContextDrag();
        const key = contextDragKeyRef.current;
        const thread = key === null ? undefined : threadByKeyRef.current.get(key);
        if (
          dragSensorRef.current?.cancelOnViewportExit &&
          thread?.pinnedAt != null &&
          key !== null &&
          sectionByThreadKeyRef.current.get(key) === "pinned"
        )
          workstreamExternalDropRef.current?.locateExternal(point, thread);
        else workstreamExternalDropRef.current?.clear();
        return false;
      }
      workstreamExternalDropRef.current?.clear();
      moveThreadContextDragGhost(point, {
        title: folderMove.thread.title.trim() || gt`Thread`,
        count: 1,
      });
      return true;
    }
    workstreamExternalDropRef.current?.clear();
    restoreDragScroll();
    const threads = contextDragThreads();
    const dragKey = contextDragKeyRef.current ?? "";
    const threadRef = parseScopedThreadKey(dragKey);
    const title =
      groupDragThreads(dragKey)[0]?.group?.name ||
      (threadRef && readThreadShell(threadRef)?.title.trim()) ||
      gt`Thread`;
    moveThreadContextDragGhost(point, { title, count: threads.length });
    return true;
  };
  const dropPinnedWorkstreamThread = (
    point: { x: number; y: number },
    activeKey: string | null,
  ) => {
    if (activeKey === null) return false;
    const activeThread = threadByKeyRef.current.get(activeKey);
    return Boolean(
      activeThread &&
      sectionByThreadKeyRef.current.get(activeKey) === "pinned" &&
      dropPinnedThreadOnWorkstream({
        bridge: workstreamExternalDropRef.current,
        point,
        thread: activeThread,
        unpin: async () => {
          if (!checkThreadOperations([activeThread], undefined, messages))
            throw new Error("Unpin unavailable");
          const result = await unpinThread(
            scopeThreadRef(activeThread.environmentId, activeThread.id),
          );
          if (result._tag !== "Success")
            throw new Error(
              "Workstream assigned, but the thread could not be unpinned. Retry unpinning it.",
            );
        },
        onError: () =>
          showPinnedUnpinFailure(
            scopedThreadKey(scopeThreadRef(activeThread.environmentId, activeThread.id)),
          ),
      }),
    );
  };
  const unpinWorkstreamSelectionThread = useStableCallback(
    async (thread: EnvironmentThreadShell) => {
      if (!checkThreadOperations([thread], undefined, messages)) return false;
      const ref = scopeThreadRef(thread.environmentId, thread.id);
      if (readThreadShell(ref)?.pinnedAt == null) return true;
      const result = await unpinThread(ref);
      if (result._tag === "Success") return true;
      showPinnedUnpinFailure(scopedThreadKey(ref));
      return false;
    },
  );
  const dropThreadContextDrag = (point: { x: number; y: number }) => {
    if (
      workstreamLayout &&
      searchResultsListRef.current === null &&
      contextDragKeysRef.current.length > 1 &&
      !pointerOutsideThreadList(point)
    ) {
      workstreamExternalDropRef.current?.moveSelection?.(point, contextDragKeysRef.current, true);
      return true;
    }
    const folderMove = resolveFolderMove(point);
    if (folderMove) {
      const { thread, projectId } = folderMove;
      openThreadWorkspaceDialog(
        scopeThreadRef(thread.environmentId, thread.id),
        "project",
        projectId,
      );
      return true;
    }
    if (!pointerOutsideThreadList(point)) {
      const key = contextDragKeyRef.current;
      if (dragSensorRef.current?.cancelOnViewportExit)
        return dropPinnedWorkstreamThread(point, key);
      const list = threadListRef.current;
      // A bridge that appeared after the shelf press must not hand its lane off to sorting.
      return (
        key !== null &&
        sectionByThreadKeyRef.current.get(key) === "pinned" &&
        workstreamExternalDropRef.current !== null &&
        list !== null &&
        isWorkstreamDropLane(list, point, key)
      );
    }
    restoreDragScroll();
    dropThreadContext(point, contextDragThreads());
    return true;
  };
  // useSensor memoizes options identity; fresh options rebuild DndContext and every sortable row.
  // Jones: React Compiler leaves the drag handlers above uncached, so stable wrappers keep the
  // options, and every row, unchanged across sidebar renders.
  const cancelDragOnViewportExit = useStableCallback(
    (id: UniqueIdentifier) =>
      workstreamExternalDropRef.current !== null &&
      sectionByThreadKeyRef.current.get(String(id)) === "pinned",
  );
  const onAttachDragSensor = useStableCallback(attachDragSensor);
  const onFinishThreadDrag = useStableCallback(finishThreadDrag);
  const onMoveThreadContextDrag = useStableCallback(moveThreadContextDrag);
  const onDropThreadContextDrag = useStableCallback(dropThreadContextDrag);
  const pointerSensorOptions = {
    distance: SIDEBAR_DRAG_DISTANCE,
    cancelOnViewportExit: cancelDragOnViewportExit,
    onAttach: onAttachDragSensor,
    onFinish: onFinishThreadDrag,
    onMove: onMoveThreadContextDrag,
    onDrop: onDropThreadContextDrag,
    commitReleasePosition: true,
  };
  const dndSensors = useSensors(useSensor(SidebarPointerSensor, pointerSensorOptions));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed list data to refs read by stable drag and sweep callbacks
  useLayoutEffect(() => {
    projectGroupsRef.current = projectGroups;
    orderedThreadKeysRef.current = orderedThreadKeys;
    threadByKeyRef.current = threadByKey;
    settledThreadKeysRef.current = settledThreadKeys;
    snoozedThreadKeysRef.current = snoozedThreadKeys;
    sectionByThreadKeyRef.current = sectionByThreadKey;
  });
  const startActionSweep = useStableCallback(
    (threadRef: ScopedThreadRef, action: SidebarSweepAction, event: PointerEvent) => {
      const originKey = scopedThreadKey(threadRef);
      const originSection = sectionByThreadKeyRef.current.get(originKey);
      const canApply = (key: string) => {
        const thread = threadByKeyRef.current.get(key);
        return (
          thread !== undefined &&
          sectionByThreadKeyRef.current.get(key) === originSection &&
          serverConfigs.has(thread.environmentId)
        );
      };
      let targetKey: string | null = null;
      let sweptKeys: string[] = [];
      const sweepTo = (key: string | null) => {
        if (key === null || key === targetKey) return;
        targetKey = key;
        sweptKeys = resolveSidebarSweepKeys(orderedThreadKeysRef.current, originKey, key, canApply);
        setActionSweep({ action, keys: new Set(sweptKeys) });
      };
      dragSensorRef.current = new SidebarPointerSensor({
        active: originKey,
        event,
        options: {
          distance: SIDEBAR_DRAG_DISTANCE,
          onAttach: () => {},
          onFinish: () => {
            dragSensorRef.current = null;
            setActionSweep(null);
          },
          // Leaving the list backs out of the press: show no sweep, and a release there applies nothing.
          onMove: (point) => {
            if (!pointerOutsideThreadList(point)) return false;
            targetKey = null;
            sweptKeys = [];
            setActionSweep(null);
            return true;
          },
          onDrop: pointerOutsideThreadList,
        },
        onPending: () => {},
        onStart: () => sweepTo(originKey),
        onMove: ({ y }) =>
          sweepTo(threadListRef.current && sidebarThreadKeyAtY(threadListRef.current, y)),
        onEnd: () => {
          const keys = sweptKeys.filter(canApply);
          if (action === "settle") {
            settleThreads(keys);
            return;
          }
          for (const key of keys) {
            const ref = parseScopedThreadKey(key);
            if (ref === null) continue;
            if (action === "unsettle") attemptUnsettle(ref);
            else attemptUnsnooze(ref);
          }
        },
        onCancel: () => {},
        onAbort: () => {},
      });
    },
  );
  // Release during render when server state catches up so canonical order appears in the same frame.
  if (
    optimisticDrop !== null &&
    isOptimisticDropReleased({
      optimisticDrop,
      threads,
      pinnedKeys,
      activeKeys,
      now: snoozeNow,
    })
  ) {
    setOptimisticDrop(null);
  }
  const attemptPin = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await pinThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to pin thread`,
            description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
          }),
        );
      }
    })();
  };
  const attemptPinStable = useStableCallback(attemptPin);
  const attemptUnpin = (
    threadRef: ScopedThreadRef,
    confirmation?: ReturnType<typeof requestThreadGroupUnpinConfirmation>,
  ) => {
    void (async () => {
      const result = await confirmAndUnpinThread(threadRef, confirmation);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to unpin thread`,
            description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
          }),
        );
      }
    })();
  };
  const pinThreadGroup = useStableCallback((outlineId: string) => {
    const outline = groupOutlines.get(outlineId);
    if (!outline) return;
    const targets = groupPinTargets(outline);
    if (!checkThreadOperations(targets, undefined, messages)) return;
    const refs = targets.map((member) => scopeThreadRef(member.environmentId, member.id));
    if (outline.section === "pinned") {
      const confirmation = requestThreadGroupUnpinConfirmation(outline.group.name);
      for (const ref of refs) attemptUnpin(ref, confirmation);
    } else {
      // Each pin goes to the top of Pinned, so pin the last thread first.
      for (const ref of refs.toReversed()) attemptPin(ref);
    }
  });

  const handleThreadDragStart = (event: DragStartEvent) => {
    if (sidebarRowsAreHeld()) return;
    const activeKey = String(event.active.id);
    contextDragKeyRef.current = activeKey;
    const listed = orderedThreadKeysRef.current;
    // A search result can be selected while the list hides it. Drag that result alone.
    contextDragKeysRef.current =
      listed.includes(activeKey) &&
      useThreadSelectionStore.getState().selectedThreadKeys.has(activeKey)
        ? selectedListedThreadKeys(listed)
        : [activeKey];
    // A group moves within its section only, so its drag shows no section labels.
    const draggedGroup = groupOutlines.has(activeKey);
    const activeSection =
      sectionByThreadKey.get(activeKey) ?? groupOutlines.get(activeKey)?.section;
    if (activeSection === undefined) return;
    listMotionRef.current?.suspend();
    const list = threadListRef.current;
    const viewport = list?.closest('[data-slot="scroll-area-viewport"]');
    // The labels are sized in rem, and the interface font size setting changes the root size.
    const labelHeight =
      (SIDEBAR_DRAG_LABEL_HEIGHT *
        Number.parseFloat(getComputedStyle(document.documentElement).fontSize)) /
      16;
    // dnd-kit compensates for the headers above the lifted row once, on pickup.
    dragScrollRef.current =
      viewport &&
      !recentView &&
      (projectFolders === null || activeSection === "pinned") &&
      activeSection !== "working" &&
      !draggedGroup
        ? {
            viewport,
            top: viewport.scrollTop,
            labelHeight: labelHeight * (activeSection === "pinned" ? 1 : 2),
            outside: false,
          }
        : null;
    // The lifted row stops under the label of the first section it can drop in.
    const header = list?.querySelector<HTMLElement>(
      draggedGroup && activeSection === "active"
        ? '[data-testid="sidebar-pinned-divider"]'
        : '[data-testid="sidebar-pinned-header"]',
    );
    if (list && header) {
      const listRect = list.getBoundingClientRect();
      const scale = list.offsetWidth > 0 ? listRect.width / list.offsetWidth : 1;
      dragLabelOffsetRef.current =
        header.getBoundingClientRect().top -
        listRect.top +
        (draggedGroup ? 0 : labelHeight * scale);
    } else {
      dragLabelOffsetRef.current = 0;
    }
    const heading = draggedGroup
      ? list?.querySelector(`[data-sidebar-row="${CSS.escape(activeKey)}"]`)?.closest("li")
      : null;
    let carried = null;
    if (heading && viewport) {
      const members = new Set(groupOutlines.get(activeKey)!.members.map(threadShellKey));
      let last: Element = heading;
      for (
        let row = heading.nextElementSibling;
        row instanceof HTMLElement && members.has(row.dataset.threadItem ?? "");
        row = row.nextElementSibling
      ) {
        last = row;
      }
      carried = {
        height: last.getBoundingClientRect().bottom - heading.getBoundingClientRect().bottom,
        contentHeight: viewport.scrollHeight,
      };
    }
    dragCarriedRef.current = carried;
    const firstShelf = list?.querySelector(
      '[data-testid="sidebar-working-header"], [data-testid="sidebar-snoozed-header"], [data-testid="sidebar-settled-header"]',
    );
    const scale = labelHeight / SIDEBAR_DRAG_LABEL_HEIGHT;
    // Match the sorting strategy's measured card height and fallback when the list has only slim rows.
    const cardGrowth =
      activeSection === "settled" || activeSection === "snoozed"
        ? (list
            ?.querySelector('[data-testid="sidebar-row-card"]')
            ?.closest("li")
            ?.getBoundingClientRect().height ?? 82 * scale) -
          36 * scale
        : 0;
    const hints =
      Number(
        activeThreads.length === 0 || (activeSection === "active" && activeThreads.length === 1),
      ) +
      Number(
        renderedSettledThreads.length === 0 ||
          (activeSection === "settled" && renderedSettledThreads.length === 1),
      );
    setDragState({
      activeKey,
      activeSection,
      targetSection: activeSection,
      targetGroup: outlines.get(activeKey)?.group.id ?? null,
      contextDrag: workstreamLayout && contextDragKeysRef.current.length > 1,
      overFolder: false,
      // Two labels, the hints, and a slim row turning into a card, less the space above the shelves
      // and the room the list gains for the labels.
      reach:
        2 * labelHeight +
        hints * (36 * scale + 1) +
        cardGrowth -
        (firstShelf ? Number.parseFloat(getComputedStyle(firstShelf).marginTop) : 0) -
        (viewport && dragScrollRef.current
          ? Math.max(
              0,
              viewport.clientHeight + dragScrollRef.current.labelHeight - viewport.scrollHeight,
            )
          : 0),
      occurredAt: new Date().toISOString(),
      activationY:
        event.activatorEvent instanceof PointerEvent ? event.activatorEvent.clientY : null,
    });
  };
  const hasProjectFolders = projectFolders !== null && projectFolders.length > 0;
  // Subscribe to draft content only when an otherwise empty sidebar could toggle its empty state.
  const canShowEmptyState =
    showThreadList &&
    profileDraftIds.length === 0 &&
    !hasProjectFolders &&
    pinnedThreads.length +
      activeThreads.length +
      workingThreads.length +
      snoozedThreads.length +
      snoozedWorkstreams.length ===
      0 &&
    (settledCount === 0 || scopedProjectGroups.length > 0);
  const showEmptyState = useComposerDraftStore(
    (store) =>
      canShowEmptyState &&
      listedDraftIds.length === 0 &&
      // Jones: a draft in another profile is not listed, so it does not fill this one.
      (activeProfile !== null ||
        !Object.entries(store.draftThreadsByThreadKey).some(
          ([draftKey, session]) =>
            session.promotedTo == null &&
            !draftExcludedEnvironmentIds.has(session.environmentId) &&
            (scopedProjectKeys === null ||
              scopedProjectKeys.has(`${session.environmentId}:${session.projectId}`)) &&
            (session.retained === true ||
              draftTerminalLabel(session, draftTerminalLabels) !== null ||
              composerDraftHasUserContent(store.draftsByThreadKey[draftKey])),
        )),
  );
  type PaneRoster = ReturnType<typeof sidebarRoster.rosterFor>;
  const listItemsFor = (
    roster: PaneRoster,
    paneOutlines: typeof outlines,
    unassigned: readonly EnvironmentThreadShell[],
  ): readonly SidebarListItem[] => {
    const {
      pinnedThreads,
      activeThreads,
      workingThreads,
      snoozedThreads,
      settledCount,
      snoozedWorkstreams,
      visibleSnoozedThreads,
      visibleWorkingThreads,
      renderedSettledThreads,
    } = roster;
    const hasProjectFolders = (roster.projectFolders?.length ?? 0) > 0;
    const rowsOf = (
      list: readonly EnvironmentThreadShell[],
      section: SidebarSection,
    ): SidebarListItem[] =>
      list.flatMap((thread): SidebarListItem[] => {
        const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        const outline = paneOutlines.get(key);
        if (!outline) return [{ kind: "thread", key, section }];
        const group = outline.group.id;
        return [
          ...(outline.members[0] === thread
            ? [
                {
                  kind: "group" as const,
                  key: outline.id,
                  section,
                  group,
                  ...(outline.collapsed ? { collapsed: true as const } : {}),
                },
              ]
            : []),
          {
            kind: "thread",
            key,
            section,
            group,
            // A collapsed group keeps the open thread's row, so the user can see where they are.
            ...(outline.collapsed && key !== routeRowThreadKey ? { hidden: true } : {}),
          },
        ];
      });
    // Boring mode keeps a pinned open project or one the user filtered to, so it can start a thread.
    if (
      !hasProjectFolders &&
      pinnedThreads.length +
        activeThreads.length +
        workingThreads.length +
        snoozedThreads.length +
        settledCount ===
        0 &&
      !workstreamsEnabled
    ) {
      return [];
    }
    const items: SidebarListItem[] = [];
    if (!workstreamLayout) {
      items.push({ kind: "marker", marker: "pinned-header" }, ...rowsOf(pinnedThreads, "pinned"), {
        kind: "marker",
        marker: "pinned-divider",
      });
    }
    const activeRows = rowsOf(recentView ? activeThreads : unassigned, "active");
    items.push({ kind: "marker", marker: "active-placeholder" });
    items.push(...activeRows);
    if (workingThreads.length > 0) {
      items.push({ kind: "marker", marker: "working-header" });
      items.push(...rowsOf(visibleWorkingThreads, "working"));
    }
    if (snoozedThreads.length + snoozedWorkstreams.length > 0) {
      items.push({ kind: "marker", marker: "snoozed-header" });
      items.push(...rowsOf(visibleSnoozedThreads, "snoozed"));
    }
    items.push({ kind: "marker", marker: "settled-header" });
    const settledRows = rowsOf(renderedSettledThreads, "settled");
    items.push({ kind: "marker", marker: "settled-placeholder" });
    items.push(...settledRows);
    return items;
  };
  const { items: sidebarListItems, key: sidebarListItemsKey } = useSidebarListItems(
    listItemsFor(
      sidebarRoster,
      outlines,
      workstreamsEnabled ? workstreamActiveThreads.unassigned : workstreamGrouping.ungrouped,
    ),
  );
  // Project folders cannot take a sortable drop. The pinned rows above them can.
  const sortableListItems =
    projectFolders !== null && dragState?.activeSection === "pinned"
      ? sidebarListItems.slice(
          0,
          sidebarListItems.findIndex(
            (item) => item.kind === "marker" && item.marker === "pinned-divider",
          ) + 1,
        )
      : sidebarListItems;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the dnd-kit drag sensor when the dragged row leaves the list
  useEffect(() => {
    if (
      dragState !== null &&
      !sidebarListItems.some(
        (item) =>
          item.kind !== "marker" &&
          item.key === dragState.activeKey &&
          (item.kind !== "thread" || item.section === dragState.activeSection),
      )
    ) {
      cancelThreadDrag();
    }
  }, [cancelThreadDrag, dragState, sidebarListItems]);
  // Only order, section, or draft changes need layout reads and motion.
  const listMotionLayoutKey = [
    sidebarListItemsKey,
    projectFolders
      ?.map(
        (folder) =>
          `${folder.group.projectKey}:${folder.canShowLess}:${folder.threads.map(threadShellKey).join(",")}`,
      )
      .join("\n") ?? "",
    listedDraftIds.join("\n"),
  ].join("\0");
  const listMotionAnimate =
    dragState === null && sidebarListItems.length + listedDraftIds.length > 0;
  const listMotionPass = { layoutKey: listMotionLayoutKey, animate: listMotionAnimate };
  const shelfLayoutKey = [
    workingShelfExpanded,
    snoozedShelfExpanded,
    settledShelfExpanded,
    showEmptyState,
  ].join(":");
  const previousShelfLayoutKeyRef = useRef(shelfLayoutKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records moved rows and updates list motion after each layout-affecting commit
  useLayoutEffect(() => {
    shiftGuardRef.current?.update();
    // Expanding a shelf or hiding the empty state shifts offsets even for stationary rows.
    const shelvesUnchanged = previousShelfLayoutKeyRef.current === shelfLayoutKey;
    previousShelfLayoutKeyRef.current = shelfLayoutKey;
    listMotionRef.current?.update(listMotionPass.animate && shelvesUnchanged);
  }, [listMotionPass, shelfLayoutKey]);
  const handleThreadDragOver = (event: DragOverEvent) => {
    const target = event.over
      ? resolveSidebarDropTarget(sidebarListItems, String(event.active.id), String(event.over.id))
      : null;
    const targetSection = target?.section ?? null;
    const targetGroup = target?.group ?? null;
    setDragState((current) =>
      current === null ||
      current.activeKey !== String(event.active.id) ||
      (current.targetSection === targetSection && current.targetGroup === targetGroup)
        ? current
        : { ...current, targetSection, targetGroup },
    );
  };

  // Keep non-drag orders constant to preserve sorting strategy and row identity during streaming.
  const draggedSettledOrder =
    dragState === null
      ? NO_DRAGGED_ORDER
      : resolveDraggedSettledOrder(dragState, threadByKey, settledThreads);
  const operableEnvironments = useEnvironmentsWithScope(
    connectedEnvironmentIds.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const canRestoreSettledThread = (thread: EnvironmentThreadShell) =>
    connectedEnvironmentIds.includes(thread.environmentId) &&
    readEnvironmentSupportsSettlement(thread.environmentId) &&
    canOperateThreads([thread]);
  const placeWorkstreamThread = useStableCallback(
    async (
      thread: EnvironmentThreadShell,
      destinationId: string | null,
      neighbor: EnvironmentThreadShell | null,
      after: boolean,
      unpin?: () => Promise<boolean>,
    ): Promise<boolean> => {
      if (sidebarRowsAreHeld()) return false;
      const liveThread = readThreadShell(scopeThreadRef(thread.environmentId, thread.id));
      const liveNeighbor =
        neighbor === null
          ? null
          : readThreadShell(scopeThreadRef(neighbor.environmentId, neighbor.id));
      if (liveThread === null || (neighbor !== null && liveNeighbor === null)) return false;
      if (liveThread.settledOverride === "settled")
        return restoreSettledThread({
          thread: liveThread,
          destinationId,
          state: visibleWorkstreamState,
          controller: workstreamController.controller,
          canOperate: () => canRestoreSettledThread(liveThread),
          unsettle: async () =>
            (await unsettleThread(scopeThreadRef(liveThread.environmentId, liveThread.id)))._tag ===
            "Success",
        });
      return placePersonalThread({
        thread: liveThread,
        destinationId,
        neighbor: liveNeighbor,
        after,
        state: visibleWorkstreamState,
        savedOrder: {
          state: workstreamController.state,
          readRoster: () => personalSidebarUnsettledThreads(readWorkstreamPlacementThreads()),
        },
        activeThreads,
        orderRoster: neighbor === null ? workstreamSummaryThreads : readWorkstreamOrderRoster(),
        // Upstream derives reorder keys only while a sidebar row drags; a workstream placement
        // can start from a menu, so it reads the full keys on demand.
        activeKeysById: deriveSidebarReorderKeys({
          enabled: true,
          threads: listedThreads,
          activeThreads,
          visibleThreads,
          workingShelfEnabled,
          inboxReturnAt,
          draggableThreadKeys,
          threadByKey,
          operableEnvironments,
        }).activeKeysById,
        // Project and environment filters limit writes. The selected profile and the status filter
        // are only views: the siblings they hide still move aside, keeping their order.
        reorderableKeys:
          neighbor === null || workingShelfEnabled
            ? activeReorderableThreadKeys
            : resolveSidebarReorderableThreadKeys({
                threads: allProfilesSummaryThreads,
                serverConfigs,
                connectedEnvironmentIds,
              }).activeReorderableThreadKeys,
        allowReorder: !workingShelfEnabled,
        controller: workstreamController.controller,
        canOperate: canOperateThreads,
        unpin,
        supportsExpectedPosition: (target) =>
          readEnvironmentSupportsGuardedActiveReorder(target.environmentId),
        reorder: async (target, orderKey, expectedPosition) => {
          const result = await reorderActiveThread(
            scopeThreadRef(target.environmentId, target.id),
            orderKey,
            expectedPosition,
          );
          return result._tag === "Success";
        },
        live: {
          state: () => appAtomRegistry.get(workstreamController.controller.state),
          visibility: (state, now) =>
            projectWorkstreamSnoozes(state, {
              utcMinute: now.slice(0, 16),
              wakeClockMs: Date.parse(now),
            }),
        },
        onWaiting: showPersonalPositionWaiting,
        onAssignmentFailure: showPersonalFailure,
        onPositionRejected: showPersonalPositionRejected,
        onPositionFailure: showPersonalPositionUnconfirmed,
      });
    },
  );
  const reorderWorkstreamThread = useStableCallback(
    async (thread: EnvironmentThreadShell, neighbor: EnvironmentThreadShell, after: boolean) => {
      const destinationId =
        workstreamGrouping.workstreamIdByThreadKey.get(personalThreadKey(thread)) ?? null;
      await placeWorkstreamThread(thread, destinationId, neighbor, after);
    },
  );
  const canReorderWorkstreamPin = (thread: EnvironmentThreadShell) =>
    draggableThreadKeys.has(threadShellKey(thread)) && canOperateThreads([thread]);
  const reorderWorkstreamPin = useStableCallback(
    async (
      thread: EnvironmentThreadShell,
      destinationId: string | null,
      neighbor: EnvironmentThreadShell,
      after: boolean,
      assign?: (thread: EnvironmentThreadShell, id: string | null) => Promise<boolean>,
    ) => {
      if (sidebarRowsAreHeld()) return false;
      const liveThread = readThreadShell(scopeThreadRef(thread.environmentId, thread.id));
      if (!liveThread) return false;
      return reorderPersonalGroupPin({
        thread: liveThread,
        destinationId,
        neighbor,
        after,
        assign,
        readPinnedInGroup: () => {
          const now = new Date().toISOString();
          const { visibleState } = projectWorkstreamSnoozes(
            appAtomRegistry.get(workstreamController.controller.state),
            { utcMinute: now.slice(0, 16), wakeClockMs: Date.parse(now) },
          );
          return readWorkstreamOrderRoster().filter(
            (row) =>
              row.pinnedAt != null &&
              visiblePersonalWorkstreamId(visibleState, row) === destinationId,
          );
        },
        canReorder: canReorderWorkstreamPin,
        reorder: async (target, orderKey) =>
          (await reorderPinnedThread(scopeThreadRef(target.environmentId, target.id), orderKey))
            ._tag === "Success",
        pin: async (target, orderKey) =>
          (await pinThread(scopeThreadRef(target.environmentId, target.id), { orderKey }))._tag ===
          "Success",
        onWaiting: showPersonalPositionWaiting,
        onPositionFailure: showPersonalPositionUnconfirmed,
      });
    },
  );
  const canMoveWorkstreamThread = useStableCallback((thread: EnvironmentThreadShell) => {
    const section = sectionByThreadKey.get(threadShellKey(thread));
    if (thread.settledOverride === "settled") return canRestoreSettledThread(thread);
    return (section === "active" || section === "pinned") && canOperateThreads([thread]);
  });
  const canPositionWorkstreamThread = useStableCallback(
    (thread: EnvironmentThreadShell, neighbor: EnvironmentThreadShell) => {
      if (thread.settledOverride === "settled") return false;
      if (thread.pinnedAt != null || neighbor.pinnedAt != null)
        return (
          thread.pinnedAt != null &&
          neighbor.pinnedAt != null &&
          canReorderWorkstreamPin(thread) &&
          canReorderWorkstreamPin(neighbor)
        );
      return (
        !workingShelfEnabled &&
        activeReorderableThreadKeys.has(threadShellKey(thread)) &&
        activeReorderableThreadKeys.has(threadShellKey(neighbor))
      );
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Lends this sidebar's guarded order writes to the Workstream lists in Focus Mode gutters while it is mounted.
  useLayoutEffect(
    () =>
      registerWorkstreamThreadPlacement({
        canMove: canMoveWorkstreamThread,
        canPosition: canPositionWorkstreamThread,
        place: placeWorkstreamThread,
        reorderPinned: reorderWorkstreamPin,
      }),
    [
      canMoveWorkstreamThread,
      canPositionWorkstreamThread,
      placeWorkstreamThread,
      reorderWorkstreamPin,
    ],
  );
  const reorderKeysInput = {
    enabled: dragState !== null,
    threads: listedThreads,
    activeThreads,
    visibleThreads,
    workingShelfEnabled,
    inboxReturnAt,
    draggableThreadKeys,
    threadByKey,
    operableEnvironments,
  };
  const reorderKeys = deriveSidebarReorderKeys(reorderKeysInput);
  const draggedKey = dragState?.activeKey;
  const dragActivationY = dragState?.activationY;
  // What dropping the dragged row on `target` does. Null when the drop changes nothing.
  const planDropOnTarget = (
    activeKey: string,
    target: NonNullable<ReturnType<typeof resolveSidebarDropTarget>>,
    // Jones: a settled thread dragged by its title. A closed shelf lists no row for it.
    settledThread?: EnvironmentThreadShell,
  ) => {
    const { pinnedKeysById, activeKeysById, reorderableKeys } = settledThread
      ? deriveSidebarReorderKeys({
          ...reorderKeysInput,
          enabled: true,
          threadByKey: new Map([...threadByKey, [activeKey, settledThread]]),
        })
      : reorderKeys;
    const outline = groupOutlines.get(activeKey);
    const listed =
      outline?.section ??
      sectionByThreadKey.get(activeKey) ??
      (settledThread ? "settled" : undefined);
    // Between folders, only a drag within Pinned changes the list.
    if (projectFolders !== null && (listed !== "pinned" || target.section !== "pinned"))
      return null;
    if (outline) {
      const pinned = target.section === "pinned";
      const order = pinned ? target.pinnedOrder : target.activeOrder;
      const current = pinned ? pinnedKeys : activeKeys;
      if (order.every((key, index) => key === current[index])) return null;
      // Unpinned members of a pinned group follow its pinned members and hold no place of their own.
      const members = outline.members.filter((member) => !pinned || member.pinnedAt != null);
      const assignments = planSidebarGroupMove({
        members: members.map(threadShellKey),
        target,
        keysById: pinned ? pinnedKeysById : activeKeysById,
        reorderableKeys,
      });
      const thread = members[0];
      if (!assignments || !thread) return null;
      return {
        target,
        thread,
        source: outline.section,
        group: undefined,
        pinnedKeysById,
        plan: pinned
          ? ({ kind: "reorder-pinned", order, assignments } as const)
          : ({
              kind: "move-active",
              order,
              assignments,
              unpin: false,
              unsettle: false,
              unsnooze: false,
            } as const),
      };
    }
    const thread = settledThread ?? threadByKey.get(activeKey);
    if (thread === undefined || listed === undefined) return null;
    // An unpinned member of a pinned group lists under Pinned. A drop there pins it.
    const source = listed === "pinned" && thread.pinnedAt == null ? "active" : listed;
    const plan = planSidebarThreadDrop({
      activeKey,
      activeSection: source,
      activePinned: thread.pinnedAt != null,
      activeSettled: thread.settledOverride === "settled",
      supportsSettlement: serverConfigs.has(thread.environmentId),
      target,
      pinnedOrder: pinnedKeys,
      pinnedKeysById,
      reorderableKeys,
      activeOrder: activeKeys,
      activeKeysById,
    });
    // A pin with no key goes to the top of Pinned, and the thread's group would go with it.
    if (
      (listed === "pinned" || target.group !== null) &&
      plan.kind === "pin" &&
      plan.orderKey === undefined
    )
      return null;
    const from = thread.group?.id ?? null;
    const to = target.group === null ? null : groupOutlinesByGroup.get(target.group)?.group;
    // A thread that comes back from Snoozed or Settled keeps its group wherever it lands.
    const group =
      to === undefined ||
      target.group === from ||
      (listed !== "pinned" && listed !== "active") ||
      !reorderableKeys.has(activeKey) ||
      !readEnvironmentThreadGroupsEnabled(thread.environmentId)
        ? undefined
        : { from, to };
    if (plan.kind === "none") {
      // No plan also means the order could not be written. Only a drop that keeps the order and
      // leaves the group's first place alone can change the group with no key write.
      const order = target.section === "pinned" ? target.pinnedOrder : target.activeOrder;
      const current = target.section === "pinned" ? pinnedKeys : activeKeys;
      if (
        group === undefined ||
        target.section !== source ||
        target.heir !== undefined ||
        order.length !== current.length ||
        order.some((key, index) => key !== current[index])
      )
        return null;
    }
    return { target, thread, source, group, plan, pinnedKeysById };
  };
  const planDrop = (activeKey: string, overId: string) => {
    const target = resolveSidebarDropTarget(sidebarListItems, activeKey, overId);
    return target === null ? null : planDropOnTarget(activeKey, target);
  };
  const dndCollisionDetection =
    draggedKey === undefined
      ? createSidebarCollisionDetection(() => true)
      : createSidebarCollisionDetection((id) => planDrop(draggedKey, id) !== null, {
          items: sidebarListItems,
          activationY: dragActivationY ?? null,
        });
  const handleThreadDragEnd = (event: DragEndEvent) => {
    if (sidebarRowsAreHeld() || recentView) return;
    // dnd-kit publishes `over` in an effect, one commit behind the measured collisions.
    const overId = event.collisions?.[0]?.id ?? event.over?.id;
    const planned = overId === undefined ? null : planDrop(String(event.active.id), String(overId));
    if (planned !== null) performPlannedDrop(planned);
  };
  const performPlannedDrop = (planned: NonNullable<ReturnType<typeof planDropOnTarget>>) => {
    const { plan, target, thread: activeThread, group } = planned;
    const activeKey = threadShellKey(activeThread);
    const plannedThread = (key: string) =>
      key === activeKey ? activeThread : threadByKey.get(key);
    const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    if (plan.kind === "settle" && isLatestPendingTriage(threadRef, "settle")) return;
    const assignments =
      plan.kind === "pin"
        ? [
            ...(plan.orderKey === undefined ? [] : [{ id: activeKey, orderKey: plan.orderKey }]),
            ...plan.extraAssignments,
          ]
        : plan.kind === "reorder-pinned" || plan.kind === "move-active"
          ? plan.assignments
          : [];
    if (
      !checkThreadOperations(
        [activeKey, ...assignments.map(({ id }) => id)].flatMap((key) => {
          const thread = plannedThread(key);
          return thread ? [thread] : [];
        }),
        undefined,
        messages,
      )
    )
      return;
    const drop = {
      key: activeKey,
      sourceSection: planned.source,
      section: target.section,
      occurredAt: new Date().toISOString(),
      clearsSnooze:
        plan.kind === "pin" ||
        plan.kind === "settle" ||
        (plan.kind === "move-active" && plan.unsnooze),
      order:
        plan.kind === "settle"
          ? null
          : plan.kind !== "none"
            ? plan.order
            : target.section === "pinned"
              ? target.pinnedOrder
              : target.activeOrder,
      // Stored keys, not sort keys: an unpinned row gaining its implied key is not a foreign write.
      keysAtDrop:
        target.section === "active"
          ? new Map([...threadByKey].map(([key, thread]) => [key, thread.activeOrderKey ?? null]))
          : planned.pinnedKeysById,
      assignedKeys: new Map(assignments.map(({ id, orderKey }) => [id, orderKey])),
      ...(group ? { group } : {}),
    };
    setOptimisticDrop(drop);
    void (async () => {
      const run = async (
        operation: Promise<AtomCommandResult<unknown, unknown>>,
        title: string,
      ) => {
        const result = await operation;
        if (result._tag === "Success") return true;
        setOptimisticDrop((current) => (current === drop ? null : current));
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title,
              description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
            }),
          );
        }
        return false;
      };
      switch (plan.kind) {
        case "settle": {
          const navigateAfterSettle = planForwardNavigation(activeKey);
          if (navigateAfterSettle) departRouteThread(activeKey);
          const settled = await run(settleThread(threadRef), gt`Failed to settle thread`);
          if (
            settled &&
            shouldNavigateAfterThreadPark({
              threadKey: activeKey,
              currentThreadKey: readRouteThreadKey(router),
              action: "settle",
              now: new Date().toISOString(),
              thread: readThreadShell(threadRef),
            })
          )
            navigateAfterSettle?.();
          else stayOnRouteThread(activeKey);
          return;
        }
        case "move-active":
          if (plan.unpin && !(await run(unpinThread(threadRef), gt`Failed to unpin thread`)))
            return;
          if (
            plan.unsettle &&
            !(await run(unsettleThread(threadRef), gt`Failed to un-settle thread`))
          )
            return;
          if (plan.unsnooze && !(await run(unsnoozeThread(threadRef), gt`Failed to wake thread`)))
            return;
          break;
        case "pin":
          if (
            !(await run(
              pinThread(threadRef, plan.orderKey === undefined ? {} : { orderKey: plan.orderKey }),
              gt`Failed to pin thread`,
            ))
          )
            return;
          break;
        case "reorder-pinned":
        case "none":
          break;
      }
      const keyWrites =
        plan.kind === "pin" ? plan.extraAssignments : plan.kind === "none" ? [] : plan.assignments;
      for (const assignment of keyWrites) {
        const thread = plannedThread(assignment.id);
        if (thread === undefined) continue;
        const ref = scopeThreadRef(thread.environmentId, thread.id);
        if (
          !(await run(
            plan.kind === "move-active"
              ? reorderActiveThread(ref, assignment.orderKey)
              : // An unpinned member of a pinned group has no key to reorder. The key pins it.
                thread.pinnedAt == null
                ? pinThread(ref, { orderKey: assignment.orderKey })
                : reorderPinnedThread(ref, assignment.orderKey),
            plan.kind === "move-active"
              ? gt`Failed to reorder active threads`
              : gt`Failed to reorder pinned threads`,
          ))
        )
          return;
      }
      if (group) {
        await run(
          setThreadGroup({
            environmentId: activeThread.environmentId,
            input: {
              threadId: activeThread.id,
              group: group.to,
              expectedGroup: activeThread.group ?? null,
            },
          }),
          gt`Failed to update the thread group`,
        );
      }
    })();
  };
  const titleInsertionRow = useRef<HTMLElement | null>(null);
  const clearTitleDrop = useStableCallback(() => {
    titleInsertionRow.current = showSidebarTitlePlacement(titleInsertionRow.current, null);
    workstreamExternalDropRef.current?.clear();
  });
  const handleTitleDrop = useStableCallback(
    (point: { x: number; y: number }, ref: ScopedThreadRef, commit: boolean) => {
      const list = threadListRef.current;
      const key = scopedThreadKey(ref);
      // A closed shelf, a filter or older history can leave a settled thread without a row.
      const live = readThreadShell(ref);
      const settled = live?.settledOverride === "settled" ? live : undefined;
      const thread = settled ?? threadByKey.get(key);
      const section = settled ? "settled" : sectionByThreadKey.get(key);
      if (
        !list ||
        recentView ||
        sidebarRowsAreHeld() ||
        isSearchingThreads ||
        dragSensorRef.current !== null ||
        optimisticDrop !== null ||
        !thread ||
        !section ||
        !(settled
          ? canRestoreSettledThread(settled)
          : draggableThreadKeys.has(key) && canOperateThreads([thread]))
      ) {
        clearTitleDrop();
        return;
      }
      if (isWorkstreamDropLane(list, point)) {
        titleInsertionRow.current = showSidebarTitlePlacement(titleInsertionRow.current, null);
        const bridge = workstreamExternalDropRef.current;
        if (section === "active" || section === "pinned" || section === "settled") {
          if (!commit) bridge?.locateExternal(point, thread, { fromMember: section === "active" });
          else if (section === "pinned") dropPinnedWorkstreamThread(point, key);
          else void bridge?.dropExternal(point, thread, { fromMember: section === "active" });
        } else bridge?.clear();
        return;
      }

      workstreamExternalDropRef.current?.clear();
      const position =
        projectFolders === null
          ? locateSidebarTitlePlacement(list, point, sidebarListItems, key, section)
          : null;
      const planned = position ? planDropOnTarget(key, position.target, settled) : null;
      titleInsertionRow.current = showSidebarTitlePlacement(
        titleInsertionRow.current,
        planned && !commit ? position : null,
      );
      if (planned && commit) performPlannedDrop(planned);
    },
  );
  const attachSidebarContent = useStableCallback((content: HTMLDivElement) => {
    sidebarContentRef.current = content;
    const release = registerThreadTitleSidebar(content, {
      move: (point, ref) => handleTitleDrop(point, ref, false),
      drop: (point, ref) => handleTitleDrop(point, ref, true),
      clear: clearTitleDrop,
    });
    return () => {
      release();
      if (sidebarContentRef.current === content) sidebarContentRef.current = null;
    };
  });
  const performSnooze = async (
    threadRef: ScopedThreadRef,
    preset: Pick<SnoozePreset, "snoozedUntil">,
    opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
  ) => {
    const threadKey = scopedThreadKey(threadRef);
    if (isLatestPendingTriage(threadRef, "snooze")) {
      return { status: "skipped" } as const;
    }
    const navigateAfterSnooze = planForwardNavigation(threadKey, opts.coSnoozingKeys);
    if (navigateAfterSnooze) departRouteThread(threadKey);
    const result = await snoozeThread(threadRef, preset.snoozedUntil);
    if (result._tag === "Failure") {
      stayOnRouteThread(threadKey);
      return isAtomCommandInterrupted(result)
        ? ({ status: "interrupted" } as const)
        : ({ status: "failure", error: squashAtomCommandFailure(result) } as const);
    }
    if (
      shouldNavigateAfterThreadPark({
        threadKey,
        currentThreadKey: readRouteThreadKey(router),
        action: "snooze",
        now: new Date().toISOString(),
        thread: readThreadShell(threadRef),
      })
    ) {
      navigateAfterSnooze?.();
    } else {
      stayOnRouteThread(threadKey);
    }
    return { status: "success" } as const;
  };
  const attemptSnooze = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      preset: Pick<SnoozePreset, "snoozedUntil">,
      opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
    ) => {
      void (async () => {
        const outcome = await performSnooze(threadRef, preset, opts);
        if (outcome.status === "failure") {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Failed to snooze thread`,
              description: thrownErrorMessage(outcome.error, messages) ?? gt`An error occurred.`,
            }),
          );
          return;
        }
      })();
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's snooze handler in the module-level snoozeAndAdvance registry
  useEffect(() => registerSnoozeAndAdvance(attemptSnooze), [attemptSnooze]);

  const snoozeThreads = async (
    selectedThreads: readonly EnvironmentThreadShell[],
    preset: Pick<SnoozePreset, "snoozedUntil">,
  ) => {
    if (!checkThreadOperations(selectedThreads, true, messages)) return;
    const coSnoozingKeys = new Set(selectedThreads.map(threadShellKey));
    clearSelection();
    const outcomes = await Promise.all(
      selectedThreads.map(async (thread) => {
        const threadRef = scopeThreadRef(thread.environmentId, thread.id);
        const outcome = await performSnooze(threadRef, preset, { coSnoozingKeys });
        return { outcome, threadRef };
      }),
    );
    const snoozedThreadRefs = outcomes.flatMap(({ outcome, threadRef }) =>
      outcome.status === "success" ? [threadRef] : [],
    );
    const failures = outcomes.flatMap(({ outcome }) =>
      outcome.status === "failure" ? [outcome.error] : [],
    );

    if (failures.length > 0) {
      const firstError = failures[0];
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title:
            snoozedThreadRefs.length > 0
              ? gt`${plural(
                  { count: failures.length },
                  {
                    one: part`Failed to snooze ${{ count: failures.length }} thread`,
                    other: part`Failed to snooze ${{ count: failures.length }} threads`,
                  },
                )}`
              : gt`Failed to snooze threads`,
          description: thrownErrorMessage(firstError, messages) ?? gt`An error occurred.`,
        }),
      );
    }
  };

  const handleMultiSelectContextMenu = useStableCallback(
    async (position: { x: number; y: number }, source: ContextMenuSource) => {
      const api = readLocalApi();
      if (!api) return;
      const selectedThreadKeys = [...useThreadSelectionStore.getState().selectedThreadKeys];
      const threadKeys = selectedListedThreadKeys(orderedThreadKeysRef.current);
      if (threadKeys.length === 0) return;
      const count = threadKeys.length;
      const selectionNow = new Date();
      const selectedThreads = threadKeys.flatMap((threadKey) => {
        const thread = threadByKeyRef.current.get(threadKey);
        return thread ? [thread] : [];
      });
      const [firstThread, ...additionalThreads] = selectedThreads;
      const workstreamIconImages =
        workstreamsEnabled && firstThread
          ? await resolvePersonalWorkstreamMenuIcons(visibleWorkstreamState, nameIconProjects)
          : undefined;
      const assignmentMenu =
        workstreamsEnabled && firstThread
          ? personalThreadAssignmentMenu({
              controller: workstreamController.controller,
              state: visibleWorkstreamState,
              thread: firstThread,
              additionalThreads,
              canOperate: () => canOperateThreads(selectedThreads),
              openPicker: () => setAssignmentPicker({ thread: firstThread, additionalThreads }),
              ...(workstreamIconImages ? { iconImages: workstreamIconImages } : {}),
            })
          : undefined;
      const profileMenu = threadProfileMenu(selectedThreads, () =>
        canOperateThreads(selectedThreads),
      );
      const settlingThreads = selectedThreads.filter(
        (thread) => thread.settledOverride !== "settled",
      );
      const canSnoozeSelection = selectedThreads.every(
        (thread) =>
          serverConfigs.has(thread.environmentId) &&
          canSnooze(thread, { now: selectionNow.toISOString() }),
      );
      const titleRegenerationThreads = selectedThreads.filter((thread) =>
        serverConfigs.has(thread.environmentId),
      );
      const regeneratableTitleThreads = titleRegenerationThreads.filter(
        (thread) => thread.titleRegeneration == null,
      );
      const titleRegenerationMenuItem = buildBulkTitleRegenerationContextMenuItem(
        {
          supportedCount: titleRegenerationThreads.length,
          actionableCount: regeneratableTitleThreads.length,
        },
        messages,
      );
      const pinnedSelectedThreads = selectedThreads.filter(
        (thread) => serverConfigs.has(thread.environmentId) && thread.pinnedAt != null,
      );
      const unpinMenuItem = buildBulkUnpinContextMenuItem(
        {
          pinnedCount: pinnedSelectedThreads.length,
        },
        messages,
      );
      // Same rule as the single-thread menu: only a settled, completed run can be marked unread.
      const markUnreadThreads = selectedThreads.filter(
        (thread) =>
          canMarkLatestRunUnread(thread.latestRun, thread.source) &&
          threadRuntimeCanArchive(thread.runtime),
      );
      // Presets sync across environments, so the first selected thread's stand for all.
      const menuOpenedAt = new Date();
      const snoozePresets = resolveSnoozePresets(
        menuOpenedAt,
        timestampFormat,
        selectedThreads[0]!.environmentId,
        messages,
      );
      const groups = joinableGroups(selectedThreads);
      const supportsAlwaysShowSelection =
        workstreamsEnabled &&
        selectedThreads.every((thread) =>
          environmentSupportsPersonalAlwaysShow(visibleWorkstreamState, thread.environmentId),
        );
      const allAlwaysShowSelected =
        supportsAlwaysShowSelection &&
        selectedThreads.every((thread) =>
          isPersonalThreadAlwaysShow(visibleWorkstreamState, thread),
        );
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          // Same groups as the single-thread menu: status, edit and organize, remove.
          joinMenuGroups([
            [
              ...(unpinMenuItem
                ? [{ ...unpinMenuItem, disabled: !canOperateThreads(pinnedSelectedThreads) }]
                : []),
              ...(supportsAlwaysShowSelection
                ? [
                    {
                      id: allAlwaysShowSelected ? "stop-always-show" : "always-show",
                      label: allAlwaysShowSelected
                        ? gt`Stop always showing (${{ count }})`
                        : gt`Always show (${{ count }})`,
                      disabled: !canOperateThreads(selectedThreads),
                    },
                  ]
                : []),
              ...(markUnreadThreads.length > 0
                ? [
                    {
                      id: "mark-unread",
                      label: gt`Mark unread (${{ count: markUnreadThreads.length }})`,
                    },
                  ]
                : []),
              ...(canSnoozeSelection
                ? [
                    {
                      id: "snooze",
                      label: gt`Snooze (${{ count }})`,
                      disabled: !canOperateThreads(selectedThreads, true),
                      children: [
                        ...snoozePresets.map((preset) => ({
                          id: `snooze:${preset.id}`,
                          label: preset.label,
                          detail: preset.whenLabel,
                          disabled: !canOperateThreads(selectedThreads, true),
                        })),
                        {
                          id: "snooze:custom",
                          label: gt`Custom…`,
                          separatorBefore: snoozePresets.length > 0,
                          disabled: !canOperateThreads(selectedThreads, true),
                        },
                      ],
                    },
                  ]
                : []),
              {
                id: "settle",
                label: gt`Settle (${{ count: settlingThreads.length }})`,
                disabled: settlingThreads.length === 0 || !canOperateThreads(settlingThreads, true),
              },
            ],
            [
              ...(assignmentMenu
                ? [
                    {
                      id: "assign-thread",
                      label: count === 1 ? gt`Assign thread` : gt`Assign threads (${{ count }})`,
                      icon: "folder" as const,
                      disabled: assignmentMenu.items.every((item) => item.disabled),
                      children: assignmentMenu.items,
                    },
                  ]
                : []),
              ...profileMenu.items,
              ...(titleRegenerationMenuItem
                ? [
                    {
                      ...titleRegenerationMenuItem,
                      disabled:
                        titleRegenerationMenuItem.disabled ||
                        !canOperateThreads(regeneratableTitleThreads),
                    },
                  ]
                : []),
              ...(groups
                ? buildGroupMenuItems(
                    {
                      grouped: selectedThreads.some((thread) => thread.group),
                      groups,
                      disabled: !canOperateThreads(selectedThreads),
                    },
                    messages,
                  )
                : []),
            ],
            [
              {
                id: "delete",
                label: gt`Delete (${{ count }})`,
                destructive: true,
                disabled: !canOperateThreads(selectedThreads),
              },
            ],
          ]),
          position,
          source,
        ),
      );
      if (clicked._tag === "Failure" || clicked.value === null) return;
      if (clicked.value.startsWith("assign-workstream:")) {
        const current = readDragSelection(threadKeys);
        if (current && checkThreadOperations(current, undefined, messages))
          assignmentMenu?.onAction(clicked.value);
        return;
      }
      if (profileMenu.onAction(clicked.value)) return;
      const actionTargets =
        clicked.value === "unpin"
          ? pinnedSelectedThreads
          : clicked.value === "regenerate-title"
            ? regeneratableTitleThreads
            : clicked.value === "settle"
              ? settlingThreads.flatMap((thread) => {
                  const current = threadByKeyRef.current.get(
                    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                  );
                  return current && current.settledOverride !== "settled" ? [current] : [];
                })
              : selectedThreads;
      if (clicked.value === "settle" && actionTargets.length === 0) return;
      if (
        clicked.value !== "mark-unread" &&
        !checkThreadOperations(actionTargets, isThreadTriageAction(clicked.value), messages)
      )
        return;
      // Read again: a group can be renamed or removed while the menu is open.
      const joined = joinableGroups(selectedThreads)?.find(
        (g) => clicked.value === `group:${g.id}`,
      );
      if (joined || clicked.value === "group" || clicked.value === "ungroup") {
        clearSelection();
        if (joined)
          void setThreadGroups(selectedThreads.map((thread) => ({ thread, group: joined })));
        else if (clicked.value === "group")
          openThreadGroupDialog({ kind: "add", threads: selectedThreads });
        else void setThreadGroups(ungrouped(selectedThreads));
        return;
      }
      if (clicked.value?.startsWith("snooze:")) {
        const preset =
          clicked.value === "snooze:custom"
            ? await requestCustomSnooze()
            : pickSnoozePreset(
                snoozePresets,
                clicked.value.slice("snooze:".length),
                timestampFormat,
                selectedThreads[0]!.environmentId,
                messages,
              );
        if (preset) {
          await snoozeThreads(selectedThreads, preset);
        }
        return;
      }
      if (clicked.value === "always-show" || clicked.value === "stop-always-show") {
        const nextAlwaysShow = clicked.value === "always-show";
        const targets = selectedThreads.filter(
          (thread) => isPersonalThreadAlwaysShow(visibleWorkstreamState, thread) !== nextAlwaysShow,
        );
        clearSelection();
        await Promise.all(
          targets.map((thread) =>
            togglePersonalThreadAlwaysShow({
              controller: workstreamController.controller,
              thread,
              alwaysShow: nextAlwaysShow,
              isSettled: thread.settledOverride === "settled",
            }),
          ),
        );
        return;
      }
      if (clicked.value === "unpin") {
        const confirmation =
          pinnedSelectedThreads.length > 1
            ? requestThreadsUnpinConfirmation(pinnedSelectedThreads.length)
            : undefined;
        for (const thread of pinnedSelectedThreads) {
          attemptUnpin(scopeThreadRef(thread.environmentId, thread.id), confirmation);
        }
        clearSelection();
        return;
      }
      if (clicked.value === "regenerate-title") {
        clearSelection();
        const toast = titleRegenerationToast(
          await Promise.all(
            regeneratableTitleThreads.map((thread) =>
              regenerateThreadTitle({
                environmentId: thread.environmentId,
                input: { threadId: thread.id },
              }),
            ),
          ),
          messages,
        );
        if (toast) toastManager.add(toast);
        return;
      }
      if (clicked.value === "settle") {
        settleThreads(
          actionTargets.map((thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          ),
        );
        clearSelection();
        return;
      }
      if (clicked.value === "mark-unread") {
        for (const thread of markUnreadThreads) {
          markThreadUnread(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value !== "delete") return;
      if (confirmThreadDelete) {
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            [
              gt`${plural(
                { count },
                {
                  one: part`Delete ${{ count }} thread?`,
                  other: part`Delete ${{ count }} threads?`,
                },
              )}`,
              gt`This permanently clears conversation history for these threads.`,
            ].join("\n"),
            { variant: "destructive" },
          ),
        );
        if (confirmed._tag === "Failure" || !confirmed.value) return;
      }
      if (
        !checkThreadOperations(
          threadKeys.flatMap((threadKey) => {
            const thread = threadByKeyRef.current.get(threadKey);
            return thread ? [thread] : [];
          }),
          undefined,
          messages,
        )
      )
        return;
      const { deletedThreadKeys, firstFailure } = await deleteSelectedThreadEntries({
        entries: threadKeys.map((threadKey) => ({ threadKey })),
        delete: async ({ threadKey }, deletedThreadKeys) => {
          const thread = threadByKeyRef.current.get(threadKey);
          if (!thread) return null;
          return deleteThread(scopeThreadRef(thread.environmentId, thread.id), {
            deletedThreadKeys,
          });
        },
      });
      if (firstFailure !== null) {
        const firstError = squashAtomCommandFailure(firstFailure);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to delete threads`,
            description: thrownErrorMessage(firstError, messages) ?? gt`An error occurred.`,
          }),
        );
      }
      removeFromSelection(
        getThreadKeysToDeselectAfterDelete(selectedThreadKeys, deletedThreadKeys, (threadKey) => {
          const threadRef = parseScopedThreadKey(threadKey);
          return threadRef !== null && readThreadShell(threadRef) !== null;
        }),
      );
    },
  );

  const handleDraftContextMenu = useStableCallback(
    (draftId: DraftId, position: { x: number; y: number }, source: ContextMenuSource) => {
      void (async () => {
        const api = readLocalApi();
        const session = useComposerDraftStore.getState().getDraftSession(draftId);
        if (!api || !session || session.promotedTo) return;
        const projectGroup = projectGroupsRef.current.find((group) =>
          group.memberProjectRefs.some(
            (ref) =>
              ref.environmentId === session.environmentId && ref.projectId === session.projectId,
          ),
        );
        const workspacePath =
          session.worktreePath ??
          projectByKey.get(`${session.environmentId}:${session.projectId}`)?.workspaceRoot;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildDraftActionMenuItems(
              {
                hasPath: Boolean(workspacePath),
                hasBranch: Boolean(session.branch),
                hasProject: projectGroup != null,
              },
              messages,
            ),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "project-settings":
            if (projectGroup)
              openProjectSettings(projectGroup, {
                environmentId: session.environmentId,
                projectId: session.projectId,
              });
            return;
          case "copy-path":
            if (workspacePath) copyPathToClipboard(workspacePath, { path: workspacePath });
            return;
          case "copy-branch":
            if (session.branch) copyBranchToClipboard(session.branch, { branch: session.branch });
            return;
          case "discard": {
            // The menu may outlive draft promotion; discarding then would strand the send.
            const current = useComposerDraftStore.getState().getDraftSession(draftId);
            if (current && !current.promotedTo) discardComposerDraft(draftId);
            return;
          }
        }
      })();
    },
  );

  const handleThreadContextMenu = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      position: { x: number; y: number },
      source: ContextMenuSource,
      fromSearch = false,
      headerActions?: HeaderThreadMenuActions,
    ) => {
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const threadKey = scopedThreadKey(threadRef);
        const selectionState = useThreadSelectionStore.getState();
        if (
          headerActions === undefined &&
          !fromSearch &&
          selectionState.selectedThreadKeys.has(threadKey) &&
          threadByKeyRef.current.has(threadKey)
        ) {
          await handleMultiSelectContextMenu(position, source);
          return;
        }
        const thread = readThreadShell(threadRef);
        if (!thread) return;
        const environmentAccess = await ensureEnvironmentScope(
          threadRef.environmentId,
          AuthOrchestrationOperateScope,
        );
        const workstreamIconImages = workstreamsEnabled
          ? await resolvePersonalWorkstreamMenuIcons(visibleWorkstreamState, nameIconProjects)
          : undefined;
        const assignmentMenu = workstreamsEnabled
          ? personalThreadAssignmentMenu({
              controller: workstreamController.controller,
              state: visibleWorkstreamState,
              thread,
              canOperate: () =>
                readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
              openPicker: () => setAssignmentPicker({ thread }),
              ...(workstreamIconImages ? { iconImages: workstreamIconImages } : {}),
            })
          : undefined;
        const profileMenu = threadProfileMenu([thread], () =>
          readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
        );
        const threadWorkspacePath =
          thread.worktreePath ??
          projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.workspaceRoot ??
          null;
        const configLoaded = serverConfigs.has(thread.environmentId);
        const isRegeneratingTitle = thread.titleRegeneration != null;
        const isSettled = settledThreadKeysRef.current.has(threadKey);
        const isSnoozed = snoozedThreadKeysRef.current.has(threadKey);
        const isPinned = thread.pinnedAt != null;
        const isAlwaysShow = isPersonalThreadAlwaysShow(visibleWorkstreamState, thread);
        const supportsAlwaysShow =
          workstreamsEnabled &&
          environmentSupportsPersonalAlwaysShow(visibleWorkstreamState, thread.environmentId);
        const snoozePresets = resolveSnoozePresets(
          new Date(),
          timestampFormat,
          thread.environmentId,
          messages,
        );
        const threadProjectGroup =
          projectGroupsRef.current.find((project) =>
            project.memberProjectRefs.some(
              (projectRef) =>
                projectRef.environmentId === thread.environmentId &&
                projectRef.projectId === thread.projectId,
            ),
          ) ?? null;
        const canOperate = readEnvironmentScope(
          threadRef.environmentId,
          AuthOrchestrationOperateScope,
        );
        const lastVisitedAt = resolveThreadLastVisitedAt(
          thread.lastVisitedAt,
          useUiStateStore.getState().threadLastVisitedAtById[threadKey],
        );
        const canToggleUnread =
          !hasUnseenCompletion({ ...thread, lastVisitedAt }) &&
          (thread.lastVisitedAt === undefined || canOperate);
        // The menu item the user reads decides the action, also when the pop-out closes meanwhile.
        const wasPoppedOut = isThreadPoppedOut(threadRef);
        const sharedMenuState = {
          canOperate,
          canTriage: threadTriagePermitted(threadRef.environmentId),
          environmentAccessStatus: environmentAccess.status,
          assignmentItems: assignmentMenu?.items,
          profileItems: profileMenu.items,
          branch: thread.branch ?? null,
          // An archived project is not a filter choice.
          projectFilter:
            threadProjectGroup && !threadProjectGroup.archived
              ? {
                  label: threadProjectGroup.displayName,
                  isActive: projectScopeKeys.includes(threadProjectGroup.projectKey),
                }
              : null,
          isPinned,
          isAlwaysShow,
          isSettled,
          isSnoozed,
          canSnoozeNow: canSnooze(thread, { now: new Date().toISOString() }),
          isRegeneratingTitle,
          isRunning: !threadRuntimeCanArchive(thread.runtime),
          hasCompletedRun: canMarkLatestRunUnread(thread.latestRun, thread.source),
          canToggleUnread,
          canShareWithGuest: appAtomRegistry.get(canShareWithGuestAtom(threadRef.environmentId)),
          canMoveWorkspace: canMoveThreadWorkspace(thread),
          canContinueElsewhere:
            threadCanStartHandoff(thread.handoff) && readCanMoveThreads(threadRef.environmentId),
          canTurnIntoProject: canTurnThreadIntoProject(threadRef),
          canRename: !fromSearch,
          // With Labs off, an open window still offers its way back.
          canPopout: threadPopoutsSupported && (threadPopoutWindowsEnabled || wasPoppedOut),
          isPoppedOut: wasPoppedOut,
          ...(threadKey === routeThreadKey
            ? {
                shortcutLabel: (command: KeybindingCommand) =>
                  shortcutLabelForCommand(keybindings, command),
                shortcutAccelerator: (command: KeybindingCommand) =>
                  shortcutAcceleratorForCommand(keybindings, command),
              }
            : {}),
          snoozePresets,
        };
        const capabilities = serverConfigs.get(thread.environmentId)?.environment.capabilities;
        const headerGroups = headerActions ? joinableGroups([thread]) : null;
        // Jones: the chat header keeps the full thread menu (Find, Auto-settle, New thread on
        // branch, Project settings); sidebar rows use the trimmed Organize and Hand off menu.
        const menuItems = headerActions
          ? buildThreadActionMenuItems(
              {
                ...sharedMenuState,
                canFind: headerActions.onFind !== undefined,
                ...(headerGroups ? { grouped: !!thread.group, groups: headerGroups } : {}),
                autoSettleEnabled: thread.autoSettleDisabledAt == null,
                supports: {
                  settlement: capabilities?.threadSettlement === true,
                  autoSettleOptOut: capabilities?.threadAutoSettleOptOut === true,
                  snooze: capabilities?.threadSnooze === true,
                  pinning: capabilities?.threadPinning === true,
                  alwaysShow: supportsAlwaysShow,
                  titleRegeneration: capabilities?.threadTitleRegeneration === true,
                },
              },
              messages,
            )
          : buildSidebarThreadMenuItems(
              {
                ...sharedMenuState,
                ...(readEnvironmentThreadGroupsEnabled(thread.environmentId)
                  ? { grouped: !!thread.group }
                  : {}),
                supports: {
                  settlement: configLoaded,
                  snooze: configLoaded,
                  pinning: configLoaded,
                  alwaysShow: supportsAlwaysShow,
                  titleRegeneration: configLoaded,
                },
                confirmsDelete: confirmThreadDelete,
              },
              messages,
            );
        const clicked = await settlePromise(() =>
          showThreadContextMenu(
            api.contextMenu,
            threadRef,
            withThreadSettlementRestore(menuItems, { threadRef, isSettled, canOperate }),
            position,
            source,
            { minWidth: 176 },
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        if (isThreadPopoutMenuId(clicked.value)) {
          runThreadPopoutMenuAction(threadRef, clicked.value);
          return;
        }
        if (clicked.value === SETTLEMENT_RESTORE_MENU_ID) {
          if (!checkThreadOperations([thread], undefined, messages)) return;
          await undoSettleFromMenu(threadRef, (error) =>
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Failed to undo settle",
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            ),
          );
          return;
        }
        if (
          threadActionRequiresOperate(clicked.value) &&
          !checkThreadOperations([thread], isThreadTriageAction(clicked.value), messages)
        ) {
          return;
        }
        if (clicked.value.startsWith("assign-workstream:")) {
          assignmentMenu?.onAction(clicked.value);
          return;
        }
        if (profileMenu.onAction(clicked.value)) return;
        if (clicked.value?.startsWith("snooze:")) {
          const preset =
            clicked.value === "snooze:custom"
              ? await requestCustomSnooze()
              : pickSnoozePreset(
                  snoozePresets,
                  clicked.value.slice("snooze:".length),
                  timestampFormat,
                  thread.environmentId,
                  messages,
                );
          if (preset) attemptSnooze(threadRef, preset);
          return;
        }
        if (clicked.value.startsWith("group:")) {
          // Read again: a group can be renamed or removed while the menu is open.
          const groupId = clicked.value.slice("group:".length);
          const group = joinableGroups([thread])?.find((candidate) => candidate.id === groupId);
          if (group) void setThreadGroups([{ thread, group }]);
          return;
        }
        switch (clicked.value) {
          case "find":
            headerActions?.onFind?.(threadRef);
            return;
          case "filter-by-project":
            if (threadProjectGroup) {
              setProjectScopeKeys(
                projectScopeKeys.includes(threadProjectGroup.projectKey)
                  ? []
                  : [threadProjectGroup.projectKey],
              );
            }
            return;
          case "project-settings":
            if (threadProjectGroup)
              openProjectSettings(threadProjectGroup, {
                environmentId: threadRef.environmentId,
                projectId: thread.projectId,
              });
            return;
          case "new-thread-on-branch":
            if (isMobile) setOpenMobile(false);
            return newThreadOnBranch(thread, handleNewThread, messages);
          case "auto-settle:enabled":
          case "auto-settle:disabled": {
            const result = await setThreadAutoSettle(
              threadRef,
              clicked.value === "auto-settle:enabled",
            );
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Failed to update auto-settle`,
                  description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
                }),
              );
            }
            return;
          }
          case "group":
            openThreadGroupDialog({ kind: "add", threads: [thread] });
            return;
          case "ungroup":
            void setThreadGroups(ungrouped([thread]));
            return;
          case "popout":
            if (wasPoppedOut) closeThreadPopout(threadRef);
            else popOutThread(threadRef, messages);
            return;
          case "stop-thread": {
            const result = await stopThread({
              environmentId: threadRef.environmentId,
              input: { threadId: threadRef.threadId },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Failed to stop thread",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
            return;
          }
          case "settle":
            attemptSettle(threadRef);
            return;
          case "unsettle":
            attemptUnsettle(threadRef);
            return;
          case "unsnooze":
            attemptUnsnooze(threadRef);
            return;
          case "pin":
            attemptPin(threadRef);
            return;
          case "unpin":
            attemptUnpin(threadRef);
            return;
          case "always-show":
          case "stop-always-show":
            void togglePersonalThreadAlwaysShow({
              controller: workstreamController.controller,
              thread,
              alwaysShow: clicked.value === "always-show",
              isSettled,
            });
            return;
          case "turn-into-project": {
            const result = await turnThreadIntoProject(threadRef);
            if (result._tag === "Success") {
              toastManager.add({
                type: "success",
                title: gt`Project created`,
                description: thread.title,
              });
            } else if (!isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Could not turn thread into a project`,
                  description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
                }),
              );
            }
            return;
          }
          case "rename":
            if (fromSearch) return;
            if (headerActions) headerActions.onStartRename();
            else startThreadRename(threadRef, thread.title);
            return;
          case "share-guest":
            openGuestShareDialog(threadRef);
            return;
          case "move-workspace":
            openThreadWorkspaceDialog(threadRef, "project");
            return;
          case "continue-elsewhere":
            openThreadHandoffDialog(threadRef);
            return;
          case "regenerate-title": {
            if (isRegeneratingTitle) return;
            const toast = titleRegenerationToast(
              [
                await regenerateThreadTitle({
                  environmentId: threadRef.environmentId,
                  input: { threadId: threadRef.threadId },
                }),
              ],
              messages,
            );
            if (toast) toastManager.add(toast);
            return;
          }
          case "mark-unread":
            markThreadUnread(threadRef);
            return;
          case "copy-path":
            if (!threadWorkspacePath) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Path unavailable`,
                  description: gt`This thread does not have a workspace path to copy.`,
                }),
              );
              return;
            }
            copyPathToClipboard(threadWorkspacePath, { path: threadWorkspacePath });
            return;
          case "copy-branch":
            if (thread.branch) {
              copyBranchToClipboard(thread.branch, { branch: thread.branch });
            }
            return;
          case "copy-thread":
            void copyThreadReference(
              threadChipCopyTarget(threadRef, thread.title, configuredHostedAppUrl(), messages),
            );
            return;
          case "copy-thread-id":
            copyThreadIdToClipboard(thread.id, { threadId: thread.id });
            return;
          case "archive": {
            if (confirmThreadArchive) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(gt`Archive thread "${{ title: thread.title }}"?`),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            let didArchive = false;
            const result = await archiveThread(threadRef, {
              onArchived: () => {
                didArchive = true;
              },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: didArchive
                    ? gt`Thread archived, but navigation failed`
                    : gt`Failed to archive thread`,
                  description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
                }),
              );
              return;
            }
            return;
          }
          case "delete": {
            if (confirmThreadDelete) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(
                  [
                    gt`Delete thread "${{ title: thread.title }}"?`,
                    gt`This permanently clears conversation history for this thread.`,
                  ].join("\n"),
                  { variant: "destructive" },
                ),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            const result = await deleteThread(threadRef);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Failed to delete thread`,
                  description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
                }),
              );
              return;
            }
            return;
          }
          default:
            return;
        }
      })();
    },
  );
  const handleSearchResultContextMenu = useStableCallback(
    (threadRef: ScopedThreadRef, position: { x: number; y: number }, source: ContextMenuSource) =>
      handleThreadContextMenu(threadRef, position, source, true),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish the mounted sidebar's complete thread menu to the chat header; retire only this registration.
  useEffect(
    () =>
      registerThreadMenuOwner((threadRef, position, actions) =>
        handleThreadContextMenu(threadRef, position, actions.source ?? "mouse", false, actions),
      ),
    [handleThreadContextMenu],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown for thread navigation shortcuts using the current thread list
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || isCommandPaletteOpen() || isModelPickerOpen()) {
        return;
      }
      // An input method commits its open word after this keydown, so switching now would move the word.
      if (event.isComposing || event.keyCode === 229) return;
      if (isInsideKeybindingCapture(event.target)) return;
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        matchCommand: (candidate) => threadTraversalDirectionFromCommand(candidate) !== null,
        readContext: () => threadShortcutContext(shortcutPanelRef),
      });
      const navigateToRowKey = (targetRowKey: string | null) => {
        if (!targetRowKey) return false;
        const targetDraftId = draftIdByRowKey.get(targetRowKey);
        const targetThread = threadByKey.get(targetRowKey);
        if (targetDraftId === undefined && !targetThread) return false;
        event.preventDefault();
        event.stopPropagation();
        if (targetDraftId !== undefined) navigateToDraft(targetDraftId);
        else if (targetThread)
          navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
        return true;
      };
      const traversalDirection = threadTraversalDirectionFromCommand(command);
      if (traversalDirection === null || blockConfirmationShortcut(event)) return;
      if (tryHandleFocusedQuestionTraversal(event, traversalDirection)) return;
      const listedThreads = () =>
        traversalRowKeys.flatMap((key) => {
          const thread = threadByKey.get(key);
          return thread ? [scopeThreadRef(thread.environmentId, thread.id)] : [];
        });
      if (tryStepHoveredGutterThread(traversalDirection, listedThreads, routeThreadRef)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      // A thread hidden by a status filter steps from its previous position.
      navigateToRowKey(
        hiddenRowNeighbor(traversalDirection) ??
          resolveAdjacentThreadId({
            threadIds: traversalRowKeys,
            currentThreadId: routeRowKey,
            direction: traversalDirection,
          }),
      );
    };
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => window.removeEventListener("keydown", onWindowKeyDown, true);
  }, [
    draftIdByRowKey,
    hiddenRowNeighbor,
    keybindings,
    navigateToDraft,
    navigateToThread,
    routeRowKey,
    routeThreadRef,
    shortcutPanelRef,
    threadByKey,
    traversalRowKeys,
  ]);

  const showJumpHints = useThreadJumpHintsVisible(keybindings, shortcutPanelRef);
  const draftJumpLabelById = showJumpHints
    ? new Map(
        listedDraftIds.flatMap((id) => {
          const label = jumpLabelByKey.get(`draft:${id}`);
          return label ? [[id, label] as const] : [];
        }),
      )
    : null;

  const viewed = newThreadContext.activeThread ?? newThreadContext.activeDraftThread;
  const hasEnvironmentFilter = excludedEnvironmentIds.size > 0;
  const canReuseCurrentProject = shouldCreateNewThreadInCurrentProject(
    hasEnvironmentFilter,
    scopeGroups.length,
    projectGroups.length,
  );
  const handleNewThreadClick = (event?: ReactMouseEvent) => {
    const scopedProjectRef = resolveScopedNewThreadProjectRef({
      shiftKey: event?.shiftKey ?? false,
      // The folder sidebar's header button always opens the picker.
      scopedProjectGroups:
        hasEnvironmentFilter && scopeGroups.length === 1
          ? scopeGroups
          : projectFoldersEnabled
            ? []
            : scopedProjectGroups,
      viewed,
    });
    if (scopedProjectRef) {
      if (isMobile) setOpenMobile(false);
      void handleNewThread(readNewThreadProjectRef(scopedProjectRef));
      return;
    }
    if (event?.shiftKey || canReuseCurrentProject) {
      if (isMobile) setOpenMobile(false);
      // With no current or open project, such as when every project is archived, pick one.
      void startNewThreadFromContext({
        activeDraftThread: newThreadContext.activeDraftThread,
        activeThread: newThreadContext.activeThread ?? undefined,
        defaultProjectRef: newThreadContext.defaultProjectRef,
        handleNewThread: (ref) => handleNewThread(readNewThreadProjectRef(ref)),
      }).then((started) => {
        if (!started) openCommandPalette({ open: "new-thread-in" });
      });
      return;
    }
    if (isMobile) setOpenMobile(false);
    openCommandPalette({ open: "new-thread-in" });
  };

  const newThreadShortcutLabel =
    shortcutLabelForCommand(keybindings, "chat.new") ??
    (canReuseCurrentProject ? shortcutLabelForCommand(keybindings, "chat.newLocal") : undefined);
  const newThreadInProjectShortcutLabel = shortcutLabelForCommand(keybindings, "chat.newLocal");
  const navigateToThreadStable = useStableCallback(navigateToThread);
  const handleFileDropStable = useStableCallback(handleFileDrop);
  const cancelThreadRenameStable = useStableCallback(cancelThreadRename);
  const commitThreadRenameStable = useStableCallback(commitThreadRename);
  const attemptUnsettleStable = useStableCallback(attemptUnsettle);
  const attemptUnsnoozeStable = useStableCallback(attemptUnsnooze);
  const attemptUnpinStable = useStableCallback(attemptUnpin);
  const acknowledgeWokeStable = useStableCallback(acknowledgeWoke);

  return (
    <SidebarAppearanceProvider host={sidebarAppearance}>
      <SidebarFolderDrop>
        <SidebarChromeHeader
          isElectron={isElectron}
          statusCounts={statusCounts}
          currentThreadCount={currentThreadCount}
          statusFilter={statusFilter}
          onCycleStatusFilter={cycleStatusFilter}
          onHideWorkingThreads={hideWorkingThreads}
          onShowRecentThreads={showRecentThreads}
          onOpenJarvisDispatcher={(target) =>
            void navigateToThread(scopeThreadRef(target.environmentId, target.threadId))
          }
        />
        <SidebarDispatcher onOpenThread={navigateToThreadStable}>
          <ProfilePanes
            activeId={activeProfile?.id ?? null}
            searching={!showThreadList}
            header={
              <SidebarGroup
                className="z-[1]"
                onBlur={(event) => {
                  const next = event.relatedTarget;
                  if (
                    next &&
                    (event.currentTarget.contains(next) || next === clearSearchHistoryRef.current)
                  ) {
                    return;
                  }
                  setSearchFocused(false);
                  if (showRecentSearches) clearSearchHighlight();
                }}
              >
                <SidebarThreadHeader
                  hasProjects={projectGroups.length > 0}
                  projectScope={
                    <SidebarProjectScopePicker
                      triggerRef={projectScopeTriggerRef}
                      scopeGroups={scopeGroups}
                      scopedProjectGroups={scopedProjectGroups}
                      hiddenProjects={archivedProjectGroups}
                      projectScopeKeys={projectScopeKeys}
                      showProjectEnvironments={showProjectEnvironments}
                      primaryEnvironmentId={primaryEnvironmentId}
                      environmentMachineById={environmentMachineById}
                      keybindings={keybindings}
                      onSetProjectScopeKeys={setProjectScopeKeys}
                      onToggleProjectScopeKey={toggleProjectScopeKey}
                      onOpenProjectSettings={openProjectSettings}
                    />
                  }
                  onNewWorkstream={() => setWorkstreamCreateOpen(true)}
                  newWorkstreamDisabled={
                    !workstreamController.state.canCreate ||
                    workstreamCreatePending ||
                    workstreamCreateOpen
                  }
                  sidebarAppearanceLauncher={<SidebarAppearanceLauncher />}
                  onNewProject={openAddProjectCommandPalette}
                  onNewThread={handleNewThreadClick}
                  newThreadDisabled={projects.length === 0}
                  newThreadShortcutLabel={newThreadShortcutLabel}
                  newThreadInProjectShortcutLabel={newThreadInProjectShortcutLabel}
                  showNewThreadInProjectHint={!canReuseCurrentProject}
                  searchInputRef={threadSearchInputRef}
                  searchQuery={threadSearchQuery}
                  onSearchQueryChange={changeThreadSearch}
                  onSearchFocus={() => setSearchFocused(true)}
                  onSearchKeyDown={handleThreadSearchKeyDown}
                  isSearching={isSearchingThreads}
                  searchResultKeys={searchResultKeys}
                  searchHighlight={searchHighlight}
                  onClearSearch={clearThreadSearch}
                />
                {scopedProjectGroups.length > 0 && !showEmptyState ? (
                  <div className="mt-1 flex px-2">
                    <SharedTooltipTrigger
                      label={<T>Show all projects</T>}
                      render={
                        <Button
                          variant="outline"
                          size="xs"
                          className="max-w-full"
                          onClick={(event) => {
                            setProjectScopeKeys([]);
                            // Clearing unmounts this button; keyboard clicks (detail 0) keep focus in the header.
                            if (event.detail === 0) projectScopeTriggerRef.current?.focus();
                          }}
                        />
                      }
                    >
                      <span className="sr-only">
                        <T>Show all projects</T>
                      </span>
                      <ListFilterIcon aria-hidden />
                      <span className="truncate" dir="auto">
                        {scopedProjectGroups.map((project) => project.displayName).join(", ")}
                      </span>
                      <XIcon aria-hidden />
                    </SharedTooltipTrigger>
                  </div>
                ) : null}
                <WorkstreamCreateForm
                  controller={workstreamController.controller}
                  nameIconProjects={nameIconProjects}
                  canSetNameIcon={workstreamController.state.canSetNameIcon === true}
                  open={workstreamCreateOpen}
                  onClose={closeWorkstreamCreate}
                  onPendingChange={setWorkstreamCreatePending}
                />
              </SidebarGroup>
            }
          >
            {(id, selected) => {
              const roster = selected ? sidebarRoster : sidebarRoster.rosterFor(id);
              const {
                activeThreads,
                workingThreads,
                snoozedThreads,
                snoozedWorkstreams,
                settledCount,
                hiddenSettledCount,
                projectFolders,
                hiddenWorkstreamIds,
                workstreamRosterThreads,
                workstreamSummaryThreads,
                renderedSettledThreads,
              } = roster;
              const paneGrouping = selected
                ? workstreamGrouping
                : groupPersonalThreads(visibleWorkstreamState, activeThreads);
              const paneOutlines = selected
                ? outlines
                : outlinesFor(
                    [
                      ["pinned", roster.pinnedThreads],
                      ["active", projectFolders === null && !recentView ? activeThreads : []],
                      ["working", workingShelfExpanded ? roster.visibleWorkingThreads : []],
                      ["snoozed", snoozedShelfExpanded ? roster.visibleSnoozedThreads : []],
                      ["settled", settledShelfExpanded ? renderedSettledThreads : []],
                    ],
                    roster.settledThreads,
                  );
              const paneGroups = selected
                ? groupOutlines
                : new Map([...paneOutlines.values()].map((outline) => [outline.id, outline]));
              const paneItems = selected
                ? sidebarListItems
                : listItemsFor(roster, paneOutlines, paneGrouping.ungrouped);
              const paneDrafts = selected ? listedDraftIds : draftsFor(id);
              const paneProfile = profiles.find((profile) => profile.id === id) ?? null;
              const paneEmpty = selected
                ? showEmptyState
                : paneDrafts.length === 0 &&
                  !projectFolders?.length &&
                  roster.pinnedThreads.length +
                    activeThreads.length +
                    workingThreads.length +
                    snoozedThreads.length +
                    snoozedWorkstreams.length ===
                    0 &&
                  (settledCount === 0 || scopedProjectGroups.length > 0);
              return (
                <SidebarContent
                  ref={selected ? attachSidebarContent : undefined}
                  data-thread-title-sidebar={selected ? "" : undefined}
                  className={cn(
                    "min-h-full",
                    // dnd-kit scrolls by the labels that open above the lifted row; a short list must have that room.
                    dragState !== null &&
                      !isContextDrag &&
                      !paneGroups.has(dragState.activeKey) &&
                      (dragState.activeSection === "pinned"
                        ? "min-h-[calc(100%+1.5rem)]"
                        : "min-h-[calc(100%+3rem)]"),
                  )}
                >
                  <SidebarGroup
                    {...sidebarAppearance.scopeProps}
                    className="flex-1"
                    role="presentation"
                  >
                    {showRecentSearches ? (
                      <>
                        <SidebarRecentSearches
                          queries={recentSearches}
                          highlight={searchHighlight}
                          onHighlight={highlightHoveredSearchResult}
                          onSelect={(query) => {
                            changeThreadSearch(query);
                            threadSearchInputRef.current?.focus();
                          }}
                        />
                        <div className="mt-2 pl-0.5">
                          <Button
                            ref={clearSearchHistoryRef}
                            size="xs-multiline"
                            variant="ghost-muted"
                            onPointerDown={(event) => event.preventDefault()}
                            onBlur={() => {
                              setSearchFocused(false);
                              clearSearchHighlight();
                            }}
                            onClick={() => {
                              changeThreadSearch("");
                              useSearchQueryHistoryStore.getState().clear();
                              threadSearchInputRef.current?.focus();
                            }}
                          >
                            <span className="text-xs font-normal opacity-75">{gt`Clear search history`}</span>
                          </Button>
                        </div>
                      </>
                    ) : null}
                    {isSearchingThreads ? (
                      threadSearchResults.length > 0 ? (
                        <TooltipProvider
                          key="sidebar-thread-search-tooltips-150"
                          delay={150}
                          closeDelay={0}
                          timeout={400}
                        >
                          <DndContext
                            sensors={dndSensors}
                            autoScroll={false}
                            onDragStart={(event) => {
                              contextDragKeyRef.current = String(event.active.id);
                              contextDragKeysRef.current = [contextDragKeyRef.current];
                            }}
                          >
                            <SidebarThreadSearchResults
                              listRef={searchResultsListRef}
                              results={threadSearchResults}
                              resultKeys={searchResultKeys}
                              highlight={searchHighlight}
                              lostHighlightKey={lostSearchHighlightKey}
                              routeThreadKey={routeRowThreadKey}
                              settledThreadKeys={settledThreadKeys}
                              projectByKey={projectByKey}
                              projectIconFallbacksByKey={projectIconFallbacksByKey}
                              projectDisplayNameByKey={projectDisplayNameByKey}
                              environmentLabelById={environmentLabelById}
                              environmentMachineById={environmentMachineById}
                              providerEntriesByEnvironment={providerEntriesByEnvironment}
                              matchByKey={threadSearchMatchByKey}
                              searchQuery={threadSearchQuery}
                              searchMatchQuery={threadSearch.query}
                              onInteract={threadSearch.holdOrder}
                              onHighlight={highlightHoveredSearchResult}
                              onSelect={selectThreadSearchResult}
                              onContextMenu={handleSearchResultContextMenu}
                              onFileDropThreads={handleFileDrop}
                            />
                          </DndContext>
                        </TooltipProvider>
                      ) : (
                        <p
                          role="status"
                          className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground"
                        >
                          {threadSearch.isPending
                            ? "Searching thread messages…"
                            : "No threads found"}
                        </p>
                      )
                    ) : null}
                    {/* A scope can hide every active thread; say so even when its project still has settled ones. */}
                    {paneEmpty ? (
                      <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground/60">
                        {projects.length === 0 ? (
                          <>
                            <span>
                              <T>No projects yet</T>
                            </span>
                            <button
                              type="button"
                              onClick={openAddProjectCommandPalette}
                              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                            >
                              <PlusIcon className="-mx-0.5 size-3" />
                              <T>Add project</T>
                            </button>
                          </>
                        ) : scopedProjectGroups.length > 0 ? (
                          <>
                            <span>
                              {scopedProjectGroups.length > 1
                                ? settledCount > 0
                                  ? gt`No active threads in these projects`
                                  : gt`No threads in these projects yet`
                                : settledCount > 0
                                  ? gt`No active threads in ${{ project: scopedProjectGroups[0]!.displayName }}`
                                  : gt`No threads in ${{ project: scopedProjectGroups[0]!.displayName }} yet`}
                            </span>
                            <button
                              type="button"
                              onClick={() => setProjectScopeKeys([])}
                              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                            >
                              <T>Show all projects</T>
                            </button>
                          </>
                        ) : jonesExcludedEnvironmentIds.size > 0 || hasEnvironmentFilter ? (
                          <SidebarEnvironmentEmptyState
                            onShowAllEnvironments={() => {
                              if (hasEnvironmentFilter) {
                                clearSelection();
                                useUiStateStore.setState({ sidebarExcludedEnvironmentIds: [] });
                                scrollSidebarToTop(sidebarContentRef.current);
                              }
                            }}
                          />
                        ) : paneProfile !== null ? (
                          <SidebarProfileEmptyState name={paneProfile.name} />
                        ) : (
                          <T>No threads yet</T>
                        )}
                      </div>
                    ) : null}
                    {showThreadList ? (
                      <TooltipProvider
                        key="sidebar-thread-tooltips-150"
                        delay={150}
                        closeDelay={0}
                        timeout={400}
                      >
                        <DndContext
                          sensors={dndSensors}
                          autoScroll={rowsAtRest ? false : SIDEBAR_AUTO_SCROLL}
                          collisionDetection={dndCollisionDetection}
                          modifiers={dndModifiers}
                          onDragStart={handleThreadDragStart}
                          onDragOver={handleThreadDragOver}
                          onDragEnd={handleThreadDragEnd}
                        >
                          <SidebarSortableContext
                            items={selected ? sortableListItems : paneItems}
                            dragging={dragState !== null}
                            enabled={!rowsAtRest}
                            settledOrder={draggedSettledOrder}
                            settledExpanded={settledShelfExpanded}
                            settledVisibleCount={settledVisibleCount}
                            routeThreadKey={routeRowThreadKey}
                            snoozedThreadCount={snoozedThreads.length}
                          >
                            <ul
                              ref={selected ? attachTreeRef : undefined}
                              onKeyDown={(event) => {
                                // Selecting all rows must not also select the transcript.
                                if (
                                  isScopedSelectAllEvent(event) &&
                                  !isEditableFocused(event.target)
                                ) {
                                  event.preventDefault();
                                }
                              }}
                              // Presentation flattens VoiceOver's list interaction boundary while preserving descendant
                              // controls.
                              role="presentation"
                              className={cn(
                                "relative flex flex-col gap-px",
                                paneItems.length > 0 && "flex-1",
                                actionSweep !== null && "**:pointer-events-none",
                                // Projected rows (two boundary labels, two hints) extend the scroll range; a range that
                                // shrinks as the target changes clamps scrollTop and flips the target under a still pointer.
                                // A group drag projects none.
                                dragState !== null &&
                                  !isContextDrag &&
                                  !paneGroups.has(dragState.activeKey) &&
                                  "after:pointer-events-none after:absolute after:inset-x-0 after:-bottom-(--sidebar-drag-reach) after:h-px after:content-['']",
                              )}
                              style={
                                dragState === null
                                  ? undefined
                                  : ({
                                      "--sidebar-drag-reach": `${dragState.reach}px`,
                                    } as CSSProperties)
                              }
                            >
                              {(() => {
                                const draggedOutline =
                                  dragState === null || isContextDrag
                                    ? undefined
                                    : paneGroups.get(dragState.activeKey);
                                const renderThreadRow = (
                                  thread: EnvironmentThreadShell,
                                  section: SidebarSection,
                                  // The tree row of the project folder this row sits in.
                                  folderRow?: string,
                                  ownedByWorkstream = false,
                                ) => {
                                  const threadKey = scopedThreadKey(
                                    scopeThreadRef(thread.environmentId, thread.id),
                                  );
                                  const isCard =
                                    section === "active" ||
                                    section === "pinned" ||
                                    section === "working";
                                  const outline = paneOutlines.get(threadKey);
                                  const rowVariant = outline
                                    ? "outline"
                                    : folderRow
                                      ? folderRowsMultiline
                                        ? "folder-multiline"
                                        : "folder"
                                      : isCard
                                        ? "card"
                                        : "slim";
                                  const ThreadRow = ownedByWorkstream
                                    ? MemoNonSortableThreadRow
                                    : MemoSortableThreadRow;
                                  return (
                                    <ThreadRow
                                      key={threadKey}
                                      sortableId={threadKey}
                                      contextDrag={rowsAtRest}
                                      sortableDisabled={
                                        renamingThreadKey === threadKey ||
                                        !draggableThreadKeys.has(threadKey) ||
                                        optimisticDrop !== null
                                      }
                                      thread={thread}
                                      variant={rowVariant}
                                      lastInGroup={
                                        outline?.collapsed === true ||
                                        outline?.members.at(-1) === thread
                                      }
                                      followsGroupDrag={
                                        outline !== undefined && outline === draggedOutline
                                      }
                                      dragInGroup={
                                        dragState?.activeKey === threadKey && !rowsAtRest
                                          ? dragState.targetSection !== "settled" &&
                                            dragState.targetGroup !== null
                                          : null
                                      }
                                      activeGroup={outline?.active}
                                      groupTint={
                                        groupTintEnabled
                                          ? groupIconColor(outline?.group.icon)
                                          : undefined
                                      }
                                      layout={rowLayout}
                                      section={section}
                                      navigationParent={
                                        outline?.id ??
                                        folderRow ??
                                        (section === "working" ||
                                        section === "snoozed" ||
                                        section === "settled"
                                          ? `shelf:${section}`
                                          : undefined)
                                      }
                                      variantAction={
                                        section === "snoozed"
                                          ? "unsnooze"
                                          : section === "settled"
                                            ? "unsettle"
                                            : "settle"
                                      }
                                      settlementSupported={
                                        serverConfigs.get(thread.environmentId)?.environment
                                          .capabilities.threadSettlement === true
                                      }
                                      snoozeSupported={
                                        serverConfigs.get(thread.environmentId)?.environment
                                          .capabilities.threadSnooze === true
                                      }
                                      pinningSupported={
                                        serverConfigs.get(thread.environmentId)?.environment
                                          .capabilities.threadPinning === true
                                      }
                                      multiplePullRequestsSupported={serverConfigs.has(
                                        thread.environmentId,
                                      )}
                                      isPinned={thread.pinnedAt != null}
                                      dropVerb={
                                        dragState?.activeKey === threadKey
                                          ? resolveSidebarDropVerb(
                                              dragState.activeSection,
                                              dragTargetSection,
                                            )
                                          : null
                                      }
                                      dragOverPinned={
                                        dragState?.activeKey === threadKey &&
                                        dragTargetSection === "pinned"
                                      }
                                      sweepAction={
                                        actionSweep?.keys.has(threadKey) ? actionSweep.action : null
                                      }
                                      snoozedUntil={
                                        section === "snoozed" && !outline?.sharedWakeAt
                                          ? (thread.snoozedUntil ?? null)
                                          : null
                                      }
                                      wokeAt={threadWokeAt(thread, { now: snoozeNow })}
                                      isActive={routeRowThreadKey === threadKey}
                                      isRoutedUnseen={
                                        workstreamsEnabled &&
                                        isPersonalThreadRoutedUnseen(
                                          workstreamController.state,
                                          thread,
                                        )
                                      }
                                      revealRef={
                                        selected && routeRowThreadKey === threadKey
                                          ? revealActiveRow
                                          : undefined
                                      }
                                      isRouteThread={routeThreadKey === threadKey}
                                      readOpensPullRequestsInRightPanel={
                                        readOpensPullRequestsInRightPanel
                                      }
                                      jumpLabel={
                                        selected && showJumpHints
                                          ? (jumpLabelByKey.get(threadKey) ?? null)
                                          : null
                                      }
                                      environmentLabel={
                                        environmentLabelById.get(thread.environmentId) ?? null
                                      }
                                      environmentMachine={
                                        environmentMachineById.get(thread.environmentId) ?? "server"
                                      }
                                      recentWorkstreamName={
                                        recentView && section === "active"
                                          ? recentWorkstreamName(workstreamController.state, thread)
                                          : null
                                      }
                                      project={
                                        projectByKey.get(
                                          `${thread.environmentId}:${thread.projectId}`,
                                        ) ?? null
                                      }
                                      projectIconFallbacks={projectIconFallbacksByKey.get(
                                        `${thread.environmentId}:${thread.projectId}`,
                                      )}
                                      projectDisplayName={
                                        projectDisplayNameByKey.get(
                                          `${thread.environmentId}:${thread.projectId}`,
                                        ) ?? null
                                      }
                                      providerEntryByInstanceId={
                                        providerEntriesByEnvironment.get(thread.environmentId) ??
                                        EMPTY_PROVIDER_ENTRIES
                                      }
                                      timestampFormat={timestampFormat}
                                      onThreadClick={handleThreadClickStable}
                                      onThreadActivate={navigateToThreadStable}
                                      onStartRename={startThreadRename}
                                      onRenameTitleChange={setRenamingTitle}
                                      onCommitRename={commitThreadRenameStable}
                                      onCancelRename={cancelThreadRenameStable}
                                      isRenaming={selected && renamingThreadKey === threadKey}
                                      renamingTitle={
                                        renamingThreadKey === threadKey ? renamingTitle : ""
                                      }
                                      onContextMenu={handleThreadContextMenu}
                                      onSettle={attemptSettleStable}
                                      onActionSweepStart={startActionSweep}
                                      onUnsettle={attemptUnsettleStable}
                                      onSnooze={attemptSnooze}
                                      onUnsnooze={attemptUnsnoozeStable}
                                      onPin={attemptPinStable}
                                      onUnpin={attemptUnpinStable}
                                      onAcknowledgeWoke={acknowledgeWokeStable}
                                      onFileDropThreads={handleFileDropStable}
                                    />
                                  );
                                };
                                const from =
                                  isContextDrag || draggedOutline
                                    ? null
                                    : (dragState?.activeSection ?? null);
                                const drafts =
                                  paneDrafts.length > 0 ? (
                                    <SidebarDraftBlock
                                      key="draft-sessions"
                                      draftIds={paneDrafts}
                                      routeDraftComposer={routeDraftComposer}
                                      terminalLabels={draftTerminalLabels}
                                      jumpLabelByDraftId={draftJumpLabelById}
                                      projectByKey={projectByKey}
                                      projectIconFallbacksByKey={projectIconFallbacksByKey}
                                      projectDisplayNameByKey={projectDisplayNameByKey}
                                      routeDraftId={routeDraftIdForRows}
                                      layout={rowLayout}
                                      onNavigateToDraft={navigateToDraft}
                                      onDraftContextMenu={handleDraftContextMenu}
                                      onFileDropDraft={handleFileDrop}
                                    />
                                  ) : null;
                                const dispatcherCard = (
                                  <DispatcherSidebarCard
                                    interactive={selected}
                                    activeThread={routeThreadRef}
                                    onOpenThread={navigateToThread}
                                    threadTitleByKey={dispatcherThreadTitleByKey}
                                  />
                                );
                                const items: ReactNode[] = [
                                  workstreamLayout ? (
                                    <li key="native-workstream-groups" className="list-none">
                                      <WorkstreamNativeSidebar
                                        interactive={selected}
                                        controller={workstreamController.controller}
                                        retainedPeek={workstreamActiveThreads.retainedPeek}
                                        clearRetainedPeek={
                                          workstreamActiveThreads.clearRetainedPeek
                                        }
                                        onShowRecent={showRecentThreads}
                                        nameIconProjects={nameIconProjects}
                                        newThreadAction={newWorkstreamThreadAction}
                                        drafts={drafts}
                                        afterHeader={dispatcherCard}
                                        externalDropRef={workstreamExternalDropRef}
                                        readDragSelection={readDragSelection}
                                        unpinSelectionThread={unpinWorkstreamSelectionThread}
                                        canOperate={(thread) =>
                                          readEnvironmentScope(
                                            thread.environmentId,
                                            AuthOrchestrationOperateScope,
                                          )
                                        }
                                        threads={activeThreads}
                                        snoozedWorkstreams={snoozedWorkstreams}
                                        hiddenWorkstreamIds={hiddenWorkstreamIds}
                                        profileWorkstreams={
                                          id === null
                                            ? selected
                                              ? listedProfileWorkstreams
                                              : profileWorkstreamsFor(paneGrouping.groups)
                                            : undefined
                                        }
                                        summaryThreads={workstreamSummaryThreads}
                                        rosterThreads={workstreamRosterThreads}
                                        onOpenHistoryThread={(thread) =>
                                          void navigateToThread(
                                            scopeThreadRef(thread.environmentId, thread.id),
                                          )
                                        }
                                        renderThread={(thread) =>
                                          renderThreadRow(thread, "active", undefined, true)
                                        }
                                        canReorder={(thread) =>
                                          !workingShelfEnabled &&
                                          activeReorderableThreadKeys.has(
                                            scopedThreadKey(
                                              scopeThreadRef(thread.environmentId, thread.id),
                                            ),
                                          )
                                        }
                                        reorder={reorderWorkstreamThread}
                                        canReorderPinned={canReorderWorkstreamPin}
                                        reorderPinned={reorderWorkstreamPin}
                                        placeThread={placeWorkstreamThread}
                                      />
                                    </li>
                                  ) : (
                                    drafts
                                  ),
                                ];
                                for (const item of paneItems) {
                                  if (item.kind === "group") {
                                    const outline = paneGroups.get(item.key);
                                    if (!outline) continue;
                                    const pinTargets = groupPinTargets(outline);
                                    items.push(
                                      <SidebarThreadGroup
                                        key={outline.id}
                                        outline={outline}
                                        tint={
                                          groupTintEnabled
                                            ? groupIconColor(outline.group.icon)
                                            : undefined
                                        }
                                        canEdit={canOperateThreads(outline.members)}
                                        canSettle={canOperateThreads(outline.members, true)}
                                        canPin={
                                          pinTargets.length > 0 &&
                                          pinTargets.every((member) =>
                                            serverConfigs.has(member.environmentId),
                                          ) &&
                                          canOperateThreads(pinTargets)
                                        }
                                        onPin={pinThreadGroup}
                                        contextDrag={rowsAtRest}
                                        draggable={
                                          (item.section === "pinned" ||
                                            item.section === "active") &&
                                          optimisticDrop === null
                                        }
                                        timestampFormat={timestampFormat}
                                        onSnooze={(choice) =>
                                          void snoozeThreads(outline.members, choice)
                                        }
                                        onWake={() => {
                                          if (
                                            !checkThreadOperations(outline.members, true, messages)
                                          )
                                            return;
                                          for (const member of outline.members)
                                            attemptUnsnooze(
                                              scopeThreadRef(member.environmentId, member.id),
                                            );
                                        }}
                                        onToggle={() =>
                                          toggleGroup(outline.section, outline.group.id)
                                        }
                                        onSettle={() => {
                                          if (
                                            !checkThreadOperations(outline.members, true, messages)
                                          )
                                            return;
                                          if (outline.section === "settled") {
                                            for (const member of outline.members)
                                              attemptUnsettle(
                                                scopeThreadRef(member.environmentId, member.id),
                                              );
                                          } else {
                                            settleThreads(outline.members.map(threadShellKey));
                                          }
                                        }}
                                        newThreadDestinations={() =>
                                          threadGroupDestinations({
                                            members: threads.filter(
                                              (t) =>
                                                t.group?.id === outline.group.id &&
                                                t.archivedAt === null,
                                            ),
                                            projectLabel: (projectRef) => {
                                              const key =
                                                `${projectRef.environmentId}:${projectRef.projectId}` as const;
                                              const project = projectByKey.get(key);
                                              return project &&
                                                project.archivedAt == null &&
                                                connectedEnvironmentIds.includes(
                                                  projectRef.environmentId,
                                                ) &&
                                                readEnvironmentThreadGroupsEnabled(
                                                  projectRef.environmentId,
                                                ) &&
                                                readEnvironmentScope(
                                                  projectRef.environmentId,
                                                  AuthOrchestrationOperateScope,
                                                )
                                                ? (projectDisplayNameByKey.get(key) ??
                                                    project.title)
                                                : null;
                                            },
                                            environmentLabel: (environmentId) =>
                                              environmentLabelById.get(environmentId) ?? null,
                                          })
                                        }
                                        onNewThread={(projectRef) => {
                                          if (isMobile) setOpenMobile(false);
                                          void handleNewThread(projectRef, {
                                            group: outline.group,
                                          });
                                        }}
                                        onEdit={(kind) => {
                                          const members = threads.filter(
                                            (t) =>
                                              t.group?.id === outline.group.id &&
                                              t.archivedAt === null,
                                          );
                                          if (checkThreadOperations(members, undefined, messages))
                                            openThreadGroupDialog({
                                              kind,
                                              group: outline.group,
                                              threads: members,
                                            });
                                        }}
                                      />,
                                    );
                                    continue;
                                  }
                                  if (item.kind === "thread") {
                                    // The mounted Workstream section owns every active row, including Unassigned.
                                    if (workstreamLayout && item.section === "active") continue;
                                    // Folders draw active rows in their own place below.
                                    if (projectFolders !== null && item.section === "active")
                                      continue;
                                    if (!item.hidden)
                                      items.push(
                                        renderThreadRow(
                                          roster.threadByKey.get(item.key)!,
                                          item.section,
                                        ),
                                      );
                                    continue;
                                  }
                                  if (item.marker === "active-placeholder") {
                                    if (workstreamLayout) continue;
                                    items.push(
                                      <li key="dispatcher" className="list-none">
                                        {dispatcherCard}
                                      </li>,
                                    );
                                  }
                                  if (
                                    projectFolders !== null &&
                                    item.marker === "active-placeholder"
                                  ) {
                                    for (const folder of projectFolders) {
                                      items.push(
                                        <SidebarProjectFolderHeader
                                          key={`project-folder:${folder.group.projectKey}`}
                                          group={folder.group}
                                          collapsed={folder.collapsed}
                                          hiddenThreads={folder.hiddenThreads}
                                          onDragProject={
                                            manualProjectOrder ? setDraggedProjectKey : undefined
                                          }
                                          draggedProject={draggedProject}
                                          onDropProject={dropProject}
                                          onToggle={toggleProjectFolder}
                                          onNewThread={startThreadInProjectFolder}
                                          onContextMenu={handleProjectFolderContextMenu}
                                        />,
                                      );
                                      for (const thread of folder.threads) {
                                        if (
                                          paneGrouping.workstreamIdByThreadKey.has(
                                            personalThreadKey(thread),
                                          )
                                        )
                                          continue;
                                        items.push(
                                          renderThreadRow(
                                            thread,
                                            "active",
                                            sidebarFolderRowId(folder.group.projectKey),
                                          ),
                                        );
                                      }
                                    }
                                    continue;
                                  }
                                  switch (item.marker) {
                                    case "pinned-header":
                                      items.push(
                                        <SidebarDragBoundary
                                          key="pinned-header"
                                          marker="pinned-header"
                                          label="Pinned"
                                          visible={from !== null}
                                          isDropTarget={dragTargetSection === "pinned"}
                                        />,
                                      );
                                      break;
                                    case "pinned-divider":
                                      items.push(
                                        <SidebarDragBoundary
                                          key="pinned-divider"
                                          marker="pinned-divider"
                                          label="Active"
                                          visible={from !== null}
                                          isDropTarget={dragTargetSection === "active"}
                                        />,
                                      );
                                      break;
                                    case "active-placeholder":
                                      if (workstreamLayout) break;
                                      items.push(
                                        <SidebarSectionPlaceholder
                                          key="active-placeholder"
                                          marker="active-placeholder"
                                          label="Active"
                                          showHint={
                                            from !== null &&
                                            (activeThreads.length === 0 ||
                                              (from === "active" &&
                                                activeThreads.length === 1 &&
                                                dragTargetSection !== null &&
                                                dragTargetSection !== "active"))
                                          }
                                          isDropTarget={dragTargetSection === "active"}
                                        />,
                                      );
                                      break;
                                    case "working-header":
                                      items.push(
                                        <SidebarSectionHeader
                                          key="working-shelf-header"
                                          marker="working-header"
                                          className="mt-auto"
                                          label="Working"
                                          count={workingThreads.length}
                                          toggle={{
                                            expanded: workingShelfExpanded,
                                            onToggle: toggleWorkingShelf,
                                          }}
                                        />,
                                      );
                                      break;
                                    case "snoozed-header":
                                      items.push(
                                        <SidebarSectionHeader
                                          key="snoozed-shelf-header"
                                          marker="snoozed-header"
                                          className={cn(workingThreads.length === 0 && "mt-auto")}
                                          label="Snoozed"
                                          count={snoozedThreads.length + snoozedWorkstreams.length}
                                          toggle={{
                                            expanded: snoozedShelfExpanded,
                                            onToggle: toggleSnoozedShelf,
                                          }}
                                        />,
                                      );
                                      if (snoozedShelfExpanded) {
                                        items.push(
                                          ...snoozedWorkstreams.map((item) => (
                                            <SnoozedWorkstreamRow
                                              key={`snoozed-workstream:${item.id}`}
                                              item={item}
                                              controller={workstreamController.controller}
                                              canWake={
                                                workstreamController.state.canSnooze === true
                                              }
                                              now={snoozeNow}
                                            />
                                          )),
                                        );
                                      }
                                      break;
                                    case "settled-header":
                                      items.push(
                                        <SidebarSectionHeader
                                          key="settled-shelf-header"
                                          marker="settled-header"
                                          className={cn(
                                            workingThreads.length +
                                              snoozedThreads.length +
                                              snoozedWorkstreams.length ===
                                              0 && "mt-auto",
                                          )}
                                          label="Settled"
                                          count={settledCount}
                                          dragging={from !== null}
                                          isDropTarget={dragTargetSection === "settled"}
                                          toggle={{
                                            expanded: settledShelfExpanded,
                                            onToggle: toggleSettledShelf,
                                          }}
                                        />,
                                      );
                                      break;
                                    case "settled-placeholder":
                                      items.push(
                                        <SidebarSectionPlaceholder
                                          key="settled-placeholder"
                                          marker="settled-placeholder"
                                          label="Settled"
                                          showHint={
                                            from !== null &&
                                            (renderedSettledThreads.length === 0 ||
                                              (from === "settled" &&
                                                renderedSettledThreads.length === 1 &&
                                                dragTargetSection !== null &&
                                                dragTargetSection !== "settled"))
                                          }
                                          isDropTarget={dragTargetSection === "settled"}
                                        />,
                                      );
                                      break;
                                  }
                                }
                                return items;
                              })()}
                              {settledShelfExpanded && hiddenSettledCount > 0 ? (
                                <li className="list-none">
                                  <button
                                    type="button"
                                    data-sidebar-row="settled:more"
                                    data-sidebar-parent="shelf:settled"
                                    aria-disabled={olderSettledShelf.loading}
                                    onClick={() => {
                                      if (olderSettledShelf.loading) return;
                                      olderSettledShelf.retry();
                                      // A failed page was already counted when it was first asked for.
                                      if (!olderSettledFailed) showMoreSettled();
                                    }}
                                    className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground aria-disabled:cursor-default"
                                  >
                                    {/* Plus means "add", so revealing more uses a chevron. */}
                                    <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
                                    {olderSettledShelf.loading
                                      ? "Loading"
                                      : olderSettledFailed
                                        ? "Could not load older threads. Retry"
                                        : gt`${plural(
                                            {
                                              count: Math.min(
                                                hiddenSettledCount,
                                                THREAD_LIST_SETTLED_PAGE_COUNT,
                                              ),
                                            },
                                            {
                                              one: part`Show ${{ count: Math.min(hiddenSettledCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more`,
                                              other: part`Show ${{ count: Math.min(hiddenSettledCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more`,
                                            },
                                          )}`}
                                  </button>
                                </li>
                              ) : null}
                            </ul>
                          </SidebarSortableContext>
                        </DndContext>
                      </TooltipProvider>
                    ) : null}
                  </SidebarGroup>
                </SidebarContent>
              );
            }}
          </ProfilePanes>
        </SidebarDispatcher>
        {assignmentPicker !== null ? (
          <WorkstreamPicker
            controller={workstreamController.controller}
            nameIconProjects={nameIconProjects}
            {...assignmentPicker}
            canOperate={() =>
              canOperateThreads([
                assignmentPicker.thread,
                ...(assignmentPicker.additionalThreads ?? []),
              ])
            }
            onClose={() => setAssignmentPicker(null)}
          />
        ) : null}
        <SidebarChromeFooter isElectron={isElectron} profileMarksKey={profileMarksKey} />
      </SidebarFolderDrop>
    </SidebarAppearanceProvider>
  );
}

function scheduleSnoozeWake(wakeAt: string | null, onWake: () => void): (() => void) | undefined {
  const wakeAtMs = wakeAt === null ? Number.NaN : Date.parse(wakeAt);
  if (Number.isNaN(wakeAtMs)) return undefined;
  // Delays beyond signed 32-bit range fire immediately and loop for far-future snoozes.
  const delayMs = Math.min(Math.max(0, wakeAtMs - Date.now()) + 50, 2_147_483_647);
  const id = window.setTimeout(onWake, delayMs);
  return () => window.clearTimeout(id);
}
