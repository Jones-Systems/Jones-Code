import { useAtomValue } from "@effect/atom-react";
import { dispatcherSlotFailure } from "@t3tools/client-runtime/jones/dispatcher";
import {
  readPreparedThreadTurnDeliveryEvidence,
  threadTurnDeliveryStatus,
} from "@t3tools/client-runtime/jones/deliveryEvidence";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ThreadId,
  type ModelSelection,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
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
import { Notice } from "../../components/ui/Notice";
import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { useThreadShell } from "../../state/entities";
import { mobilePreferencesAtom } from "../../state/preferences";
import {
  environmentThreadDetails,
  environmentThreadShells,
  environmentThreads,
  threadEnvironment,
  useEnvironmentThread,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadOutboxMessages } from "../../state/use-thread-outbox";
import {
  dismissDispatcherRecovery,
  dispatcherDeferredWork,
  dispatcherEnvelopeMetadata,
  dispatcherRecoveryKey,
  dispatcherRoutingCalls,
  dispatcherRoutingOutcome,
  observeDispatcherRequest,
  type DispatcherRecovery,
  type DispatcherRecoveryTarget,
} from "./dispatcherFailure";
import { projectedDispatcherNotice } from "./ProjectedDispatcherFailure";
import { answerNoticeKey, type AnswerNotice } from "./answerNotices";
import { resolveRequestIdentity } from "./requestIdentity";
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
  readonly onRotateDispatcher?: ((target: DispatcherRecoveryTarget) => void) | undefined;
  readonly retryDispatcher: () => RetryDispatcher | null;
  readonly onChangeModel: (ref: ScopedThreadRef) => void;
  readonly onChangeDispatcher: () => void;
  readonly onOpenDispatcher: (ref: ScopedThreadRef) => void;
}

interface ScopeObservation extends ScopedThreadRef {
  readonly observeDetail: boolean;
  readonly observeShellFailure: boolean;
}

const dispatcherObservations = Atom.family((key: string) => {
  const scopes: readonly ScopeObservation[] = JSON.parse(key);
  return Atom.make(
    (get) =>
      new Map(
        scopes.map(({ environmentId, threadId, observeDetail, observeShellFailure }) => {
          const shell = get(environmentThreadShells.threadShellAtom({ environmentId, threadId }));
          const state =
            observeDetail || (observeShellFailure && shell?.latestRun?.status === "failed")
              ? AsyncResult.getOrElse(
                  get(environmentThreads.stateAtom(environmentId, threadId)),
                  () => EMPTY_ENVIRONMENT_THREAD_STATE,
                )
              : EMPTY_ENVIRONMENT_THREAD_STATE;
          return [scopedThreadKey(environmentId, threadId), { shell, state }] as const;
        }),
      ),
  ).pipe(Atom.setIdleTTL(0));
});

interface DispatcherScope extends ScopedThreadRef {
  target?: DispatcherRecoveryTarget;
  receipt?: DispatcherReceiptProps;
  readonly records: DispatcherRecovery[];
  readonly answers: AnswerNotice[];
}

