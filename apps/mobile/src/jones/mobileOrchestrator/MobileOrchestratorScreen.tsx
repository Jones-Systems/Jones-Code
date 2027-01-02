import { dispatcherRecoveryTargets } from "./dispatcherFailure";
import { useFollowRecoveredRequests } from "./dispatcherRecoveryStore";
import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  useNavigationState,
} from "@react-navigation/native";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  ThreadId,
  type EnvironmentId as EnvironmentIdType,
} from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import {
  composerDraftsAtom,
  composerDraftsLoadedAtom,
  type ComposerDraft,
} from "../../state/use-composer-drafts";
import {
  answerReplyDraftKey,
  orchestratorDraftKey,
  readOrchestratorDraftKey,
  UNASSIGNED_ORCHESTRATOR_DRAFT,
  type AnswerReply,
} from "./draft";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useLocale } from "gt-react-native";
import { use, useState } from "react";
import { Keyboard, Platform, Pressable, StyleSheet, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useRetryEnvironment } from "../../features/connection/useRetryEnvironment";
import {
  SwipeableScrollGateProvider,
  useSwipeableScrollGate,
} from "../../features/home/thread-swipe-actions";
import { useWorkspaceTabs } from "../../features/layout/workspace/WorkspaceTabsContext";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { cn } from "../../lib/cn";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProject, useThreadShell } from "../../state/entities";
import { mobilePreferencesAtom } from "../../state/preferences";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentsWithScope } from "../../state/session";
import { startOpeningEnvironmentThread, threadFamilies } from "../../state/threads";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { useWorkspaceState } from "../../state/workspace";
import {
  existingAnswerReplyDraftBinding,
  selectAnswerReplyDraft,
  selectedAnswerReplyDraftKey,
} from "./answerReplyDrafts";
import { OrchestratorDraftSwitchContext } from "./draftSwitchContext";
import { restingFooterClearance } from "./composeLayout";
import { ORCHESTRATOR_DIRECT_THREAD_ROUTE } from "./directThreadNavigation";
import { useThreadOutboxMessages } from "../../state/use-thread-outbox";
import { resolveDispatcherHistorySessions } from "./dispatcherHistory";
import { useDispatcherSlots } from "./dispatcherSync";
import { useDispatcherSelection } from "./useDispatcherSelection";
import { isManualPicker, RoutingThreadPicker, type RoutingPickerPage } from "./RoutingThreadPicker";
import { OrchestratorAnswerNotice } from "./OrchestratorAnswerNotice";
import { OrchestratorComposer } from "./OrchestratorComposer";
import { OrchestratorHiddenShelf } from "./OrchestratorHiddenShelf";
import { OrchestratorKeyboardBackdrop } from "./OrchestratorKeyboardBackdrop";
import type { ThreadSwipeAccessibility } from "../../features/home/thread-swipe-actions";
import { OrchestratorSwipeRow } from "./OrchestratorSwipeRow";
import {
  OrchestratorTabSwipeExclusion,
  OrchestratorTabSwipeSurface,
} from "./OrchestratorTabSwipeSurface";
import type { OrchestratorTab } from "./orchestratorTabSwipe";
import {
  finishedAt,
  isOrchestratorConversation,
  orchestratorNeedsApproval,
  orchestratorThreadRef,
  type OrchestratorQueue,
} from "./queues";
import { orchestratorViewAtom, useOrchestratorQueues } from "./useOrchestratorQueues";
import { useOrchestratorAnswers } from "./useOrchestratorAnswers";

const threadKey = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(thread.environmentId, thread.id);

export interface OrchestratorDraftSummary {
  readonly replyDraftKey: string | undefined;
  readonly nonEmptyDraftKeys: readonly string[];
  readonly answerReplyBindings: ReadonlyMap<string, AnswerReply>;
}

function sameAnswerReplyBinding(left: AnswerReply | undefined, right: AnswerReply): boolean {
  if (left === right) return true;
  if (!left) return false;
  return (
    left.environmentId === right.environmentId &&
    left.threadId === right.threadId &&
    left.requestId === right.requestId &&
    left.originTitle === right.originTitle &&
    left.excerpt === right.excerpt &&
    left.matchingVariant === right.matchingVariant &&
    left.origin?.environmentId === right.origin?.environmentId &&
    left.origin?.threadId === right.origin?.threadId
  );
}

