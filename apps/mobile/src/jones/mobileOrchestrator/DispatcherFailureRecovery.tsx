import { useAtomValue } from "@effect/atom-react";
import {
  readPreparedThreadTurnDeliveryEvidence,
  threadTurnDeliveryStatus,
} from "@t3tools/client-runtime/jones/deliveryEvidence";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import {
  Fragment,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { useThreadShell } from "../../state/entities";
import { mobilePreferencesAtom } from "../../state/preferences";
import {
  environmentThreadDetails,
  threadEnvironment,
  useEnvironmentThread,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadOutboxMessages } from "../../state/use-thread-outbox";
import {
  deriveMobileDispatcherFailure,
  dispatcherDeferredWork,
  dispatcherEnvelopeMetadata,
  dispatcherRecoveryKey,
  dispatcherRoutingCalls,
  dispatcherRoutingOutcome,
  isFinishedRecordIdleInProjection,
  observeDispatcherRequest,
  settleDispatcherRetry,
  type DispatcherRecovery,
  type DispatcherRecoveryTarget,
} from "./dispatcherFailure";
import {
  ProjectedDispatcherFailure,
  SendAgainNote,
  type ProjectedDispatcherNotice,
} from "./ProjectedDispatcherFailure";
import { answerNoticeKey, type AnswerNotice } from "./answerNotices";
import { resolveRequestIdentity } from "./requestIdentity";
import { MOBILE_UI_INGRESS_PROVENANCE } from "@t3tools/client-runtime/jones/message-origins";
import { nextDispatcherPreamble } from "./dispatcherPreamble";
import { updateDispatcherRecoveries } from "./dispatcherRecoveryStore";
import { orchestratorRequest, recoverOrchestratorDraft } from "./draft";
import {
  confirmedDestinations,
  dispatcherFallbackAction,
  DispatcherReceipt,
  useRoutingOutcomes,
  type DispatcherReceiptProps,
} from "./DispatcherReceipt";
import {
  DispatcherRequestNotice,
  dispatcherIssueDetail,
  dispatcherIssueTitle,
} from "./DispatcherRequestNotice";
import {
  dispatcherNoticeKey,
  dispatcherNoticePresentation,
  dispatcherRecoveryNoticeRequest,
  latestDispatcherRecoveries,
} from "./dispatcherNoticePresentation";
import {
  recentOrchestratorReceipt,
  resolveDispatcherReply,
  routingReceiptEntries,
} from "./receipts";
import { useDispatcherResend } from "./useDispatcherResend";

interface RetryDispatcher extends ScopedThreadRef {
  readonly modelSelection: ModelSelection;
  readonly modelSelectionExplicit: boolean;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

interface RecoveryActions {
  readonly composerVisible?: boolean;
  readonly recoveryTargets?: readonly DispatcherRecoveryTarget[] | undefined;
  readonly rotationPending?: boolean | undefined;
  readonly rotationBusy?: boolean | undefined;
  readonly onRetryRotation?: (() => void) | undefined;
  readonly onUseManualThread?: (() => void) | undefined;
  readonly onRotateDispatcher?: ((target: DispatcherRecoveryTarget) => void) | undefined;
  readonly retryDispatcher: () => RetryDispatcher | null;
  readonly onChangeModel: (ref: ScopedThreadRef) => void;
  readonly onChangeDispatcher: () => void;
  readonly onOpenDispatcher: (ref: ScopedThreadRef) => void;
}

export function DispatcherFailureRecovery(
  props: RecoveryActions & {
    readonly receipt?: DispatcherReceiptProps | undefined;
    readonly answers?: readonly AnswerNotice[] | undefined;
    readonly renderAnswer?: ((answer: AnswerNotice) => ReactNode) | undefined;
  },
) {
  const gt = useGT();
  const [showReceipts, setShowReceipts] = useState(false);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const receipt = props.receipt;
  const detail = useEnvironmentThread(
    receipt?.thread.environmentId ?? null,
    receipt?.thread.id ?? null,
  );
  const projection = Option.getOrUndefined(detail.data);
  const outbox = useThreadOutboxMessages();
  if (!AsyncResult.isSuccess(preferences)) return null;

  // The answer owns the request's dismissal, even after the answer itself leaves the list.
  const dismissedAnswers = new Set(
    preferences.value.mobileOrchestratorAnswers
      ?.filter((answer) => answer.kind === "dismissed")
      .map(answerNoticeKey),
  );
  const scopes = new Set<string>();
  const answersByScope = new Map<string, AnswerNotice[]>();
  for (const answer of props.answers ?? []) {
    const scope = scopedThreadKey(
      EnvironmentId.make(answer.environmentId),
      ThreadId.make(answer.threadId),
    );
    scopes.add(scope);
    const scopedAnswers = answersByScope.get(scope);
    if (scopedAnswers) scopedAnswers.push(answer);
    else answersByScope.set(scope, [answer]);
  }

  const recordsByScope = new Map<string, DispatcherRecovery[]>();
  for (const record of latestDispatcherRecoveries(
    preferences.value.mobileDispatcherRecoveries ?? [],
  )) {
    const key = scopedThreadKey(record.environmentId, record.threadId);
    scopes.add(key);
    const scopedRecords = recordsByScope.get(key);
    if (scopedRecords) scopedRecords.push(record);
    else recordsByScope.set(key, [record]);
  }
  const projectedTargets = new Map(
    props.recoveryTargets?.map((target) => {
      const key = scopedThreadKey(target.environmentId, target.threadId);
      scopes.add(key);
      return [key, target] as const;
    }),
  );
  const receiptScope = receipt
    ? scopedThreadKey(receipt.thread.environmentId, receipt.thread.id)
    : null;
  if (receiptScope) scopes.add(receiptScope);

  // A restored answer may predate both the latest submission and the local recovery log.
  // Use the same request selection for the disclosure and the cards it reveals.
  const candidates: NonNullable<ReturnType<typeof recentOrchestratorReceipt>>[] = [];
  if (receipt && receiptScope && projection?.thread.id === receipt.thread.id) {
    const environmentId = receipt.thread.environmentId;
    const claimed = new Set(
      recordsByScope
        .get(receiptScope)
        ?.filter((record) => record.dismissed)
        .map((record) => record.routingRequestId),
    );
    const latest = recentOrchestratorReceipt(
      environmentId,
      projection,
      receipt.latestSubmitted,
      "request",
    );
    if (latest && !claimed.has(latest.requestId)) {
      candidates.push(latest);
      claimed.add(latest.requestId);
    }
    for (const answer of answersByScope.get(receiptScope) ?? []) {
      if (claimed.has(answer.requestId)) continue;
      const paired = recentOrchestratorReceipt(
        environmentId,
        projection,
        null,
        "request",
        answer.requestId,
      );
      if (paired) candidates.push(paired);
    }
  }
  const hasReceipts =
    candidates.some(
      (candidate) =>
        receipt &&
        !dismissedAnswers.has(
          dispatcherNoticeKey({
            environmentId: receipt.thread.environmentId,
            threadId: receipt.thread.id,
            requestId: candidate.requestId,
          }),
        ) &&
        candidate.status === "completed" &&
        !candidate.waitingForInput &&
        candidate.entries.length > 0 &&
        candidate.entries.every(
          (entry) => entry.evidence?.kind === "routed" || entry.fetch || entry.unattributed,
        ) &&
        candidate.entries.some((entry) => entry.evidence?.kind === "routed" || entry.fetch),
    ) ||
    [...recordsByScope.values()].some((records) =>
      records.some(
        (record) =>
          !record.dismissed &&
          !record.attention &&
          !record.retry &&
          !record.failure &&
          record.terminalStatus === "completed" &&
          !dismissedAnswers.has(dispatcherNoticeKey(dispatcherRecoveryNoticeRequest(record))) &&
          record.destinations?.length,
      ),
    );
  const heldScopes = new Set<string>();
  for (const target of props.recoveryTargets ?? []) {
    for (const held of target.slot?.heldRequests ?? []) {
      heldScopes.add(scopedThreadKey(target.environmentId, held.threadId));
    }
  }
  const cards = [...scopes].map((scope) => {
    const records = recordsByScope.get(scope) ?? [];
    const target = projectedTargets.get(scope);
    const scopedReceipt = receiptScope === scope ? receipt : undefined;
    // Retired scopes (rotated-out historical Dispatchers outside the active receipt and
    // recovery/held targets) must not open live thread subscriptions for finished records.
    const retiredScope = scope !== receiptScope && !target && !heldScopes.has(scope);
    const renderRequests = (projected?: ProjectedDispatcherNotice) => (
      <DispatcherScopeRequests
        actions={{ ...props, showReceipts }}
        candidates={scopedReceipt ? candidates : []}
        projection={scopedReceipt ? projection : undefined}
        retiredScope={retiredScope}
        answers={answersByScope.get(scope) ?? []}
        dismissedAnswers={dismissedAnswers}
        records={records}
        receipt={scopedReceipt}
        projected={projected}
        outboxIds={new Set(outbox[scope]?.map((row) => row.messageId))}
        renderAnswer={props.renderAnswer}
      />
    );

    return target ? (
      <ProjectedDispatcherFailure
        key={scope}
        target={target}
        localRecords={records}
        composerVisible={props.composerVisible}
        onChangeModel={props.onChangeModel}
        onOpenDispatcher={scopedReceipt ? undefined : props.onOpenDispatcher}
        onRotateDispatcher={props.onRotateDispatcher}
        onUseManualThread={props.onUseManualThread}
        rotationBusy={props.rotationBusy}
        rotationPending={props.rotationPending}
        onRetryRotation={props.onRetryRotation}
        renderRequests={renderRequests}
      />
    ) : (
      <Fragment key={scope}>{renderRequests()}</Fragment>
    );
  });
  return (
    <>
      {hasReceipts ? (
        <Button
          label={showReceipts ? gt`Hide receipts` : gt`Routing receipts`}
          tone="text"
          size="compact"
          onPress={() => setShowReceipts(!showReceipts)}
        />
      ) : null}
      {cards}
    </>
  );
}

/** Its run completed and its saved record holds nothing left to show or retry. */
function isFinishedRecovery(record: DispatcherRecovery) {
  return (
    record.terminalStatus === "completed" &&
    !record.attention &&
    !record.retry &&
    !record.failure &&
    record.runId !== undefined
  );
}

function DispatcherScopeRequests({
  candidates,
  projection,
  retiredScope,
  actions,
  answers,
  dismissedAnswers,
  records,
  receipt,
  projected,
  outboxIds,
  renderAnswer,
}: {
  readonly actions: RecoveryActions & { readonly showReceipts: boolean };
  readonly candidates: readonly NonNullable<ReturnType<typeof recentOrchestratorReceipt>>[];
  readonly projection: OrchestrationV2ThreadProjection | undefined;
  readonly retiredScope: boolean;
  readonly answers: readonly AnswerNotice[];
  readonly dismissedAnswers: ReadonlySet<string>;
  readonly records: readonly DispatcherRecovery[];
  readonly receipt: DispatcherReceiptProps | undefined;
  readonly projected: ProjectedDispatcherNotice | undefined;
  readonly outboxIds: ReadonlySet<MessageId>;
  readonly renderAnswer: ((answer: AnswerNotice) => ReactNode) | undefined;
}) {
  const environmentId = receipt?.thread.environmentId;
  const threadId = receipt?.thread.id;
  const [cardsWithErrors, setCardsWithErrors] = useState<ReadonlySet<string>>(() => new Set());
  const keepCard = useCallback(
    (key: string) => setCardsWithErrors((keys) => (keys.has(key) ? keys : new Set(keys).add(key))),
    [],
  );
  const groups = new Map<string, ReactNode[]>();
  for (const answer of answers) {
    groups.set(answerNoticeKey(answer), [
      <Fragment key="answer">{renderAnswer?.(answer)}</Fragment>,
    ]);
  }
  const answered = new Set(groups.keys());
  function receiptVisibility(key: string) {
    const dismissed = dismissedAnswers.has(key);
    return {
      answered: answered.has(key) || dismissed,
      showReceipts: actions.showReceipts && !dismissed,
    };
  }

  function addDispatcher(key: string, node: ReactNode) {
    const group = groups.get(key);
    if (group) group.push(node);
    else groups.set(key, [node]);
  }

  if (projected?.requestKey) addDispatcher(projected.requestKey, projected.card);
  const claimed = new Set(projected?.requestKey ? [projected.requestKey] : []);
  for (const record of records) {
    const key = dispatcherNoticeKey(dispatcherRecoveryNoticeRequest(record));
    claimed.add(key);
    const recoveryKey = dispatcherRecoveryKey(record);
    // A finished request draws nothing until loaded work concerns it (such as a later run
    // routing/refusing it) or receipts are toggled open. Retired scopes stay idle while
    // closed so rotated Dispatcher threads do not keep live subscriptions open.
    const idle =
      isFinishedRecovery(record) &&
      !cardsWithErrors.has(recoveryKey) &&
      !receiptVisibility(key).showReceipts &&
      (retiredScope || isFinishedRecordIdleInProjection(record, projection));
    if (!record.dismissed && !idle) {
      addDispatcher(
        key,
        <DispatcherFailureCard
          key={recoveryKey}
          record={record}
          onError={keepCard}
          {...actions}
          {...receiptVisibility(key)}
          receipt={receipt}
          suppressPresentation={outboxIds.has(record.messageId) || projected?.requestKey === key}
        />,
      );
    }
  }

  if (receipt && environmentId && threadId && projection?.thread.id === threadId) {
    for (const candidate of candidates) {
      const key = dispatcherNoticeKey({ environmentId, threadId, requestId: candidate.requestId });
      if (claimed.has(key) || outboxIds.has(candidate.messageId)) continue;
      claimed.add(key);
      addDispatcher(
        key,
        <DispatcherReceipt
          key="receipt"
          {...receipt}
          {...receiptVisibility(key)}
          receipt={candidate}
          projection={projection}
        />,
      );
    }
  }

  return (
    <>
      {projected && !projected.requestKey ? projected.card : null}
      {[...groups].map(([key, nodes]) => (
        <Fragment key={key}>{nodes}</Fragment>
      ))}
    </>
  );
}

function DispatcherFailureCard({
  record,
  receipt: fallback,
  suppressPresentation,
  answered,
  showReceipts,
  onError,
  ...actions
}: RecoveryActions & {
  readonly record: DispatcherRecovery;
  readonly onError: (key: string) => void;
  readonly receipt: DispatcherReceiptProps | undefined;
  readonly suppressPresentation: boolean;
  readonly answered: boolean;
  readonly showReceipts: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const thread = useThreadShell(record);
  const state = useEnvironmentThread(record.environmentId, record.threadId);
  const projection = Option.isSome(state.data) ? state.data.value : undefined;
  const observation = observeDispatcherRequest(record, projection, thread?.source);
  const { calls, receipt, entries } = useMemo(() => {
    const calls = dispatcherRoutingCalls(record, projection);
    const candidateReceipt = recentOrchestratorReceipt(
      record.environmentId,
      projection,
      record.messageId,
    );
    const receipt =
      candidateReceipt?.requestId === record.routingRequestId ? candidateReceipt : null;
    const entries =
      receipt?.entries ??
      routingReceiptEntries(record.environmentId, record.routingRequestId, calls).map((entry) => ({
        ...entry,
        unattributed: entry.evidence === null,
      }));
    return { calls, receipt, entries };
  }, [record, projection]);
  const routing = useRoutingOutcomes(record.environmentId, record.routingRequestId, entries);
  const destinations = confirmedDestinations(routing, record.destinations);
  const routingObserved = calls.length > 0;
  const deferredWork = dispatcherDeferredWork(record, projection);
  const outcome = dispatcherRoutingOutcome(
    record,
    calls,
    observation?.failedBeforeStart === true &&
      deferredWork.length === 0 &&
      !state.history.hasMoreHistory,
  );
  const destinationCount = destinations.length;
  const runId = observation?.runId;
  const failure = observation?.failure;
  const runStatus = observation?.run?.status;
  const terminalStatus =
    runStatus === "completed" ||
    runStatus === "cancelled" ||
    runStatus === "interrupted" ||
    runStatus === "rolled_back"
      ? runStatus
      : undefined;
  const attachments = observation?.message?.attachments;
  const retainedFailure =
    runId === undefined || runId === record.runId ? record.failure : undefined;
  const displayedFailure = failure ?? retainedFailure;
  const persistedStatus =
    runId === undefined || runId === record.runId ? record.terminalStatus : undefined;
  const status = runStatus ?? persistedStatus ?? null;
  const observedPresentation = dispatcherNoticePresentation({
    status,
    failed: displayedFailure !== undefined,
    needsInput: receipt?.waitingForInput === true,
    retryUnconfirmed: record.retry !== undefined,
    routing,
    routingUnconfirmed:
      routing.includes(null) || (destinations.length === 0 && deferredWork.length > 0),
  });
  const observedIssue =
    observedPresentation.tile === "issue" ? observedPresentation.issue : undefined;
  const attention =
    observedIssue !== "failed" && observedIssue !== "stopped" ? observedIssue : undefined;
  const retainedAttention =
    runStatus === undefined && (runId === undefined || runId === record.runId)
      ? record.attention
      : undefined;
  const presentation =
    observedPresentation.tile !== "issue" && retainedAttention
      ? ({ tile: "issue", issue: retainedAttention } as const)
      : observedPresentation;
  const recoveryTarget = actions.recoveryTargets?.find(
    (target) =>
      target.environmentId === record.environmentId && target.threadId === record.threadId,
  );
  const key = dispatcherRecoveryKey(record);
  const editRecord = useCallback(
    (
      edit: (
        current: DispatcherRecovery,
      ) => DispatcherRecovery | readonly DispatcherRecovery[] | null,
    ) =>
      updateDispatcherRecoveries((records) =>
        records.flatMap((current) => {
          if (current.dismissed || dispatcherRecoveryKey(current) !== key) return [current];
          const next = edit(current);
          return next ?? [];
        }),
      ),
    [key],
  );

  const [busy, setBusy] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const prepare = useAtomCommand(threadEnvironment.prepareTurn);
  const dispatch = useAtomCommand(threadEnvironment.dispatchPreparedTurn);
  const loadHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    reportFailure: false,
  });

  const historyInFlight = useRef(false);
  const [checking, setChecking] = useState(false);
  const [requestedCheck, setRequestedCheck] = useState(false);
  const missingOriginal =
    state.history.hasMoreHistory && state.history.historyCursor !== null && !observation?.message;
  const canCheck =
    state.status === "live" &&
    projection?.thread.id === record.threadId &&
    (deferredWork.length > 0 || (missingOriginal && !destinationCount));
  const [historyError, setHistoryError] = useState(false);

  async function loadRoutingHistory(manual: boolean) {
    const input = { environmentId: record.environmentId, input: { threadId: record.threadId } };
    const results = await Promise.all([
      ...(state.history.hasMoreHistory && deferredWork.length === 0
        ? [loadHistory({ ...input, input: { ...input.input, throughEntryId: record.messageId } })]
        : []),
      ...deferredWork.map((workAnchorId) =>
        loadHistory({ ...input, input: { ...input.input, workAnchorId } }),
      ),
    ]);
    return results.some(
      (result) =>
        result._tag === "Failure" ||
        result.value._tag === "error" ||
        (manual && result.value._tag !== "loaded"),
    );
  }

  function checkRouting(manual = false) {
    if (historyInFlight.current || state.history.loading || (manual && !canCheck)) return;
    historyInFlight.current = true;
    setRequestedCheck(manual);
    setChecking(true);
    setHistoryError(false);
    return loadRoutingHistory(manual)
      .then(setHistoryError)
      .catch(() => setHistoryError(true))
      .finally(() => {
        historyInFlight.current = false;
        setChecking(false);
      });
  }

  // An accepted request can outlive the bounded snapshot window while mobile is away.
  const checkedHistory = useRef(false);
  const settled = isFinishedRecovery(record) && attention === undefined;
  const restoreEarlier = useEffectEvent(checkRouting);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores the original accepted message and run after a bounded snapshot
  useEffect(() => {
    if (
      runId ||
      settled ||
      state.status !== "live" ||
      !state.history.hasMoreHistory ||
      state.history.loading ||
      checkedHistory.current
    )
      return;
    checkedHistory.current = true;
    void restoreEarlier();
  }, [runId, settled, state.status, state.history.hasMoreHistory, state.history.loading]);

  const hasError = storageError || historyError || retryError !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the list keeps a card that shows an error of its own
  useEffect(() => {
    if (hasError) onError(key);
  }, [hasError, key, onError]);

  const failureMessage = failure?.message;
  const failed = failure !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- commits correlated dispatcher evidence to the device's serialized store
  useEffect(() => {
    if (state.status !== "live") return;
    const needsSave =
      (runId !== undefined && record.runId !== runId) ||
      (attachments !== undefined && record.attachments === undefined) ||
      (runStatus !== undefined &&
        (terminalStatus !== record.terminalStatus || attention !== record.attention)) ||
      (routingObserved && !record.routingObserved) ||
      destinationCount !== (record.destinations?.length ?? 0) ||
      (failed &&
        (record.failure === undefined ||
          (failureMessage !== undefined && record.failure.message !== failureMessage)));
    if (!needsSave) return;
    void editRecord((current) => {
      return {
        ...current,
        ...(runId === undefined ? {} : { runId }),
        ...(attachments === undefined
          ? {}
          : { attachments, attachmentIds: attachments.map(({ id }) => id) }),
        ...(routingObserved ? { routingObserved: true } : {}),
        ...(runStatus === undefined ? {} : { terminalStatus, attention }),
        ...(destinationCount === 0
          ? {}
          : {
              destinations: confirmedDestinations(routing, current.destinations),
            }),
        ...(failed
          ? {
              failure: {
                message:
                  failureMessage ??
                  (runId === current.runId ? current.failure?.message : undefined),
              },
            }
          : runId !== undefined && runId !== current.runId
            ? { failure: undefined }
            : {}),
      };
    }).then(
      () => setStorageError(false),
      () => setStorageError(true),
    );
  }, [
    record,
    state.status,
    runId,
    attachments,
    routingObserved,
    destinationCount,
    routing,
    runStatus,
    terminalStatus,
    attention,
    editRecord,
    failed,
    failureMessage,
  ]);

  const retryTarget = actions.retryDispatcher();
  const retry = record.retry;
  const retryState = useEnvironmentThread(retry?.environmentId ?? null, retry?.threadId ?? null);
  const retryRecord = useMemo(
    (): DispatcherRecovery | null =>
      retry
        ? {
            ...retry,
            text: record.text,
            attachmentIds: record.attachmentIds,
            attachmentNames: record.attachmentNames,
          }
        : null,
    [retry, record.text, record.attachmentIds, record.attachmentNames],
  );
  const retryConfirmed =
    retryRecord !== null &&
    retryState.status === "live" &&
    observeDispatcherRequest(retryRecord, Option.getOrUndefined(retryState.data)) !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a matching server message proves a retry whose response was lost
  useEffect(() => {
    if (retryConfirmed && retryRecord) {
      void editRecord((current) =>
        current.retry?.messageId === retryRecord.messageId
          ? settleDispatcherRetry(current, retryRecord)
          : current,
      ).catch(() => setStorageError(true));
    }
  }, [retryConfirmed, retryRecord, editRecord]);

  const usableAttachments = attachments ?? record.attachments;
  const attachmentsAvailable =
    record.attachmentNames.length === 0 ||
    (retryTarget?.environmentId === record.environmentId &&
      usableAttachments?.length === record.attachmentNames.length);
  const canRetry =
    outcome.canRetry &&
    state.status === "live" &&
    attachmentsAvailable &&
    retryTarget !== null &&
    !record.retry &&
    record.runId === runId &&
    record.failure !== undefined;

  async function retryRequest() {
    const target = actions.retryDispatcher();
    if (!target || !canRetry || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setRetryError(null);
    await sendRetry(target)
      .catch(() => setStorageError(true))
      .finally(() => {
        inFlight.current = false;
        setBusy(false);
      });
  }

  async function sendRetry(target: RetryDispatcher) {
    let claimed = false;
    const metadata = makeQueuedMessageMetadata();
    const identity = {
      environmentId: target.environmentId,
      threadId: target.threadId,
      messageId: MessageId.make(metadata.messageId),
      routingRequestId: record.routingRequestId,
    };
    const legacy = dispatcherEnvelopeMetadata(observation?.message?.text ?? record.text);
    const answerReply = record.answerReply ?? legacy.answerReply;
    const rawText = recoverOrchestratorDraft(record.text);
    const readPreamble = () => nextDispatcherPreamble(target, { includeOutbox: false });
    let preamble = (record.preamble ?? legacy.preamble) === "full" ? "full" : await readPreamble();
    const prepareRetry = (text: string) =>
      prepare({
        environmentId: target.environmentId,
        input: {
          threadId: target.threadId,
          creationSource: "mobile",
          ingressProvenance: MOBILE_UI_INGRESS_PROVENANCE,
          commandId: CommandId.make(metadata.commandId),
          createdAt: metadata.createdAt,
          message: {
            messageId: identity.messageId,
            role: "user",
            text,
            attachments: usableAttachments ?? [],
          },
          modelSelection: target.modelSelection,
          modelSelectionExplicit: target.modelSelectionExplicit,
          runtimeMode: target.runtimeMode,
          interactionMode: target.interactionMode,
          dispatchMode: "queue",
          allowQueuedToolBoundaryDelivery: false,
          resendAfterSocketLoss: false,
        },
      });
    const makeText = () =>
      orchestratorRequest(rawText, identity.routingRequestId, answerReply, preamble);
    let text = makeText();
    if (text.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
      setRetryError(gt`The recovered request is too long to send.`);
      return;
    }
    let prepared = await prepareRetry(text);
    if (prepared._tag === "Success" && preamble === "short" && (await readPreamble()) === "full") {
      preamble = "full";
      text = makeText();
      if (text.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
        setRetryError(gt`The recovered request is too long to send.`);
        return;
      }
      prepared = await prepareRetry(text);
    }
    if (prepared._tag !== "Success") {
      setRetryError(gt`Could not prepare the dispatcher retry.`);
      return;
    }
    const next = { ...identity, preamble, ...(answerReply ? { answerReply } : {}) };
    const stillSafe = () => {
      const live: EnvironmentThreadState = appAtomRegistry.get(
        environmentThreadDetails.stateAtom(record),
      );
      const original = Option.getOrUndefined(live.data);
      return (
        live.status === "live" &&
        dispatcherRoutingOutcome(
          record,
          dispatcherRoutingCalls(record, original),
          observeDispatcherRequest(record, original)?.failedBeforeStart === true &&
            dispatcherDeferredWork(record, original).length === 0,
        ).canRetry
      );
    };
    if (!stillSafe()) return;
    await editRecord((current) => {
      if (!current.failure || current.retry || current.routingObserved) return current;
      claimed = true;
      return { ...current, retry: next };
    });
    if (!claimed) return;
    const currentTarget = actions.retryDispatcher();
    const result =
      stillSafe() &&
      currentTarget?.environmentId === target.environmentId &&
      currentTarget.threadId === target.threadId
        ? await dispatch({ environmentId: target.environmentId, input: prepared.value })
        : null;
    const status =
      result === null
        ? "rejected"
        : result._tag === "Success"
          ? "accepted"
          : threadTurnDeliveryStatus(
              readPreparedThreadTurnDeliveryEvidence(
                squashAtomCommandFailure(result),
                prepared.value,
              ),
            );
    if (status === "rejected") {
      await editRecord((current) =>
        current.retry?.messageId === next.messageId ? { ...current, retry: undefined } : current,
      );
      setRetryError(gt`The retry was not delivered. Check the dispatcher and try again.`);
    } else if (status === "accepted") {
      await editRecord((current) =>
        current.retry?.messageId === next.messageId
          ? settleDispatcherRetry(current, {
              ...next,
              text: rawText,
              attachmentIds: current.attachmentIds,
              attachmentNames: current.attachmentNames,
            })
          : current,
      );
    }
  }

  const startedFailure =
    recoveryTarget && failed && !record.retry && !record.sentAgain && !record.routingObserved
      ? deriveMobileDispatcherFailure(recoveryTarget, projection, state.status === "live")
      : null;
  const sendAgain =
    startedFailure?.sendAgainId &&
    startedFailure.message?.id === record.messageId &&
    destinationCount === 0 &&
    calls.length === 0
      ? startedFailure
      : null;
  const { canResend, resend } = useDispatcherResend(
    recoveryTarget ?? { ...record, slot: undefined, canOperate: false },
    sendAgain,
  );

  async function sendRequestAgain() {
    const messageId = sendAgain?.sendAgainId;
    if (!messageId || !sendAgain.message || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setRetryError(null);
    await deliverAgain(messageId, sendAgain.message.text)
      .catch(() => setStorageError(true))
      .finally(() => {
        inFlight.current = false;
        setBusy(false);
      });
  }

  async function deliverAgain(messageId: string, sentText: string) {
    const next = {
      environmentId: record.environmentId,
      threadId: record.threadId,
      routingRequestId: record.routingRequestId,
      messageId: MessageId.make(messageId),
      ...dispatcherEnvelopeMetadata(sentText),
    };
    const outcome = await resend(async () => {
      let claimed = false;
      await editRecord((current) => {
        if (current.retry || current.sentAgain || current.routingObserved) return current;
        claimed = true;
        return { ...current, retry: next, sentAgain: true };
      });
      return claimed;
    });
    if (outcome === "accepted") {
      await editRecord((current) =>
        current.retry?.messageId === next.messageId
          ? settleDispatcherRetry(current, {
              ...next,
              text: current.text,
              attachmentIds: current.attachmentIds,
              attachmentNames: current.attachmentNames,
            })
          : current,
      );
    } else if (outcome === "rejected") {
      await editRecord((current) =>
        current.retry?.messageId === next.messageId
          ? { ...current, retry: undefined, sentAgain: undefined }
          : current,
      );
      setRetryError(gt`The retry was not delivered. Check the dispatcher and try again.`);
    } else if (outcome !== "unknown") {
      setRetryError(gt`Could not prepare the dispatcher retry.`);
    }
  }

  if (suppressPresentation) return null;
  if (!requestedCheck && !storageError && !historyError && !retryError) {
    // Acceptance alone doesn't establish that a run is still working.
    if (presentation.tile === "working" && (answered || (status === null && !canCheck)))
      return null;
    if (presentation.tile === "clear" && (!showReceipts || !destinationCount)) return null;
  }

  const issue = presentation.tile === "issue" ? presentation.issue : null;
  const title = issue
    ? dispatcherIssueTitle(issue, status, observation?.run?.startedAt === null, gt)
    : presentation.tile === "working"
      ? gt`Dispatcher is working`
      : gt`Routing receipt`;
  const failureDetail = issue
    ? dispatcherIssueDetail(issue, failure?.message || retainedFailure?.message, gt)
    : undefined;
  const text = recoverOrchestratorDraft(record.text);
  const request = dispatcherRecoveryNoticeRequest(record);
  const reroutedFrom = record.reroutedFrom;
  return (
    <DispatcherRequestNotice
      request={request}
      identity={resolveRequestIdentity(
        { ...request, sourceMessageId: record.messageId },
        state.status !== "deleted" &&
          state.error?._tag !== "Some" &&
          (projection?.thread.id === request.threadId || (projection === undefined && thread))
          ? { ...request, messages: projection?.messages, recoveries: [record] }
          : undefined,
        m,
      )}
      environmentId={record.environmentId}
      title={title}
      subtitle={thread?.title}
      composerVisible={actions.composerVisible}
      notification={
        issue ? { ...request, kind: "failure", messageId: record.messageId, issue } : null
      }
      detail={failureDetail}
      text={text}
      attachmentNames={record.attachmentNames}
      destinations={destinations}
      provenance={
        reroutedFrom
          ? gt`Rerouted from ${{ host: fallback?.environmentLabel?.(reroutedFrom.environmentId) ?? reroutedFrom.environmentId }}`
          : undefined
      }
      getReply={() =>
        resolveDispatcherReply(
          projection,
          { ...request, threadId: record.threadId, messageId: record.messageId },
          observation?.run,
        )
      }
      actions={[
        ...(status === "completed"
          ? dispatcherFallbackAction(
              fallback,
              record.environmentId,
              { ...request, messageId: record.messageId, text },
              routing,
              destinations.length > 0,
              gt,
            )
          : []),
        ...(outcome.canRetry && !record.retry
          ? [
              {
                label:
                  retryTarget &&
                  scopedThreadKey(retryTarget.environmentId, retryTarget.threadId) !==
                    scopedThreadKey(record.environmentId, record.threadId)
                    ? gt`Retry with selected dispatcher`
                    : gt`Retry`,
                disabled: busy || !canRetry,
                onPress: () => void retryRequest(),
              },
            ]
          : []),
        ...(sendAgain && canResend
          ? [
              {
                label: gt`Send again`,
                disabled: busy,
                onPress: () => void sendRequestAgain(),
              },
            ]
          : []),
        ...(displayedFailure
          ? [
              { label: gt`Change provider/model`, onPress: () => actions.onChangeModel(record) },
              ...(recoveryTarget?.canOperate && recoveryTarget.slot && actions.onRotateDispatcher
                ? [
                    {
                      label: actions.rotationPending
                        ? gt`Retry dispatcher change`
                        : gt`Rotate Dispatcher`,
                      disabled: actions.rotationBusy === true,
                      onPress: () =>
                        actions.rotationPending
                          ? actions.onRetryRotation?.()
                          : actions.onRotateDispatcher?.(recoveryTarget),
                    },
                  ]
                : [{ label: gt`Change dispatcher`, onPress: actions.onChangeDispatcher }]),
            ]
          : []),
        ...(!fallback
          ? [
              {
                label: gt`View original dispatcher`,
                onPress: () => actions.onOpenDispatcher(record),
              },
            ]
          : []),
        ...(requestedCheck && !checking
          ? [
              {
                label: gt`Dismiss check`,
                onPress: () => {
                  setRequestedCheck(false);
                  setHistoryError(false);
                },
              },
            ]
          : []),
        ...(canCheck || checking
          ? [
              {
                label:
                  checking || state.history.loading ? gt`Checking routing…` : gt`Check routing`,
                disabled: checking || state.history.loading,
                onPress: () => void checkRouting(true),
              },
            ]
          : []),
      ]}
    >
      {requestedCheck && !checking && !historyError ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {destinationCount
            ? gt`Verified destination found.`
            : gt`No verified destination found. Review the dispatcher before sending again.`}
        </Text>
      ) : null}
      {displayedFailure && outcome.held ? (
        <Text className="text-sm text-foreground-muted">{gt`Routing is held for review.`}</Text>
      ) : null}
      {displayedFailure ? (
        <Text className="text-xs text-foreground-muted">{gt`Mobile`}</Text>
      ) : null}
      {record.attachmentNames.length > 0 ? (
        <Text className="text-sm text-foreground-muted">{record.attachmentNames.join(", ")}</Text>
      ) : null}
      {record.retry ? (
        <Text className="text-sm text-foreground-muted">
          {gt`Retry delivery is unconfirmed. Check the dispatcher before sending again.`}
        </Text>
      ) : record.sentAgain ? (
        <Text className="text-sm text-foreground-muted">
          {gt`Sent again. This is the first attempt's receipt.`}
        </Text>
      ) : sendAgain && canResend ? (
        <SendAgainNote />
      ) : displayedFailure &&
        !outcome.canRetry &&
        (outcome.unknown ||
          deferredWork.length > 0 ||
          state.history.hasMoreHistory ||
          state.history.error ||
          historyError ||
          calls.length === 0) ? (
        <Text className="text-sm text-foreground-muted">
          {gt`Routing is unconfirmed. Open the dispatcher to check before sending again.`}
        </Text>
      ) : outcome.canRetry && !attachmentsAvailable ? (
        <Text className="text-sm text-foreground-muted">
          {gt`Retry from the original environment to reuse the attachments.`}
        </Text>
      ) : null}
      {retryError || storageError || historyError ? (
        <Notice
          message={
            retryError ??
            (storageError
              ? gt`Could not save dispatcher recovery.`
              : gt`Could not load the original routing history. Review the dispatcher or try again.`)
          }
          tone="danger"
        />
      ) : null}
    </DispatcherRequestNotice>
  );
}