export function DispatcherFailureRecovery(
  props: RecoveryActions & {
    readonly receipt?: DispatcherReceiptProps | undefined;
    readonly answers?: readonly AnswerNotice[] | undefined;
    readonly renderAnswer?: ((answer: AnswerNotice) => ReactNode) | undefined;
  },
) {
  const m = useMessages();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const outbox = useThreadOutboxMessages();
  const scopes = new Map<string, DispatcherScope>();
  const scopeFor = (environmentId: EnvironmentId, threadId: ThreadId) => {
    const key = scopedThreadKey(environmentId, threadId);
    const existing = scopes.get(key);
    if (existing) return existing;
    const scope: DispatcherScope = { environmentId, threadId, answers: [], records: [] };
    scopes.set(key, scope);
    return scope;
  };
  const answered = new Set<string>();
  if (AsyncResult.isSuccess(preferences)) {
    for (const record of preferences.value.mobileOrchestratorAnswers ?? []) {
      // A dismissed answer still owns its receipt on refresh or replay.
      if (record.kind !== "request") answered.add(answerNoticeKey(record));
    }
    const visibleAnswers = new Set<string>();
    for (const answer of props.answers ?? []) {
      const key = answerNoticeKey(answer);
      if (visibleAnswers.has(key)) continue;
      visibleAnswers.add(key);
      answered.add(key);
      scopeFor(
        EnvironmentId.make(answer.environmentId),
        ThreadId.make(answer.threadId),
      ).answers.push(answer);
    }
    for (const record of latestDispatcherRecoveries(
      preferences.value.mobileDispatcherRecoveries ?? [],
    )) {
      scopeFor(record.environmentId, record.threadId).records.push(record);
    }
    for (const target of props.recoveryTargets ?? []) {
      scopeFor(target.environmentId, target.threadId).target = target;
    }
    if (props.receipt) {
      scopeFor(props.receipt.thread.environmentId, props.receipt.thread.id).receipt = props.receipt;
    }
  }

  const observed = useAtomValue(
    dispatcherObservations(
      JSON.stringify(
        [...scopes.values()]
          .map(({ environmentId, threadId, receipt, records, target }) => {
            const failure = dispatcherSlotFailure(target?.slot);
            return {
              environmentId,
              threadId,
              observeShellFailure: target !== undefined,
              observeDetail:
                !!receipt ||
                records.some((record) => !record.dismissed) ||
                failure === "run_failed" ||
                failure === "needs_checkout",
            } satisfies ScopeObservation;
          })
          .sort(
            (a, b) =>
              a.environmentId.localeCompare(b.environmentId) ||
              a.threadId.localeCompare(b.threadId),
          ),
      ),
    ),
  );

  const groups = new Map<string, { activityAt: number; nodes: ReactNode[] }>();
  const fallback: ReactNode[] = [];
  function add(key: string, activityAt: number, node: ReactNode) {
    const group = groups.get(key) ?? { activityAt: Number.NEGATIVE_INFINITY, nodes: [] };
    group.activityAt = Math.max(group.activityAt, activityAt);
    group.nodes.push(node);
    groups.set(key, group);
  }
  for (const entry of scopes) {
    const [scopeKey, { environmentId, threadId, answers, records, receipt, target }] = entry;
    const { shell, state } = observed.get(scopeKey) ?? {
      shell: null,
      state: EMPTY_ENVIRONMENT_THREAD_STATE,
    };
    const projection = Option.getOrUndefined(state.data);
    const outboxIds = new Set(outbox[scopeKey]?.map((row) => row.messageId));
    for (const answer of answers) {
      add(
        answerNoticeKey(answer),
        answer.answeredAt,
        <Fragment key="answer">{props.renderAnswer?.(answer)}</Fragment>,
      );
    }

    const projected =
      target &&
      projectedDispatcherNotice({
        ...props,
        target,
        shell,
        state,
        localRecords: records,
        m,
      });
    if (projected?.requestKey) add(projected.requestKey, projected.activityAt, projected.card);
    else if (projected) fallback.push(<Fragment key={scopeKey}>{projected.card}</Fragment>);
    const claimed = new Set(projected?.requestKey ? [projected.requestKey] : []);
    for (const record of records) {
      const key = dispatcherNoticeKey(dispatcherRecoveryNoticeRequest(record));
      claimed.add(key);
      if (record.dismissed) continue;
      const candidate = recentOrchestratorReceipt(environmentId, projection, record.messageId);
      const exactReceipt = candidate?.requestId === record.routingRequestId ? candidate : null;
      add(
        key,
        Math.max(exactReceipt?.activityAt ?? -Infinity, record.activityAt ?? -Infinity),
        <DispatcherFailureCard
          key={dispatcherRecoveryKey(record)}
          {...props}
          record={record}
          receipt={receipt}
          observedReceipt={exactReceipt}
          answered={answered.has(key)}
          state={state}
          shell={shell}
          suppressPresentation={outboxIds.has(record.messageId) || projected?.requestKey === key}
        />,
      );
    }

    if (receipt && projection?.thread.id === threadId) {
      const addReceipt = (candidate: ReturnType<typeof recentOrchestratorReceipt>) => {
        if (!candidate) return;
        const key = dispatcherNoticeKey({
          environmentId,
          threadId,
          requestId: candidate.requestId,
        });
        if (claimed.has(key) || outboxIds.has(candidate.messageId)) return;
        claimed.add(key);
        add(
          key,
          candidate.activityAt,
          <DispatcherReceipt
            key="receipt"
            {...receipt}
            receipt={candidate}
            answered={answered.has(key)}
            projection={projection}
          />,
        );
      };
      addReceipt(
        recentOrchestratorReceipt(environmentId, projection, receipt.latestSubmitted, "request"),
      );
      for (const answer of answers) {
        if (!claimed.has(answerNoticeKey(answer))) {
          addReceipt(
            recentOrchestratorReceipt(environmentId, projection, null, "request", answer.requestId),
          );
        }
      }
    }
  }
  return (
    <>
      {[...groups]
        .sort(([, a], [, b]) => b.activityAt - a.activityAt)
        .map(([key, group]) => (
          <Fragment key={key}>{group.nodes}</Fragment>
        ))}
      {fallback}
    </>
  );
}

