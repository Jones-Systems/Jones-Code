import { withMessageContext } from "../../jones/composer/messageContext";
import {
  acknowledgeAccountRouting,
  canRouteAccountForSelection,
} from "../../jones/accountRouting/composerAccountRouting";
import {
  captureAutoLaunch,
  type AutoLaunchRecoveryRecord,
} from "../../jones/accountRouting/autoLaunchRecovery";
import {
  resolveFirstSendWorktreePreparation,
  usesVerifiedDefault,
} from "../../jones/composer/firstSendWorktree";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  type EnvironmentId,
  type MessageId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  EnvironmentContextRecord,
  ResponseContextRecord,
  ThreadContextRecord,
} from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import { DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { awaitsRecoveredLaunch, pendingSends } from "../../jones/pendingSends/store";
import { usePendingTurn } from "../../jones/pendingSends/usePendingTurn";
import {
  createCopyFailedMessageAction,
  createPendingComposerRecovery,
  notifyFailedSendKeptDraft,
  notifyOffThreadFailedSend,
} from "../../jones/pendingSends/composerRecovery";
import {
  isClearComposerCommand,
  isForkComposerCommand,
  parseSideChatCommand,
} from "@t3tools/shared/composerTrigger";
import { readWorktreeBaseBranch } from "../../worktreeRepositoryChoiceStore";
import { armFreshSession, disarmFreshSession, readFreshSessionArm } from "./freshSessionArms";
import {
  acknowledgeComposerSelection,
  composerSelectionForDispatch,
} from "../../jones/threadConfiguration/composerSelection";
import { useImportedHistoryComposer } from "../../jones/importedHistory/useImportedHistoryComposer";
import { presentLaunchedThreadShell } from "../../jones/pendingSends/launchedThreadShell";
import { noteComposerSentByHand } from "../../jones/superwhisper/lateTranscriptReview";
import { clearSubmittedComposer } from "./composerSendRecovery";
import {
  mergeDirectPreviewAnnotation,
  resolveBackgroundDraftWorkspaceOptions,
  shouldDockDraftHeroForSubmission,
  buildExpiredTerminalContextToastCopy,
  deriveComposerSendState,
  boundAttachmentIds,
  formatOutgoingPrompt,
  optimisticMessageAttachments,
  planComposerTurn,
  deriveComposerSendTitle,
  snapshotComposerSend,
  makeThreadErrorSetter,
} from "../ChatView.logic";
import { isUsageLimitsCommand } from "@t3tools/shared/usageLimits";
import { skillReloadRefresh } from "@t3tools/client-runtime/providerSkills";
import { wasBootstrapThreadDeleted, wasLaunchThreadIdTaken } from "@t3tools/client-runtime/errors";
import {
  declinePendingApprovals,
  sendApprovalFeedback,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  parseCodexFeedbackCommand,
  submitCodexFeedback,
  type CodexFeedbackSubmission,
} from "@t3tools/client-runtime/state/threads";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { createModelSelection } from "@t3tools/shared/model";
import { type SetStateAction, useLayoutEffect, useRef } from "react";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { type ComposerSubmissionIntent } from "../../composer-logic";
import { type ChatMessage, DEFAULT_INTERACTION_MODE } from "../../types";
import { recordPromptSent } from "../GitHubStarPrompt";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { randomUUID, newMessageId, newThreadId } from "~/lib/utils";
import { planAdvanceToNextThread } from "../../advanceToNextThread";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { buildThreadRouteParams, isThreadRoutePathname } from "../../threadRoutes";
import {
  beginBackgroundDraftSubmissionByRef,
  clearBackgroundDraftSubmissionByRef,
  finalizePromotedDraftThreadByRef,
  hasUnresolvedAutoDraftLaunch,
  markPromotedDraftThreadByRef,
  reserveAutoDraftLaunch,
  restoreFailedDraftThread,
  settleAutoDraftLaunch,
  checkoutPullRequestUrlToLink,
  composerDraftHasUserContent,
  composerTargetKey,
  isFollowUpDraft,
  markFollowUpDraft,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type DraftThreadEnvMode,
  useComposerDraftStore,
  DraftId,
} from "../../composerDraftStore";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import {
  collectInlineContextIds,
  ensureInlineContextReferences,
  formatInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  buildMessageContext,
  previewAnnotationContextReference,
  responseContextReference,
} from "../../lib/composerContextRecords";
import { readThreadShell } from "../../state/entities";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadEnvironment } from "../../state/threads";
import { vcsEnvironment } from "../../state/vcs";
import { runMobileComposerTransition } from "./draftHeroTransition";
import { useClientSettingsHydrated } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useWorktreeRepositoryChoices } from "../../hooks/useWorktreeRepositoryChoices";
import { environmentPresentations } from "../../state/presentation";
import {
  approvalRedirectNotice,
  composerDraftContentChanged,
  loadBalancingSendWarning,
  multipleModelSendBlock,
  referencedThreadContexts,
} from "./composerSend.logic";
import { useMultipleModelSend } from "./useMultipleModelSend";
import type { SideChatMessage } from "./useSideChat";
import {
  FORK_UNAVAILABLE,
  type ComposerDispatchMode,
  type ForkLatest,
} from "@t3tools/client-runtime/state/composer-dispatch";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  refreshExpiredAttachmentUploads,
  readAttachmentUpload,
  releaseDraftAttachments,
  retryAttachmentUpload,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  countPreparingComposerImages,
  holdComposerSend,
  watchComposerSendEdits,
} from "./preparingComposerImages";
import {
  composerImageDedupKey,
  environmentFileUploadLimit,
  fileAttachmentCapabilityBlockReason,
} from "./composerAttachmentFiles";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { readEnvironmentScope, readPreparedConnection } from "../../state/session";
import { ensureWorktreeLayoutApproved } from "../../worktreeLayoutApproval";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  threadContextsOutsideEnvironment,
} from "@t3tools/shared/composerContextReferences";
import {
  draftFanoutSelectionsAtom,
  draftSendState,
  type MultipleModelTarget,
  resolveMultipleModelTargets,
  prepareTurnAttachments,
} from "./chatViewSend";
import {
  presentThreadShell,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { Dispatch } from "react";
import type { ComposerThreadTarget } from "../../composerDraftStore";
import type { ProviderInstanceEntry } from "../../providerInstances";
import type { SessionPhase } from "../../types";
import type { DraftSessionState } from "../../composerDraftStore";
import { draftSendGroup } from "../../lib/draftThreadGroup";
import type { ComposerHandleRef } from "../../composerHandleContext";
import type { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import type { useDraftEnvironmentRouting } from "./useDraftEnvironmentRouting";
import type { useLocalDispatchState } from "./useLocalDispatchState";
import type { usePendingThreadRequests } from "./usePendingThreadRequests";
import type { useQueuedRunEdit } from "./useQueuedRunEdit";
import type { useTimelineFollow } from "./useTimelineFollow";
import type { useUsageLimitsPanel } from "./useUsageLimitsPanel";
import type { useWorktreeSetup } from "./useWorktreeSetup";
import { type M, useMessages, msg } from "gt-react";
import { restoreComposerDraft } from "./chatViewSend";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import * as Equal from "effect/Equal";
import { readPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";

const ENVIRONMENT_UNAVAILABLE_SEND_TOAST_TRAIL_SIZE = 3;

function readEnvironmentPresentation(environmentId: EnvironmentId) {
  return appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId);
}

function liveAttachmentCapabilities(
  environmentId: EnvironmentId,
  files: ReadonlyArray<ComposerFileAttachment>,
  m: M,
) {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId) ?? null;
  const supportsAttachmentUploads = config !== null;
  return {
    supportsAttachmentUploads,
    fileBlockReason: fileAttachmentCapabilityBlockReason(
      {
        files,
        environmentId,
        attachmentUploadsCapabilityKnown: config !== null,
        supportsAttachmentUploads,
        ...environmentFileUploadLimit(config, readPreparedConnection(environmentId)),
      },
      m,
    ),
  };
}

// The reply leads the message, so its card sits above the text it is about. Text that
// already points at that response, from a pasted card, keeps its one reference.
function withReplyReference(prompt: string, replyTo: ResponseContextRecord | null) {
  return replyTo && !collectInlineContextIds(prompt).includes(replyTo.contextId)
    ? `${formatInlineContextReference(responseContextReference(replyTo))} ${prompt}`
    : prompt;
}

function draftHasNonPromptContent(target: ComposerThreadTarget) {
  const draft = useComposerDraftStore.getState().getComposerDraft(target);
  return draft ? composerDraftHasUserContent({ ...draft, prompt: "" }) : false;
}

type PendingThreadRequests = ReturnType<typeof usePendingThreadRequests>;
type LocalDispatchState = ReturnType<typeof useLocalDispatchState>;
type DraftEnvironmentRouting = ReturnType<typeof useDraftEnvironmentRouting>;
type UsageLimitsPanel = ReturnType<typeof useUsageLimitsPanel>;
type TimelineFollow = ReturnType<typeof useTimelineFollow>;

interface ComposerSendInput {
  readonly isImportedHistory: boolean;
  readonly steeringBlockedByQuestion: boolean;
  readonly workspaceMissing?: boolean;
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly draftId: DraftId | null;
  readonly draftThread: DraftSessionState | null;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeThreadKey: string | null;
  readonly activeThreadBranch: string | null;
  readonly activeProject: EnvironmentProject | null;
  readonly activeProjectIsScratch: boolean;
  readonly activeProjectDefaultModelSelection: ModelSelection | null;
  readonly activeMessageCount: number;
  readonly isServerThread: boolean;
  readonly isLocalDraftThread: boolean;
  readonly isGitRepo: boolean;
  /** Undefined until the project folder's Git status has loaded. */
  readonly knownIsGitRepo: boolean | undefined;
  readonly phase: SessionPhase;
  readonly runtimeMode: RuntimeMode;
  readonly sendEnvMode: DraftThreadEnvMode;
  /** Tracked repositories a new worktree takes; undefined leaves the choice to the server. */
  readonly worktreeRepositories: ReadonlyArray<{ readonly path: string }> | undefined;
  readonly startFromOrigin: boolean;
  readonly localCheckoutBranchMismatch: {
    readonly threadBranch: string;
    readonly currentBranch: string;
  } | null;
  readonly logicalProjectEnvironments: ReturnType<typeof useLogicalProjectEnvironments>;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly composerRef: ComposerHandleRef;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly promptRef: { current: string };
  readonly composerImagesRef: { current: ComposerImageAttachment[] };
  readonly composerFilesRef: { current: ComposerFileAttachment[] };
  readonly composerTerminalContextsRef: { current: TerminalContextDraft[] };
  readonly composerEnvironmentContextsRef: { current: EnvironmentContextRecord[] };
  readonly feedbackUploadsInFlightRef: { readonly current: Set<string> };
  readonly queuedRunEdit: ReturnType<typeof useQueuedRunEdit>;
  readonly isRevertingCheckpoint: boolean;
  readonly threadDetailLoading: boolean;
  readonly activeEnvironmentUnavailable: boolean;
  readonly isSendBusy: boolean;
  readonly sendQueuesBehindSetup: boolean;
  readonly isDraftHeroState: boolean;
  readonly panelAnimationsActive: boolean;
  readonly panelAnimationDurationMs: number;
  readonly keepFullHistory: boolean;
  /** `/clear` can arm a fresh session on this thread. */
  readonly freshSessionAvailable: boolean;
  readonly onForkLatest: ForkLatest | undefined;
  readonly resumeCompactionTokens: number | null;
  readonly usageLimitsKey: string | null;
  readonly usageLimitsOffered: boolean;
  readonly openUsageLimits: UsageLimitsPanel["open"];
  readonly clearUsageLimitsFor: UsageLimitsPanel["clearFor"];
  readonly needsLoadBalancing: boolean;
  readonly loadBalancing: DraftEnvironmentRouting["loadBalancing"];
  readonly refreshBeforeSend: DraftEnvironmentRouting["refreshBeforeSend"];
  readonly readPendingEnvironmentChange: DraftEnvironmentRouting["readPendingEnvironmentChange"];
  readonly pendingApprovals: PendingThreadRequests["pendingApprovals"];
  readonly respondingRequestIds: PendingThreadRequests["respondingRequestIds"];
  readonly activePendingUserInput: PendingThreadRequests["activePendingUserInput"];
  readonly onAdvanceActivePendingUserInput: PendingThreadRequests["onAdvanceActivePendingUserInput"];
  readonly onRespondToApproval: PendingThreadRequests["onRespondToApproval"];
  readonly beginLocalDispatch: LocalDispatchState["beginLocalDispatch"];
  readonly resetLocalDispatch: LocalDispatchState["resetLocalDispatch"];
  readonly beginWorktreeSetup: ReturnType<typeof useWorktreeSetup>["begin"];
  readonly captureDraftHeroComposerRect: () => void;
  readonly setDockedDraftHeroThreadKey: Dispatch<SetStateAction<string | null>>;
  readonly setSetupQueueSendThreadKey: Dispatch<SetStateAction<string | null>>;
  readonly setOptimisticUserMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  /** Takes ownership of, and later releases, an optimistic message's blob previews. */
  readonly optimisticBlobPreviews: {
    readonly track: (message: ChatMessage) => void;
    readonly release: (message: ChatMessage) => void;
  };
  readonly setFeedbackSubmissionsByThreadKey: Dispatch<
    SetStateAction<Record<string, ReadonlyArray<CodexFeedbackSubmission>>>
  >;
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
  readonly setKeepFullHistory: (threadKey: string, keep: boolean) => void;
  readonly anchorNewTurn: TimelineFollow["anchorNewTurn"];
  readonly acknowledgeActiveThreadWoke: () => void;
  readonly onNewThreadAccepted?: ((thread: ScopedThreadRef) => void) | undefined;
  /** Resolves true once the side chat started and got the prompt. */
  readonly onSideChat?: ((message: SideChatMessage | undefined) => Promise<boolean>) | undefined;
  /** Refuses `/side` with this reason and keeps the draft. */
  readonly sideChatDisabledReason: string | null;
  readonly handleNewThreadInActiveProject: () => void;
  readonly persistThreadSettingsForNextTurn: (input: {
    threadId: ThreadId;
    createdAt: string;
    branch?: string;
    runtimeMode: RuntimeMode;
    interactionMode: ProviderInteractionMode;
  }) => Promise<AtomCommandResult<void, unknown>>;
  /** Links a checked-out pull request to its thread; best effort, failures only logged. */
  readonly linkCheckoutPullRequest: (threadRef: ScopedThreadRef, url: string) => void;
}

/**
 * Everything the composer's send button can start: a turn on this thread or a new one,
 * a multiple-model start, a queued or steering message, a plan follow-up or implementation
 * thread, a feedback upload, and resuming an interrupted run. Each path restores the draft
 * when it fails.
 */
export function useComposerSend(input: ComposerSendInput) {
  const m = useStableCallback(useMessages());
  const {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    draftThread,
    activeThread,
    activeThreadKey,
    activeThreadBranch,
    activeProject,
    activeProjectIsScratch,
    activeProjectDefaultModelSelection,
    activeMessageCount,
    isServerThread,
    isLocalDraftThread,
    isGitRepo,
    knownIsGitRepo,
    phase,
    runtimeMode,
    sendEnvMode,
    worktreeRepositories,
    startFromOrigin,
    localCheckoutBranchMismatch,
    logicalProjectEnvironments,
    providerInstanceEntries,
    composerRef,
    composerDraftTarget,
    promptRef,
    composerImagesRef,
    composerFilesRef,
    composerTerminalContextsRef,
    composerEnvironmentContextsRef,
    feedbackUploadsInFlightRef,
    queuedRunEdit,
    isRevertingCheckpoint,
    threadDetailLoading,
    activeEnvironmentUnavailable,
    isSendBusy,
    sendQueuesBehindSetup,
    isDraftHeroState,
    panelAnimationsActive,
    panelAnimationDurationMs,
    keepFullHistory,
    freshSessionAvailable,
    onForkLatest,
    resumeCompactionTokens,
    usageLimitsKey,
    usageLimitsOffered,
    openUsageLimits,
    clearUsageLimitsFor,
    needsLoadBalancing,
    loadBalancing,
    refreshBeforeSend,
    readPendingEnvironmentChange,
    pendingApprovals,
    respondingRequestIds,
    activePendingUserInput,
    onAdvanceActivePendingUserInput,
    onRespondToApproval: onRespondToApprovalStable,
    beginLocalDispatch,
    resetLocalDispatch,
    beginWorktreeSetup,
    captureDraftHeroComposerRect,
    setDockedDraftHeroThreadKey,
    setSetupQueueSendThreadKey,
    setOptimisticUserMessages,
    optimisticBlobPreviews,
    setFeedbackSubmissionsByThreadKey,
    setThreadError,
    setKeepFullHistory,
    anchorNewTurn,
    acknowledgeActiveThreadWoke,
    onSideChat,
    sideChatDisabledReason,
    handleNewThreadInActiveProject,
    persistThreadSettingsForNextTurn,
    linkCheckoutPullRequest,
  } = input;
  const linkedEnvironments = useLinkedEnvironments(environmentId);
  const handleNewThread = useNewThreadHandler();
  const navigate = useNavigate();
  const router = useRouter();
  const clientSettingsHydrated = useClientSettingsHydrated();
  const startThreadTurn = usePendingTurn();
  const uploadThreadFeedback = useOrchestrationCommand(threadEnvironment.uploadFeedback, {
    reportFailure: false,
  });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const refreshLocalStatus = useAtomCommand(vcsEnvironment.refreshLocalStatusForPicker, {
    reportFailure: false,
  });
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const clearComposerDraftContent = useComposerDraftStore((store) => store.clearComposerContent);
  const { tracksGitRepositories } = useWorktreeRepositoryChoices(activeProject);
  const sendToMultipleModels = useMultipleModelSend({
    environmentId,
    activeThread,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    composerDraftTarget,
    composerRef,
    promptRef,
    runtimeMode,
    projectIsGitRepo: isGitRepo,
    tracksGitRepositories,
    startFromOrigin,
    worktreeRepositories,
    resetLocalDispatch,
    setThreadError,
  });
  const { sendInFlight: sendInFlightRef } = draftSendState(routeThreadKey);
  const composerSendGenerationRef = useRef(0);
  const composerRecoveryGenerationRef = useRef(new Map<string, number>());
  const importedHistory = useImportedHistoryComposer(environmentId, activeThread?.id ?? null);
  const environmentUnavailableSendToastSlotRef = useRef(0);
  // Read current approvals after asynchronous layout and decline work.
  const pendingApprovalsRef = useRef(pendingApprovals);
  const respondingRequestIdsRef = useRef(respondingRequestIds);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors approvals into refs that an async send reads after awaiting uploads
  useLayoutEffect(() => {
    pendingApprovalsRef.current = pendingApprovals;
    respondingRequestIdsRef.current = respondingRequestIds;
  }, [pendingApprovals, respondingRequestIds]);

  const notSentToastId = `chat-send-draft-not-sent:${draftId}`;
  // Auto balance can move a draft to another machine, and so to another key, while it stays open.
  const isStillOpen = () => currentRouteThreadKeyRef.current !== null;
  const reportDraftChangedBeforeSend = () => {
    const draft = draftId && useComposerDraftStore.getState().getDraftSession(draftId);
    // A second send can start the thread while the first one still waits.
    if (!draft || draft.promotedTo) return;
    if (!isStillOpen() || !activeThread) {
      toastManager.add({
        id: notSentToastId,
        ...stackedThreadToast({
          type: "warning",
          title: m(msg("Message not sent")),
          description: m(msg("Your new draft was kept.")),
          timeout: 0,
          actionProps: {
            children: m(msg("Open draft")),
            onClick: () => {
              void navigate({ to: "/draft/$draftId", params: { draftId } });
            },
          },
        }),
      });
      return;
    }
    setThreadError(
      activeThread.id,
      m(msg("Draft changed while preparing this message. Review it and send again.")),
    );
  };
  // After a wait the composer can show another draft: another thread's, a question's answer, or a
  // queued message opened for an edit. Then only the store takes the prompt.
  const writeToEditor = (
    prompt: string,
    cursorState?: { readonly cursor: number; readonly detectTrigger: boolean },
  ) => {
    const composer = composerRef.current;
    if (composer?.getAttachmentTargetKey() !== composerTargetKey(composerDraftTarget)) return false;
    promptRef.current = prompt;
    composer.resetCursorState({ prompt, ...cursorState });
    return true;
  };
  const onSend = async (
    e?: { preventDefault: () => void },
    dispatchMode: ComposerDispatchMode = "auto",
    submissionIntent: ComposerSubmissionIntent = "foreground",
    directAnnotation?: {
      annotation: PreviewAnnotationPayload;
      image: ComposerImageAttachment | null;
    },
    detachedOverride?: {
      readonly prompt: string;
      readonly sendContext: ReturnType<NonNullable<ComposerHandleRef["current"]>["getSendContext"]>;
    },
  ) => {
    e?.preventDefault();
    if (draftId && draftThread && hasUnresolvedAutoDraftLaunch(draftId)) {
      setThreadError(
        draftThread.threadId,
        m(
          msg(
            "This draft has an Auto launch waiting for confirmation. Check its message for recovery options.",
          ),
        ),
      );
      return;
    }
    if (draftThread && awaitsRecoveredLaunch(draftThread)) {
      setThreadError(
        draftThread.threadId,
        m(
          msg(
            "The first message here is waiting for confirmation. Check that message for recovery options.",
          ),
        ),
      );
      return;
    }
    const liveDraft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
    if (
      activeThread &&
      liveDraft?.persistedAttachments.some(
        ({ id, autoLaunchRecovery }) =>
          autoLaunchRecovery && !liveDraft.images.some((image) => image.id === id),
      )
    ) {
      setThreadError(activeThread.id, m(msg("Wait for recovered images to load before sending.")));
      return;
    }
    // What the user pressed send on; uploads below can take a while, and a redirect must not
    // decline approvals for a draft that changed meanwhile.
    let promptAtSend = detachedOverride ? detachedOverride.prompt : promptRef.current;
    const isCurrentRouteThread = () => currentRouteThreadKeyRef.current === routeThreadKey;
    const fork =
      !queuedRunEdit.isEditing &&
      !activePendingUserInput &&
      pendingApprovals.length === 0 &&
      isForkComposerCommand(promptAtSend);
    if (
      (fork ||
        (usageLimitsOffered && usageLimitsKey !== null && isUsageLimitsCommand(promptAtSend))) &&
      !directAnnotation &&
      !draftHasNonPromptContent(composerDraftTarget) &&
      countPreparingComposerImages(composerTargetKey(composerDraftTarget)) === 0
    ) {
      const clearCommand = () => {
        if (
          fork &&
          (promptRef.current !== promptAtSend ||
            draftHasNonPromptContent(composerDraftTarget) ||
            countPreparingComposerImages(composerTargetKey(composerDraftTarget)) > 0)
        )
          return false;
        setComposerDraftPrompt(composerDraftTarget, "");
        if (isCurrentRouteThread()) {
          promptRef.current = "";
          composerRef.current?.resetCursorState();
        }
        return true;
      };
      if (!fork) {
        if (openUsageLimits()) clearCommand();
        return;
      }
      if (!isCurrentRouteThread() || !onForkLatest) {
        toastManager.add({ type: "info", title: m(FORK_UNAVAILABLE) });
        return;
      }
      await onForkLatest(clearCommand);
      return;
    }

    // Read before any wait; the composer on screen may belong to another thread after it.
    let sendCtx = detachedOverride
      ? detachedOverride.sendContext
      : composerRef.current?.getSendContext();
    // `/side` beats an open question and a plan follow-up, which would send the text to main.
    let sideChatCommand =
      sendCtx && !directAnnotation && !queuedRunEdit.isEditing
        ? parseSideChatCommand(promptAtSend)
        : null;
    const answeringQuestion =
      Boolean(activePendingUserInput) && sendCtx?.answeringPendingUserInput !== false;
    const startsSideChat =
      onSideChat !== undefined && sideChatCommand !== null && sideChatDisabledReason === null;
    // An answer responds to the open request rather than starting a turn, so the new-message
    // guards below (loading, busy, provider) must not swallow it.
    if (answeringQuestion && !startsSideChat && !directAnnotation) {
      if (readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) && activeThread) {
        onAdvanceActivePendingUserInput();
      }
      return;
    }

    const notifyDirectAnnotationAttached = () => {
      if (!directAnnotation) return;
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: m(msg("Annotation attached to draft")),
          description: m(
            msg("Sending is unavailable right now. Finish the current action, then send."),
          ),
        }),
      );
    };
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      !activeThread ||
      // Saving a queued edit is fine; steering or restarting with it starts a turn.
      (input.workspaceMissing &&
        (!queuedRunEdit.isEditing || dispatchMode === "steer" || dispatchMode === "restart")) ||
      isRevertingCheckpoint ||
      !clientSettingsHydrated ||
      threadDetailLoading ||
      readPendingEnvironmentChange() !== null ||
      feedbackUploadsInFlightRef.current.has(routeThreadKey)
    ) {
      notifyDirectAnnotationAttached();
      return;
    }
    if ((isSendBusy && !sendQueuesBehindSetup) || sendInFlightRef.current) {
      if (directAnnotation) {
        notifyDirectAnnotationAttached();
      } else if (
        promptAtSend.trim().length > 0 ||
        draftHasNonPromptContent(composerDraftTarget) ||
        countPreparingComposerImages(composerTargetKey(composerDraftTarget)) > 0
      ) {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: m(msg("Still sending your previous message.")),
            description: m(msg("Send again once it goes through or fails.")),
          }),
        );
      }
      return;
    }
    if (needsLoadBalancing) {
      const draft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      toastManager.add({
        type: "warning",
        ...loadBalancingSendWarning(
          {
            pending: loadBalancing.pending,
            threadContexts: draft ? referencedThreadContexts(draft) : [],
            candidateEnvironmentIds: logicalProjectEnvironments.map(
              (candidate) => candidate.environmentId,
            ),
            draftEnvironmentId: environmentId,
            linkedEnvironments,
          },
          m,
        ),
      });
      return;
    }
    if (activeEnvironmentUnavailable) {
      const toastSlot = environmentUnavailableSendToastSlotRef.current;
      environmentUnavailableSendToastSlotRef.current =
        (toastSlot + 1) % ENVIRONMENT_UNAVAILABLE_SEND_TOAST_TRAIL_SIZE;
      toastManager.add({
        ...stackedThreadToast({
          type: "warning",
          title: m(msg("Not connected: message not sent")),
          description: m(msg("Reconnecting to the environment. Try again once it is connected.")),
        }),
        id: `chat-send-environment-unavailable:${toastSlot}`,
      });
      return;
    }
    // Where side chats are unavailable, `/side` text can still be a literal answer.
    if (sideChatDisabledReason !== null && sideChatCommand && !answeringQuestion) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Side chat not started")),
          description: sideChatDisabledReason,
        }),
      );
      return;
    }
    const heldForImages = directAnnotation ? null : holdComposerSend(composerDraftTarget);
    if (heldForImages) {
      if ((await heldForImages).status === "cancelled") return;
      const draftAfterHold = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      if (!draftAfterHold) return;
      // A dictation sent after leaving the thread carries its transcript outside the draft.
      promptAtSend = detachedOverride ? detachedOverride.prompt : draftAfterHold.prompt;
      if (sideChatCommand) {
        sideChatCommand = parseSideChatCommand(promptAtSend) ?? sideChatCommand;
      }
      if (sendCtx) {
        sendCtx = {
          ...sendCtx,
          prompt: promptAtSend,
          images: draftAfterHold.images,
          files: draftAfterHold.files,
          terminalContexts: draftAfterHold.terminalContexts,
          previewAnnotations: draftAfterHold.previewAnnotations,
          reviewComments: draftAfterHold.reviewComments,
          threadContexts: draftAfterHold.threadContexts,
          workstreamContexts: draftAfterHold.workstreamContexts,
          environmentContexts: draftAfterHold.environmentContexts,
        };
      }
    }
    const startDraftAttachmentUploads = (
      attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>,
    ) => {
      for (const attachment of attachments) {
        const upload =
          readAttachmentUpload(attachment.id)?.status === "failed"
            ? retryAttachmentUpload
            : startAttachmentUpload;
        upload({ environmentId, image: attachment, draftTarget: composerDraftTarget });
      }
    };
    const warnStrandedThreadContext = (
      text: string,
      records: ReadonlyArray<ThreadContextRecord>,
    ) => {
      const strandedThread = threadContextsOutsideEnvironment({
        text,
        records,
        environmentId,
        linkedEnvironments,
      })[0];
      if (!strandedThread) return false;
      const owner =
        readEnvironmentPresentation(strandedThread.environmentId)?.entry.target.label ?? null;
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Attached thread is on another machine")),
          description:
            owner === null
              ? m(
                  msg`This machine's agent can't read "${{ title: strandedThread.title }}". Remove it, or switch back to its machine to send.`,
                )
              : m(
                  msg`This machine's agent can't read "${{ title: strandedThread.title }}". Remove it, or switch back to ${{ owner }} to send.`,
                ),
        }),
      );
      return true;
    };
    if (onSideChat && sendCtx && sideChatCommand && sideChatDisabledReason === null) {
      const replyTo =
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.replyTo ?? null;
      const prompt = withReplyReference(sideChatCommand.prompt, replyTo);
      const { sendableTerminalContexts, hasSendableContent } = deriveComposerSendState({
        prompt,
        imageCount: sendCtx.images.length + sendCtx.files.length,
        terminalContexts: sendCtx.terminalContexts,
        elementContextCount:
          (replyTo === null ? 0 : 1) +
          sendCtx.previewAnnotations.length +
          sendCtx.reviewComments.length +
          sendCtx.threadContexts.length +
          (sendCtx.workstreamContexts?.length ?? 0) +
          sendCtx.environmentContexts.length,
      });
      // An answer's text and attachments live in the question's draft, apart from this one.
      if (
        sendCtx.answeringPendingUserInput &&
        (replyTo !== null ||
          sendCtx.images.length > 0 ||
          sendCtx.files.length > 0 ||
          sendableTerminalContexts.length > 0 ||
          sendCtx.previewAnnotations.length > 0 ||
          sendCtx.reviewComments.length > 0 ||
          sendCtx.threadContexts.length > 0 ||
          (sendCtx.workstreamContexts?.length ?? 0) > 0 ||
          sendCtx.environmentContexts.length > 0)
      ) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Side chat not started")),
            description: m(msg("Remove the attachments and context, then send it again.")),
          }),
        );
        return;
      }
      if (warnStrandedThreadContext(prompt, sendCtx.threadContexts)) return;
      const snapshot = snapshotComposerSend({
        ...sendCtx,
        prompt,
        sendableTerminalContexts,
        replyTo,
        lastPictureNumber: useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)
          ?.lastPictureNumber,
      });
      const capabilities = liveAttachmentCapabilities(environmentId, snapshot.files, m);
      if (capabilities.fileBlockReason !== null) {
        setThreadError(activeThread.id, capabilities.fileBlockReason);
        return;
      }
      const targetAtSend = composerRef.current?.getAttachmentTargetKey();
      const sendsDraft = hasSendableContent && !sendCtx.answeringPendingUserInput;
      sendInFlightRef.current = true;
      if (capabilities.supportsAttachmentUploads) startDraftAttachmentUploads(snapshot.attachments);
      const wasFollowUpDraft = sendsDraft && isFollowUpDraft(composerDraftTarget);
      // Cleared at send, like a regular message, so nothing in it can change or vanish mid-start.
      if (sendsDraft) {
        noteComposerSentByHand(composerDraftTarget);
        clearComposerDraftContent(composerDraftTarget);
        writeToEditor("");
      }
      const started = await settlePromise(async () => {
        if (!hasSendableContent) return onSideChat(undefined);
        const attachments = await prepareTurnAttachments({
          environmentId,
          attachments: snapshot.attachments,
          usesAttachmentUploads: capabilities.supportsAttachmentUploads,
          draftTarget: composerDraftTarget,
        });
        // `onSideChat` forks the thread on screen, which may have changed during the upload.
        if (currentRouteThreadKeyRef.current !== routeThreadKey) return false;
        const attachmentIds = boundAttachmentIds(attachments, snapshot.attachments);
        return onSideChat({
          attachments,
          // In-place image edits retain the draft id but change the cached byte fingerprint.
          draftAttachments: snapshot.attachments.map((attachment) =>
            attachment.type === "image" ? { id: composerImageDedupKey(attachment) } : attachment,
          ),
          ...withMessageContext({
            text: snapshot.messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
            context: buildMessageContext({
              ...snapshot,
              attachments: snapshot.attachments.map((attachment, index) => ({
                attachment,
                attachmentId: attachmentIds[index]!,
              })),
            }),
          }),
          titleSeed: deriveComposerSendTitle(snapshot, m),
        });
      }).finally(() => {
        sendInFlightRef.current = false;
      });
      const startedOk = started._tag === "Success" && started.value;
      if (started._tag === "Failure") {
        const error = squashAtomCommandFailure(started);
        setThreadError(
          activeThread.id,
          error instanceof Error ? error.message : m(msg("Could not start a side chat.")),
        );
      }
      if (sendsDraft) {
        if (startedOk && capabilities.supportsAttachmentUploads) {
          releaseDraftAttachments(snapshot.attachments);
        }
        // A restore clones the images first, so the sent previews can go either way.
        if (!startedOk) {
          const hadNewDraft = composerDraftHasUserContent(
            useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
          );
          restoreComposerDraft(composerDraftTarget, { ...snapshot, draftText: promptAtSend });
          if (wasFollowUpDraft && !hadNewDraft) markFollowUpDraft(composerDraftTarget);
        }
        for (const image of snapshot.images) {
          if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
        }
        if (!startedOk) {
          writeToEditor(
            useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ??
              promptAtSend,
          );
        }
        return;
      }
      // Answering a question, the composer shows the answer, which lives apart from this draft.
      if (startedOk && currentRouteThreadKeyRef.current === routeThreadKey) {
        if (sendCtx.answeringPendingUserInput) {
          const composer = composerRef.current;
          if (
            composer &&
            composer.getAttachmentTargetKey() === targetAtSend &&
            promptRef.current === promptAtSend
          ) {
            composer.clearPendingAnswer();
          }
          return;
        }
        if (promptRef.current === promptAtSend) {
          setComposerDraftPrompt(composerDraftTarget, "");
          promptRef.current = "";
        }
        composerRef.current?.resetCursorState();
      }
      return;
    }
    if (answeringQuestion) {
      if (directAnnotation) {
        notifyDirectAnnotationAttached();
        return;
      }
      onAdvanceActivePendingUserInput();
      return;
    }
    const submittedComposerDraft = useComposerDraftStore
      .getState()
      .getComposerDraft(composerDraftTarget);
    const accountRouting = isLocalDraftThread ? submittedComposerDraft?.accountRouting : undefined;
    const serverSupportsAccountAutoRouting = (newWorktree = false) => {
      const capabilities = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)
        ?.environment.capabilities;
      return (
        capabilities?.accountAutoRouting === true &&
        (!newWorktree || capabilities.accountAutoRoutingWorktree === true)
      );
    };
    const accountRoutingUnavailable = () =>
      m(
        msg(
          "Automatic account selection is unavailable here. Choose an account in the model picker.",
        ),
      );
    if (
      accountRouting &&
      (!draftId ||
        !draftThread ||
        !serverSupportsAccountAutoRouting() ||
        !sendCtx ||
        sendCtx.multipleModelSelections !== null ||
        submittedComposerDraft?.activeProvider !== sendCtx.selectedModelSelection.instanceId ||
        !canRouteAccountForSelection(
          providerInstanceEntries,
          sendCtx.selectedModelSelection.instanceId,
        ))
    ) {
      setThreadError(activeThread.id, accountRoutingUnavailable());
      return;
    }
    if (!sendCtx?.providerAvailable) {
      notifyDirectAnnotationAttached();
      return;
    }
    const submittedModelPick = submittedComposerDraft?.accountRouting
      ? null
      : submittedComposerDraft;
    const multipleModelSelections = sendCtx.multipleModelSelections;
    const approvalFeedbackTarget = pendingApprovalsRef.current.find(
      (approval) =>
        approval.supportsFeedback && approval.requestId === sendCtx.shownPendingApprovalIds[0],
    );
    const multipleModelBlock =
      multipleModelSelections === null
        ? null
        : multipleModelSendBlock({
            selectionCount: multipleModelSelections.length,
            serverSupportsWorktreeBootstrap:
              readEnvironmentPresentation(activeThread.environmentId)?.serverConfig?.environment
                .capabilities.requiredWorktreeBootstrap === true,
            isLocalDraftThread,
            isGitRepo,
            branch: activeThreadBranch,
            serverResolvesWorktreeBase:
              appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment
                .capabilities.worktreeDefaultBase === true,
          });
    if (multipleModelBlock === "server-outdated") {
      setThreadError(
        activeThread.id,
        m(msg("Update this server before starting multiple models.")),
      );
      return;
    }
    if (multipleModelBlock === "needs-new-git-thread") {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Choose models and a base branch")),
          description: m(
            msg("Multiple models need a new thread in a Git project. Each gets its own worktree."),
          ),
        }),
      );
      return;
    }
    const {
      images: sendContextImages,
      files: composerFiles,
      terminalContexts: composerTerminalContexts,
      previewAnnotations: sendContextPreviewAnnotations,
      reviewComments: composerReviewComments,
      threadContexts: composerThreadContexts,
      workstreamContexts: composerWorkstreamContexts = [],
      environmentContexts: composerEnvironmentContexts,
      selectedProvider: ctxSelectedProvider,
      selectedModel: ctxSelectedModel,
      selectedProviderModels: ctxSelectedProviderModels,
      selectedPromptEffort: ctxSelectedPromptEffort,
      selectedModelSelection: ctxSelectedModelSelection,
    } = sendCtx;
    const { images: composerImages, previewAnnotations: composerPreviewAnnotations } =
      mergeDirectPreviewAnnotation({
        images: sendContextImages,
        fileCount: composerFiles.length,
        previewAnnotations: sendContextPreviewAnnotations,
        direct: directAnnotation,
      });
    // A direct "send annotation" writes the draft and sends in the same tick; the reference
    // must be in the text now, not after the next render.
    const draftPrompt = directAnnotation
      ? ensureInlineContextReferences(promptAtSend, [
          previewAnnotationContextReference(directAnnotation.annotation),
        ])
      : promptAtSend;
    const { replyTo = null, lastPictureNumber } =
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget) ?? {};
    // The reply leads the message, so its card sits above the text it is about. Text that
    // already points at that response, from a pasted card, keeps its one reference.
    const promptForSend =
      replyTo && !collectInlineContextIds(draftPrompt).includes(replyTo.contextId)
        ? `${formatInlineContextReference(responseContextReference(replyTo))} ${draftPrompt}`
        : draftPrompt;
    const strandedThread = threadContextsOutsideEnvironment({
      text: promptForSend,
      records: composerThreadContexts,
      environmentId,
      linkedEnvironments,
    })[0];
    if (strandedThread) {
      const owner =
        readEnvironmentPresentation(strandedThread.environmentId)?.entry.target.label ??
        "its machine";
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "Attached thread context unavailable",
          description: `Reconnect to ${owner} and reattach "${strandedThread.title}", or remove it to send.`,
        }),
      );
      return;
    }
    if (queuedRunEdit.isEditing) {
      // A queued message stays in its thread, so saving `/side` would send it to main.
      if (!directAnnotation && parseSideChatCommand(promptAtSend)) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Queued message not updated")),
            description: m(
              msg("A queued message can't move to a side chat. Remove /side or /btw to save it."),
            ),
          }),
        );
        return;
      }
      // Edit mode repurposes the composer: sending saves the queued message
      // in place instead of dispatching a new turn.
      await queuedRunEdit.saveEdit(
        {
          modelSelection: ctxSelectedModelSelection,
          prompt: promptForSend,
          images: composerImages,
          files: composerFiles,
          terminalContexts: composerTerminalContexts,
          reviewComments: composerReviewComments,
          previewAnnotations: composerPreviewAnnotations,
          threadContexts: composerThreadContexts,
          workstreamContexts: composerWorkstreamContexts,
          environmentContexts: composerEnvironmentContexts,
          replyTo,
        },
        setThreadError,
        { dispatchMode, submissionIntent },
      );
      return;
    }
    const {
      trimmedPrompt: trimmed,
      sendableTerminalContexts: sendableComposerTerminalContexts,
      expiredTerminalContextCount,
      hasSendableContent,
    } = deriveComposerSendState({
      prompt: promptForSend,
      imageCount: composerImages.length + composerFiles.length,
      terminalContexts: composerTerminalContexts,
      elementContextCount:
        composerPreviewAnnotations.length +
        composerReviewComments.length +
        composerThreadContexts.length +
        composerWorkstreamContexts.length +
        composerEnvironmentContexts.length,
    });
    const feedbackCommand =
      ctxSelectedProvider === "codex" &&
      composerImages.length === 0 &&
      composerFiles.length === 0 &&
      sendableComposerTerminalContexts.length === 0 &&
      composerPreviewAnnotations.length === 0 &&
      composerReviewComments.length === 0 &&
      composerThreadContexts.length === 0 &&
      composerWorkstreamContexts.length === 0 &&
      composerEnvironmentContexts.length === 0
        ? parseCodexFeedbackCommand(trimmed)
        : null;
    if (feedbackCommand && multipleModelSelections === null) {
      if (!isServerThread || activeThread.activeProviderThreadId === null) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Start a Codex thread first")),
            description: m(msg("Send a message before you submit feedback.")),
          }),
        );
        return;
      }
      feedbackUploadsInFlightRef.current.add(routeThreadKey);
      await submitCodexFeedback(
        {
          submission: {
            id: newMessageId(),
            command: trimmed,
            createdAt: new Date().toISOString(),
          },
          clearDraft: () => {
            const wasFollowUpDraft = isFollowUpDraft(composerDraftTarget);
            clearComposerDraftContent(composerDraftTarget);
            // The reply waits in the bar for the next message.
            if (replyTo) useComposerDraftStore.getState().setReplyTo(composerDraftTarget, replyTo);
            if (wasFollowUpDraft) markFollowUpDraft(composerDraftTarget);
            writeToEditor("");
          },
          onUpdate: (submission) => {
            setFeedbackSubmissionsByThreadKey((current) => {
              const existing = current[routeThreadKey] ?? [];
              const found = existing.some((entry) => entry.id === submission.id);
              return {
                ...current,
                [routeThreadKey]: found
                  ? existing.map((entry) => (entry.id === submission.id ? submission : entry))
                  : [...existing, submission],
              };
            });
          },
          upload: () =>
            uploadThreadFeedback({
              environmentId: activeThread.environmentId,
              input: { threadId: activeThread.id, ...feedbackCommand },
            }),
        },
        m,
      ).finally(() => {
        feedbackUploadsInFlightRef.current.delete(routeThreadKey);
      });

      return;
    }
    const composerHoldsOnlyText =
      composerImages.length === 0 &&
      composerFiles.length === 0 &&
      sendableComposerTerminalContexts.length === 0 &&
      composerPreviewAnnotations.length === 0 &&
      composerReviewComments.length === 0 &&
      composerThreadContexts.length === 0 &&
      composerWorkstreamContexts.length === 0 &&
      composerEnvironmentContexts.length === 0 &&
      replyTo === null;
    if (freshSessionAvailable && composerHoldsOnlyText && isClearComposerCommand(trimmed)) {
      armFreshSession(routeThreadKey);
      clearComposerDraftContent(composerDraftTarget);
      writeToEditor("");
      return;
    }
    // Read once: an arm made while this send is in flight belongs to the next message.
    const freshArm = freshSessionAvailable ? readFreshSessionArm(routeThreadKey) : undefined;
    if (!hasSendableContent) {
      if (expiredTerminalContextCount > 0) {
        const toastCopy = buildExpiredTerminalContextToastCopy(
          expiredTerminalContextCount,
          "empty",
          m,
        );
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: toastCopy.title,
            description: toastCopy.description,
          }),
        );
      }
      return;
    }
    if (!activeProject) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Choose a project first")),
          description: m(msg("This draft no longer points to an available project.")),
        }),
      );
      return;
    }
    const threadIdForSend = activeThread.id;
    if (
      input.isImportedHistory &&
      importedHistory.blockSubmission(multipleModelSelections !== null)
    )
      return;
    const importedPromptSnapshot = promptRef.current;
    const sendSnapshot = snapshotComposerSend({
      prompt: promptForSend,
      images: composerImages,
      files: composerFiles,
      terminalContexts: composerTerminalContexts,
      sendableTerminalContexts: sendableComposerTerminalContexts,
      previewAnnotations: composerPreviewAnnotations,
      reviewComments: composerReviewComments,
      threadContexts: composerThreadContexts,
      workstreamContexts: composerWorkstreamContexts,
      environmentContexts: composerEnvironmentContexts,
      replyTo,
      lastPictureNumber,
    });
    const {
      files: composerFilesSnapshot,
      attachments: composerAttachmentsSnapshot,
      terminalContexts: composerTerminalContextsSnapshot,
      previewAnnotations: composerPreviewAnnotationsSnapshot,
      reviewComments: composerReviewCommentsSnapshot,
      threadContexts: composerThreadContextsSnapshot,
      workstreamContexts: composerWorkstreamContextsSnapshot,
      environmentContexts: composerEnvironmentContextsSnapshot,
      messageText: messageTextForSend,
    } = sendSnapshot;
    const conversationAvailable =
      appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
        .conversationWorkspace === true;
    const effectiveSendEnvMode =
      sendEnvMode === "auto" && !conversationAvailable ? "worktree" : sendEnvMode;
    // Undefined while Git status loads: a server that launches worktrees without a base ref
    // detects a plain folder itself.
    let projectIsGitRepo = knownIsGitRepo;
    if (
      knownIsGitRepo === undefined &&
      readEnvironmentPresentation(environmentId)?.serverConfig?.environment.capabilities
        .worktreeLaunchWithoutBaseRef !== true &&
      effectiveSendEnvMode === "worktree" &&
      !activeThreadBranch &&
      !activeThread.worktreePath &&
      !activeProjectIsScratch
    ) {
      // Older environments require a base ref in every worktree launch.
      projectIsGitRepo = true;
      const draftBeforeStatus = useComposerDraftStore
        .getState()
        .getComposerDraft(composerDraftTarget);
      sendInFlightRef.current = true;
      const status = await refreshLocalStatus({
        environmentId,
        input: { cwd: activeProject.workspaceRoot, omitResult: false },
      }).finally(() => {
        sendInFlightRef.current = false;
      });
      if (!isCurrentRouteThread()) return;
      if (
        composerDraftContentChanged(
          draftBeforeStatus,
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
        )
      ) {
        reportDraftChangedBeforeSend();
        return;
      }
      if (status._tag === "Success" && !("omitted" in status.value) && !status.value.isRepo) {
        projectIsGitRepo = false;
      }
    }
    const plainProjectBaseBranch = readWorktreeBaseBranch(activeProject);
    const {
      shouldStartConversation,
      missingWorktreeBaseBranch,
      baseBranchForWorktree,
      compactBeforeSend,
      turnDispatchMode,
      shouldQueueBehindActiveRun,
    } = planComposerTurn({
      messageText: messageTextForSend,
      sendQueuesBehindSetup,
      isServerThread,
      activeMessageCount,
      sendEnvMode: effectiveSendEnvMode,
      worktreePath: activeThread.worktreePath,
      activeThreadBranch,
      projectIsGitRepo,
      plainProjectBaseBranch,
      isScratchProject: activeProjectIsScratch,
      resumeCompactionTokens,
      keepFullHistory,
      phase,
      dispatchMode: input.steeringBlockedByQuestion ? "queue" : dispatchMode,
      freshContext: freshArm !== undefined,
    });
    const isFirstMessage = !sendQueuesBehindSetup && (!isServerThread || activeMessageCount === 0);
    const shouldCreateWorktree =
      isFirstMessage && effectiveSendEnvMode === "worktree" && activeThread.worktreePath === null;
    if (
      accountRouting &&
      (activeProjectIsScratch ||
        shouldStartConversation ||
        !serverSupportsAccountAutoRouting(shouldCreateWorktree))
    ) {
      setThreadError(threadIdForSend, accountRoutingUnavailable());
      return;
    }
    if (
      missingWorktreeBaseBranch &&
      appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
        .worktreeDefaultBase !== true
    ) {
      setThreadError(threadIdForSend, "Select a base branch before sending in New worktree mode.");
      return;
    }
    // A project may set its worktrees up with its own commands, which run only once a person
    // has approved their text. Asking takes as long as the user does, so the draft is compared
    // across it like any other wait before a send.
    let hasCustomLayout = false;
    if (shouldCreateWorktree || multipleModelSelections !== null) {
      const draftBeforeApproval = useComposerDraftStore
        .getState()
        .getComposerDraft(composerDraftTarget);
      sendInFlightRef.current = true;
      // The commands are read as they are now, which takes a round trip, so the send shows as sending.
      const showsWait = isCurrentRouteThread();
      if (showsWait) {
        beginLocalDispatch({
          preparingWorktree: true,
          submissionIntent:
            submissionIntent === "background" && !isLocalDraftThread
              ? "foreground"
              : submissionIntent,
        });
      }
      const layoutApproval = await ensureWorktreeLayoutApproved({
        environmentId,
        projectId: activeProject.id,
        projectTitle: activeProject.title,
      }).finally(() => {
        sendInFlightRef.current = false;
        if (showsWait && isCurrentRouteThread()) resetLocalDispatch();
      });
      if (layoutApproval.status === "cancelled") return;
      if (layoutApproval.status === "blocked") {
        setThreadError(threadIdForSend, layoutApproval.message);
        return;
      }
      if (
        composerDraftContentChanged(
          draftBeforeApproval,
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
        )
      ) {
        setThreadError(
          threadIdForSend,
          m(msg("Draft changed while preparing this message. Review it and send again.")),
        );
        return;
      }
      hasCustomLayout = layoutApproval.hasCustomLayout === true;
    }
    const worktreePreparation = resolveFirstSendWorktreePreparation({
      verifiedDefault: usesVerifiedDefault(
        appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId),
        activeProject.id,
      ),
      isFirstMessage,
      sendEnvMode: effectiveSendEnvMode,
      worktreePath: activeThread.worktreePath,
      projectCwd: activeProject.workspaceRoot,
      projectIsGitRepo,
      tracksGitRepositories,
      hasCustomLayout,
      repositories: worktreeRepositories,
      baseBranch: baseBranchForWorktree,
      plainProjectBaseBranch,
      startFromOrigin,
    });
    // Records bind attachments by the id each side knows: the local id for the optimistic
    // row, the upload id (or local id on the data-URL path) on the wire; the server
    // rebinds them to the persisted id.
    const buildOutgoingMessageContext = (attachmentIds: ReadonlyArray<string>) =>
      buildMessageContext({
        terminalContexts: composerTerminalContextsSnapshot,
        reviewComments: composerReviewCommentsSnapshot,
        previewAnnotations: composerPreviewAnnotationsSnapshot,
        threadContexts: composerThreadContextsSnapshot,
        workstreamContexts: composerWorkstreamContextsSnapshot,
        environmentContexts: composerEnvironmentContextsSnapshot,
        replyTo,
        lastPictureNumber,
        attachments: composerAttachmentsSnapshot.map((attachment, index) => ({
          attachment,
          attachmentId: attachmentIds[index] ?? attachment.id,
        })),
      });
    const outgoingMessageContext = buildOutgoingMessageContext(
      composerAttachmentsSnapshot.map((attachment) => attachment.id),
    );
    const messageIdForSend = newMessageId();
    const messageCreatedAt = new Date().toISOString();
    const outgoingMessageText = formatOutgoingPrompt({
      provider: ctxSelectedProvider,
      model: ctxSelectedModel,
      models: ctxSelectedProviderModels,
      effort: ctxSelectedPromptEffort,
      text: messageTextForSend || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
    });
    if (
      isCurrentRouteThread() &&
      composerRef.current?.validateProviderInput(outgoingMessageText) === false
    ) {
      return;
    }

    const readLiveAttachmentCapabilities = () =>
      liveAttachmentCapabilities(environmentId, composerFilesSnapshot, m);

    const multipleTargets: MultipleModelTarget[] = [];
    for (const resolved of resolveMultipleModelTargets(
      {
        selections: multipleModelSelections ?? [],
        providerInstanceEntries,
        messageText: messageTextForSend,
      },
      m,
    )) {
      if ("error" in resolved) {
        setThreadError(threadIdForSend, resolved.error);
        return;
      }
      if (
        isCurrentRouteThread() &&
        composerRef.current?.validateProviderInput(resolved.text) === false
      )
        return;
      multipleTargets.push(resolved);
    }

    const draftBeforePreparation = useComposerDraftStore
      .getState()
      .getComposerDraft(composerDraftTarget);
    const draftChangedDuringPreparation = () => {
      if (isCurrentRouteThread() && composerRef.current?.hasPendingAttachments() === true)
        return true;
      const draft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      return (
        composerDraftContentChanged(draftBeforePreparation, draft) ||
        ((submittedComposerDraft?.accountRouting !== undefined ||
          draft?.accountRouting !== undefined) &&
          submittedComposerDraft?.modelSelectionByProvider !== draft?.modelSelectionByProvider)
      );
    };
    sendInFlightRef.current = true;
    const sendGeneration = ++composerSendGenerationRef.current;
    composerRecoveryGenerationRef.current.set(routeThreadKey, sendGeneration);
    const isCurrentComposerSend = () =>
      composerRecoveryGenerationRef.current.get(routeThreadKey) === sendGeneration;
    const resetSubmittedAttachmentRefs = () => {
      composerImagesRef.current = [];
      composerFilesRef.current = [];
      composerTerminalContextsRef.current = [];
      composerEnvironmentContextsRef.current = [];
    };
    const clearSendingComposer = (keepSavedUntil?: Promise<unknown>) => {
      const ownsEditor =
        composerRef.current?.getAttachmentTargetKey() === composerTargetKey(composerDraftTarget);
      const cleared = clearSubmittedComposer({
        ownsEditor: () => ownsEditor,
        ...(keepSavedUntil === undefined ? {} : { keepSavedUntil }),
        routeThreadKey,
        currentRouteThreadKeyRef,
        composerDraftTarget,
        promptRef,
        expectedDraft: submittedComposerDraft,
        isCurrentSend: isCurrentComposerSend,
        resetCursor: () => composerRef.current?.resetCursorState(),
      });
      if (cleared && ownsEditor && isCurrentRouteThread()) resetSubmittedAttachmentRefs();
      return cleared;
    };
    const attachmentCapabilitiesBeforeUpload = readLiveAttachmentCapabilities();
    if (attachmentCapabilitiesBeforeUpload.fileBlockReason !== null) {
      sendInFlightRef.current = false;
      setThreadError(threadIdForSend, attachmentCapabilitiesBeforeUpload.fileBlockReason);
      return;
    }
    const turnUsesAttachmentUploads =
      composerFilesSnapshot.length > 0
        ? attachmentCapabilitiesBeforeUpload.supportsAttachmentUploads
        : (readEnvironmentPresentation(environmentId)?.serverConfig ?? null) !== null;
    // Uploads finish after the message shows as sending; the turn starts once they land.
    if (turnUsesAttachmentUploads) startDraftAttachmentUploads(composerAttachmentsSnapshot);

    if (
      isCurrentRouteThread() &&
      multipleModelSelections === null &&
      shouldDockDraftHeroForSubmission({ isDraftHeroState, activeThreadKey, submissionIntent }) &&
      activeThreadKey
    ) {
      const docking = runMobileComposerTransition(
        () => {
          captureDraftHeroComposerRect();
          setDockedDraftHeroThreadKey(activeThreadKey);
        },
        {
          active: panelAnimationsActive,
          durationMs: panelAnimationDurationMs,
        },
      );
      // Awaiting only a real transition keeps an inline dock in the same render as the send.
      if (docking) await docking;
    }

    const attachmentCapabilitiesBeforeDispatch = readLiveAttachmentCapabilities();
    if (draftChangedDuringPreparation()) {
      sendInFlightRef.current = false;
      setThreadError(
        threadIdForSend,
        m(msg("Draft changed while preparing this message. Review it and send again.")),
      );
      setDockedDraftHeroThreadKey((currentThreadKey) =>
        currentThreadKey === activeThreadKey ? null : currentThreadKey,
      );
      return;
    }
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      attachmentCapabilitiesBeforeDispatch.fileBlockReason !== null
    ) {
      pendingSends.failBeforeDispatch(environmentId, threadIdForSend, messageIdForSend);
      sendInFlightRef.current = false;
      setThreadError(
        threadIdForSend,
        attachmentCapabilitiesBeforeDispatch.fileBlockReason ??
          m(msg("This connection cannot change threads.")),
      );
      setDockedDraftHeroThreadKey((currentThreadKey) =>
        currentThreadKey === activeThreadKey ? null : currentThreadKey,
      );
      return;
    }
    // Declining is irreversible, so a redirect waits for its uploads instead of failing after.
    if (
      turnUsesAttachmentUploads &&
      composerAttachmentsSnapshot.length > 0 &&
      (sendCtx?.shownPendingApprovalIds.length ?? 0) > 0
    ) {
      await refreshExpiredAttachmentUploads({
        environmentId,
        images: composerAttachmentsSnapshot,
        draftTarget: composerDraftTarget,
      });
      if (draftChangedDuringPreparation()) {
        sendInFlightRef.current = false;
        setThreadError(
          threadIdForSend,
          m(msg("Draft changed while preparing this message. Review it and send again.")),
        );
        setDockedDraftHeroThreadKey((currentThreadKey) =>
          currentThreadKey === activeThreadKey ? null : currentThreadKey,
        );
        return;
      }
      const uploadBlockReason =
        readLiveAttachmentCapabilities().fileBlockReason ??
        (getUploadedAttachments({ environmentId, images: composerAttachmentsSnapshot }) === null
          ? m(msg("Retry or remove failed uploads before sending."))
          : null);
      if (uploadBlockReason !== null) {
        sendInFlightRef.current = false;
        setThreadError(threadIdForSend, uploadBlockReason);
        setDockedDraftHeroThreadKey((currentThreadKey) =>
          currentThreadKey === activeThreadKey ? null : currentThreadKey,
        );
        return;
      }
    }
    // A message sent while approvals are pending redirects the agent. They are declined only
    // here, after everything above has admitted the send, so local commands and rejected
    // drafts leave them alone. After navigating away during layout work, the shown approvals
    // are another thread's, so this send leaves them alone too.
    const approvalsToDecline =
      !input.isImportedHistory && currentRouteThreadKeyRef.current === routeThreadKey
        ? pendingApprovalsRef.current.filter((approval) =>
            sendCtx?.shownPendingApprovalIds.includes(approval.requestId),
          )
        : [];
    if (approvalsToDecline.length > 0 || approvalFeedbackTarget !== undefined) {
      // A draft edited since send, or a paste still landing in it, is no longer the message
      // the user sent.
      const attachmentIdsAtSend = composerAttachmentsSnapshot.map((attachment) => attachment.id);
      // A direct annotation send writes its image and reference into the draft as it sends,
      // so the live draft may still lack them; anything else differing is a real edit.
      const annotationImageId = directAnnotation?.image?.id;
      const attachmentIdsBeforeAnnotation = attachmentIdsAtSend.filter(
        (id) => id !== annotationImageId,
      );
      const sameIds = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
        left.length === right.length && left.every((id, index) => id === right[index]);
      const draftChangedSinceSend = () => {
        const liveDraft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
        const onCurrentThread = isCurrentRouteThread();
        if (onCurrentThread && composerRef.current?.hasPendingAttachments() === true) return true;
        const sendContext = onCurrentThread ? composerRef.current?.getSendContext() : undefined;
        const attachmentIds = sendContext
          ? [...sendContext.images, ...sendContext.files].map((attachment) => attachment.id)
          : liveDraft
            ? [...liveDraft.images, ...liveDraft.files].map((attachment) => attachment.id)
            : attachmentIdsAtSend;
        const livePrompt = onCurrentThread
          ? promptRef.current
          : (liveDraft?.prompt ?? promptAtSend);
        const promptUnchanged = livePrompt === promptAtSend || livePrompt === promptForSend;
        const attachmentsUnchanged =
          sameIds(attachmentIds, attachmentIdsAtSend) ||
          (annotationImageId !== undefined &&
            sameIds(attachmentIds, attachmentIdsBeforeAnnotation));
        // The reply is not in the prompt, so cancelling or changing it is checked on its own.
        const liveReply = liveDraft?.replyTo ?? null;
        return !promptUnchanged || !attachmentsUnchanged || liveReply !== replyTo;
      };
      const draftBeforeDecline = useComposerDraftStore
        .getState()
        .getComposerDraft(composerDraftTarget);
      const changedBeforeDecline = draftChangedSinceSend();
      const pendingIdsBeforeDecline = pendingApprovalsRef.current.map(
        (approval) => approval.requestId,
      );
      const approvalResponding = approvalsToDecline.some((approval) =>
        respondingRequestIdsRef.current.includes(approval.requestId),
      );
      if (approvalFeedbackTarget !== undefined) {
        if (composerAttachmentsSnapshot.length > 0 || outgoingMessageContext !== undefined) {
          setThreadError(
            threadIdForSend,
            m(msg("Send approval feedback without attachments or added context.")),
          );
          pendingSends.failBeforeDispatch(environmentId, threadIdForSend, messageIdForSend);
          sendInFlightRef.current = false;
          return;
        }
        if (
          changedBeforeDecline ||
          approvalResponding ||
          currentRouteThreadKeyRef.current !== routeThreadKey
        ) {
          pendingSends.failBeforeDispatch(environmentId, threadIdForSend, messageIdForSend);
          sendInFlightRef.current = false;
          return;
        }
        const sent = await sendApprovalFeedback(
          approvalFeedbackTarget,
          messageTextForSend,
          onRespondToApprovalStable,
        ).catch(() => false);
        pendingSends.failBeforeDispatch(environmentId, threadIdForSend, messageIdForSend);
        sendInFlightRef.current = false;
        if (
          sent &&
          !draftChangedSinceSend() &&
          currentRouteThreadKeyRef.current === routeThreadKey &&
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget) ===
            draftBeforeDecline
        ) {
          promptRef.current = "";
          noteComposerSentByHand(composerDraftTarget);
          clearComposerDraftContent(composerDraftTarget);
          composerRef.current?.resetCursorState();
        }
        return;
      }
      const declined =
        !changedBeforeDecline &&
        !approvalResponding &&
        (await declinePendingApprovals(approvalsToDecline, onRespondToApprovalStable).catch(
          () => false,
        ));
      const draftChanged =
        changedBeforeDecline ||
        draftChangedSinceSend() ||
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget) !==
          draftBeforeDecline;
      // An approval that arrived during the decline would block the redirect; keep the draft so
      // the next send declines it too.
      const approvalArrived = pendingApprovalsRef.current.some(
        (approval) => !pendingIdsBeforeDecline.includes(approval.requestId),
      );
      if (
        !declined ||
        draftChanged ||
        approvalArrived ||
        currentRouteThreadKeyRef.current !== routeThreadKey
      ) {
        pendingSends.failBeforeDispatch(environmentId, threadIdForSend, messageIdForSend);
        sendInFlightRef.current = false;
        setDockedDraftHeroThreadKey((currentThreadKey) =>
          currentThreadKey === activeThreadKey ? null : currentThreadKey,
        );
        const notice = approvalRedirectNotice(
          {
            draftChanged,
            declined,
            approvalResponding,
            approvalArrived,
          },
          m,
        );
        if (notice !== null) {
          toastManager.add({
            type: "info",
            title: notice,
            description: m(msg("Send again when it's ready.")),
          });
        }
        return;
      }
    }
    if (sendQueuesBehindSetup) {
      setSetupQueueSendThreadKey(activeThreadKey);
    } else if (isCurrentRouteThread()) {
      beginLocalDispatch({
        providerInstanceId: ctxSelectedModelSelection.instanceId,
        preparingWorktree: multipleModelSelections !== null || shouldCreateWorktree,
        submissionIntent:
          submissionIntent === "background" && !isLocalDraftThread
            ? "foreground"
            : submissionIntent,
      });
      beginWorktreeSetup(
        multipleModelSelections === null && shouldCreateWorktree
          ? { environmentId: activeThread.environmentId, threadId: threadIdForSend }
          : null,
      );
    }

    const turnAttachmentsPromise = (async () => {
      if (turnUsesAttachmentUploads) {
        await awaitAttachmentUploads(
          composerAttachmentsSnapshot.map((attachment) => attachment.id),
        );
      }
      const fileBlockReason = readLiveAttachmentCapabilities().fileBlockReason;
      if (fileBlockReason !== null) throw new Error(fileBlockReason);
      return prepareTurnAttachments({
        environmentId,
        attachments: composerAttachmentsSnapshot,
        usesAttachmentUploads: turnUsesAttachmentUploads,
        draftTarget: composerDraftTarget,
      });
    })();
    void turnAttachmentsPromise.catch(() => undefined);
    if (
      input.isImportedHistory &&
      multipleModelSelections === null &&
      isServerThread &&
      !shouldQueueBehindActiveRun
    ) {
      await (async () => {
        const attachments = await turnAttachmentsPromise;
        const fileBlockReason = readLiveAttachmentCapabilities().fileBlockReason;
        if (fileBlockReason !== null) throw new Error(fileBlockReason);
        const context = buildOutgoingMessageContext(
          boundAttachmentIds(attachments, composerAttachmentsSnapshot),
        );
        const unchanged = () =>
          currentRouteThreadKeyRef.current === routeThreadKey &&
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget) ===
            submittedComposerDraft &&
          promptRef.current === importedPromptSnapshot;
        await importedHistory.prepareReview(
          {
            commandId: CommandId.make(randomUUID()),
            threadId: threadIdForSend,
            message: {
              role: "user",
              messageId: messageIdForSend,
              attachments,
              ...withMessageContext({
                text: outgoingMessageText,
                context,
                supportsInlineMessageContext:
                  appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment
                    .capabilities.inlineMessageContext === true,
              }),
            },
            modelSelection: ctxSelectedModelSelection,
            runtimeMode,
            interactionMode: DEFAULT_INTERACTION_MODE,
          },
          `${routeThreadKey}:${messageIdForSend}`,
          unchanged,
        );
      })()
        .catch((error: unknown) => {
          if (currentRouteThreadKeyRef.current === routeThreadKey)
            setThreadError(
              threadIdForSend,
              error instanceof Error ? error.message : "Imported history review is unavailable.",
            );
        })
        .finally(() => {
          sendInFlightRef.current = false;
          resetLocalDispatch();
        });
      return;
    }
    if (multipleModelSelections !== null) {
      await sendToMultipleModels({
        threadId: threadIdForSend,
        project: activeProject,
        branch: activeThreadBranch,
        hasCustomLayout,
        selections: multipleModelSelections,
        targets: multipleTargets,
        sendSnapshot,
        createdAt: messageCreatedAt,
        attachmentsPromise: turnAttachmentsPromise,
        usesAttachmentUploads: turnUsesAttachmentUploads,
        readFileBlockReason: () => readLiveAttachmentCapabilities().fileBlockReason,
        buildOutgoingMessageContext,
        draftChangedDuringPreparation,
        isCurrentSend: isCurrentComposerSend,
        submittedComposerDraft,
        onNewThreadAccepted: input.onNewThreadAccepted,
      });
      return;
    }
    const optimisticAttachments = optimisticMessageAttachments(composerAttachmentsSnapshot);
    if (!shouldQueueBehindActiveRun) {
      anchorNewTurn(
        scopedThreadKey(scopeThreadRef(activeThread.environmentId, threadIdForSend)),
        messageIdForSend,
      );
    }
    const optimisticMessage: ChatMessage = {
      id: messageIdForSend,
      role: "user",
      text: outgoingMessageText,
      ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
      ...(outgoingMessageContext !== undefined ? { context: outgoingMessageContext } : {}),
      runId: null,
      createdAt: messageCreatedAt,
      updatedAt: messageCreatedAt,
      streaming: false,
      ...(shouldQueueBehindActiveRun
        ? { inputIntent: "queued_turn" as const }
        : phase === "running" && dispatchMode === "steer"
          ? { inputIntent: "steer" as const }
          : {}),
    };
    // After leaving the thread during an upload, its previews were already released and the
    // message is never shown, so tracking them would keep them alive past the thread.
    if (currentRouteThreadKeyRef.current === routeThreadKey) {
      optimisticBlobPreviews.track(optimisticMessage);
    } else {
      optimisticBlobPreviews.release(optimisticMessage);
    }
    setOptimisticUserMessages((existing) => [...existing, optimisticMessage]);
    if (!accountRouting) {
      pendingSends.attachThread(
        environmentId,
        threadIdForSend,
        isLocalDraftThread
          ? presentThreadShell(environmentId, {
              ...activeThread.source,
              providerInstanceId: ctxSelectedModelSelection.instanceId,
              modelSelection: ctxSelectedModelSelection,
              runtimeMode,
              interactionMode: DEFAULT_INTERACTION_MODE,
            })
          : activeThread,
      );
    }
    setThreadError(threadIdForSend, null);
    if (expiredTerminalContextCount > 0) {
      const toastCopy = buildExpiredTerminalContextToastCopy(
        expiredTerminalContextCount,
        "omitted",
        m,
      );
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: toastCopy.title,
          description: toastCopy.description,
        }),
      );
    }
    const sentDraftThreadRef = isLocalDraftThread
      ? scopeThreadRef(environmentId, threadIdForSend)
      : null;
    // Auto drafts stay visible until their prepared launch is durably reserved.
    if (sentDraftThreadRef && !accountRouting) markPromotedDraftThreadByRef(sentDraftThreadRef);
    const wasFollowUpDraft = isFollowUpDraft(composerDraftTarget);
    // Until the message leaves, only this client has its text, so the saved draft stays.
    let markMessageSent!: () => void;
    const messageSent = new Promise<void>((resolve) => {
      markMessageSent = resolve;
    });
    let clearedComposer = accountRouting ? null : clearSendingComposer(messageSent);
    let savedAutoLaunch: AutoLaunchRecoveryRecord | undefined;
    let savedEditableAutoDraft: Parameters<typeof settleAutoDraftLaunch>[3];
    let backgroundDraftOpened = false;
    let sendSettled = false;
    let keptDraftRejected = false;
    const isOnSendRoute = () => {
      const pathname = router.state.location.pathname;
      if (isThreadRoutePathname(pathname, scopeThreadRef(environmentId, threadIdForSend))) {
        return true;
      }
      if (!draftId) return false;
      const parts = pathname.replace(/\/$/, "").split("/");
      if (parts.length !== 3 || parts[0] !== "" || parts[1] !== "draft") return false;
      try {
        return decodeURIComponent(parts[2]!) === draftId;
      } catch {
        return false;
      }
    };
    const notifyOffThreadRejection = (description: string, creationAccepted: boolean) => {
      if (draftId) {
        notifyOffThreadFailedSend({
          title:
            submissionIntent === "background"
              ? m(msg("Background task failed"))
              : m(msg("Could not start thread")),
          description,
          openLabel: creationAccepted ? m(msg("Open thread")) : m(msg("Open draft")),
          onOpen: () => {
            if (creationAccepted) {
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(environmentId, threadIdForSend)),
              });
            } else {
              void navigate({ to: "/draft/$draftId", params: { draftId } });
            }
          },
          m,
        });
        return;
      }
      notifyOffThreadFailedSend({
        description,
        openLabel: m(msg("Open thread")),
        onOpen: () => {
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(environmentId, threadIdForSend)),
          });
        },
        m,
      });
    };
    const recoveryTarget = () =>
      draftId && !useComposerDraftStore.getState().draftThreadsByThreadKey[draftId]
        ? scopeThreadRef(environmentId, threadIdForSend)
        : composerDraftTarget;
    const composerRecovery = createPendingComposerRecovery(() =>
      clearedComposer
        ? {
            routeThreadKey,
            currentRouteThreadKeyRef,
            backgroundDraftOpened,
            composerDraftTarget: recoveryTarget(),
            promptRef,
            composerImagesRef,
            composerFilesRef,
            composerTerminalContextsRef,
            composerEnvironmentContextsRef,
            expectedDraft: clearedComposer.draft,
            isCurrentSend: isCurrentComposerSend,
            ownsEditor: () => {
              const shown = composerRef.current?.getAttachmentTargetKey();
              return (
                shown === undefined ||
                shown === composerTargetKey(composerDraftTarget) ||
                shown === composerTargetKey(recoveryTarget())
              );
            },
            snapshot: {
              prompt: messageTextForSend,
              images: sendSnapshot.images,
              lastPictureNumber,
              files: composerFilesSnapshot,
              terminalContexts: composerTerminalContextsSnapshot,
              previewAnnotations: composerPreviewAnnotationsSnapshot,
              reviewComments: composerReviewCommentsSnapshot,
              threadContexts: composerThreadContextsSnapshot,
              workstreamContexts: composerWorkstreamContextsSnapshot,
              environmentContexts: composerEnvironmentContextsSnapshot,
            },
            onRestore: () => {
              if (wasFollowUpDraft) markFollowUpDraft(recoveryTarget());
            },
            resetCursor: (options) => composerRef.current?.resetCursorState(options),
          }
        : null,
    );
    pendingSends.whenRejected(environmentId, threadIdForSend, messageIdForSend, (entry) => {
      // Removing the server cleared the drafts of its threads.
      if (readEnvironmentPresentation(environmentId) === undefined) return;
      const creationAccepted =
        entry.deliveryEvidence?.kind === "launch" &&
        entry.deliveryEvidence.creation.status === "accepted";
      if (
        !creationAccepted &&
        isLocalDraftThread &&
        draftId &&
        draftThread &&
        (!accountRouting || savedAutoLaunch) &&
        isCurrentComposerSend()
      ) {
        restoreFailedDraftThread(draftId, draftThread, threadIdForSend);
        clearBackgroundDraftSubmissionByRef(scopeThreadRef(environmentId, threadIdForSend));
      }
      const draftInForeground =
        !backgroundDraftOpened && currentRouteThreadKeyRef.current === routeThreadKey;
      const recoverInForeground = draftInForeground && isCurrentComposerSend();
      const restored = savedAutoLaunch ? false : composerRecovery.rejected();
      if (restored) pendingSends.markRestored(entry.key);
      if (draftId && savedAutoLaunch)
        settleAutoDraftLaunch(draftId, savedAutoLaunch, creationAccepted, savedEditableAutoDraft);
      const hasKeptDraft =
        !savedAutoLaunch &&
        !restored &&
        composerDraftHasUserContent(
          useComposerDraftStore.getState().getComposerDraft(recoveryTarget()),
        );
      if (hasKeptDraft) keptDraftRejected = true;
      let dismissed = false;
      if (hasKeptDraft && recoverInForeground) {
        const canDismiss = notifyFailedSendKeptDraft({
          environmentId,
          threadId: threadIdForSend,
          draftText: sendSnapshot.draftText,
          outgoingMessageContext,
          attachments: composerAttachmentsSnapshot,
          m,
        });
        if (canDismiss) {
          pendingSends.dismiss(entry.key);
          dismissed = true;
        }
      }
      if (!savedAutoLaunch && !restored && !dismissed) {
        const copyAction = createCopyFailedMessageAction({
          environmentId,
          threadId: threadIdForSend,
          draftText: sendSnapshot.draftText,
          outgoingMessageContext,
          attachments: composerAttachmentsSnapshot,
          m,
        });
        if (copyAction) pendingSends.copyWith(entry.key, copyAction);
      }
      if (sendSettled && !draftInForeground && !isOnSendRoute()) {
        notifyOffThreadRejection(
          hasKeptDraft ? m(msg("Your new draft was kept.")) : m(msg("Failed to send message.")),
          creationAccepted,
        );
      }
      if (
        isLocalDraftThread &&
        entry.deliveryEvidence?.kind === "launch" &&
        entry.deliveryEvidence.creation.status === "accepted"
      ) {
        if (draftInForeground && !recoverInForeground) return;
        const provenThreadRef = scopeThreadRef(
          environmentId,
          entry.deliveryEvidence.creation.threadId,
        );
        const draftSession = draftId
          ? useComposerDraftStore.getState().getDraftSession(draftId)
          : null;
        const finalizeRecoveredDraft = () => {
          const drafts = useComposerDraftStore.getState();
          const destination = drafts.draftsByThreadKey[scopedThreadKey(provenThreadRef)];
          if (destination && destination !== drafts.getComposerDraft(composerDraftTarget)) return;
          if (recoverInForeground) {
            if (!draftId || !draftSession || drafts.getDraftSession(draftId) !== draftSession)
              return;
            drafts.markDraftThreadPromoting(draftId, provenThreadRef);
            drafts.finalizePromotedDraftThread(draftId);
            clearBackgroundDraftSubmissionByRef(provenThreadRef);
          } else {
            finalizePromotedDraftThreadByRef(provenThreadRef);
          }
        };
        if (recoverInForeground) {
          // Keep the draft route renderable until the proven thread takes over. Navigation
          // can resolve before React settles; component ownership refs can clear on takeover.
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(provenThreadRef),
          }).then(
            () => {
              const { location, resolvedLocation, status } = router.state;
              if (
                router.latestLocation !== location ||
                !isThreadRoutePathname(location.pathname, provenThreadRef)
              )
                return;
              const finalizeAfterTakeover = () => {
                const { matches } = router.state;
                if (
                  router.latestLocation === location &&
                  router.state.location === location &&
                  matches.at(-1)?.routeId === "/_chat/$environmentId/$threadId" &&
                  matches.every((match) => match.status === "success")
                ) {
                  finalizeRecoveredDraft();
                }
              };
              if (status === "idle") {
                if (resolvedLocation === location) finalizeAfterTakeover();
              } else {
                const unsubscribe = router.subscribe("onResolved", ({ toLocation }) => {
                  unsubscribe();
                  if (toLocation === location) finalizeAfterTakeover();
                });
              }
            },
            () => undefined,
          );
        } else {
          finalizeRecoveredDraft();
        }
      }
    });
    pendingSends.whenAccepted(
      environmentId,
      threadIdForSend,
      messageIdForSend,
      composerRecovery.accepted,
    );

    const title = deriveComposerSendTitle(sendSnapshot, m);
    const threadCreateModelSelection = createModelSelection(
      ctxSelectedModelSelection.instanceId,
      ctxSelectedModel || activeProjectDefaultModelSelection?.model || DEFAULT_MODEL,
      ctxSelectedModelSelection.options,
    );

    let failure: AtomCommandResult<unknown, unknown> | null = null;

    if (failure === null && isServerThread) {
      const settingsResult = await persistThreadSettingsForNextTurn({
        threadId: threadIdForSend,
        createdAt: messageCreatedAt,
        ...(localCheckoutBranchMismatch
          ? { branch: localCheckoutBranchMismatch.currentBranch }
          : {}),
        runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
      });
      if (settingsResult._tag === "Failure") {
        failure = settingsResult;
      }
    }

    const turnAttachmentsResult = await settlePromise(async () => {
      const turnAttachments = await turnAttachmentsPromise;
      const liveFileBlockReason = readLiveAttachmentCapabilities().fileBlockReason;
      if (liveFileBlockReason !== null) {
        throw new Error(liveFileBlockReason);
      }
      if (accountRouting && !serverSupportsAccountAutoRouting(shouldCreateWorktree)) {
        throw new Error(accountRoutingUnavailable());
      }
      return turnAttachments;
    });
    if (failure === null && turnAttachmentsResult._tag === "Failure") {
      failure = turnAttachmentsResult;
    }

    // Snapshot the next thread now; starting a turn can move this thread in the list.
    const advanceToNextThread =
      submissionIntent === "next" && !isLocalDraftThread
        ? (planAdvanceToNextThread(scopeThreadRef(environmentId, threadIdForSend)) ??
          handleNewThreadInActiveProject)
        : null;
    if (failure === null && compactBeforeSend) {
      const compactResult = await startThreadTurn({
        environmentId,
        input: {
          threadId: threadIdForSend,
          serverResolvesWorktreeBase:
            appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment
              .capabilities.worktreeDefaultBase === true,
          message: {
            messageId: newMessageId(),
            role: "user",
            text: "/compact",
            attachments: [],
            idleCompaction: "onReturn",
          },
          ...composerSelectionForDispatch(ctxSelectedModelSelection, submittedModelPick),
          runtimeMode,
          interactionMode: DEFAULT_INTERACTION_MODE,
          waitForSession: true,
        },
      });
      if (compactResult._tag === "Failure") {
        failure = compactResult;
      }
    }

    let turnStartSucceeded = false;
    let resendBeforePrepare: (() => Promise<unknown>) | undefined;
    if (failure === null && turnAttachmentsResult._tag === "Success") {
      const sendGroup = draftSendGroup(draftThread?.group, environmentId);
      const bootstrap =
        isLocalDraftThread || shouldCreateWorktree || shouldStartConversation
          ? {
              ...(shouldStartConversation
                ? {
                    conversation:
                      activeThreadBranch === null ? {} : { baseRef: activeThreadBranch },
                  }
                : {}),
              ...(isLocalDraftThread
                ? {
                    createThread: {
                      projectId: activeProject.id,
                      title,
                      modelSelection: threadCreateModelSelection,
                      runtimeMode,
                      interactionMode: DEFAULT_INTERACTION_MODE,
                      branch: activeThreadBranch,
                      worktreePath: activeThread.worktreePath,
                      createdAt: activeThread.createdAt,
                      ...(sendGroup ? { group: sendGroup } : {}),
                    },
                  }
                : {
                    existingThread: {
                      projectId: activeProject.id,
                      title: activeThread.title,
                    },
                  }),
              ...(worktreePreparation
                ? {
                    prepareWorktree: worktreePreparation,
                    runSetupScript: true,
                  }
                : {}),
            }
          : undefined;
      const backgroundThreadRef =
        submissionIntent === "background" && isLocalDraftThread
          ? scopeThreadRef(environmentId, threadIdForSend)
          : null;
      // Read the live session, not the render snapshot: the draft is finalized away once the
      // thread exists.
      const checkoutPullRequestUrl = isLocalDraftThread
        ? checkoutPullRequestUrlToLink(
            draftId === null ? null : useComposerDraftStore.getState().getDraftSession(draftId),
          )
        : null;
      const openBackgroundDraft = async () => {
        if (!backgroundThreadRef) return;
        try {
          backgroundDraftOpened = Boolean(
            await handleNewThread(
              scopeProjectRef(activeProject.environmentId, activeProject.id),
              resolveBackgroundDraftWorkspaceOptions({
                envMode: sendEnvMode,
                branch: activeThreadBranch,
                startFromOrigin,
              }),
            ),
          );
        } catch (error) {
          clearBackgroundDraftSubmissionByRef(backgroundThreadRef);
          toastManager.add(
            stackedThreadToast({
              type: "warning",
              title: m(msg("Could not open a fresh composer")),
              description: thrownErrorMessage(error, m) ?? undefined,
            }),
          );
        }
      };
      let autoBackgroundDraftOpening: Promise<void> | undefined;
      let refreshedSkills = false;
      const refreshSkills = (
        instanceId: typeof ctxSelectedModelSelection.instanceId,
        worktreePath: string | null,
      ) => {
        if (refreshedSkills) return;
        const refresh = skillReloadRefresh({
          prompt: trimmed,
          environmentId,
          instanceId,
          cwd: worktreePath ?? activeProject.workspaceRoot,
        });
        if (!refresh) return;
        refreshedSkills = true;
        void refreshProviders(refresh);
      };
      if (backgroundThreadRef && !accountRouting)
        beginBackgroundDraftSubmissionByRef(backgroundThreadRef);
      pendingSends.whenAccepted(environmentId, threadIdForSend, messageIdForSend, () => {
        turnStartSucceeded = true;
        if (draftId && savedAutoLaunch) settleAutoDraftLaunch(draftId, savedAutoLaunch, true);
        if (accountRouting) {
          const acceptedThread =
            readThreadShell(scopeThreadRef(environmentId, threadIdForSend)) ??
            pendingSends.get(environmentId, threadIdForSend, messageIdForSend)?.sidebarThread;
          if (acceptedThread)
            refreshSkills(acceptedThread.providerInstanceId, acceptedThread.worktreePath);
        } else {
          refreshSkills(ctxSelectedModelSelection.instanceId, activeThread.worktreePath);
        }
        if (sentDraftThreadRef) input.onNewThreadAccepted?.(sentDraftThreadRef);
        if (accountRouting) {
          acknowledgeAccountRouting(recoveryTarget(), submittedComposerDraft);
        } else {
          acknowledgeComposerSelection(recoveryTarget(), submittedModelPick);
        }
        if (checkoutPullRequestUrl)
          linkCheckoutPullRequest(
            scopeThreadRef(environmentId, threadIdForSend),
            checkoutPullRequestUrl,
          );
        // Like the fresh-session arm, a toggle made during this send belongs to the next message.
        if (keepFullHistory) setKeepFullHistory(routeThreadKey, false);
        if (freshArm !== undefined) disarmFreshSession(routeThreadKey, freshArm);
        clearUsageLimitsFor(routeThreadKey);
        if (turnUsesAttachmentUploads) {
          releaseDraftAttachments(composerAttachmentsSnapshot);
        }
        acknowledgeActiveThreadWoke();
        // A draft still on screen finalizes once its thread route takes over.
        if (sentDraftThreadRef) {
          if (backgroundDraftOpened || currentRouteThreadKeyRef.current !== routeThreadKey) {
            finalizePromotedDraftThreadByRef(sentDraftThreadRef);
          } else {
            clearBackgroundDraftSubmissionByRef(sentDraftThreadRef);
          }
        }
      });
      // While the server checks whether a plain folder can take a worktree, the thread shows
      // worktree setup until the launch settles.
      const finishProjectCheck =
        baseBranchForWorktree === undefined && !sendQueuesBehindSetup && isCurrentRouteThread()
          ? beginWorktreeSetup({ environmentId, threadId: threadIdForSend }, true)
          : undefined;
      const buildTurnInput = (nextMessageId: MessageId, createdAt: string) => ({
        threadId: threadIdForSend,
        serverResolvesWorktreeBase:
          appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment
            .capabilities.worktreeDefaultBase === true,
        message: {
          messageId: nextMessageId,
          role: "user" as const,
          attachments: turnAttachmentsResult.value,
          ...withMessageContext({
            text: outgoingMessageText,
            supportsInlineMessageContext:
              appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment
                .capabilities.inlineMessageContext === true,
            context: buildOutgoingMessageContext(
              boundAttachmentIds(turnAttachmentsResult.value, composerAttachmentsSnapshot),
            ),
          }),
        },
        ...composerSelectionForDispatch(ctxSelectedModelSelection, submittedModelPick),
        ...(accountRouting
          ? {
              accountRouting,
              serverSupportsAccountAutoRouting:
                serverSupportsAccountAutoRouting(shouldCreateWorktree),
            }
          : {}),
        titleSeed: title,
        runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        dispatchMode: turnDispatchMode,
        ...(freshArm === undefined ? {} : { freshContext: true }),
        ...(bootstrap ? { bootstrap } : {}),
        createdAt,
        waitForSession: true,
      });
      if (!accountRouting) {
        const createResendBeforePrepare = (
          targetMessageId: MessageId,
        ): (() => Promise<unknown>) => {
          let started = false;
          return async () => {
            if (started) return;
            const current = pendingSends.get(environmentId, threadIdForSend, targetMessageId);
            if (!current || current.delivery !== "failed" || current.restored) return;
            started = true;
            const nextMessageId = newMessageId();
            const nextCreatedAt = new Date().toISOString();
            const nextTurnInput = buildTurnInput(nextMessageId, nextCreatedAt);
            const createdBlobUrls: string[] = [];
            let nextKey: string;
            try {
              const nextOptimisticAttachments =
                nextTurnInput.message.attachments.length > 0
                  ? optimisticMessageAttachments(
                      composerAttachmentsSnapshot.map((attachment) => {
                        if (attachment.type !== "image") return attachment;
                        const previewUrl =
                          attachment.file && typeof URL !== "undefined"
                            ? URL.createObjectURL(attachment.file)
                            : "";
                        if (previewUrl) createdBlobUrls.push(previewUrl);
                        return { ...attachment, previewUrl };
                      }),
                    ).map((attachment) => {
                      if (attachment.type === "image" && !attachment.previewUrl) {
                        const { previewUrl: _omitted, ...withoutPreview } = attachment;
                        return withoutPreview;
                      }
                      return attachment;
                    })
                  : [];
              nextKey = pendingSends.admit(environmentId, threadIdForSend, {
                id: nextMessageId,
                role: "user",
                text: nextTurnInput.message.text,
                ...(nextOptimisticAttachments.length > 0
                  ? { attachments: nextOptimisticAttachments }
                  : {}),
                ...(nextTurnInput.message.context
                  ? { context: nextTurnInput.message.context }
                  : {}),
                runId: null,
                createdAt: nextCreatedAt,
                updatedAt: nextCreatedAt,
                streaming: false,
                ...(turnDispatchMode === "queue" ? { inputIntent: "queued_turn" as const } : {}),
              });
            } catch (error) {
              for (const url of createdBlobUrls) URL.revokeObjectURL(url);
              started = false;
              throw error;
            }
            if (current.sidebarThread) {
              pendingSends.attachThread(environmentId, threadIdForSend, current.sidebarThread);
            }
            pendingSends.dismiss(current.key);
            const retryResult = await startThreadTurn({
              environmentId,
              input: nextTurnInput,
            });
            if (retryResult._tag === "Failure") {
              const nextPending = pendingSends.get(environmentId, threadIdForSend, nextMessageId);
              if (nextPending?.delivery === "failed" && !nextPending.restored) {
                if (!nextPending.prepared && !nextPending.issued && !nextPending.resend) {
                  pendingSends.resendWith(nextKey, createResendBeforePrepare(nextMessageId));
                }
                const copyAction = createCopyFailedMessageAction({
                  environmentId,
                  threadId: threadIdForSend,
                  draftText: sendSnapshot.draftText,
                  outgoingMessageContext,
                  attachments: composerAttachmentsSnapshot,
                  m,
                });
                if (copyAction) pendingSends.copyWith(nextKey, copyAction);
              }
            }
            return retryResult;
          };
        };
        resendBeforePrepare = createResendBeforePrepare(messageIdForSend);
      }
      const launch = startThreadTurn({
        environmentId,
        ...(accountRouting && draftId
          ? {
              savedByCaller: true,
              beforeDispatch: async (prepared) => {
                const captured = captureAutoLaunch(
                  prepared,
                  {
                    environmentId,
                    threadId: threadIdForSend,
                    projectId: activeProject.id,
                    messageId: messageIdForSend,
                  },
                  messageCreatedAt,
                  outgoingMessageContext === undefined ? sendSnapshot.draftText : undefined,
                );
                const reserved = await reserveAutoDraftLaunch(
                  draftId,
                  captured,
                  sendSnapshot.images,
                  () => {
                    if (!serverSupportsAccountAutoRouting(shouldCreateWorktree))
                      throw new Error(accountRoutingUnavailable());
                    const drafts = useComposerDraftStore.getState();
                    const current = drafts.getDraftSession(draftId);
                    const currentDraft = drafts.getComposerDraft(draftId);
                    if (
                      !isCurrentComposerSend() ||
                      !current ||
                      !draftThread ||
                      current.envMode !== draftThread.envMode ||
                      current.branch !== draftThread.branch ||
                      current.worktreePath !== draftThread.worktreePath ||
                      currentDraft?.accountRouting?.mode !== "auto" ||
                      currentDraft.images !== draftBeforePreparation?.images ||
                      draftChangedDuringPreparation()
                    )
                      throw new Error(
                        m(
                          msg(
                            "Draft changed while preparing this message. Review it and send again.",
                          ),
                        ),
                      );
                  },
                );
                clearedComposer = reserved;
                savedEditableAutoDraft = reserved.rejectedDraft;
                savedAutoLaunch = captured.record;
                if (isCurrentRouteThread()) {
                  promptRef.current = "";
                  resetSubmittedAttachmentRefs();
                  composerRef.current?.resetCursorState();
                  if (backgroundThreadRef) {
                    beginBackgroundDraftSubmissionByRef(backgroundThreadRef);
                    autoBackgroundDraftOpening = openBackgroundDraft();
                  }
                }
              },
            }
          : {}),
        input: {
          ...buildTurnInput(messageIdForSend, messageCreatedAt),
          onSent: markMessageSent,
        },
      }).then((result) => {
        if (
          accountRouting &&
          result._tag === "Success" &&
          "projection" in result.value &&
          result.value.threadId === threadIdForSend
        ) {
          const accepted = result.value;
          refreshSkills(
            accepted.projection.thread.providerInstanceId,
            accepted.projection.thread.worktreePath,
          );
          pendingSends.attachThread(
            environmentId,
            accepted.threadId,
            presentLaunchedThreadShell(environmentId, accepted.projection),
          );
          pendingSends.confirmThreadCreation(environmentId, accepted.threadId, messageIdForSend);
        }
        return result;
      });
      const startPromise = finishProjectCheck ? launch.finally(finishProjectCheck) : launch;
      if (backgroundThreadRef && !accountRouting) await openBackgroundDraft();
      const startResult = await startPromise;
      if (autoBackgroundDraftOpening) await autoBackgroundDraftOpening;
      if (startResult._tag === "Failure") {
        failure = startResult;
      } else {
        if (backgroundThreadRef) {
          if (backgroundDraftOpened) {
            toastManager.add({
              type: "success",
              title: m(msg("Started in background")),
              timeout: 5_000,
              actionProps: {
                children: m(msg({ context: "verb, opens the background thread" })`Open`),
                onClick: () => {
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(backgroundThreadRef),
                  });
                },
              },
            });
          }
        } else if (currentRouteThreadKeyRef.current === routeThreadKey) {
          if (submissionIntent === "background") handleNewThreadInActiveProject();
          else advanceToNextThread?.();
        }
        void recordPromptSent(environmentId);
      }
    }

    // A message can wait while its server is removed, which cleared the drafts of its threads.
    const serverRemoved = readEnvironmentPresentation(environmentId) === undefined;
    if (failure !== null && !turnStartSucceeded)
      pendingSends.failBeforeDispatch(environmentId, threadIdForSend, messageIdForSend);
    if (failure !== null && !turnStartSucceeded && !serverRemoved) {
      const pending = pendingSends.get(environmentId, threadIdForSend, messageIdForSend);
      const definitelyUnsent = pending?.delivery === "failed";
      const evidence = pending?.deliveryEvidence;
      const creationAccepted =
        evidence?.kind === "launch" && evidence.creation.status === "accepted";
      if (
        definitelyUnsent &&
        !creationAccepted &&
        isLocalDraftThread &&
        draftId &&
        draftThread &&
        (!accountRouting || savedAutoLaunch) &&
        isCurrentComposerSend()
      ) {
        const failureError = squashAtomCommandFailure(failure);
        restoreFailedDraftThread(
          draftId,
          draftThread,
          wasBootstrapThreadDeleted(failureError) || wasLaunchThreadIdTaken(failureError)
            ? newThreadId()
            : threadIdForSend,
        );
        clearBackgroundDraftSubmissionByRef(scopeThreadRef(environmentId, threadIdForSend));
      }
      if (definitelyUnsent && !savedAutoLaunch) {
        if (composerRecovery.rejected()) pendingSends.markRestored(pending.key);
      }
      const settledPending = pendingSends.get(environmentId, threadIdForSend, messageIdForSend);
      if (
        settledPending?.delivery === "failed" &&
        !settledPending.restored &&
        !settledPending.prepared &&
        !settledPending.issued &&
        !settledPending.resend &&
        resendBeforePrepare
      ) {
        pendingSends.resendWith(settledPending.key, resendBeforePrepare);
      }
      if (pending?.delivery === "uncertain") {
        if (
          isCurrentComposerSend() &&
          isCurrentRouteThread() &&
          composerDraftHasUserContent(
            useComposerDraftStore.getState().getComposerDraft(recoveryTarget()),
          )
        ) {
          notifyFailedSendKeptDraft({
            environmentId,
            threadId: threadIdForSend,
            draftText: sendSnapshot.draftText,
            outgoingMessageContext,
            attachments: composerAttachmentsSnapshot,
            m,
            uncertain: true,
          });
        }
      } else if (!isAtomCommandInterrupted(failure)) {
        const error = squashAtomCommandFailure(failure);
        const errorMessage = thrownErrorMessage(error, m) ?? m(msg("Failed to send message."));
        setThreadError(threadIdForSend, errorMessage);
        if (
          backgroundDraftOpened ||
          (currentRouteThreadKeyRef.current !== routeThreadKey && !isOnSendRoute())
        ) {
          notifyOffThreadRejection(
            draftId
              ? errorMessage
              : keptDraftRejected
                ? m(msg("Your new draft was kept."))
                : errorMessage,
            creationAccepted,
          );
        }
      }
    }
    sendSettled = true;
    markMessageSent();
    sendInFlightRef.current = false;
    setSetupQueueSendThreadKey((current) => (current === activeThreadKey ? null : current));
    if (!turnStartSucceeded) {
      setDockedDraftHeroThreadKey((currentThreadKey) =>
        currentThreadKey === activeThreadKey ? null : currentThreadKey,
      );
      if (!sendQueuesBehindSetup && isCurrentRouteThread()) resetLocalDispatch();
    }
  };

  const onSendLatest = useStableCallback(onSend);
  const waitBeforeSend = async <T>(pending: Promise<T>) => {
    const finishWatching = watchComposerSendEdits(composerDraftTarget);
    const fanoutSelectionsAtom = draftFanoutSelectionsAtom(routeThreadKey);
    const fanoutSelections = appAtomRegistry.get(fanoutSelectionsAtom);
    sendInFlightRef.current = true;
    const result = await pending
      .catch((error: unknown) => {
        finishWatching();
        return Promise.reject(error);
      })
      .finally(() => {
        sendInFlightRef.current = false;
      });
    const watchedStatus = finishWatching();
    const draftStatus =
      watchedStatus === "ready" &&
      !Equal.equals(fanoutSelections, appAtomRegistry.get(fanoutSelectionsAtom))
        ? "edited"
        : watchedStatus;
    const sameRoute = currentRouteThreadKeyRef.current === routeThreadKey;
    if (draftStatus === "edited") reportDraftChangedBeforeSend();
    return { result, draftReady: draftStatus === "ready", sameRoute };
  };
  const sendWithEnvironmentRefresh = async (...args: Parameters<typeof onSend>) => {
    // A preparing image already belongs to this draft, like a ready attachment.
    const hasPreparingImages =
      countPreparingComposerImages(composerTargetKey(composerDraftTarget)) > 0;
    const refresh =
      args[3] ||
      hasPreparingImages ||
      sendInFlightRef.current ||
      readPendingEnvironmentChange() !== null
        ? null
        : refreshBeforeSend(isGitRepo);
    if (refresh === null) return onSend(...args);
    const { result, draftReady } = await waitBeforeSend(refresh);
    if (!draftReady) return;
    if (result === "changed" || !isStillOpen()) return reportDraftChangedBeforeSend();
    if (result) return onSendLatest(...args);
  };
  const sendWithEnvironmentRefreshLatest = useStableCallback(sendWithEnvironmentRefresh);
  const onSendWithRouting = async (...args: Parameters<typeof onSend>) => {
    args[0]?.preventDefault();
    toastManager.close(notSentToastId);
    const workspaceDefault =
      draftId && !sendInFlightRef.current ? readPendingWorkspaceDefault(draftId) : null;
    if (workspaceDefault === null) return sendWithEnvironmentRefresh(...args);
    const { result, draftReady, sameRoute } = await waitBeforeSend(workspaceDefault);
    if (result === "moved") reportDraftChangedBeforeSend();
    if (result === false || result === "moved" || !draftReady) return;
    if (!sameRoute) return reportDraftChangedBeforeSend();
    return sendWithEnvironmentRefreshLatest(...args);
  };
  return {
    onSend: onSendWithRouting,
    // Keep a detached dictation send bound to the original draft and environment.
    captureDetachedSend: useStableCallback(() => onSend),
    importedHistoryChoice: importedHistory.banner,
    onImportedHistoryChoice: importedHistory.onImportedHistoryChoice,
  };
}
