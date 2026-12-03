import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, MessageId, OrchestrationV2RunStatus } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useOpenThreadLink } from "../../features/threads/useOpenThreadLink";
import { mobilePreferencesAtom } from "../../state/preferences";
import { useEnvironmentThread } from "../../state/threads";
import { useTurnItemDetail } from "../../state/queries";
import { EMPTY_ANSWER_RECORDS, hasDirectAnswer } from "./answerNotices";
import {
  observedRoutingEvidence,
  recentOrchestratorReceipt,
  type routingReceiptEntries,
} from "./receipts";

export function DispatcherReceipt(props: {
  readonly thread: EnvironmentThreadShell;
  readonly latestSubmitted: MessageId | null;
}) {
  const gt = useGT();
  const { environmentId, id } = props.thread;
  const preferences = useAtomValue(mobilePreferencesAtom);
  const detail = useEnvironmentThread(environmentId, id);
  const projection = Option.getOrUndefined(detail.data);
  const receipt = recentOrchestratorReceipt(environmentId, projection, props.latestSubmitted);
  if (!receipt) return null;
  const records = AsyncResult.isSuccess(preferences)
    ? preferences.value.mobileOrchestratorAnswers
    : undefined;
  const showUnconfirmed =
    receipt.status === "completed" &&
    !hasDirectAnswer(records ?? EMPTY_ANSWER_RECORDS, {
      environmentId,
      threadId: id,
      requestId: receipt.requestId,
    });
  const status = receipt.waitingForInput
    ? gt("Dispatcher needs your input")
    : dispatcherStatus(receipt.status, gt);
  return (
    <View className="gap-1 rounded-2xl bg-grouped-card px-3 py-2">
      <Text accessibilityLiveRegion="polite" className="font-t3-medium text-foreground">
        {status}
      </Text>
      {receipt.text.trim() ? (
        <SentMessagePreview
          key={JSON.stringify([environmentId, id, receipt.messageId])}
          text={receipt.text}
        />
      ) : (
        <Text className="text-sm text-foreground-muted">{gt("Images without a message")}</Text>
      )}
      {showUnconfirmed && receipt.entries.length === 0 ? <UnconfirmedDestination /> : null}
      {receipt.entries.map((entry) => (
        <RoutingOutcome
          key={entry.key}
          environmentId={environmentId}
          requestId={receipt.requestId}
          entry={entry}
          showUnconfirmed={showUnconfirmed}
        />
      ))}
    </View>
  );
}

function SentMessagePreview({ text }: { readonly text: string }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt("Sent message: {message}", { message: text })}
      accessibilityHint={
        expanded ? gt("Collapses the message preview") : gt("Shows the full message")
      }
      accessibilityState={{ expanded }}
      className="min-h-11 flex-row items-start gap-2 py-1 active:opacity-70"
      onPress={() => setExpanded((current) => !current)}
    >
      <Text
        className="flex-1 text-sm text-foreground-muted"
        numberOfLines={expanded ? undefined : 2}
      >
        {text}
      </Text>
      <SymbolView
        name={expanded ? "chevron.up" : "chevron.down"}
        size={12}
        tintColorClassName="accent-foreground-muted"
        style={{ marginTop: 4 }}
      />
    </Pressable>
  );
}

function UnconfirmedDestination() {
  const gt = useGT();
  return (
    <Text className="text-sm text-foreground-muted">
      {gt("Destination unconfirmed. Open the dispatcher for details.")}
    </Text>
  );
}

function RoutingOutcome(props: {
  readonly environmentId: EnvironmentId;
  readonly requestId: string;
  readonly entry: ReturnType<typeof routingReceiptEntries>[number];
  readonly showUnconfirmed: boolean;
}) {
  const gt = useGT();
  const openThread = useOpenThreadLink(props.environmentId);
  const { item } = props.entry;
  const detail = useTurnItemDetail(
    props.entry.fetch
      ? {
          environmentId: props.environmentId,
          row: {
            position: item.ordinal,
            visibility: "local",
            sourceThreadId: item.threadId,
            sourceItemId: item.id,
            item,
          },
        }
      : null,
  );
  const fetched = detail.data?.item;
  const evidence =
    props.entry.evidence ??
    (fetched?.type === "dynamic_tool" &&
    fetched.id === item.id &&
    fetched.threadId === item.threadId &&
    fetched.runId === item.runId
      ? observedRoutingEvidence(props.environmentId, props.requestId, fetched)
      : null);
  if (!evidence) return props.showUnconfirmed ? <UnconfirmedDestination /> : null;
  if (evidence.kind === "routed") {
    return (
      <Button
        label={gt("Open routed thread")}
        tone="text"
        size="compact"
        onPress={() => openThread(evidence.target)}
      />
    );
  }
  return (
    <Text className="text-sm text-foreground-muted">
      {evidence.kind === "held"
        ? gt("The receiving environment is holding this request for review.")
        : evidence.kind === "declined"
          ? gt("The receiving environment declined this request.")
          : evidence.kind === "attach-required"
            ? gt("The dispatcher needs an attached checkout. Open the dispatcher to continue.")
            : gt("Destination delivery is unknown. Check the dispatcher before retrying.")}
    </Text>
  );
}

function dispatcherStatus(status: OrchestrationV2RunStatus | null, gt: ReturnType<typeof useGT>) {
  switch (status) {
    case "completed":
      return gt("Dispatcher finished");
    case "failed":
      return gt("Dispatcher failed");
    case "cancelled":
    case "interrupted":
    case "rolled_back":
      return gt("Dispatcher stopped");
    case "starting":
    case "running":
    case "waiting":
      return gt("Dispatcher is working");
    default:
      return gt("Delivered to dispatcher");
  }
}