/**
 * Structurally stable summary of composer drafts for the orchestrator screen. Preserves the
 * previous object identity across ordinary keystrokes while updating immediately on
 * empty<->non-empty, attachment, orchestratorSubmission, or orchestratorAnswerReply transitions.
 */
export function summarizeOrchestratorDrafts(
  drafts: Readonly<Record<string, ComposerDraft>>,
  previous?: OrchestratorDraftSummary,
): OrchestratorDraftSummary {
  const replyDraftKey = selectedAnswerReplyDraftKey(drafts);
  const nonEmptyDraftKeys: string[] = [];
  const answerReplyBindings = new Map<string, AnswerReply>();
  for (const key of Object.keys(drafts)) {
    const draft = drafts[key];
    if (!draft) continue;
    if (draft.text.trim() || draft.attachments.length > 0 || draft.orchestratorSubmission) {
      nonEmptyDraftKeys.push(key);
    }
    if (draft.orchestratorAnswerReply?.binding) {
      answerReplyBindings.set(key, draft.orchestratorAnswerReply.binding);
    }
  }
  if (
    previous !== undefined &&
    previous.replyDraftKey === replyDraftKey &&
    previous.nonEmptyDraftKeys.length === nonEmptyDraftKeys.length &&
    previous.answerReplyBindings.size === answerReplyBindings.size &&
    previous.nonEmptyDraftKeys.every((key, index) => key === nonEmptyDraftKeys[index]) &&
    [...answerReplyBindings].every(([key, binding]) =>
      sameAnswerReplyBinding(previous.answerReplyBindings.get(key), binding),
    )
  ) {
    return previous;
  }
  return { replyDraftKey, nonEmptyDraftKeys, answerReplyBindings };
}

export const orchestratorDraftSummaryAtom = Atom.make((get): OrchestratorDraftSummary => {
  const drafts = get(composerDraftsAtom);
  const previous = Option.getOrUndefined(get.self<OrchestratorDraftSummary>());
  return summarizeOrchestratorDrafts(drafts, previous);
});

const timeFormattersByLocale = new Map<string, Intl.DateTimeFormat>();

function getTimeFormatter(locale: string): Intl.DateTimeFormat {
  let formatter = timeFormattersByLocale.get(locale);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
    timeFormattersByLocale.set(locale, formatter);
  }
  return formatter;
}

