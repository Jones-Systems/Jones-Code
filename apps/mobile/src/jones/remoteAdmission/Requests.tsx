import { useNavigation } from "@react-navigation/native";
import type { ThreadTurnSubagents } from "@t3tools/client-runtime/state/thread-subagents";
import { useAtomValue } from "@effect/atom-react";
import type { AccessEnvironment } from "@t3tools/client-runtime/access-matrix";
import {
  bindingKey,
  type Item,
  type ReviewState,
} from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import { reviewTransportFactory } from "@t3tools/client-runtime/jones/remoteAdmission/reviewHttp";
import { AuthAccessWriteScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { connectionAtomRuntime } from "../../connection/runtime";
import { openSettings } from "../../features/settings/settings-navigation";
import { useAppForeground } from "../../lib/appState";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentScope, useEnvironmentSessionId } from "../../state/session";
import {
  fromThread,
  phoneReview,
  requestDetails,
  requestState,
  visibleRequests,
  type PhoneReview,
} from "./inbox";

const transport = reviewTransportFactory(connectionAtomRuntime, appAtomRegistry);
interface Inbox {
  receiver: EnvironmentId;
  label: string;
  controller: PhoneReview;
  state: ReviewState;
  items: readonly Item[];
}
const inboxes = Atom.make<readonly Inbox[]>([]).pipe(Atom.keepAlive);

export function RemoteRequestsCoordinator() {
  const { environments } = useEnvironments();
  const foreground = useAppForeground();
  return environments.map(({ environmentId, label, connection }) =>
    connection.phase === "connected" ? (
      <Receiver
        key={environmentId}
        receiver={environmentId}
        label={label}
        foreground={foreground}
      />
    ) : null,
  );
}

function Receiver({
  receiver,
  label,
  foreground,
}: {
  receiver: EnvironmentId;
  label: string;
  foreground: boolean;
}) {
  const session = useEnvironmentSessionId(receiver);
  const manages = useEnvironmentScope(receiver, AuthAccessWriteScope);
  const settings = useEnvironmentScope(receiver, AuthSettingsWriteScope);
  return session && manages && settings ? (
    <Watch key={session} receiver={receiver} label={label} foreground={foreground} />
  ) : null;
}

function Watch({
  receiver,
  label,
  foreground,
}: {
  receiver: EnvironmentId;
  label: string;
  foreground: boolean;
}) {
  const [controller] = useState(() => phoneReview(transport(receiver)));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one authenticated feed supplies both the conversation and Settings
  useEffect(() => {
    const publish = () =>
      appAtomRegistry.update(inboxes, (current) => {
        const state = controller.getSnapshot();
        const items = visibleRequests(
          current.find((entry) => entry.controller === controller)?.items ?? [],
          state,
        );
        return [
          ...current.filter((entry) => entry.receiver !== receiver),
          { receiver, label, controller, state, items },
        ];
      });
    const unsubscribe = controller.subscribe(publish);
    publish();
    return () => {
      unsubscribe();
      appAtomRegistry.update(inboxes, (current) =>
        current.filter((entry) => entry.controller !== controller),
      );
    };
  }, [controller, receiver, label]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- suspend the receiver long poll while the app is backgrounded
  useEffect(() => {
    if (!foreground) return;
    void controller.load();
    void controller.watchResults();
    return controller.stopResults;
  }, [controller, foreground]);
  return null;
}

export function useThreadRequests(ref: ScopedThreadRef | null, turn: ThreadTurnSubagents | null) {
  const all = useAtomValue(inboxes);
  if (!ref) return null;
  const cards = all.flatMap((inbox) =>
    inbox.items.filter((item) => fromThread(item, ref)).map((item) => card(inbox, item)),
  );
  if (cards.length) return cards;
  // Older origins publish a progress line only. It can point to Settings, never authorize
  // a decision, supply a request ID or select an environment by its display name.
  return turn?.subagents.some(
    (task) =>
      task.origin === "app_owned" &&
      task.status === "waiting" &&
      task.progress?.startsWith("Awaiting owner approval in "),
  ) ? (
    <ReviewHint />
  ) : null;
}

function ReviewHint() {
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <View className="gap-2 rounded-[20px] border border-border bg-card-alt p-3">
      <Text className="text-sm text-foreground">{gt`A remote task was waiting for approval. Check Requests for its current status and this phone’s access to the receiving computer.`}</Text>
      <Button
        label={gt`Open Requests`}
        onPress={() => openSettings(navigation, "SettingsAccess", { scope: "all" })}
      />
    </View>
  );
}

