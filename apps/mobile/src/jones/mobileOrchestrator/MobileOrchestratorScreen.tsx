import type { DispatcherRecoveryTarget } from "./dispatcherFailure";
import { useAtom, useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  useNavigationState,
} from "@react-navigation/native";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  resolveEnvironmentMachineKind,
  ThreadId,
  type EnvironmentId as EnvironmentIdType,
} from "@t3tools/contracts";
import { composerDraftsAtom, composerDraftsLoadedAtom } from "../../state/use-composer-drafts";
import {
  answerReplyDraftKey,
  orchestratorDraftKey,
  readOrchestratorDraftKey,
  UNASSIGNED_ORCHESTRATOR_DRAFT,
  type AnswerReply,
} from "./draft";
import { AsyncResult } from "effect/reactivity";
import { useGT, useLocale } from "gt-react-native";
import { use, useState } from "react";
import { Keyboard, Modal, Platform, Pressable, StyleSheet, TextInput, View } from "react-native";
import { useKeyboardState, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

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
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useRetryEnvironment } from "../../features/connection/useRetryEnvironment";
import {
  SwipeableScrollGateProvider,
  useSwipeableScrollGate,
} from "../../features/home/thread-swipe-actions";
import { useWorkspaceTabs } from "../../features/layout/workspace/WorkspaceTabsContext";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { cn } from "../../lib/cn";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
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
import {
  NewDispatcherProjectPicker,
  type NewDispatcherSettings,
} from "./NewDispatcherProjectPicker";
import { useThreadOutboxMessages } from "../../state/use-thread-outbox";
import { DispatcherFailoverHosts, type FailoverHostRow } from "./DispatcherFailoverHosts";
import { useDispatcherSlots } from "./dispatcherSync";
import { useDispatcherSelection } from "./useDispatcherSelection";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { OrchestratorAnswerNotice } from "./OrchestratorAnswerNotice";
import { OrchestratorComposer } from "./OrchestratorComposer";
import { OrchestratorHiddenShelf } from "./OrchestratorHiddenShelf";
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
  const [picker, setPicker] = useState<"threads" | "new" | null>(null);
  const [openedDraftKey, setOpenedDraftKey] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<{ readonly draftKey: string } | null>(null);
  const drafts = useAtomValue(composerDraftsAtom);
  const draftsLoaded = useAtomValue(composerDraftsLoadedAtom);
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
  const [footerHeight, setFooterHeight] = useState(0);
  const { environments, state: workspace } = useWorkspaceState();
  const permitted = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const readable = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const retryEnvironment = useRetryEnvironment();
  const savedPreferences = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
  const dispatcher = useDispatcherSlots(environments, permitted, savedPreferences);
  const savedTarget = dispatcher.target;
  const setupHost = environments.find(
    (item) => item.environmentId === dispatcher.setupEnvironmentId,
  );
  const dispatcherHostLabel = (id: EnvironmentIdType) =>
    environments.find((item) => item.environmentId === id)?.environmentLabel ??
    savedConnectionsById[id]?.environmentLabel ??
    id;
  const replyDraftKey = selectedAnswerReplyDraftKey(drafts);
  const openedKey = replyDraftKey ?? openedDraftKey;
  const target = openedKey === null ? savedTarget : readOrchestratorDraftKey(openedKey);
  const targetRef = target
    ? {
        environmentId: EnvironmentId.make(target.environmentId),
        threadId: ThreadId.make(target.threadId),
      }
    : null;
  const recoveryTargets: DispatcherRecoveryTarget[] = dispatcher.hosts.flatMap((host) => {
    if (!host.slot?.binding) return [];
    return [
      {
        environmentId: host.environmentId,
        threadId: host.slot.binding.threadId,
        slot: host.slot,
        canOperate: host.reachable,
        label: dispatcherHostLabel(host.environmentId),
      },
    ];
  });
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
  const selection = useDispatcherSelection(draftKey, dispatcher.hosts, dispatcher.order, () => {
    selectAnswerReplyDraft(null);
    setOpenedDraftKey(null);
    setFocusRequest(null);
    setPicker(null);
  });
  function openReply(answer: AnswerReply) {
    const reply = existingAnswerReplyDraftBinding(drafts, answer);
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
  const requestDraftKeys = new Set(
    Object.keys(drafts).filter((key) => {
      const draft = drafts[key];
      return (
        draft && (draft.text.trim() || draft.attachments.length > 0 || draft.orchestratorSubmission)
      );
    }),
  );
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
    return [{ key, thread, owner, reply: drafts[key]?.orchestratorAnswerReply?.binding }];
  });
  const targetShell = useThreadShell(targetRef);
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
  const loading = AsyncResult.isInitial(preferences) || workspace.isLoadingConnections;
  const canAddEnvironment = !loading && !workspace.hasConnections;
  const setupMessage = targetRef
    ? null
    : loading
      ? gt`Loading dispatcher…`
      : canAddEnvironment
        ? gt`Pair with the Jones Code environment that will route your requests.`
        : setupHost
          ? gt`Set up a dispatcher on ${{ environment: setupHost.environmentLabel }}.`
          : gt`Choose your Jarvis chat or create a dedicated chat to dispatch requests.`;
  const incompleteQueues =
    workspace.hasPendingShellSnapshot ||
    environments.some((item) => item.isEnabled && item.connectionState !== "connected");
  const { swipeEnabled, scrollGateHandlers } = useSwipeableScrollGate();
  const [queueWidth, setQueueWidth] = useState(0);
  const format = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
  const environmentLabel = (thread: EnvironmentThreadShell) =>
    savedConnectionsById[thread.environmentId]?.environmentLabel;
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
        {(close) => (
          <OrchestratorThreadRow
            thread={thread}
            title={thread.title}
            environmentLabel={environmentLabel(thread)}
            status={status}
            statusTone={queue === "input" ? "input" : completionIssue ? "issue" : "done"}
            timeLabel={Number.isFinite(timestamp) ? format.format(timestamp) : undefined}
            separated={index > 0}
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
          dispatcherSlotRequest={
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
            !routingThread && workspace.hasReadyEnvironment ? () => setPicker("new") : undefined
          }
          onChooseThread={() => {
            selection.clearError();
            setPicker("threads");
          }}
          otherDrafts={
            otherDrafts.length > 0 ? (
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
                      owner
                        ? savedConnectionsById[owner.environmentId]?.environmentLabel
                        : undefined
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
            ) : null
          }
          leading={
            openedKey !== null &&
            (!savedTarget || orchestratorDraftKey(savedTarget) !== draftKey) ? (
              <BackToSavedDispatcher
                onPress={() => {
                  selectAnswerReplyDraft(null);
                  setOpenedDraftKey(null);
                  setFocusRequest(null);
                }}
              />
            ) : undefined
          }
        >
          {!targetRef &&
          setupHost &&
          !selection.pendingStage &&
          !recoveryTargets.some((ref) => ref.environmentId === setupHost.environmentId) ? (
            <Button
              label={gt`Start new dispatcher thread`}
              size="compact"
              disabled={selection.saving}
              onPress={() => void selection.rotateOnHost(setupHost.environmentId)}
            />
          ) : !targetRef && selection.pendingStage ? (
            <Button
              label={gt`Retry dispatcher selection`}
              size="compact"
              disabled={selection.saving}
              onPress={() => void selection.retrySelection()}
            />
          ) : null}
          {!picker && selection.error ? <Notice message={selection.error} tone="danger" /> : null}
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
      <View
        className="w-full max-w-[720px] self-center px-4 pt-2"
        onLayout={(event) => setFooterHeight(event.nativeEvent.layout.height)}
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
          selected={view}
          options={[
            { value: "done", label: gt`Done ${{ count: queues.done.visible.length }}` },
            { value: "compose", label: gt`Composer` },
            { value: "input", label: gt`Input ${{ count: queues.input.visible.length }}` },
          ]}
          onSelect={selectTab}
        />
      </View>
      {composerVisible && Platform.OS === "ios" && !Platform.isPad ? (
        <OrchestratorKeyboardBackdrop />
      ) : null}
      {picker ? (
        <RoutingThreadPicker
          threads={threads.filter((thread) => permitted.has(thread.environmentId))}
          environmentLabel={environmentLabel}
          saving={selection.saving}
          error={selection.error}
          onClose={() => {
            if (selection.canClose()) setPicker(null);
          }}
          creating={picker === "new"}
          pendingStage={selection.pendingStage}
          createEnvironments={connectedForCreation}
          preferredEnvironment={targetRef?.environmentId ?? dispatcher.setupEnvironmentId}
          failoverHosts={dispatcher.order.map((id) => {
            const host = dispatcher.hosts.find((item) => item.environmentId === id);
            return {
              id,
              label: dispatcherHostLabel(id),
              readiness: host?.readiness ?? "not_connected",
            };
          })}
          onConnectHost={(id) => {
            setPicker(null);
            navigation.navigate("ConnectionsNew", { routeFor: id });
          }}
          onOrderChange={(ids) => void selection.setHostOrder(ids)}
          onNew={() => {
            selection.clearError();
            setPicker("new");
          }}
          onBack={() => setPicker("threads")}
          onCreate={(project, settings) => void selection.create(project, settings)}
          onRetrySelection={() => void selection.retrySelection()}
          onSelect={(thread) =>
            void selection.select({ environmentId: thread.environmentId, threadId: thread.id })
          }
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

function BackToSavedDispatcher(props: { readonly onPress: () => void }) {
  const gt = useGT();
  const afterEditorFlush = use(OrchestratorDraftSwitchContext);
  return (
    <Button
      label={gt`Back to saved dispatcher`}
      tone="text"
      size="compact"
      onPress={() => {
        if (afterEditorFlush) afterEditorFlush(props.onPress);
        else props.onPress();
      }}
    />
  );
}

function OrchestratorKeyboardBackdrop() {
  // The dock rises with this same height. Cover only the part behind the translucent keyboard
  // so the controls still in view keep their usual position and touch behavior.
  const { height } = useReanimatedKeyboardAnimation();
  const style = useAnimatedStyle(() => ({ height: Math.max(0, -height.value) }));

  return (
    <Animated.View
      testID="orchestrator-keyboard-backdrop"
      className="absolute inset-x-0 bottom-0 bg-screen"
      style={style}
      pointerEvents="none"
      accessible={false}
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

function RoutingThreadPicker(props: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly environmentLabel: (thread: EnvironmentThreadShell) => string | undefined;
  readonly onClose: () => void;
  readonly creating: boolean;
  readonly pendingStage: "create" | "save" | null;
  readonly createEnvironments: ReadonlySet<EnvironmentIdType>;
  readonly preferredEnvironment: EnvironmentIdType | null;
  readonly onNew: () => void;
  readonly onBack: () => void;
  readonly onCreate: (project: EnvironmentProject, settings: NewDispatcherSettings) => void;
  readonly onRetrySelection: () => void;
  readonly failoverHosts: readonly FailoverHostRow[];
  readonly onConnectHost: (id: EnvironmentIdType) => void;
  readonly onOrderChange: (ids: readonly EnvironmentIdType[]) => void;
  readonly saving: boolean;
  readonly error: string | null;
  readonly onSelect: (thread: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const colors = useControlTheme().colors;
  const [query, setQuery] = useState("");
  const [showOrder, setShowOrder] = useState(false);
  const search = query.trim().toLocaleLowerCase();
  const candidates = props.threads
    .filter(
      (thread) =>
        isOrchestratorConversation(thread) &&
        thread.source.threadMessagesBlocked !== true &&
        (search === "" ||
          [thread.title, props.environmentLabel(thread)].some((value) =>
            value?.toLocaleLowerCase().includes(search),
          )),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.title.localeCompare(b.title));
  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="pageSheet"
      backdropColor={colors["--color-screen"]}
      onRequestClose={props.onClose}
    >
      <SafeAreaProvider style={{ flex: 1 }}>
        <View className="flex-1 bg-screen">
          <SafeAreaView style={{ flex: 1 }}>
            <View className="gap-3 px-4 py-3">
              <View className="flex-row flex-wrap items-center justify-between gap-2">
                <Text
                  accessibilityRole="header"
                  className="text-xl font-t3-semibold text-foreground"
                >
                  {props.creating ? gt`Choose project` : gt`Choose dispatcher`}
                </Text>
                <View className="flex-row items-center gap-1">
                  <Button
                    label={props.creating ? gt`Back` : gt`New Dispatcher`}
                    size="compact"
                    onPress={props.creating ? props.onBack : props.onNew}
                    disabled={props.saving}
                  />
                  <Button
                    label={gt`Close`}
                    size="compact"
                    onPress={props.onClose}
                    disabled={props.saving}
                  />
                </View>
              </View>
              {!props.creating &&
              (props.failoverHosts.length > 1 ||
                props.failoverHosts.some(
                  ({ readiness }) => readiness !== "ready" && readiness !== "routing",
                )) ? (
                <Button
                  label={showOrder ? gt`Choose dispatcher` : gt`Failover order`}
                  size="compact"
                  onPress={() => setShowOrder(!showOrder)}
                  disabled={props.saving || props.pendingStage !== null}
                />
              ) : null}
              {!props.creating && !showOrder && !props.pendingStage ? (
                <TextInput
                  accessibilityLabel={gt`Search threads`}
                  placeholder={gt`Search threads`}
                  placeholderTextColor={colors["--color-foreground-muted"]}
                  value={query}
                  onChangeText={setQuery}
                  className="min-h-[44px] rounded-xl bg-grouped-card px-3 text-foreground"
                />
              ) : null}
              {props.error ? <Notice message={props.error} tone="danger" /> : null}
            </View>
            {props.pendingStage ? (
              <View className="px-4">
                <Button
                  label={
                    props.pendingStage === "save"
                      ? gt`Retry dispatcher selection`
                      : gt`Retry dispatcher creation`
                  }
                  size="compact"
                  onPress={props.onRetrySelection}
                  disabled={props.saving}
                />
              </View>
            ) : props.creating ? (
              <NewDispatcherProjectPicker
                permitted={props.createEnvironments}
                preferredEnvironment={props.preferredEnvironment}
                saving={props.saving}
                onCreate={props.onCreate}
              />
            ) : showOrder ? (
              <DispatcherFailoverHosts
                hosts={props.failoverHosts}
                saving={props.saving}
                onConnect={props.onConnectHost}
                onOrderChange={props.onOrderChange}
              />
            ) : (
              // oxlint-disable-next-line t3code/require-registered-list-scroll -- The picker is a standalone page sheet.
              <LegendList
                style={{ flex: 1 }}
                contentContainerStyle={{ paddingHorizontal: 16 }}
                data={candidates}
                estimatedItemSize={60}
                extraData={props.saving}
                keyExtractor={threadKey}
                keyboardShouldPersistTaps="handled"
                renderItem={({ item, index }) => (
                  <OrchestratorThreadRow
                    thread={item}
                    title={item.title}
                    environmentLabel={props.environmentLabel(item)}
                    separated={index > 0}
                    disabled={props.saving}
                    onPress={() => props.onSelect(item)}
                  />
                )}
                ListEmptyComponent={
                  <Text className="px-6 py-4 text-foreground-muted">
                    {search
                      ? gt`No matching threads.`
                      : gt`Choose an environment with send access and create a chat.`}
                  </Text>
                }
              />
            )}
          </SafeAreaView>
        </View>
      </SafeAreaProvider>
    </Modal>
  );
}
