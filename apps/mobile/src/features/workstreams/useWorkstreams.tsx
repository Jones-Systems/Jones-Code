import {
  getPersonalWorkstreamRoutedUnseenArrivals,
  groupPersonalThreads,
  openPersonalWorkstreams,
  personalThreadKey,
  type PersonalRoutedArrivalRef,
  type PersonalThreadRef,
  type PersonalResult,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { useMessages } from "gt-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { personalMobileStorage } from "./personalStorage";
import { useEnvironments } from "../../state/environments";
import { Toast } from "../../components/ui/Toast";
import { MobileWorkstreamControls } from "./Controls";
import { usePersonalMobileBinding } from "./usePersonalMobileBinding";
import { personalWorkstreamFailureText } from "./personalPresentation";

const COLLAPSE = "jones.workstreams.personal.collapsed.v1";
const EMPTY_SECONDARY_LABELS: ReadonlyMap<string, readonly string[]> = new Map();
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

interface WorkstreamBindingSnapshot {
  readonly openWorkstreamIds: readonly string[];
  readonly workstreams: PersonalWorkstreamsState["workstreams"];
  readonly assignmentsByThreadKey: PersonalWorkstreamsState["assignmentsByThreadKey"];
  readonly routedUnseenByThreadKey: PersonalWorkstreamsState["routedUnseenByThreadKey"];
  readonly alwaysShowThreadKeys: PersonalWorkstreamsState["alwaysShowThreadKeys"];
}

function sameWorkstreamBindings(
  left: WorkstreamBindingSnapshot,
  right: WorkstreamBindingSnapshot,
): boolean {
  if (left.openWorkstreamIds.length !== right.openWorkstreamIds.length) return false;
  for (let index = 0; index < left.openWorkstreamIds.length; index += 1) {
    if (left.openWorkstreamIds[index] !== right.openWorkstreamIds[index]) return false;
  }
  if (left.workstreams !== right.workstreams) {
    if (left.workstreams.length !== right.workstreams.length) return false;
    for (let index = 0; index < left.workstreams.length; index += 1) {
      const a = left.workstreams[index]!;
      const b = right.workstreams[index]!;
      if (a !== b && (a.id !== b.id || a.name !== b.name || a.color !== b.color)) {
        return false;
      }
    }
  }
  if (left.assignmentsByThreadKey !== right.assignmentsByThreadKey) {
    if (left.assignmentsByThreadKey.size !== right.assignmentsByThreadKey.size) return false;
    for (const [key, rightAssignment] of right.assignmentsByThreadKey) {
      const leftAssignment = left.assignmentsByThreadKey.get(key);
      if (
        leftAssignment === undefined ||
        (leftAssignment !== rightAssignment &&
          (leftAssignment.threadId !== rightAssignment.threadId ||
            leftAssignment.workstreamId !== rightAssignment.workstreamId ||
            leftAssignment.revision !== rightAssignment.revision ||
            leftAssignment.updatedAt !== rightAssignment.updatedAt))
      ) {
        return false;
      }
    }
  }
  if (left.routedUnseenByThreadKey !== right.routedUnseenByThreadKey) {
    const leftSize = left.routedUnseenByThreadKey?.size ?? 0;
    const rightSize = right.routedUnseenByThreadKey?.size ?? 0;
    if (leftSize !== rightSize) return false;
    if (rightSize > 0 && right.routedUnseenByThreadKey) {
      for (const [key, rightArrival] of right.routedUnseenByThreadKey) {
        const leftArrival = left.routedUnseenByThreadKey?.get(key);
        if (
          leftArrival === undefined ||
          (leftArrival !== rightArrival &&
            (leftArrival.threadId !== rightArrival.threadId ||
              leftArrival.workstreamId !== rightArrival.workstreamId ||
              leftArrival.revision !== rightArrival.revision ||
              leftArrival.routedAt !== rightArrival.routedAt))
        ) {
          return false;
        }
      }
    }
  }
  if (left.alwaysShowThreadKeys !== right.alwaysShowThreadKeys) {
    const leftSize = left.alwaysShowThreadKeys?.size ?? 0;
    const rightSize = right.alwaysShowThreadKeys?.size ?? 0;
    if (leftSize !== rightSize) return false;
    if (rightSize > 0 && right.alwaysShowThreadKeys) {
      for (const key of right.alwaysShowThreadKeys) {
        if (!left.alwaysShowThreadKeys?.has(key)) return false;
      }
    }
  }
  return true;
}

const bindingRevisionByState = new WeakMap<PersonalWorkstreamsState, number>();
let lastBindingSnapshot: WorkstreamBindingSnapshot | null = null;
let lastBindingRevision = 0;

/**
 * Monotonic structural revision for LegendList's extraData. Avoids per-render JSON.stringify
 * of all assignments while invalidating on every workstream group/name/color, assignment,
 * routed-unseen, or always-show change.
 */
export function workstreamBindingRevision(state: PersonalWorkstreamsState): number {
  const cached = bindingRevisionByState.get(state);
  if (cached !== undefined) return cached;
  const snapshot: WorkstreamBindingSnapshot = {
    openWorkstreamIds: openPersonalWorkstreams(state).map(({ id }) => id),
    workstreams: state.workstreams,
    assignmentsByThreadKey: state.assignmentsByThreadKey,
    routedUnseenByThreadKey: state.routedUnseenByThreadKey,
    alwaysShowThreadKeys: state.alwaysShowThreadKeys,
  };
  if (lastBindingSnapshot === null || !sameWorkstreamBindings(lastBindingSnapshot, snapshot)) {
    lastBindingRevision += 1;
    lastBindingSnapshot = snapshot;
  }
  bindingRevisionByState.set(state, lastBindingRevision);
  return lastBindingRevision;
}
export function useMobileWorkstreams(
  threads: readonly PersonalThreadRef[],
  onOpenThread?: (thread: PersonalThreadRef) => void,
) {
  const { environments } = useEnvironments();
  const resolve = useMessages();
  const [selection, setSelection] = useState<{
    thread?: PersonalThreadRef;
    groupKey?: string;
  } | null>(null);
  const [collapsedKeys, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<{ key: string; text: string } | null>(null);
  const seen = useRef(new Set<string>());
  const { binding, state } = usePersonalMobileBinding(
    environments.map((entry) => entry.environmentId),
    () => setNotice({ key: "storage", text: "Couldn't load Workstreams. Try again." }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read persisted native collapse preferences once, cancelling delivery to an unmounted screen.
  useEffect(() => {
    let active = true;
    void personalMobileStorage
      .getItem(COLLAPSE)
      .then((raw) => {
        const keys: unknown = raw ? JSON.parse(raw) : [];
        if (active && Array.isArray(keys) && keys.every((key) => typeof key === "string"))
          setCollapsed(new Set(keys));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own and cancel the native notification dismissal timer for the displayed notice.
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => {
      seen.current.delete(notice.key);
      setNotice(null);
    }, 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  const stateDerived = useMemo(() => {
    const enabled = state.environments.some((entry) => entry.status !== "update_required");
    const confirmedEnvironmentIds = new Set(
      state.environments
        .filter((entry) => entry.confirmed && entry.status !== "update_required")
        .map((entry) => entry.environmentId),
    );
    const routedUnseenByThreadKey = state.routedUnseenByThreadKey;
    const routedUnseenThreadKeys =
      routedUnseenByThreadKey && routedUnseenByThreadKey.size > 0
        ? new Set(routedUnseenByThreadKey.keys())
        : EMPTY_STRING_SET;
    const alwaysShowThreadKeys =
      state.alwaysShowThreadKeys && state.alwaysShowThreadKeys.size > 0
        ? new Set(state.alwaysShowThreadKeys)
        : EMPTY_STRING_SET;
    const workstreamColors = new Map(state.workstreams.map(({ id, color }) => [id, color]));
    const getRoutedRowProps = (thread: PersonalThreadRef) => {
      const arrival = routedUnseenByThreadKey?.get(personalThreadKey(thread));
      return {
        routedUnseen: arrival !== undefined,
        routedAccentColor: arrival ? (workstreamColors.get(arrival.workstreamId) ?? null) : null,
      };
    };
    return {
      enabled,
      confirmedEnvironmentIds,
      routedUnseenThreadKeys,
      alwaysShowThreadKeys,
      getRoutedRowProps,
      bindingRevision: workstreamBindingRevision(state),
    };
  }, [state]);

  const threadDerived = useMemo(() => {
    const grouped = groupPersonalThreads(state, threads);
    const groups = grouped.groups.map(({ workstream, threads: members }) => ({
      key: workstream.id,
      name: workstream.name,
      color: workstream.color ?? "#0284C7",
      ...(workstream.color ? { borderColor: workstream.color } : {}),
      threadKeys: new Set(members.map(personalThreadKey)),
    }));
    const confirmedUnassignedKeys =
      stateDerived.confirmedEnvironmentIds.size === 0
        ? EMPTY_STRING_SET
        : new Set(
            threads
              .filter((thread) => stateDerived.confirmedEnvironmentIds.has(thread.environmentId))
              .map(personalThreadKey),
          );
    return { groups, confirmedUnassignedKeys };
  }, [state, stateDerived.confirmedEnvironmentIds, threads]);

  const projection = useMemo(
    () => ({
      enabled: stateDerived.enabled,
      groups: threadDerived.groups,
      collapsedKeys,
      confirmedUnassignedKeys: threadDerived.confirmedUnassignedKeys,
      routedUnseenThreadKeys: stateDerived.routedUnseenThreadKeys,
      alwaysShowThreadKeys: stateDerived.alwaysShowThreadKeys,
      getRoutedRowProps: stateDerived.getRoutedRowProps,
      secondaryLabelsByKey: EMPTY_SECONDARY_LABELS,
      bindingRevision: stateDerived.bindingRevision,
    }),
    [stateDerived, threadDerived, collapsedKeys],
  );
  const acknowledgeRouted = (arrivals: readonly PersonalRoutedArrivalRef[]) =>
    binding?.controller.acknowledgeRouted(arrivals) ?? Promise.resolve({ accepted: false });
  async function perform<A>(action: () => Promise<PersonalResult<A>>) {
    const result = await action();
    if (!result.ok && !seen.current.has(result.failure.dedupeKey)) {
      seen.current.add(result.failure.dedupeKey);
      const label =
        environments.find((entry) => entry.environmentId === result.failure.environmentId)?.label ??
        "Environment";
      setNotice({
        key: result.failure.dedupeKey,
        text: personalWorkstreamFailureText(result.failure, label, resolve),
      });
    }
    return result.ok;
  }
  return {
    ...projection,
    toggleGroup: (key: string) =>
      setCollapsed((previous) => {
        const next = new Set(previous);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        void personalMobileStorage.setItem(COLLAPSE, JSON.stringify([...next])).catch(() => {});
        return next;
      }),
    acknowledgeRouted,
    acknowledgeWorkstreamRouted: (key: string) =>
      acknowledgeRouted(getPersonalWorkstreamRoutedUnseenArrivals(state, key)),
    openThread: (thread: PersonalThreadRef) => setSelection({ thread }),
    openGroup: (groupKey: string) => setSelection({ groupKey }),
    controls: (
      <Pressable
        accessibilityRole="button"
        onPress={() => setSelection({})}
        style={{ padding: 12 }}
      >
        <Text className="text-foreground">Workstreams</Text>
      </Pressable>
    ),
    sheet: (
      <>
        {binding && (
          <MobileWorkstreamControls
            key={
              selection?.groupKey ??
              (selection?.thread ? personalThreadKey(selection.thread) : "all")
            }
            controller={binding.controller}
            state={state}
            selection={selection}
            onSelect={setSelection}
            onClose={() => setSelection(null)}
            onOpenThread={onOpenThread}
            perform={perform}
            environmentNames={
              new Map(environments.map((entry) => [entry.environmentId, entry.label]))
            }
          />
        )}
        {notice && (
          <View style={{ position: "absolute", bottom: 24, left: 16, right: 16 }}>
            <Toast
              message={notice.text}
              tone="danger"
              dismissMode="swipe"
              onDismiss={() => {
                seen.current.delete(notice.key);
                setNotice(null);
              }}
            />
          </View>
        )}
      </>
    ),
  };
}
