import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import type { EnvironmentId, MessageId, OrchestrationV2RunStatus } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useOpenThreadLink } from "../../features/threads/useOpenThreadLink";
import { orchestrationEnvironment } from "../../state/orchestration";
import { mobilePreferencesAtom } from "../../state/preferences";
import { useEnvironmentThread } from "../../state/threads";
import { EMPTY_ANSWER_RECORDS, hasDirectAnswer } from "./answerNotices";
import {
  dispatcherProviderFailure,
  recentOrchestratorReceipt,
  resolveRoutingReceiptEntry,
  type RoutingEvidence,
} from "./receipts";

function useRoutingOutcomes(
  environmentId: EnvironmentId,
  receipt: ReturnType<typeof recentOrchestratorReceipt>,
) {
  const outcomes = useMemo(
    () =>
      Atom.make((get) => {
        if (!receipt) return [];
        return receipt.entries.map((entry) => {
          const { item } = entry;
          const detail = entry.fetch
            ? AsyncResult.getOrElse(
                get(
                  orchestrationEnvironment.turnItem({
                    environmentId,
                    input: {
                      threadId: item.threadId,
                      itemId: item.id,
                      revision: turnItemDetailRevision(item),
                    },
                  }),
                ),
                () => null,
              )
            : null;
          return {
            key: entry.key,
            evidence: resolveRoutingReceiptEntry(
              environmentId,
              receipt.requestId,
              entry,
              detail?.item,
            ),
          };
        });
      }),
    [environmentId, receipt],
  );
  return useAtomValue(outcomes);
}

export function DispatcherReceipt(props: {
  readonly thread: EnvironmentThreadShell;
  readonly latestSubmitted: MessageId | null;
  readonly onOpenDispatcher: () => void;
}) {
  const gt = useGT();
  const { environmentId, id } = props.thread;
  const openThread = useOpenThreadLink(environmentId);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const detail = useEnvironmentThread(environmentId, id);
  const projection = Option.getOrUndefined(detail.data);
  const { latestSubmitted } = props;
  const receipt = useMemo(
    () => recentOrchestratorReceipt(environmentId, projection, latestSubmitted),
    [environmentId, projection, latestSubmitted],
  );
  const outcomes = useRoutingOutcomes(environmentId, receipt);
  if (!receipt) return null;
  const records = AsyncResult.isSuccess(preferences)
    ? preferences.value.mobileOrchestratorAnswers
    : undefined;
  const recovery = AsyncResult.isSuccess(preferences)
    ? preferences.value.mobileDispatcherRecoveries?.find(
        (row) =>
          row.environmentId === environmentId &&
          row.threadId === id &&
          row.messageId === receipt.messageId &&
          row.routingRequestId === receipt.requestId,
      )
    : undefined;
  const failed = receipt.status === "failed";
  const completed = receipt.status === "completed";
  const recoveryRunId = recovery?.runId;
  const receiptRunId = receipt.run?.id;
  const destinations = recovery?.destinations ?? [];
  const sent =
    completed &&
    (outcomes.some(({ evidence }) => evidence?.kind === "routed") ||
      (recoveryRunId === receiptRunId && destinations.length > 0));
  const showUnconfirmed =
    (failed || (completed && !sent)) &&
    !hasDirectAnswer(records ?? EMPTY_ANSWER_RECORDS, {
      environmentId,
      threadId: id,
      requestId: receipt.requestId,
    });
  const status = sent
    ? gt("Dispatcher sent")
    : dispatcherStatus(receipt.status, receipt.beforeStart, gt, receipt.waitingForInput);
  const failure =
    receipt.failure ??
    dispatcherProviderFailure(receipt.run, [], props.thread.source).reason ??
    (recoveryRunId === receiptRunId ? recovery?.failure?.message : undefined);
  return (
    <View className="gap-1 rounded-2xl bg-grouped-card px-3 py-2">
      <Text
        accessibilityLiveRegion="polite"
        className={
          failed ? "font-t3-medium text-danger-foreground" : "font-t3-medium text-foreground"
        }
      >
        {status}
      </Text>
      <SentMessagePreview
        key={JSON.stringify([environmentId, id, receipt.messageId])}
        text={receipt.text.trim() ? receipt.text : gt("Attachments without a message")}
        requestId={receipt.requestId}
        runOrdinal={receipt.run?.ordinal}
        originalOrdinal={receipt.superseded?.ordinal}
      />
      {failed ? (
        <Text className="text-sm text-danger-foreground">
          {failure ?? gt("Failure details unavailable.")}
        </Text>
      ) : null}
      {destinations.map((target) => (
        <Button
          key={JSON.stringify([target.environmentId, target.threadId])}
          label={gt("Open routed thread {thread}", { thread: target.threadId })}
          size="compact"
          tone="text"
          onPress={() => openThread(target)}
        />
      ))}
      {showUnconfirmed && (failed || outcomes.length === 0) ? <UnconfirmedDestination /> : null}
      {outcomes.map(({ key, evidence }) => (
        <RoutingOutcome
          key={key}
          environmentId={environmentId}
          evidence={evidence}
          showUnconfirmed={showUnconfirmed && !failed}
          destinations={destinations}
        />
      ))}
      <Button
        label={gt("Open dispatcher")}
        tone="text"
        size="compact"
        onPress={props.onOpenDispatcher}
      />
    </View>
  );
}