function card(inbox: Inbox, item: Item) {
  return (
    <RequestCard
      key={JSON.stringify([inbox.receiver, bindingKey(item.record)])}
      inbox={inbox}
      item={item}
    />
  );
}

export function RemoteRequestsSection({
  environments,
}: {
  environments: readonly AccessEnvironment[];
}) {
  const gt = useGT();
  const all = useAtomValue(inboxes);
  if (!environments.length) return null;
  return (
    <ListSection title={gt`Requests`} separated>
      {environments.map(({ environmentId, label, online, canWrite, scopes, read }) => {
        const inbox = all.find((entry) => entry.receiver === environmentId);
        const state = inbox?.state;
        const status = !online
          ? gt`Offline. Reconnect to review requests.`
          : read === "failed" && !scopes
            ? gt`Could not verify this phone’s permissions. Reconnect to try again.`
            : scopes && (!canWrite || !scopes.includes(AuthSettingsWriteScope))
              ? gt`Pair directly with Manage access and Change environment settings to review requests.`
              : state?.capabilities?.canDecide === false
                ? gt`Review on the receiving computer. Check its version and this device’s pairing permissions.`
                : state?.error
                  ? state.error
                  : !state?.page
                    ? gt`Checking requests…`
                    : !inbox?.items.length
                      ? gt`No pending requests.`
                      : null;
        return (
          <View key={environmentId} className="gap-2 p-3">
            <Text className="font-t3-medium text-foreground">{label}</Text>
            {status ? <Text className="text-sm text-foreground-muted">{status}</Text> : null}
            {online && canWrite && scopes?.includes(AuthSettingsWriteScope)
              ? inbox?.items.map((item) => card(inbox, item))
              : null}
            {inbox && state?.error && state.capabilities?.canDecide !== false ? (
              <Button label={gt`Refresh`} onPress={() => void inbox.controller.load()} />
            ) : null}
            {inbox && state?.page?.nextCursor ? (
              <Button
                label={gt`Load older requests`}
                disabled={state.loading}
                onPress={() => void inbox.controller.load("current", true)}
              />
            ) : null}
          </View>
        );
      })}
    </ListSection>
  );
}

type Readback = "idle" | "failed" | "missing" | "held";

// Kept outside the component: React Compiler cannot compile conditionals inside try/catch.
async function readOutcome(
  controller: PhoneReview,
  id: string,
  bindingDigest: string,
): Promise<Readback> {
  try {
    const exact = await controller.lookup(id, bindingDigest);
    if (exact?.record.status !== "held") return "idle";
    await controller.load();
    return "held";
  } catch (error) {
    return typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "item_unavailable"
      ? "missing"
      : "failed";
  }
}

