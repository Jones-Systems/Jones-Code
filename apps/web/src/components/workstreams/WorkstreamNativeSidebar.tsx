import { T } from "gt-react";
import {
  Fragment,
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  groupPersonalThreads,
  personalThreadKey,
  openPersonalWorkstreams,
  visiblePersonalWorkstreamId,
  type PersonalWorkstreamsController,
  type PersonalThreadRef,
  type PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { SIDEBAR_DRAG_DISTANCE, SidebarPointerSensor } from "../Sidebar.pointer";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag as moveThreadContextDragGhost,
} from "../chat/threadContextDrag";
import { WorkstreamSidebarSection } from "./WorkstreamSidebarSection";
import type { WorkstreamNameIconProject } from "../../jones/workstreams/WorkstreamNameIconPicker";
import type { WorkstreamThreadAction } from "../../jones/workstreams/useStartWorkstreamThread";
import {
  showPersonalFailure,
  showPersonalPositionWaiting,
} from "../../jones/workstreams/personalNotifications";
import {
  assignPersonalThread,
  assignPersonalThreads,
} from "../../jones/workstreams/personalThreadAssignmentMenu";
import {
  orderPersonalWorkstreamThreads,
  personalSidebarRosterTotals,
  summarizePersonalThreads,
} from "../../jones/workstreams/personalPresentation";
import {
  liftPersonalThreadCard,
  personalThreadContextRefs,
  personalThreadDragKeys,
  resolvePersonalThreadDragSlot,
  type PersonalThreadDragRect,
} from "../../jones/workstreams/personalThreadDrag";
import {
  personalPlacementPending,
  runPersonalPlacement,
} from "../../jones/workstreams/personalPlacementOperation";
import type { RetainedPersonalThreadPeek } from "../../jones/workstreams/personalThreadWindow";
import type { AllWorkstreamProfiles } from "../../jones/sidebarProfiles/useAllWorkstreamProfiles";
import { createSidebarDragAutoScroll } from "../../jones/workstreams/sidebarDragAutoScroll";

type DropPoint = { x: number; y: number };

export interface NativeThreadExternalDrop {
  readonly locateExternal: (
    point: { x: number; y: number },
    thread: EnvironmentThreadShell,
    options?: { fromMember: boolean },
  ) => boolean;
  readonly dropExternal: (
    point: { x: number; y: number },
    thread: EnvironmentThreadShell,
    options?: { fromMember?: boolean; unpin?: () => Promise<boolean> },
  ) => Promise<boolean> | null;
  readonly moveSelection?: (point: DropPoint, keys: readonly string[], commit: boolean) => void;
  readonly clear: () => void;
}

// Keep the live card renderer below the memoized Workstream controls. A
// pending drag or a changed row must still reach the corresponding member list.
type MemberRenderer = (
  id: string | null,
  members: readonly EnvironmentThreadShell[],
  collapsed: boolean,
) => ReactNode;
const MemberContext = createContext<MemberRenderer | null>(null);
function NativeMembers({
  id,
  members,
  collapsed,
}: {
  id: string | null;
  members: readonly EnvironmentThreadShell[];
  collapsed: boolean;
}) {
  const render = useContext(MemberContext);
  return render?.(id, members, collapsed);
}
const renderNativeMembers: MemberRenderer = (id, members, collapsed) => (
  <NativeMembers id={id} members={members} collapsed={collapsed} />
);