export function MobileOrchestratorScreen() {
  const gt = useGT();
  const locale = useLocale();
  const navigation = useNavigation();
  const screenFocused = useIsFocused();
  const directThreadOpen = useNavigationState((state) =>
    state.routes.some(
      (route, index) => index <= state.index && route.name === ORCHESTRATOR_DIRECT_THREAD_ROUTE,
    ),
  );
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const [view, setView] = useAtom(orchestratorViewAtom);
  const composerActive = view === "compose" && tabActive;
  const composerVisible = composerActive && screenFocused;
  const { threads, queues, hideThread, restoreThread } = useOrchestratorQueues();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const [picker, setPicker] = useState<RoutingPickerPage | null>(null);
  const [openedDraftKey, setOpenedDraftKey] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<{ readonly draftKey: string } | null>(null);
  const draftSummary = useAtomValue(orchestratorDraftSummaryAtom);
  const draftsLoaded = useAtomValue(composerDraftsLoadedAtom);
  const [footerHeight, setFooterHeight] = useState(0);
  const { environments, state: workspace } = useWorkspaceState();
  const permitted = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const readable = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const retryEnvironment = useRetryEnvironment();
  const savedPreferences = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
  const dispatcher = useDispatcherSlots(environments, permitted, savedPreferences);
  const override = savedPreferences?.manualThreadOverride;
  const manualTarget = override
    ? {
        environmentId: EnvironmentId.make(override.environmentId),
        threadId: ThreadId.make(override.threadId),
      }
    : null;
  const savedTarget = manualTarget ?? dispatcher.target;
  const manualPicker = isManualPicker(picker);
  const setupHost = environments.find(
    (item) => item.environmentId === dispatcher.setupEnvironmentId,
  );
  const dispatcherHostLabel = (id: EnvironmentIdType) =>
    environments.find((item) => item.environmentId === id)?.environmentLabel ??
    savedConnectionsById[id]?.environmentLabel ??
    id;
  const replyDraftKey = draftSummary.replyDraftKey;
  const openedKey = replyDraftKey ?? openedDraftKey;
  const target = openedKey === null ? savedTarget : readOrchestratorDraftKey(openedKey);
  const targetRef = target
    ? {
        environmentId: EnvironmentId.make(target.environmentId),
        threadId: ThreadId.make(target.threadId),
      }
    : null;
  const recoveryTargets = dispatcherRecoveryTargets(dispatcher.hosts, dispatcherHostLabel);
  useFollowRecoveredRequests(savedPreferences?.mobileDispatcherRecoveries, dispatcher.hosts);
  if (
    targetRef &&
    !recoveryTargets.some(
      (ref) => ref.environmentId === targetRef.environmentId && ref.threadId === targetRef.threadId,
    )
  ) {
    recoveryTargets.push({
      ...targetRef,
      slot: undefined,
      canOperate: permitted.has(targetRef.environmentId),
    });
  }
  const draftKey = targetRef ? orchestratorDraftKey(targetRef) : UNASSIGNED_ORCHESTRATOR_DRAFT;
  const answers = useOrchestratorAnswers(targetRef);
  const resetDraftSelection = () => {
    selectAnswerReplyDraft(null);
    setOpenedDraftKey(null);
    setFocusRequest(null);
  };
  const selection = useDispatcherSelection(
    draftKey,
    dispatcher.hosts,
    dispatcher.order,
    () => {
      resetDraftSelection();
      setPicker((page) => (isManualPicker(page) ? page : null));
    },
    () => {
      resetDraftSelection();
      setPicker(null);
    },
  );
  const openManualPicker = () => {
    selection.clearManualError();
    setPicker("manual");
  };
  function openReply(answer: AnswerReply) {
    const reply = existingAnswerReplyDraftBinding(appAtomRegistry.get(composerDraftsAtom), answer);
    selectAnswerReplyDraft(reply);
    const key = orchestratorDraftKey(reply);
    setOpenedDraftKey(savedTarget && orchestratorDraftKey(savedTarget) === key ? null : key);
    setFocusRequest({ draftKey: answerReplyDraftKey(reply) });
  }
  function openOrdinaryDraft(key: string, focus = false, removeEmptyReply = false) {
    selectAnswerReplyDraft(null, removeEmptyReply);
    setOpenedDraftKey(savedTarget && orchestratorDraftKey(savedTarget) === key ? null : key);
    setFocusRequest(focus ? { draftKey: key } : null);
  }
  const connectedForCreation = new Set(
    environments
      .filter(
        (environment) =>
          environment.connectionState === "connected" && permitted.has(environment.environmentId),
      )
      .map((environment) => environment.environmentId),
  );
  const queued = useThreadOutboxMessages();
  const requestDraftKeys = new Set(draftSummary.nonEmptyDraftKeys);
  for (const queue of Object.values(queued)) {
    const row = queue.find((message) => message.fromOrchestrator);
    if (row) requestDraftKeys.add(orchestratorDraftKey(row));
  }
  if (AsyncResult.isSuccess(preferences)) {
    for (const reply of preferences.value.mobileOrchestratorReplies ?? []) {
      requestDraftKeys.add(orchestratorDraftKey(reply));
    }
  }
  const otherDrafts = [...requestDraftKeys].flatMap((key) => {
    if (key === (replyDraftKey ?? draftKey)) return [];
    const owner = readOrchestratorDraftKey(key);
    if (!owner && key !== UNASSIGNED_ORCHESTRATOR_DRAFT) return [];
    const thread = threads.find(
      (item) => item.id === owner?.threadId && item.environmentId === owner.environmentId,
    );
    return [{ key, thread, owner, reply: draftSummary.answerReplyBindings.get(key) }];
  });
  const targetShell = useThreadShell(targetRef);
  const savedDraftKey = savedTarget
    ? orchestratorDraftKey(savedTarget)
    : UNASSIGNED_ORCHESTRATOR_DRAFT;
  const browsingDraft = draftKey !== savedDraftKey;
  const savedTargetShell = useThreadShell(browsingDraft ? savedTarget : null);
  const savedTargetTitle =
    (browsingDraft ? savedTargetShell : targetShell)?.title ?? savedTarget?.threadId;
  const savedTargetLabel = savedTarget ? dispatcherHostLabel(savedTarget.environmentId) : undefined;
  const manualIdentity = manualTarget
    ? {
        threadTitle: savedTargetTitle ?? manualTarget.threadId,
        hostLabel: dispatcherHostLabel(manualTarget.environmentId),
      }
    : undefined;
  const fallbackIds = dispatcher.order.slice(
    dispatcher.target ? dispatcher.order.indexOf(dispatcher.target.environmentId) + 1 : 0,
  );
  const fallbacks = {
    total: fallbackIds.length,
    ready: dispatcher.hosts.filter(
      ({ environmentId, readiness }) =>
        fallbackIds.includes(environmentId) && (readiness === "ready" || readiness === "routing"),
    ).length,
  };
  const targetConnection = environments.find(
    (item) =>
      item.environmentId ===
      (target?.environmentId ?? savedPreferences?.mobileOrchestratorTarget?.environmentId),
  );
  // Reduced server snapshots can omit an older, settled dispatcher until its family is loaded.
  const family = useEnvironmentQuery(
    targetRef && !targetShell && targetConnection?.connectionState === "connected"
      ? threadFamilies.familyAtom(targetRef.environmentId, targetRef.threadId)
      : null,
  );
  const routingThread =
    targetShell && isOrchestratorConversation(targetShell) ? targetShell : undefined;
  const loading =
    AsyncResult.isInitial(preferences) ||
    workspace.isLoadingConnections ||
    // A preferred host is still answering; failover waits rather than flip twice.
    (!override && dispatcher.awaitingEnvironmentId !== null);
  const canAddEnvironment = !loading && !workspace.hasConnections;
  const canUseManualThread = savedPreferences !== undefined && !override && !canAddEnvironment;
  const failedSlotHost = dispatcher.hosts.find((host) => host.readiness === "failed");
  const setupMessage = targetRef
    ? null
    : loading
      ? gt`Loading dispatcher…`
      : canAddEnvironment
        ? gt`Pair with the Jones Code environment that will route your requests.`
        : setupHost
          ? gt`Set up a dispatcher on ${{ environment: setupHost.environmentLabel }}.`
          : failedSlotHost
            ? gt`First-Party Dispatcher is unavailable on ${{ host: dispatcherHostLabel(failedSlotHost.environmentId) }}.`
            : gt`Choose your Jarvis chat or create a dedicated chat to dispatch requests.`;
  const incompleteQueues =
    workspace.hasPendingShellSnapshot ||
    environments.some((item) => item.isEnabled && item.connectionState !== "connected");
  const { swipeEnabled, scrollGateHandlers } = useSwipeableScrollGate();
  const [queueWidth, setQueueWidth] = useState(0);
  const format = getTimeFormatter(locale);
  const environmentLabel = (thread: EnvironmentThreadShell) =>
    dispatcherHostLabel(thread.environmentId);
  const completionLabel = (thread: EnvironmentThreadShell) => {
    switch (thread.latestRun?.status) {
      case "failed":
        return thread.source.lastErrorClass === "usage_limit" ? gt`Usage limit` : gt`Failed`;
      case "interrupted":
        return gt`Interrupted`;
      case "cancelled":
        return gt`Cancelled`;
      case "rolled_back":
        return gt`Rolled back`;
      default:
        return undefined;
    }
  };
  const selectThread = (queue: OrchestratorQueue, thread: EnvironmentThreadShell) => {
    startOpeningEnvironmentThread(thread.environmentId, thread.id);
    navigation.dispatch(
      StackActions.push("OrchestratorThread", {
        ...orchestratorThreadRef(thread),
        queue,
        entryOrder: queues[queue].visible.map(orchestratorThreadRef),
      }),
    );
  };
  const renderQueueRow = (
    queue: OrchestratorQueue,
    thread: EnvironmentThreadShell,
    hidden: boolean,
    index: number,
  ) => {
    const completed = queue === "done" ? finishedAt(thread) : null;
    const timestamp = completed ?? Date.parse(thread.updatedAt);
    const completionIssue = queue === "done" ? completionLabel(thread) : undefined;
    const status =
      queue === "input"
        ? orchestratorNeedsApproval(thread)
          ? gt`Approval`
          : gt`Question`
        : (completionIssue ?? gt`Done`);
    return (
      <OrchestratorSwipeRow
        key={threadKey(thread)}
        queue={queue}
        thread={thread}
        hidden={hidden}
        width={queueWidth}
        onToggleHidden={() => (hidden ? restoreThread : hideThread)(queue, thread)}
      >
        {(close, swipeAccessibility) => (
          <OrchestratorThreadRow
            thread={thread}
            title={thread.title}
            environmentLabel={environmentLabel(thread)}
            status={status}
            statusTone={queue === "input" ? "input" : completionIssue ? "issue" : "done"}
            timeLabel={Number.isFinite(timestamp) ? format.format(timestamp) : undefined}
            separated={index > 0}
            swipeAccessibility={swipeAccessibility}
            onPress={() => {
              close();
              selectThread(queue, thread);
            }}
          />
        )}
      </OrchestratorSwipeRow>
    );
  };

  const selectTab = (next: OrchestratorTab) => {
    if (next === view) return;
    Keyboard.dismiss();
    setView(next);
  };

  return (
    <OrchestratorTabSwipeSurface
      className="flex-1 bg-screen"
      enabled={tabActive && screenFocused && picker === null}
      tab={view}
      onSelect={selectTab}
    >
      {Platform.OS === "android" ? <AppBar embedded title={gt`Orchestrator`} /> : null}
      {/* Hidden, not unmounted: the draft editor and a running dictation outlive a queue visit. */}
      <View className={view === "compose" ? "flex-1" : "hidden"}>
        <OrchestratorComposer
          key={draftKey}
          thread={routingThread}
          savedTarget={targetRef}
          manualIdentity={manualIdentity}
          manualSaving={selection.manualSaving}
          onReturnToDispatcher={selection.clearManualThreadOverride}
          onUseManualThread={canUseManualThread ? openManualPicker : undefined}
          showManualEscape={
            canUseManualThread &&
            (!routingThread || !!selection.error || selection.pendingStage !== null)
          }
          firstPartyIdentity={{ title: savedTargetTitle, hostLabel: savedTargetLabel, fallbacks }}
          browsingDraft={browsingDraft}
          dispatcherSlotRequest={
            !override &&
            openedKey === null &&
            targetRef !== null &&
            dispatcher.hosts.some(
              (host) =>
                host.environmentId === targetRef.environmentId &&
                host.slot?.binding?.threadId === targetRef.threadId,
            )
          }
          setupMessage={setupMessage}
          hidden={!composerVisible}
          keepStatusMounted={composerActive && directThreadOpen}
          answerReplyDraftKey={replyDraftKey}
          answers={answers.notices}
          renderAnswer={(answer) => (
            <OrchestratorAnswerNotice
              answer={answer}
              canReadOriginal={readable.has(EnvironmentId.make(answer.environmentId))}
              composerVisible={composerVisible}
              replyEnabled={draftsLoaded}
              onReply={openReply}
              onDismiss={() => answers.dismiss(answer)}
            />
          )}
          recoveryTargets={recoveryTargets}
          rotationPending={selection.pendingStage !== null}
          rotationBusy={selection.saving}
          onRetryRotation={() => void selection.retrySelection()}
          onRotateDispatcher={(target) =>
            void selection.rotateOnHost(target.environmentId, target.slot?.revision)
          }
          focusRequest={focusRequest}
          onOpenReply={openReply}
          onRemoveReply={() => openOrdinaryDraft(draftKey, false, true)}
          onOpenOrdinaryDraft={() => openOrdinaryDraft(draftKey, true)}
          coveredHeight={footerHeight}
          environmentLabel={targetRef ? dispatcherHostLabel(targetRef.environmentId) : undefined}
          dispatcherHostLabel={dispatcherHostLabel}
          onAddEnvironment={
            canAddEnvironment ? () => navigation.navigate("ConnectionsNew") : undefined
          }
          onCreateChat={
            !override && !routingThread && workspace.hasReadyEnvironment
              ? () => setPicker("dispatcher-project")
              : undefined
          }
          onChooseThread={
            override
              ? openManualPicker
              : () => {
                  selection.clearError();
                  setPicker("dispatcher");
                }
          }
          leading={
            openedKey !== null &&
            (!savedTarget || orchestratorDraftKey(savedTarget) !== draftKey) ? (
              <BackToSavedDispatcher
                manual={override !== undefined}
                onPress={() => {
                  selectAnswerReplyDraft(null);
                  setOpenedDraftKey(null);
                  setFocusRequest(null);
                }}
              />
            ) : undefined
          }
        >
          {!override &&
          !targetRef &&
          setupHost &&
          !selection.pendingStage &&
          !recoveryTargets.some((ref) => ref.environmentId === setupHost.environmentId) ? (
            <Button
              label={gt`Start new dispatcher thread`}
              size="compact"
              disabled={selection.saving}
              onPress={() => void selection.rotateOnHost(setupHost.environmentId)}
            />
          ) : !override && !targetRef && selection.pendingStage ? (
            <Button
              label={gt`Retry dispatcher selection`}
              size="compact"
              disabled={selection.saving}
              onPress={() => void selection.retrySelection()}
            />
          ) : null}
          {!picker && (override ? selection.manualError : selection.error) ? (
            <Notice
              message={(override ? selection.manualError : selection.error) ?? ""}
              tone="danger"
            />
          ) : null}
          {!routingThread &&
          targetConnection &&
          targetConnection.connectionState !== "connected" ? (
            <Button
              label={gt`Reconnect dispatcher`}
              size="compact"
              onPress={() => void retryEnvironment(targetConnection.environmentId)}
            />
          ) : !routingThread && family.error ? (
            <Button label={gt`Retry dispatcher`} size="compact" onPress={family.refresh} />
          ) : null}
          {otherDrafts.length > 0 ? (
            <View className="gap-1">
              <Text className="font-t3-medium text-foreground">
                {gt`Other dispatcher requests and drafts`}
              </Text>
              {otherDrafts.map(({ key, owner, thread, reply }, index) => (
                <OrchestratorThreadRow
                  key={key}
                  title={
                    reply
                      ? gt`Replying to ${{ title: reply.originTitle }}`
                      : (thread?.title ??
                        (owner ? gt`Unavailable dispatcher` : gt`Unassigned draft`))
                  }
                  subtitle={reply?.excerpt}
                  thread={thread}
                  environmentId={owner?.environmentId}
                  environmentLabel={
                    owner ? savedConnectionsById[owner.environmentId]?.environmentLabel : undefined
                  }
                  separated={index > 0}
                  onPress={() => {
                    Keyboard.dismiss();
                    if (reply) openReply(reply);
                    else openOrdinaryDraft(key);
                  }}
                />
              ))}
            </View>
          ) : null}
        </OrchestratorComposer>
      </View>
      {view !== "compose" ? (
        <ScreenScrollView
          className="flex-1 bg-screen"
          contentInsetAdjustmentBehavior="automatic"
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
          scrollEventThrottle={16}
          {...scrollGateHandlers}
        >
          {/* Sized by its rows: content stretched to the frame would scroll by the header's inset. */}
          <View className="w-full max-w-[720px] self-center px-4 py-4">
            <View
              className="gap-3"
              onLayout={(event) => setQueueWidth(event.nativeEvent.layout.width)}
            >
              <View className="flex-row flex-wrap items-center justify-between gap-2">
                <Text
                  accessibilityRole="header"
                  className="text-2xl font-t3-semibold text-foreground"
                >
                  {view === "done" ? gt`Done` : gt`Needs input`}
                </Text>
              </View>
              {incompleteQueues ? (
                <OrchestratorTabSwipeExclusion>
                  <Notice message={gt`Some environments are offline or still syncing.`} />
                </OrchestratorTabSwipeExclusion>
              ) : null}
              <SwipeableScrollGateProvider enabled={swipeEnabled}>
                {queues[view].visible.length === 0 && queues[view].hidden.length === 0 ? (
                  <EmptyState
                    variant="plain"
                    title={view === "done" ? gt`No recent completions` : gt`No requests for input`}
                    detail={
                      incompleteQueues
                        ? gt`Check again when your environments are connected.`
                        : view === "done"
                          ? gt`Threads appear here for three hours after they finish.`
                          : gt`Approvals and questions appear here when they need you.`
                    }
                  />
                ) : queues[view].visible.length > 0 ? (
                  <OrchestratorTabSwipeExclusion>
                    {queues[view].visible.map((thread, index) =>
                      renderQueueRow(view, thread, false, index),
                    )}
                  </OrchestratorTabSwipeExclusion>
                ) : null}
                {queues[view].hidden.length > 0 ? (
                  <OrchestratorTabSwipeExclusion>
                    <OrchestratorHiddenShelf
                      key={view}
                      count={queues[view].hidden.length}
                      renderRows={() =>
                        queues[view].hidden.map((thread, index) =>
                          renderQueueRow(view, thread, true, index),
                        )
                      }
                    />
                  </OrchestratorTabSwipeExclusion>
                ) : null}
              </SwipeableScrollGateProvider>
            </View>
          </View>
        </ScreenScrollView>
      ) : null}
      <OrchestratorTabFooter
        view={view}
        doneCount={queues.done.visible.length}
        inputCount={queues.input.visible.length}
        onSelect={selectTab}
        onHeightChange={setFooterHeight}
      />
      {/* An iPad keyboard can float or split, so its height does not mark a covered strip. */}
      {composerVisible && Platform.OS === "ios" && !Platform.isPad ? (
        <OrchestratorKeyboardBackdrop />
      ) : null}
      {picker ? (
        <RoutingThreadPicker
          threads={threads.filter((thread) => permitted.has(thread.environmentId))}
          environmentLabel={environmentLabel}
          page={picker}
          saving={manualPicker ? selection.manualSaving : selection.saving}
          error={manualPicker ? selection.manualError : selection.error}
          onClose={() => {
            if (manualPicker ? !selection.manualSaving : selection.canClose()) setPicker(null);
          }}
          pendingStage={
            manualPicker
              ? picker === "manual-project" && selection.manualCreationPending
                ? "create"
                : null
              : selection.pendingStage
          }
          createEnvironments={connectedForCreation}
          preferredEnvironment={targetRef?.environmentId ?? dispatcher.setupEnvironmentId}
          failoverHosts={dispatcher.order.map((id) => {
            const host = dispatcher.hosts.find((item) => item.environmentId === id);
            return {
              id,
              label: dispatcherHostLabel(id),
              readiness: host?.readiness ?? "not_connected",
              threadTitle: host?.slot?.binding?.threadTitle,
              history: resolveDispatcherHistorySessions(
                id,
                host?.slot,
                (historyRef) =>
                  threads.find(
                    (thread) =>
                      thread.environmentId === historyRef.environmentId &&
                      thread.id === historyRef.threadId,
                  )?.title,
              ),
            };
          })}
          onConnectHost={(id) => {
            setPicker(null);
            navigation.navigate("ConnectionsNew", { routeFor: id });
          }}
          onOpenHistoryThread={(ref) => {
            setPicker(null);
            startOpeningEnvironmentThread(ref.environmentId, ref.threadId);
            navigation.dispatch(
              StackActions.push(
                Platform.OS === "ios"
                  ? ORCHESTRATOR_DIRECT_THREAD_ROUTE
                  : "ThreadInspectorFullscreen",
                ref,
              ),
            );
          }}
          onOrderChange={(ids) => void selection.setHostOrder(ids)}
          onNew={() => setPicker(manualPicker ? "manual-project" : "dispatcher-project")}
          onManual={openManualPicker}
          onBack={() => setPicker(manualPicker ? "manual" : "dispatcher")}
          onCreate={(project, settings, hostChoosesModel) =>
            void (manualPicker
              ? selection.createManualThread(project, settings)
              : selection.create(project, settings, hostChoosesModel))
          }
          onRetrySelection={
            manualPicker ? selection.retryManualThreadCreation : selection.retrySelection
          }
          renderThread={(thread, index) => (
            <OrchestratorThreadRow
              thread={thread}
              title={thread.title}
              environmentLabel={environmentLabel(thread)}
              separated={index > 0}
              disabled={manualPicker ? selection.manualSaving : selection.saving}
              onPress={() => {
                const ref = { environmentId: thread.environmentId, threadId: thread.id };
                if (manualPicker) void selection.setManualThreadOverride(ref);
                else void selection.select(ref);
              }}
            />
          )}
        />
      ) : null}
    </OrchestratorTabSwipeSurface>
  );
}

