import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import type { EnvironmentId, MessageId, OrchestrationV2RunStatus } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { use, useMemo, useState } from "react";
import { Keyboard, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useOpenThreadLink } from "../../features/threads/useOpenThreadLink";
import { orchestrationEnvironment } from "../../state/orchestration";
import { mobilePreferencesAtom } from "../../state/preferences";
import { useEnvironmentThread } from "../../state/threads";
import { answerNoticeKey, EMPTY_ANSWER_RECORDS, hasDirectAnswer } from "./answerNotices";
import { OrchestratorDraftSwitchContext } from "./draftSwitchContext";
import { OrchestratorMessageSheet } from "./OrchestratorMessageSheet";
import {
  dispatcherProviderFailure,
  recentOrchestratorReceipt,
  resolveDispatcherReply,
  resolveRoutingReceiptEntry,
  type RoutingEvidence,
} from "./receipts";
import { RequestCardHeading, requestAccentRail } from "./RequestCardHeading";
import {
  originalRequestText,
  requestIdentityKey,
  resolveRequestIdentity,
  type OrchestratorMatchingVariant,
  type RequestIdentity,
} from "./requestIdentity";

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
  readonly composerVisible?: boolean;
  readonly canReadOriginal?: boolean;
  readonly variant?: OrchestratorMatchingVariant;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, id } = props.thread;
  const openThread = useOpenThreadLink(environmentId);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const detail = useEnvironmentThread(environmentId, id);
  const projection = Option.getOrUndefined(detail.data);
  const { latestSubmitted, variant = "inline" } = props;
  const receipt = useMemo(
    () => recentOrchestratorReceipt(environmentId, projection, latestSubmitted),
    [environmentId, projection, latestSubmitted],
  );
  const outcomes = useRoutingOutcomes(environmentId, receipt);
  if (!receipt) return null;
  const scope = { environmentId, threadId: id, requestId: receipt.requestId };
  const key = requestIdentityKey(scope);
  if (dismissed.has(key)) return null;
  const records = AsyncResult.isSuccess(preferences)
    ? preferences.value.mobileOrchestratorAnswers
    : undefined;
  const recoveries = AsyncResult.isSuccess(preferences)
    ? preferences.value.mobileDispatcherRecoveries
    : undefined;
  const recovery = recoveries?.find(
    (row) =>
      row.environmentId === environmentId &&
      row.threadId === id &&
      row.messageId === receipt.messageId &&
      row.routingRequestId === receipt.requestId,
  );
  const answer = records?.find((row) => answerNoticeKey(row) === key);
  const sourceMessageId =
    answer && answer.kind !== "request" ? answer.sourceMessageId : receipt.messageId;
  const projectionThreadId = projection?.thread.id;
  const projectionMessages = projection?.messages;
  const threadError = detail.error?._tag;
  const authorized =
    props.canReadOriginal !== false &&
    projectionThreadId === id &&
    detail.status !== "deleted" &&
    threadError !== "Some";
  const identity = resolveRequestIdentity(
    { ...scope, sourceMessageId },
    authorized
      ? { environmentId, threadId: id, messages: projectionMessages, recoveries }
      : undefined,
    m,
  );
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
    (failed || (completed && !sent)) && !hasDirectAnswer(records ?? EMPTY_ANSWER_RECORDS, scope);
  const status = sent
    ? gt`Dispatcher sent`
    : dispatcherStatus(receipt.status, receipt.beforeStart, gt, receipt.waitingForInput);
  const failure =
    receipt.failure ??
    dispatcherProviderFailure(receipt.run, [], props.thread.source).reason ??
    (recoveryRunId === receiptRunId ? recovery?.failure?.message : undefined);
  const failureDetail = failed ? (failure ?? gt`Failure details unavailable.`) : undefined;
  return (
    <View
      className="gap-1 rounded-2xl bg-grouped-card px-3 py-2"
      style={requestAccentRail(identity, variant)}
    >
      <View className="flex-row items-start gap-2">
        <View className="min-w-0 flex-1">
          <DispatcherReceiptReader
            key={JSON.stringify(["reader", environmentId, id, receipt.messageId])}
            environmentId={environmentId}
            title={status}
            subtitle={props.thread.title}
            identity={identity}
            variant={variant}
            composerVisible={props.composerVisible}
            getReply={() =>
              resolveDispatcherReply(
                projection,
                { threadId: id, messageId: receipt.messageId, requestId: receipt.requestId },
                receipt.run,
              )
            }
            failure={failureDetail}
            routingSummary={dispatcherRoutingSummary(
              destinations.length > 0,
              outcomes.map(({ evidence }) => evidence),
              showUnconfirmed,
              gt,
            )}
          />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Dismiss dispatcher receipt`}
          hitSlop={10}
          className="min-h-6 min-w-6 items-center justify-center active:opacity-60"
          onPress={() => setDismissed((current) => new Set([...current, key]))}
        >
          <SymbolView name="xmark" size={14} tintColorClassName="accent-icon-muted" />
        </Pressable>
      </View>
      <SentMessagePreview
        key={JSON.stringify([environmentId, id, receipt.messageId])}
        text={originalRequestText(identity, m)}
        requestId={receipt.requestId}
        runOrdinal={receipt.run?.ordinal}
        originalOrdinal={receipt.superseded?.ordinal}
      />
      {destinations.map((target) => (
        <Button
          key={JSON.stringify([target.environmentId, target.threadId])}
          label={gt`Open routed thread ${{ thread: target.threadId }}`}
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
        label={gt`Open dispatcher`}
        tone="text"
        size="compact"
        onPress={props.onOpenDispatcher}
      />
    </View>
  );
}

export function DispatcherReceiptReader(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly composerVisible?: boolean | undefined;
  readonly getReply: () => string | undefined;
  readonly failure?: string | undefined;
  readonly routingSummary?: string | undefined;
  readonly identity?: RequestIdentity;
  readonly variant?: OrchestratorMatchingVariant;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const afterEditorFlush = use(OrchestratorDraftSwitchContext);

  function openReader() {
    const show = () => {
      Keyboard.dismiss();
      setOpen(true);
    };
    if (afterEditorFlush) afterEditorFlush(show);
    else show();
  }

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.title}
        accessibilityHint={gt`Open the dispatcher receipt`}
        className="min-h-11 flex-row items-center gap-2 active:opacity-70"
        onPress={openReader}
      >
        <View className="min-w-0 flex-1 gap-1">
          <RequestCardHeading
            identity={props.identity}
            variant={props.variant}
            status={props.title}
            failed={Boolean(props.failure)}
          />
          {props.failure ? (
            <Text className="text-sm text-danger-foreground">{props.failure}</Text>
          ) : null}
        </View>
        <SymbolView name="chevron.right" size={12} tintColorClassName="accent-foreground-muted" />
      </Pressable>
      {open ? (
        <OrchestratorMessageSheet
          title={props.title}
          subtitle={props.subtitle}
          markdown={
            props.getReply() ??
            [
              gt`No finalized dispatcher reply is available for this request.`,
              props.failure?.replace(/[\\\x60*_{}[\]<>()#+\-.!|~]/g, "\\$&"),
              props.routingSummary,
            ]
              .filter(Boolean)
              .join("\n\n")
          }
          environmentId={props.environmentId}
          visible={props.composerVisible !== false}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

export function dispatcherRoutingSummary(
  hasDestination: boolean,
  outcomes: readonly (RoutingEvidence | null)[],
  showUnconfirmed: boolean,
  gt: ReturnType<typeof useGT>,
) {
  if (hasDestination || outcomes.some((outcome) => outcome?.kind === "routed")) {
    return gt`A routed destination was confirmed.`;
  }
  const details = new Set(
    outcomes.flatMap((outcome) =>
      outcome && outcome.kind !== "routed" ? [routingEvidenceDetail(outcome.kind, gt)] : [],
    ),
  );
  if (details.size > 0) return [...details].join("\n\n");
  return showUnconfirmed
    ? gt`Destination unconfirmed. Open the dispatcher for details.`
    : undefined;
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
      accessibilityLabel={gt`Sent message: ${{ message: text }}`}
      accessibilityHint={expanded ? gt`Collapses the message preview` : gt`Shows the full message`}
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
              {gt`Request ID ${{ id: requestId }}`}
            </Text>
            {runOrdinal === undefined ? null : (
              <Text className="text-sm text-foreground-muted">
                {gt`Dispatcher run #${{ ordinal: runOrdinal }}`}
              </Text>
            )}
            {originalOrdinal === undefined ? null : (
              <Text className="text-sm text-foreground-muted">
                {gt`Original queued run #${{ ordinal: originalOrdinal }}`}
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
      {gt`Destination unconfirmed. Open the dispatcher for details.`}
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
        label={gt`Open routed thread`}
        tone="text"
        size="compact"
        onPress={() => openThread(evidence.target)}
      />
    );
  }
  return (
    <Text className="text-sm text-foreground-muted">
      {routingEvidenceDetail(evidence.kind, gt)}
    </Text>
  );
}

