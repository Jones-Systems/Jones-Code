import type {
  PersonalThreadRef,
  PersonalWorkstreamsGrouping,
  PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import {
  getPersonalThreadRoutedUnseen,
  personalThreadKey,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import * as Schema from "effect/Schema";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  writeLocalStorageValue,
} from "../../hooks/useLocalStorage";
import { orderPersonalWorkstreamThreads } from "./personalPresentation";
import type { WorkstreamProfileGroup } from "../sidebarProfiles/useAllWorkstreamProfiles";
import {
  isInPersonalThreadWindow,
  personalThreadLimitKey,
  personalThreadExpandedKey,
  projectPersonalThreadWindow,
  readPersonalThreadWindow,
  type PersonalThreadWindow,
  type RetainedPersonalThreadPeek,
} from "./personalThreadWindow";

export const personalGroupCollapsedKey = (id: string | null) =>
  id === null ? "jones:workstreams:unassigned-collapsed" : `jones:workstreams:collapsed:${id}`;

/** Hides every named group and its threads; each group's own collapsed state is left untouched. */
export const personalNamedGroupsHiddenKey = "jones:workstreams:named-hidden";

/**
 * Expands or collapses every given group. Collapsing also returns a group's
 * thread window to its saved default, exactly as collapsing one group does.
 */
export function setPersonalGroupsCollapsed(ids: readonly string[], collapsed: boolean) {
  for (const id of ids) {
    writeLocalStorageValue(personalGroupCollapsedKey(id), collapsed, false, Schema.Boolean);
    if (collapsed)
      writeLocalStorageValue(personalThreadExpandedKey(id), false, false, Schema.Boolean);
  }
}

export function usePersonalSidebarActiveThreads(
  state: PersonalWorkstreamsState,
  grouping: PersonalWorkstreamsGrouping<EnvironmentThreadShell>,
  currentThread: PersonalThreadRef | null,
  activeThread: PersonalThreadRef | null = currentThread,
  profileGroups?: readonly WorkstreamProfileGroup[],
) {
  const unassigned = orderPersonalWorkstreamThreads(grouping.ungrouped);
  const namedGroups = grouping.groups.map((group) => ({
    id: group.workstream.id,
    threads: orderPersonalWorkstreamThreads(group.threads),
  }));
  const byId = new Map(namedGroups.map((group) => [group.id, group] as const));
  const profileOrder = profileGroups?.flatMap((group) => group.workstreamIds);
  const insideClosedProfile = new Set(
    profileGroups?.flatMap((group) => (group.expanded ? [] : group.workstreamIds)),
  );
  const groups = [
    { id: null, threads: unassigned },
    ...(profileOrder?.map((id) => byId.get(id)!) ?? namedGroups),
  ];
  const keys = [
    personalNamedGroupsHiddenKey,
    ...groups.flatMap((group) => [
      personalGroupCollapsedKey(group.id),
      personalThreadLimitKey(group.id),
      personalThreadExpandedKey(group.id),
    ]),
  ];
  const subscribe = (onChange: () => void) => {
    const stops = keys.map((key) => subscribeLocalStorageKey(key, onChange));
    return () => stops.forEach((stop) => stop());
  };
  // A primitive snapshot stays stable between writes, including when groups are reordered.
  const snapshot = useSyncExternalStore(subscribe, () =>
    JSON.stringify({
      hidden: readLocalStorageValue(personalNamedGroupsHiddenKey, false, Schema.Boolean),
      windows: groups.map((group) => ({
        collapsed: readLocalStorageValue(
          personalGroupCollapsedKey(group.id),
          false,
          Schema.Boolean,
        ),
        ...readPersonalThreadWindow(group.id),
      })),
    }),
  );
  const { hidden, windows } = JSON.parse(snapshot) as {
    hidden: boolean;
    windows: PersonalThreadWindow[];
  };
  const currentKey = currentThread === null ? null : personalThreadKey(currentThread);
  const activeKey = activeThread && personalThreadKey(activeThread);
  const activeGroupId = activeKey ? grouping.workstreamIdByThreadKey.get(activeKey) : undefined;
  const activeGroupIndex = groups.findIndex((group) => group.id === activeGroupId);
  const activeArrival = activeThread && getPersonalThreadRoutedUnseen(state, activeThread);
  const [peek, setPeek] = useState<
    (RetainedPersonalThreadPeek & { dismissedRevision?: number }) | null
  >(null);
  let activePeek =
    peek?.threadKey === activeKey && peek.workstreamId === activeGroupId ? peek : null;
  if (activeKey && activeGroupId && activeGroupIndex >= 0 && !hidden) {
    const activeIndex = groups[activeGroupIndex]!.threads.findIndex(
      (thread) => personalThreadKey(thread) === activeKey,
    );
    if (
      activeIndex >= 0 &&
      activeArrival?.workstreamId === activeGroupId &&
      !isInPersonalThreadWindow(activeIndex, windows[activeGroupIndex]!) &&
      (activePeek === null || activePeek.dismissedRevision !== undefined) &&
      activeArrival.revision !== activePeek?.dismissedRevision
    ) {
      activePeek = { threadKey: activeKey, workstreamId: activeGroupId };
    }
  }
  if (activePeek !== peek) setPeek(activePeek);
  const retainedPeek = activePeek?.dismissedRevision === undefined ? activePeek : null;

  const visibleGroups = groups.map(({ id, threads }, index) =>
    id !== null && (hidden || insideClosedProfile.has(id))
      ? []
      : projectPersonalThreadWindow(
          threads,
          windows[index]!,
          id === null
            ? {
                state,
                retainedThreadKey: null,
                includeRoutedUnseen: false,
              }
            : {
                state,
                retainedThreadKey:
                  retainedPeek?.workstreamId === id ? retainedPeek.threadKey : null,
              },
        ).visibleThreads,
  );
  return {
    unassigned,
    groups,
    retainedPeek,
    clearRetainedPeek(ids: readonly string[]) {
      if (!activeKey || !activeGroupId || !ids.includes(activeGroupId)) return;
      setPeek(
        activeArrival === null
          ? null
          : {
              threadKey: activeKey,
              workstreamId: activeGroupId,
              dismissedRevision: activeArrival.revision,
            },
      );
    },
    visible: visibleGroups.flat(),
    traversal: groups.flatMap((group, index) => {
      if (group.id !== null && insideClosedProfile.has(group.id)) return [];
      const visible = visibleGroups[index]!;
      if (
        visible.length === group.threads.length ||
        currentKey === null ||
        visible.some((thread) => personalThreadKey(thread) === currentKey)
      )
        return visible;
      const anchor = group.threads.find((thread) => personalThreadKey(thread) === currentKey);
      return anchor ? [...visible, anchor] : visible;
    }),
  };
}

export function useHiddenPersonalSidebarNeighbor(
  currentThreadId: string | null,
  traversalThreadIds: readonly string[],
  getUnwindowedThreadIds: () => readonly string[],
) {
  const lastPosition = useRef<{
    threadId: string;
    getOrder: () => readonly string[];
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Remember the committed order for the current route before a status filter removes its row.
  useLayoutEffect(() => {
    if (lastPosition.current?.threadId !== currentThreadId) lastPosition.current = null;
    if (currentThreadId !== null && traversalThreadIds.includes(currentThreadId)) {
      lastPosition.current = { threadId: currentThreadId, getOrder: getUnwindowedThreadIds };
    }
  }, [currentThreadId, traversalThreadIds, getUnwindowedThreadIds]);

  return (direction: "next" | "previous") => {
    const position = lastPosition.current;
    if (position === null || traversalThreadIds.includes(position.threadId)) return null;

    const order = position.getOrder();
    const currentIndex = order.indexOf(position.threadId);
    if (currentIndex === -1) return null;
    const visible = new Set(traversalThreadIds);
    const step = direction === "next" ? 1 : -1;
    for (let index = currentIndex + step; index >= 0 && index < order.length; index += step) {
      const candidate = order[index]!;
      if (visible.has(candidate)) return candidate;
    }
    return null;
  };
}