export function WorkstreamNativeSidebar({
  interactive = true,
  controller,
  nameIconProjects,
  newThreadAction,
  drafts,
  afterHeader,
  threads,
  summaryThreads = threads,
  rosterThreads = summaryThreads,
  snoozedWorkstreams = [],
  hiddenWorkstreamIds = [],
  profileWorkstreams,
  renderThread,
  onOpenHistoryThread,
  externalDropRef,
  canOperate,
  canReorder,
  reorder,
  canReorderPinned,
  reorderPinned,
  placeThread,
  readDragSelection,
  unpinSelectionThread,
  retainedPeek,
  clearRetainedPeek,
  onShowRecent,
}: {
  controller: PersonalWorkstreamsController;
  interactive?: boolean;
  nameIconProjects?: readonly WorkstreamNameIconProject[] | undefined;
  newThreadAction?: ((workstream: PersonalWorkstreamView) => WorkstreamThreadAction) | undefined;
  drafts?: ReactNode;
  afterHeader?: ReactNode;
  threads: readonly EnvironmentThreadShell[];
  summaryThreads?: readonly EnvironmentThreadShell[];
  rosterThreads?: readonly EnvironmentThreadShell[];
  snoozedWorkstreams?: readonly PersonalWorkstreamView[];
  /** Workstreams outside the selected sidebar profile. */
  hiddenWorkstreamIds?: Iterable<string>;
  profileWorkstreams?: AllWorkstreamProfiles | undefined;
  onOpenHistoryThread?: (thread: PersonalThreadRef) => void;
  renderThread: (thread: EnvironmentThreadShell) => ReactNode;
  externalDropRef?: RefObject<NativeThreadExternalDrop | null>;
  canOperate: (thread: EnvironmentThreadShell) => boolean;
  canReorder: (thread: EnvironmentThreadShell) => boolean;
  reorder: (
    thread: EnvironmentThreadShell,
    neighbor: EnvironmentThreadShell,
    after: boolean,
  ) => Promise<void>;
  canReorderPinned?: (thread: EnvironmentThreadShell) => boolean;
  reorderPinned?: (
    thread: EnvironmentThreadShell,
    destinationId: string | null,
    neighbor: EnvironmentThreadShell,
    after: boolean,
    assign?: (thread: EnvironmentThreadShell, id: string | null) => Promise<boolean>,
  ) => Promise<boolean>;
  placeThread?: (
    thread: EnvironmentThreadShell,
    destinationId: string | null,
    neighbor: EnvironmentThreadShell | null,
    after: boolean,
    unpin?: () => Promise<boolean>,
  ) => Promise<boolean>;
  readDragSelection?: (keys: readonly string[]) => readonly EnvironmentThreadShell[] | null;
  unpinSelectionThread?: (thread: EnvironmentThreadShell) => Promise<boolean>;
  retainedPeek?: RetainedPersonalThreadPeek | null;
  clearRetainedPeek?: (ids: readonly string[]) => void;
  onShowRecent?: () => void;
}) {
  const allWorkstreams = useAtomValue(controller.state);
  const snoozedIds = new Set([
    ...snoozedWorkstreams.map((item) => item.id),
    ...hiddenWorkstreamIds,
  ]);
  const state =
    snoozedIds.size === 0
      ? allWorkstreams
      : {
          ...allWorkstreams,
          workstreams: allWorkstreams.workstreams.filter((item) => !snoozedIds.has(item.id)),
        };
  const openWorkstreams = openPersonalWorkstreams(state);
  const grouping = groupPersonalThreads(state, threads);
  const membersByGroup = new Map([
    [null, orderPersonalWorkstreamThreads(grouping.ungrouped)] as const,
    ...grouping.groups.map(
      (group) => [group.workstream.id, orderPersonalWorkstreamThreads(group.threads)] as const,
    ),
  ]);
  const summaryGrouping = groupPersonalThreads(state, summaryThreads);
  const [drop, setDrop] = useState<string | null | undefined>();
  const [dropRow, setDropRow] = useState<{
    id: string | null;
    key: string | null;
    after: boolean;
    height: number;
  } | null>(null);
  const [dragSource, setDragSource] = useState<{ key: string; groupId: string | null } | null>(
    null,
  );
  const draggedHeight = useRef(0);
  const root = useRef<HTMLDivElement | null>(null);
  const sensor = useRef<SidebarPointerSensor | null>(null);
  const lifted = useRef<ReturnType<typeof liftPersonalThreadCard> | null>(null);
  const externalTarget = useRef<{
    key: string;
    sourceId: string | null;
    pinnedAt: EnvironmentThreadShell["pinnedAt"];
    target: { id: string | null; neighborKey: string | null; after: boolean };
  } | null>(null);
  const canMove = (thread: EnvironmentThreadShell) =>
    canOperate(thread) && controller.canAssign(thread);
  const move = async (thread: EnvironmentThreadShell, id: string | null) => {
    if (!canMove(thread)) return false;
    const name =
      id === null ? null : (state.workstreams.find((item) => item.id === id)?.name ?? "Workstream");
    return assignPersonalThread(controller, thread, id, name);
  };
  type Target = { id: string | null; neighborKey: string | null; after: boolean };
  const groupId = (thread: EnvironmentThreadShell) => visiblePersonalWorkstreamId(state, thread);
  const canPosition = (
    thread: EnvironmentThreadShell,
    neighbor: EnvironmentThreadShell | undefined,
    external: boolean,
  ) => {
    // Jones: a settled thread returns to its group's default place.
    if (thread.settledOverride === "settled") return false;
    if (neighbor?.pinnedAt != null) {
      return (
        reorderPinned !== undefined &&
        canReorderPinned?.(thread) === true &&
        canReorderPinned(neighbor)
      );
    }
    return (
      (external || (canReorder(thread) && (thread.pinnedAt == null || !!unpinSelectionThread))) &&
      (!neighbor || canReorder(neighbor))
    );
  };
  const validTarget = (target: Target) => {
    if (target.id !== null && !openWorkstreams.some((item) => item.id === target.id)) return false;
    return (
      target.neighborKey === null ||
      threads.some(
        (entry) => personalThreadKey(entry) === target.neighborKey && groupId(entry) === target.id,
      )
    );
  };
  const selectionDestination = useRef<string | null | undefined>(undefined);
  const moveSelection = (point: DropPoint, keys: readonly string[], commit: boolean) => {
    const previous = selectionDestination.current;
    const section = root.current?.ownerDocument
      .elementFromPoint(point.x, point.y)
      ?.closest<HTMLElement>("[data-native-workstream]");
    const id =
      section && root.current?.contains(section)
        ? (JSON.parse(section.dataset.nativeWorkstream!) as string | null)
        : undefined;
    const selected = readDragSelection?.(keys);
    const isDestination = (candidate: string | null | undefined): candidate is string | null =>
      candidate === null || openWorkstreams.some((item) => item.id === candidate);
    const valid =
      isDestination(id) &&
      selected?.length === keys.length &&
      !personalPlacementPending(selected) &&
      selected.every(
        (thread) => canMove(thread) && (thread.pinnedAt == null || unpinSelectionThread),
      ) &&
      selected.some((thread) => thread.pinnedAt != null || groupId(thread) !== id);
    setDropRow(null);
    setDrop(!commit && valid ? id : undefined);
    selectionDestination.current = !commit && valid ? id : undefined;
    if (!commit || !valid || (previous !== undefined && !isDestination(previous))) return;
    void runPersonalPlacement(selected, showPersonalPositionWaiting, (write) =>
      assignPersonalThreads({
        controller,
        threads: selected,
        id,
        canOperate: () => Boolean(readDragSelection?.(keys)?.every(canOperate)),
        alreadyAssigned: (thread) => groupId(thread) === id,
        afterAssign: async (thread) =>
          thread.pinnedAt == null || (await unpinSelectionThread?.(thread)) === true,
        write,
      }),
    );
  };
  const locate = (
    point: { x: number; y: number },
    thread: EnvironmentThreadShell,
    external = false,
    draggedRect?: PersonalThreadDragRect,
  ): Target | null => {
    const reject = () => {
      setDropRow(null);
      setDrop(undefined);
      return null;
    };
    const element = document.elementFromPoint(point.x, point.y);
    const section = element?.closest<HTMLElement>("[data-native-workstream]");
    if (!section || !root.current?.contains(section) || !canMove(thread)) return reject();
    const id = JSON.parse(section.dataset.nativeWorkstream!) as string | null;
    const list = section.querySelector<HTMLElement>(
      "[data-personal-thread-list]:not([data-personal-thread-peeks])",
    );
    if (id !== null && !state.workstreams.some((item) => item.id === id)) return reject();
    const key = personalThreadKey(thread);
    const gap = element?.closest<HTMLElement>("[data-personal-thread-insertion]");
    if (gap && !draggedRect) {
      // The placeholder displaced its neighbor; keep its captured slot rather than re-hit-testing shifted rows.
      const target = JSON.parse(gap.dataset.personalThreadSlot!) as Target;
      const neighbor = threads.find((entry) => personalThreadKey(entry) === target.neighborKey);
      if (target.id !== id || !validTarget(target) || !canPosition(thread, neighbor, external))
        return reject();
      setDrop(id);
      return target;
    }
    const withinList = list?.contains(element);
    const row = withinList ? element?.closest<HTMLElement>("[data-personal-thread]") : null;
    const sameGroup = groupId(thread) === id;
    const members = membersByGroup.get(id) ?? [];
    const membersByKey = new Map(members.map((entry) => [personalThreadKey(entry), entry]));
    const hoveredKey = row?.dataset.personalThread;
    const hovered = hoveredKey === undefined ? undefined : membersByKey.get(hoveredKey);
    const unpinned = thread.pinnedAt == null;
    // An unpinned card can join below a Workstream's pins, where there is no card to sort beside.
    const joinsBelowPins =
      unpinned &&
      !sameGroup &&
      !!placeThread &&
      members.every((entry) => entry.pinnedAt != null) &&
      canPosition(thread, undefined, external);
    const listRect = draggedRect && !withinList ? list?.getBoundingClientRect() : null;
    // The top pinned slot meets the header, so a card mostly aimed at it can leave the pointer there.
    const overlapsList =
      draggedRect &&
      listRect &&
      (sameGroup
        ? draggedRect.bottom > listRect.top && draggedRect.top < listRect.bottom
        : unpinned &&
          members[0]?.pinnedAt != null &&
          draggedRect.top < listRect.top &&
          draggedRect.bottom - listRect.top >= draggedRect.height / 3);
    if (draggedRect && list && (withinList || overlapsList)) {
      const rows: {
        key: string;
        height: number;
        leadingSpace: number;
        positionable: boolean;
        beforeOnly: boolean;
      }[] = [];
      let listContentTop = Infinity;
      let sourceIndex = -1;
      let leadingSpace = 0;
      const rowGap = Number.parseFloat(getComputedStyle(list).rowGap) || 0;
      for (const item of list.querySelectorAll<HTMLElement>(
        ":scope > [data-personal-thread], :scope > [data-personal-thread-insertion], :scope > [data-personal-pinned-divider]",
      )) {
        const rect = item.getBoundingClientRect();
        if (item.hasAttribute("data-personal-pinned-divider")) {
          const style = getComputedStyle(item);
          const marginTop = Number.parseFloat(style.marginTop);
          listContentTop = Math.min(listContentTop, rect.top - marginTop);
          leadingSpace = rect.height + marginTop + Number.parseFloat(style.marginBottom) + rowGap;
          continue;
        }
        if (rect.height > 0) listContentTop = Math.min(listContentTop, rect.top);
        const rowKey = item.dataset.personalThread;
        if (sameGroup && rowKey === key) sourceIndex = rows.length;
        else if (rowKey && rect.height > 0) {
          const neighbor = membersByKey.get(rowKey);
          rows.push({
            key: rowKey,
            height: rect.height,
            leadingSpace,
            positionable:
              neighbor !== undefined &&
              (sameGroup || !!placeThread || neighbor.pinnedAt != null) &&
              (thread.pinnedAt == null ||
                hovered === undefined ||
                (hovered.pinnedAt == null) === (neighbor.pinnedAt == null)) &&
              canPosition(thread, neighbor, false),
            beforeOnly: unpinned && neighbor?.pinnedAt != null,
          });
          leadingSpace = 0;
        }
      }
      if (sameGroup && sourceIndex === -1) return reject();
      // A pin can retain its visible slot and still unpin by landing on the first active card.
      let sameSlotBeforeKey: string | undefined;
      if (thread.pinnedAt != null) {
        let unpinTargetKey = hoveredKey;
        if (hoveredKey === undefined && gap) {
          const gapSlot = JSON.parse(gap.dataset.personalThreadSlot!) as Target;
          if (gapSlot.id === id && !gapSlot.after && gapSlot.neighborKey)
            unpinTargetKey = gapSlot.neighborKey;
        }
        const unpinTarget =
          unpinTargetKey === undefined ? undefined : membersByKey.get(unpinTargetKey);
        if (unpinTarget && unpinTarget.pinnedAt == null) sameSlotBeforeKey = unpinTargetKey;
      }
      const slot = resolvePersonalThreadDragSlot({
        ghostTop: draggedRect.top,
        listContentTop,
        rows,
        rowGap,
        sameGroup,
        sourceIndex,
        sameSlotBeforeKey,
      });
      if (!slot && sameGroup) return reject();
      const target = { id, neighborKey: slot?.neighborKey ?? null, after: slot?.after ?? !row };
      setDrop(id);
      const empty = members.length === 0 && placeThread && canPosition(thread, undefined, false);
      setDropRow(
        (slot || empty || joinsBelowPins) && draggedRect.height > 0
          ? { id, key: target.neighborKey, after: target.after, height: draggedRect.height }
          : null,
      );
      return target;
    }
    let neighbor = hovered;
    let after = row
      ? point.y > row.getBoundingClientRect().top + row.getBoundingClientRect().height / 2
      : false;
    if (unpinned && hovered?.pinnedAt != null && after) {
      // Below a pin is the slot ahead of the next card. Below the last one, the card stays unpinned.
      neighbor = members[members.indexOf(hovered) + 1];
      after = false;
    }
    if (placeThread && !row && list?.contains(element ?? null)) {
      const rows = [...list.querySelectorAll<HTMLElement>("[data-personal-thread]")];
      for (const entry of rows.toReversed()) {
        const rowKey = entry.dataset.personalThread;
        if (rowKey === undefined || rowKey === key) continue;
        const candidate = membersByKey.get(rowKey);
        if (candidate && (thread.pinnedAt != null || candidate.pinnedAt == null)) {
          neighbor = candidate;
          break;
        }
      }
      after = true;
    }
    if (neighbor && (groupId(neighbor) !== id || personalThreadKey(neighbor) === key))
      return reject();
    const positionable = canPosition(thread, neighbor, external);
    const ordinal =
      neighbor !== undefined &&
      positionable &&
      (Boolean(placeThread) || sameGroup || neighbor.pinnedAt != null);
    if ((!ordinal || !neighbor) && !external && groupId(thread) === id) return reject();
    if (
      ordinal &&
      groupId(thread) === id &&
      neighbor &&
      (thread.pinnedAt == null) === (neighbor.pinnedAt == null)
    ) {
      const sourceIndex = members.findIndex((entry) => personalThreadKey(entry) === key);
      const targetIndex = members.findIndex(
        (entry) => personalThreadKey(entry) === personalThreadKey(neighbor),
      );
      const slot = targetIndex + (after ? 1 : 0);
      if (sourceIndex >= 0 && (slot === sourceIndex || slot === sourceIndex + 1)) return reject();
    }
    const target = {
      id,
      neighborKey: ordinal && neighbor ? personalThreadKey(neighbor) : null,
      after,
    };
    setDrop(id);
    setDropRow(
      list &&
        positionable &&
        (ordinal ||
          (members.length === 0 && placeThread) ||
          (joinsBelowPins && withinList && !neighbor)) &&
        draggedHeight.current > 0
        ? { id, key: target.neighborKey, after, height: draggedHeight.current }
        : null,
    );
    return target;
  };
  const place = async (
    thread: EnvironmentThreadShell,
    target: Target,
    external = false,
    unpin?: () => Promise<boolean>,
  ) => {
    if (!canMove(thread) || !validTarget(target)) return false;
    if (
      external &&
      placeThread &&
      thread.settledOverride !== "settled" &&
      !summaryThreads.some((entry) => personalThreadKey(entry) === personalThreadKey(thread))
    )
      return false;
    const neighbor =
      threads.find((entry) => personalThreadKey(entry) === target.neighborKey) ?? null;
    const participants = neighbor ? [thread, neighbor] : [thread];
    if (personalPlacementPending(participants)) return false;
    if (neighbor && !canPosition(thread, neighbor, external)) return false;
    const confirmUnpin =
      unpin ??
      (thread.pinnedAt != null && neighbor && neighbor.pinnedAt == null && unpinSelectionThread
        ? () => unpinSelectionThread(thread)
        : undefined);
    if (!placeThread && neighbor?.pinnedAt == null && (external || groupId(thread) !== target.id)) {
      return runPersonalPlacement(participants, showPersonalPositionWaiting, async (write) => {
        if (!(await write(() => move(thread, target.id)))) return false;
        return unpin ? (await write(unpin)) === true : true;
      });
    }
    if (!placeThread && !neighbor) return false;
    const key = personalThreadKey(thread);
    const visibleOrder = () => {
      const section = [
        ...(root.current?.querySelectorAll<HTMLElement>("[data-native-workstream]") ?? []),
      ].find((entry) => entry.dataset.nativeWorkstream === JSON.stringify(target.id));
      return [
        ...(section?.querySelectorAll<HTMLElement>(
          "[data-personal-thread-list] > [data-personal-thread]",
        ) ?? []),
      ].map((row) => row.dataset.personalThread);
    };
    const before = neighbor ? visibleOrder().filter((entry) => entry !== key) : [];
    const neighborIndex = before.indexOf(target.neighborKey ?? undefined);
    let saved: boolean | undefined = false;
    try {
      if (neighbor?.pinnedAt != null && reorderPinned)
        saved = await reorderPinned(
          thread,
          target.id,
          neighbor,
          target.after,
          groupId(thread) === target.id ? undefined : move,
        );
      else if (placeThread)
        saved = await placeThread(thread, target.id, neighbor, target.after, confirmUnpin);
      else if (neighbor) {
        saved = await runPersonalPlacement(
          participants,
          showPersonalPositionWaiting,
          async (write) =>
            (await write(async () => {
              await reorder(thread, neighbor, target.after);
              return true;
            })) === true,
        );
      }
    } catch {
      saved = undefined;
    }
    if (neighborIndex !== -1) {
      requestAnimationFrame(() => {
        const renderedIndex = visibleOrder().indexOf(key);
        console.debug("[workstream thread drop]", {
          destination: target.id === null ? "unassigned" : "workstream",
          requestedPosition: neighborIndex + (target.after ? 2 : 1),
          renderedPositionAtNextFrame: renderedIndex === -1 ? null : renderedIndex + 1,
          saved: saved ?? false,
        });
      });
    }
    if (saved === undefined) {
      showPersonalFailure({
        action: "reorder",
        reason: "failed",
        environmentId: thread.environmentId,
        dedupeKey: `reorder:${key}:failed`,
      });
    }
    return saved ?? false;
  };
  const pointerActions = useRef({ locate, place, threads, groupId, validTarget, moveSelection });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A gesture may span controller updates; release uses the latest committed rows and membership.
  useLayoutEffect(() => {
    pointerActions.current = { locate, place, threads, groupId, validTarget, moveSelection };
  });
  const clearDrop = () => {
    selectionDestination.current = undefined;
    setDrop(undefined);
    setDropRow(null);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish committed drop handles for Sidebar's single pointer gesture owner.
  useLayoutEffect(() => {
    if (!interactive) return;
    if (externalDropRef)
      externalDropRef.current = {
        moveSelection,
        locateExternal: (point, thread, options) => {
          const key = personalThreadKey(thread);
          const sidebarKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
          const source = [
            ...(
              root.current?.closest("[data-profile-pane]") ?? document
            ).querySelectorAll<HTMLElement>("[data-thread-item], [data-personal-thread]"),
          ].find(
            (row) => row.dataset.threadItem === sidebarKey || row.dataset.personalThread === key,
          );
          draggedHeight.current = source?.getBoundingClientRect().height ?? 0;
          const target = locate(point, thread, !options?.fromMember);
          const previous = externalTarget.current;
          externalTarget.current = target
            ? {
                key,
                sourceId: previous?.key === key ? previous.sourceId : groupId(thread),
                pinnedAt: previous?.key === key ? previous.pinnedAt : thread.pinnedAt,
                target,
              }
            : null;
          return target !== null;
        },
        dropExternal: (point, thread, options) => {
          const captured = externalTarget.current;
          externalTarget.current = null;
          if (
            captured &&
            captured.key === personalThreadKey(thread) &&
            (captured.sourceId !== groupId(thread) ||
              captured.pinnedAt !== thread.pinnedAt ||
              !validTarget(captured.target))
          ) {
            clearDrop();
            return Promise.resolve(false);
          }
          const target = locate(point, thread, !options?.fromMember);
          clearDrop();
          if (!target) return null;
          // A remounted sidebar has no preview for the old gesture. Keep direct assignment-only drops.
          if (placeThread && captured?.key !== personalThreadKey(thread))
            return Promise.resolve(false);
          return place(thread, target, !options?.fromMember, options?.unpin);
        },
        clear: () => {
          externalTarget.current = null;
          clearDrop();
        },
      };
    return () => {
      if (externalDropRef) externalDropRef.current = null;
    };
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Retire the owned pointer sensor and its DOM-only lifted card on unmount.
  useLayoutEffect(
    () => () => {
      sensor.current?.cancel();
      lifted.current?.dispose();
      lifted.current = null;
    },
    [],
  );
  const pointerDown = (event: ReactPointerEvent, thread: EnvironmentThreadShell) => {
    if (
      personalPlacementPending([thread]) ||
      !event.isPrimary ||
      event.button !== 0 ||
      (event.target as HTMLElement).closest("button,a,input,textarea,select")
    )
      return;
    let target: Target | null = null;
    const source = event.currentTarget as HTMLElement;
    const key = personalThreadKey(thread);
    let dragKeys: readonly string[] = [];
    let singleCardDrag = false;
    const startedGroup = groupId(thread);
    const currentThread = () =>
      pointerActions.current.threads.find((entry) => personalThreadKey(entry) === key);
    const currentMember = () => {
      const current = currentThread();
      return current &&
        current.pinnedAt === thread.pinnedAt &&
        pointerActions.current.groupId(current) === startedGroup
        ? current
        : undefined;
    };
    const outsideSidebar = (point: { x: number; y: number }) => {
      const bounds = root.current?.getBoundingClientRect();
      return bounds !== undefined && (point.x < bounds.left || point.x > bounds.right);
    };
    const locateCurrent = (point: { x: number; y: number }) => {
      const actions = pointerActions.current;
      const current = currentMember();
      if (!current) {
        target = null;
        clearDrop();
        return;
      }
      if (!singleCardDrag) {
        actions.moveSelection(point, dragKeys, false);
        return;
      }
      target = actions.locate(point, current, false, lifted.current?.rectAt(point));
    };
    sensor.current?.cancel();
    let autoScroll: ReturnType<typeof createSidebarDragAutoScroll> | null = null;
    sensor.current = new SidebarPointerSensor({
      active: key,
      event: event.nativeEvent,
      options: {
        distance: SIDEBAR_DRAG_DISTANCE,
        cancelOnViewportExit: () => true,
        onFinish: () => {
          autoScroll?.dispose();
          sensor.current = null;
          lifted.current?.dispose();
          lifted.current = null;
          setDragSource(null);
          endThreadContextDrag();
          clearDrop();
        },
        onDrop: (point) => {
          if (outsideSidebar(point)) {
            target = null;
            const current = currentThread();
            if (current) dropThreadContext(point, personalThreadContextRefs(current));
            return true;
          }
          const actions = pointerActions.current;
          if (!singleCardDrag) {
            if (currentMember()) actions.moveSelection(point, dragKeys, true);
            return true;
          }
          if (target && !actions.validTarget(target)) return true;
          locateCurrent(point);
          const current = currentThread();
          // Desktop may deliver a buttonless move before pointerup. Both paths call onDrop.
          if (target && current) void actions.place(current, target);
          return true;
        },
      },
      onPending: () => {},
      onAbort: () => {},
      onStart: (point) => {
        dragKeys = personalThreadDragKeys(thread);
        singleCardDrag = dragKeys.length === 1 || !readDragSelection;
        if (canMove(thread) && !personalPlacementPending([thread])) {
          draggedHeight.current = source.getBoundingClientRect().height;
          if (singleCardDrag) {
            lifted.current = liftPersonalThreadCard(source, point);
            setDragSource({ key, groupId: startedGroup });
          }
          autoScroll = createSidebarDragAutoScroll(source, locateCurrent);
        }
      },
      onMove: (point) => {
        autoScroll?.move(point);
        const outside = outsideSidebar(point);
        lifted.current?.setVisible(!outside);
        if (outside) {
          target = null;
          clearDrop();
          const current = currentThread();
          if (current)
            moveThreadContextDragGhost(point, {
              title: current.title.trim() || "Thread",
              count: personalThreadContextRefs(current).length,
            });
          else endThreadContextDrag();
          return;
        }
        if (!singleCardDrag) {
          moveThreadContextDragGhost(point, {
            title: thread.title,
            count: dragKeys.length,
            sidebarCard: true,
          });
        } else {
          endThreadContextDrag();
          lifted.current?.move(point);
        }
        locateCurrent(point);
      },
      onCancel: () => {
        target = null;
      },
      onEnd: () => {},
    });
  };
  const renderGap = () =>
    dropRow ? (
      <li
        aria-hidden
        data-personal-thread-insertion={dropRow.after ? "after" : "before"}
        data-personal-thread-slot={JSON.stringify({
          id: dropRow.id,
          neighborKey: dropRow.key,
          after: dropRow.after,
        })}
        style={{ height: dropRow.height }}
      />
    ) : null;
  const renderMembers: MemberRenderer = (id, members, collapsed) => {
    const insertion = !collapsed && dropRow?.id === id ? dropRow : null;
    return (
      <ul
        data-personal-thread-list
        data-personal-thread-peeks={collapsed ? "" : undefined}
        aria-label={
          id === null
            ? "Unassigned threads"
            : `${state.workstreams.find((item) => item.id === id)?.name ?? "Workstream"} threads`
        }
        // Named members sit a fixed 8 CSS px in, independent of the root font size; Unassigned stays flush.
        {...(id === null ? {} : { style: { paddingLeft: "8px" } })}
      >
        {members.length === 0 ? (
          <li className="relative px-3 pb-3 text-xs text-sidebar-muted-foreground">
            <T>No threads match the current filters</T>
          </li>
        ) : null}
        {members.map((thread, index) => {
          const key = personalThreadKey(thread);
          const collapseSource =
            insertion !== null && dragSource?.key === key && id === dragSource.groupId;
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
              {insertion?.key === key && !insertion.after ? renderGap() : null}
              <li
                data-personal-thread={key}
                data-personal-thread-collapsed={collapseSource ? "" : undefined}
                aria-hidden={collapseSource || undefined}
                className="relative cursor-grab active:cursor-grabbing"
                style={
                  collapseSource
                    ? {
                        height: 0,
                        overflow: "hidden",
                        margin: 0,
                        padding: 0,
                        border: 0,
                        pointerEvents: "none",
                      }
                    : undefined
                }
                onPointerDown={(event) => pointerDown(event, thread)}
              >
                <ul>{renderThread(thread)}</ul>
              </li>
              {insertion?.key === key && insertion.after ? renderGap() : null}
            </Fragment>
          );
        })}
        {insertion?.key === null ? renderGap() : null}
      </ul>
    );
  };
  return (
    <MemberContext value={renderMembers}>
      <div ref={root}>
        <WorkstreamSidebarSection
          interactive={interactive}
          controller={controller}
          nameIconProjects={nameIconProjects}
          newThreadAction={newThreadAction}
          drafts={drafts}
          afterHeader={afterHeader}
          snoozedIds={snoozedIds}
          profileWorkstreams={profileWorkstreams}
          onOpenHistoryThread={onOpenHistoryThread}
          rosterTotals={personalSidebarRosterTotals(state, rosterThreads)}
          dropTargetId={drop}
          retainedPeek={retainedPeek}
          clearRetainedPeek={clearRetainedPeek}
          onShowRecent={onShowRecent}
          membersByGroup={membersByGroup}
          summaries={
            new Map(
              summaryGrouping.groups.map((group) => [
                group.workstream.id,
                summarizePersonalThreads(group.threads),
              ]),
            )
          }
          unassignedSummary={summarizePersonalThreads(grouping.ungrouped)}
          renderMembers={renderNativeMembers}
        />
      </div>
    </MemberContext>
  );
}