function routingEvidenceDetail(
  kind: Exclude<RoutingEvidence["kind"], "routed">,
  gt: ReturnType<typeof useGT>,
) {
  switch (kind) {
    case "held":
      return gt`The receiving environment is holding this request for review.`;
    case "declined":
      return gt`The receiving environment declined this request.`;
    case "attach-required":
      return gt`The dispatcher needs an attached checkout. Open the dispatcher to continue.`;
    case "unknown":
      return gt`Destination delivery is unknown. Check the dispatcher before retrying.`;
  }
}

export function dispatcherStatus(
  status: OrchestrationV2RunStatus | null,
  beforeStart: boolean,
  gt: ReturnType<typeof useGT>,
  waitingForInput = false,
) {
  switch (status) {
    case "completed":
      return gt`Dispatcher finished`;
    case "failed":
      return gt`Dispatcher failed`;
    case "cancelled":
      return beforeStart ? gt`Cancelled before start` : gt`Dispatcher cancelled`;
    case "interrupted":
      return gt`Dispatcher stopped`;
    case "rolled_back":
      return gt`Dispatcher rolled back`;
    case "starting":
    case "running":
    case "waiting":
      return waitingForInput ? gt`Dispatcher needs your input` : gt`Dispatcher is working`;
    default:
      return gt`Delivered to dispatcher`;
  }
}
