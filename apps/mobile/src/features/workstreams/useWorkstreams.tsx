import {
  getPersonalWorkstreamRoutedUnseenArrivals,
  groupPersonalThreads,
  personalThreadKey,
  type PersonalRoutedArrivalRef,
  type PersonalThreadRef,
  type PersonalResult,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { personalMobileStorage } from "./personalStorage";
import { useEnvironments } from "../../state/environments";
import { Toast } from "../../components/ui/Toast";
import { MobileWorkstreamControls } from "./Controls";
import { usePersonalMobileBinding } from "./usePersonalMobileBinding";
import { personalWorkstreamFailureText } from "./personalPresentation";

const COLLAPSE = "jones.workstreams.personal.collapsed.v1";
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
  const grouped = groupPersonalThreads(state, threads);
  const groups = grouped.groups.map(({ workstream, threads: members }) => ({
    key: workstream.id,
    name: workstream.name,
    color: workstream.color ?? "#0284C7",
    ...(workstream.color ? { borderColor: workstream.color } : {}),
    threadKeys: new Set(members.map(personalThreadKey)),
  }));
  const confirmedUnassignedKeys = new Set(
    threads
      .filter((thread) =>
        state.environments.some(
          (entry) =>
            entry.environmentId === thread.environmentId &&
            entry.confirmed &&
            entry.status !== "update_required",
        ),
      )
      .map(personalThreadKey),
  );
  const routedUnseenByThreadKey = state.routedUnseenByThreadKey;
  const routedUnseenThreadKeys = new Set(routedUnseenByThreadKey?.keys());
  const alwaysShowThreadKeys = new Set(state.alwaysShowThreadKeys);
  const workstreamColors = new Map(state.workstreams.map(({ id, color }) => [id, color]));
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
    enabled: state.environments.some((entry) => entry.status !== "update_required"),
    groups,
    collapsedKeys,
    confirmedUnassignedKeys,
    routedUnseenThreadKeys,
    alwaysShowThreadKeys,
    getRoutedRowProps: (thread: PersonalThreadRef) => {
      const arrival = routedUnseenByThreadKey?.get(personalThreadKey(thread));
      return {
        routedUnseen: arrival !== undefined,
        routedAccentColor: arrival ? (workstreamColors.get(arrival.workstreamId) ?? null) : null,
      };
    },
    secondaryLabelsByKey: new Map<string, readonly string[]>(),
    bindingRevision: JSON.stringify([
      [...state.assignmentsByThreadKey],
      grouped.groups.map(({ workstream }) => workstream.id),
      [...(routedUnseenByThreadKey ?? [])],
      [...alwaysShowThreadKeys],
      [...workstreamColors],
    ]),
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