const STATUS_TEXT = {
  done: "text-adaptive-emerald-700-300",
  input: "text-adaptive-sky-600-400",
  issue: "text-warning-foreground",
} as const;

/** Isolated so 60/120fps keyboard animation frames only re-render the footer strip. */
function OrchestratorTabFooter(props: {
  readonly view: OrchestratorTab;
  readonly doneCount: number;
  readonly inputCount: number;
  readonly onSelect: (next: OrchestratorTab) => void;
  readonly onHeightChange: (height: number) => void;
}) {
  const gt = useGT();
  const tabs = useWorkspaceTabs();
  const bottomClearance = tabs?.bottomClearance;
  const keyboardHeight = useKeyboardState((keyboard) => keyboard.height);
  const [restingClearance, setRestingClearance] = useState<number | null>(null);
  if (
    keyboardHeight === 0 &&
    bottomClearance !== undefined &&
    restingClearance !== bottomClearance
  ) {
    setRestingClearance(bottomClearance);
  }
  return (
    <View
      className="w-full max-w-[720px] self-center px-4 pt-2"
      onLayout={(event) => props.onHeightChange(event.nativeEvent.layout.height)}
      style={{
        paddingBottom: restingFooterClearance({
          clearance: bottomClearance,
          keyboardHeight,
          resting: restingClearance,
        }),
      }}
    >
      <SegmentedControl<OrchestratorTab>
        role="tab"
        variant="card"
        selected={props.view}
        options={[
          { value: "done", label: gt`Done ${{ count: props.doneCount }}` },
          { value: "compose", label: gt`Composer` },
          { value: "input", label: gt`Input ${{ count: props.inputCount }}` },
        ]}
        onSelect={props.onSelect}
      />
    </View>
  );
}