function RequestCard({ inbox, item }: { inbox: Inbox; item: Item }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [readback, setReadback] = useState<Readback | "reading">("idle");
  const { controller, state } = inbox;
  const sessionId = useEnvironmentSessionId(inbox.receiver);
  const { record } = item;
  const { id, bindingDigest } = record;
  const details = requestDetails(item);
  const status = requestState(state, item);
  const operation = record.envelope.operation;
  const launch = operation === "t3_thread_launch";
  const action = launch
    ? gt`Start task`
    : operation === "t3_thread_send"
      ? gt`Send message`
      : operation;
  const reason = item.evaluator?.verdict === "hold" ? item.evaluator.reason : record.reason;
  const incomplete =
    record.category === "evaluation_unavailable" || record.category === "evaluation_interrupted";
  const description = {
    held: launch ? gt`Needs your approval to start` : gt`Needs your approval`,
    sending: gt`Sending decision…`,
    unavailable: gt`Cannot reach the receiver or verify access. Refresh before deciding.`,
    changed: gt`The receiving policy changed. Ask for a new request.`,
    missing: gt`No longer listed. Check whether it expired or was already decided.`,
    unknown: gt`Outcome unknown. Check the request without sending another decision.`,
    awaiting: gt`Approved. Waiting for the receiving computer to confirm.`,
    denied: gt`Denied`,
    cancelled: gt`Cancelled or expired`,
    failed: gt`Request failed`,
    not_created: gt`Task was not created`,
    created: gt`Task created`,
    messageRefused: gt`Task created. Initial message refused.`,
    messageUnknown: gt`Task created. Initial message unconfirmed.`,
    succeeded: gt`Request succeeded`,
  }[status];
  const decide = (decision: "approve" | "deny") =>
    void controller.mutate({ action: "decide", input: { id, bindingDigest, decision } });
  const refresh = async () => {
    setReadback("reading");
    setReadback(await readOutcome(controller, id, bindingDigest));
  };
  const dismiss = () =>
    appAtomRegistry.update(inboxes, (all) =>
      all.map((entry) =>
        entry.controller === controller
          ? {
              ...entry,
              items: entry.items.filter((row) => bindingKey(row.record) !== bindingKey(record)),
            }
          : entry,
      ),
    );
  return (
    <View className="gap-2 rounded-[20px] border border-border bg-card-alt p-3">
      <Text accessibilityLiveRegion="polite" className="font-t3-bold text-sm text-foreground">
        {description}
      </Text>
      {status === "unknown" ||
      status === "unavailable" ||
      status === "missing" ||
      status === "awaiting" ? (
        <Text className="text-sm text-warning-foreground" accessibilityLiveRegion="polite">
          {readback === "failed"
            ? gt`Could not reach the receiving computer or verify the request.`
            : readback === "missing"
              ? gt`This request expired or is no longer available.`
              : readback === "held"
                ? gt`The receiver still reports a hold. No new decision was sent.`
                : null}
        </Text>
      ) : null}
      {record.resolvedBy && sessionId && record.resolvedBy !== sessionId ? (
        <Text className="text-sm text-foreground-muted">{gt`Already decided in another session.`}</Text>
      ) : null}
      {status === "denied" && record.resolvedBy === null && record.reason ? (
        <Text className="text-sm text-warning-foreground">{record.reason}</Text>
      ) : null}
      {status === "failed" && item.dispatchResult?.message ? (
        <Text className="text-sm text-warning-foreground">{item.dispatchResult.message}</Text>
      ) : null}
      {state.error && status === "held" ? (
        <Text className="text-sm text-warning-foreground">{state.error}</Text>
      ) : null}
      <Text className="text-sm text-foreground">
        {action} · {details.source ?? gt`Connected environment`} → {inbox.label}
      </Text>
      <Text className="text-sm text-foreground-secondary">
        {details.thread ?? gt`Source thread unavailable`}
      </Text>
      {record.status === "held" ? (
        <Text className="text-xs text-foreground-muted">
          {record.envelope.target.runtimeMode} · {gt`This request only`}
        </Text>
      ) : null}
      {details.title ? (
        <Text className="font-t3-medium text-foreground">{details.title}</Text>
      ) : null}
      {record.status === "held" && incomplete ? (
        <Text className="text-sm text-warning-foreground">{gt`Screening did not finish, so this is not a finding about the request.`}</Text>
      ) : null}
      {record.status === "held" && reason ? (
        <Text className="text-sm text-warning-foreground">{reason}</Text>
      ) : null}
      {details.message ? (
        <Text
          selectable
          numberOfLines={expanded ? undefined : 3}
          className="text-sm text-foreground"
        >
          {details.message}
        </Text>
      ) : null}
      {expanded ? (
        <Text selectable className="font-mono text-xs text-foreground-secondary">
          {record.envelope.target.runtimeMode} · {record.envelope.target.interactionMode}
          {"\n"}
          {JSON.stringify(details.parameters, null, 2)}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        <Button
          label={expanded ? gt`Show less` : gt`Full request`}
          tone="text"
          onPress={() => setExpanded(!expanded)}
        />
        {status === "held" || status === "changed" ? (
          <>
            <Button label={gt`Deny`} onPress={() => decide("deny")} />
            {status === "held" ? (
              <Button label={gt`Approve`} tone="primary" onPress={() => decide("approve")} />
            ) : null}
          </>
        ) : status === "unknown" ||
          status === "missing" ||
          status === "unavailable" ||
          status === "awaiting" ? (
          <Button
            label={gt`Check outcome`}
            loading={readback === "reading"}
            onPress={() => void refresh()}
          />
        ) : status !== "sending" ? (
          <Button label={gt`Dismiss`} onPress={dismiss} />
        ) : null}
      </View>
    </View>
  );
}