function SentMessagePreview({
  text,
  requestId,
  runOrdinal,
  originalOrdinal,
}: {
  readonly text: string;
  readonly requestId: string;
  readonly runOrdinal: number | undefined;
  readonly originalOrdinal: number | undefined;
}) {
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
      <View className="flex-1 gap-1">
        <Text className="text-sm text-foreground-muted" numberOfLines={expanded ? undefined : 2}>
          {text}
        </Text>
        {expanded ? (
          <>
            <Text selectable className="text-sm text-foreground-muted">
              {gt("Request ID {id}", { id: requestId })}
            </Text>
            {runOrdinal === undefined ? null : (
              <Text className="text-sm text-foreground-muted">
                {gt("Dispatcher run #{ordinal}", { ordinal: runOrdinal })}
              </Text>
            )}
            {originalOrdinal === undefined ? null : (
              <Text className="text-sm text-foreground-muted">
                {gt("Original queued run #{ordinal}", { ordinal: originalOrdinal })}
              </Text>
            )}
          </>
        ) : null}
      </View>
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
  readonly evidence: RoutingEvidence | null;
  readonly showUnconfirmed: boolean;
  readonly destinations: readonly { environmentId: EnvironmentId; threadId: string }[];
}) {
  const gt = useGT();
  const openThread = useOpenThreadLink(props.environmentId);
  const { evidence } = props;
  if (!evidence) return props.showUnconfirmed ? <UnconfirmedDestination /> : null;
  if (evidence.kind === "routed") {
    if (
      props.destinations.some(
        (row) =>
          row.environmentId === evidence.target.environmentId &&
          row.threadId === evidence.target.threadId,
      )
    )
      return null;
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

export function dispatcherStatus(
  status: OrchestrationV2RunStatus | null,
  beforeStart: boolean,
  gt: ReturnType<typeof useGT>,
  waitingForInput = false,
) {
  switch (status) {
    case "completed":
      return gt("Dispatcher finished");
    case "failed":
      return gt("Dispatcher failed");
    case "cancelled":
      return beforeStart ? gt("Cancelled before start") : gt("Dispatcher cancelled");
    case "interrupted":
      return gt("Dispatcher interrupted");
    case "rolled_back":
      return gt("Dispatcher rolled back");
    case "starting":
    case "running":
    case "waiting":
      return waitingForInput ? gt("Dispatcher needs your input") : gt("Dispatcher is working");
    default:
      return gt("Delivered to dispatcher");
  }
}