function BackToSavedDispatcher(props: { readonly manual: boolean; readonly onPress: () => void }) {
  const gt = useGT();
  const afterEditorFlush = use(OrchestratorDraftSwitchContext);
  return (
    <Button
      label={props.manual ? gt`Back to manual thread` : gt`Back to saved dispatcher`}
      tone="text"
      size="compact"
      onPress={() => {
        if (afterEditorFlush) afterEditorFlush(props.onPress);
        else props.onPress();
      }}
    />
  );
}

function OrchestratorThreadRow(props: {
  readonly thread?: EnvironmentThreadShell | undefined;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly environmentLabel?: string | undefined;
  readonly status?: string;
  readonly statusTone?: keyof typeof STATUS_TEXT;
  readonly timeLabel?: string | undefined;
  readonly separated: boolean;
  readonly disabled?: boolean;
  readonly swipeAccessibility?: ThreadSwipeAccessibility | undefined;
  readonly onPress: () => void;
}) {
  const afterEditorFlush = use(OrchestratorDraftSwitchContext);
  const project = useProject(
    props.thread
      ? { environmentId: props.thread.environmentId, projectId: props.thread.projectId }
      : null,
  );
  const { presentation } = useEnvironmentPresentation(
    props.thread?.environmentId ?? props.environmentId ?? null,
  );
  return (
    <Pressable
      {...props.swipeAccessibility}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={() => {
        if (afterEditorFlush) afterEditorFlush(props.onPress);
        else props.onPress();
      }}
      className="min-h-[60px] flex-row items-center gap-3 border-separator px-2 py-2.5 active:bg-subtle"
      style={props.separated ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
    >
      <View className="size-7 items-center justify-center">
        {project ? (
          <ProjectFavicon
            environmentId={project.environmentId}
            workspaceRoot={project.workspaceRoot}
            faviconPath={project.faviconPath}
            projectIcon={project.projectIcon}
            projectTitle={project.title}
            size={26}
          />
        ) : (
          <SymbolView name="folder" size={20} tintColorClassName="accent-icon-muted" />
        )}
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-base font-t3-medium text-foreground" numberOfLines={2}>
          {props.title}
        </Text>
        {props.subtitle ? (
          <Text className="text-sm text-foreground-muted" numberOfLines={1}>
            {props.subtitle}
          </Text>
        ) : null}
        {props.environmentLabel || props.status || props.timeLabel ? (
          <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
            {props.environmentLabel ? (
              <View className="min-w-0 shrink flex-row items-center gap-1">
                <EnvironmentMachineSymbol
                  kind={resolveEnvironmentMachineKind(presentation?.serverConfig ?? null)}
                  size={12}
                  tintColorClassName="accent-icon-muted"
                />
                <Text className="shrink text-sm text-foreground-muted" numberOfLines={1}>
                  {props.environmentLabel}
                </Text>
              </View>
            ) : null}
            {props.status && props.statusTone ? (
              <Text className={cn("text-sm font-t3-medium", STATUS_TEXT[props.statusTone])}>
                {props.status}
              </Text>
            ) : null}
            {props.timeLabel ? (
              <Text className="text-sm text-foreground-muted">{props.timeLabel}</Text>
            ) : null}
          </View>
        ) : null}
      </View>
      <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
    </Pressable>
  );
}