function DispatcherFailureCard({
  record,
  receipt: fallback,
  observedReceipt: receipt,
  answered,
  state,
  shell: thread,
  suppressPresentation,
  ...actions
}: RecoveryActions & {
  readonly record: DispatcherRecovery;
  readonly receipt: DispatcherReceiptProps | undefined;
  readonly observedReceipt: ReturnType<typeof recentOrchestratorReceipt>;
  readonly answered: boolean;
  readonly state: EnvironmentThreadState;
  readonly shell: ReturnType<typeof useThreadShell>;
  readonly suppressPresentation: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const projection = Option.getOrUndefined(state.data);
  const observation = observeDispatcherRequest(record, projection, thread?.source);
  const calls = dispatcherRoutingCalls(record, projection);
  const activityAt = receipt?.activityAt;
  const entries =
    receipt?.entries ??
    routingReceiptEntries(record.environmentId, record.routingRequestId, calls).map((entry) => ({
      ...entry,
      unattributed: entry.evidence === null,
    }));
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
    answered,
    status,
    failed: displayedFailure !== undefined,
    needsInput: receipt?.waitingForInput === true,
    retryUnconfirmed: record.retry !== undefined,
    routing,
    confirmed: destinations.length > 0,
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
      ? ({ tile: "issue", issue: retainedAttention, notification: "failure" } as const)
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

  const [checking, setChecking] = useState(false);
  const [historyError, setHistoryError] = useState(false);

  async function loadRoutingHistory() {
    const input = { environmentId: record.environmentId, input: { threadId: record.threadId } };
    const results = await Promise.all([
      ...(state.history.hasMoreHistory && deferredWork.length === 0
        ? [loadHistory({ ...input, input: { ...input.input, throughEntryId: record.messageId } })]
        : []),
      ...deferredWork.map((workAnchorId) =>
        loadHistory({ ...input, input: { ...input.input, workAnchorId } }),
      ),
    ]);
    return results.some((result) => result._tag === "Failure" || result.value._tag === "error");
  }

  function checkRouting() {
    setChecking(true);
    setHistoryError(false);
    return loadRoutingHistory()
      .then(setHistoryError)
      .catch(() => setHistoryError(true))
      .finally(() => setChecking(false));
  }

  // An accepted request can outlive the bounded snapshot window while mobile is away.
  const checkedHistory = useRef(false);
  const restoreEarlier = useEffectEvent(checkRouting);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores the original accepted message and run after a bounded snapshot
  useEffect(() => {
    if (
      runId ||
      state.status !== "live" ||
      !state.history.hasMoreHistory ||
      state.history.loading ||
      checkedHistory.current
    )
      return;
    checkedHistory.current = true;
    void restoreEarlier();
  }, [runId, state.status, state.history.hasMoreHistory, state.history.loading]);

  const failureMessage = failure?.message;
  const failed = failure !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- commits correlated dispatcher evidence to the device's serialized store
  useEffect(() => {
    if (state.status !== "live") return;
    const needsSave =
      (activityAt !== undefined && activityAt > (record.activityAt ?? Number.NEGATIVE_INFINITY)) ||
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
        ...(activityAt !== undefined &&
        activityAt > (current.activityAt ?? Number.NEGATIVE_INFINITY)
          ? { activityAt }
          : {}),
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
    activityAt,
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
          ? [dismissDispatcherRecovery(current), retryRecord]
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
      orchestratorRequest(rawText, identity.routingRequestId, undefined, answerReply, preamble);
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
    const activityAt = Date.parse(metadata.createdAt);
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
          ? [
              dismissDispatcherRecovery(current),
              {
                ...next,
                activityAt,
                text: rawText,
                attachmentIds: current.attachmentIds,
                attachmentNames: current.attachmentNames,
              },
            ]
          : current,
      );
    }
  }

  if (suppressPresentation || (presentation.tile === "clear" && !presentation.notification))
    return null;

  const issue = presentation.tile === "issue" ? presentation.issue : null;
  const title = issue
    ? dispatcherIssueTitle(issue, status, observation?.run?.startedAt === null, gt)
    : presentation.tile === "working"
      ? gt`Dispatcher is working`
      : gt`Dispatcher sent`;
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
      tile={presentation.tile !== "clear"}
      notification={presentation.notification}
      copyMessage={issue === "unconfirmed" || issue === "unknown"}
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
        { label: gt`Open dispatcher`, onPress: () => actions.onOpenDispatcher(record) },
        ...(state.history.hasMoreHistory || deferredWork.length > 0
          ? [
              {
                label: gt`Check routing`,
                disabled: checking || state.history.loading,
                onPress: () => void checkRouting(),
              },
            ]
          : []),
      ]}
    >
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
              : gt`Could not load the original routing history.`)
          }
          tone="danger"
        />
      ) : null}
    </DispatcherRequestNotice>
  );
}
