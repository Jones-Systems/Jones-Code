import { useAtomValue } from "@effect/atom-react";
import { OrchestratorDraftSwitchContext } from "./draftSwitchContext";
import { StackActions, useNavigation } from "@react-navigation/native";
import { deadlineAfter } from "@t3tools/client-runtime/clock";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, MessageId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  getPromptControlledTraits,
  getTraitSelectChange,
} from "@t3tools/client-runtime/model-traits";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Keyboard, Platform, Pressable, useWindowDimensions, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";

import { ComposerAttachmentStrip } from "../../components/ComposerAttachmentStrip";
import { ComposerSurface } from "../../components/ComposerSurface";
import {
  ComposerActionButton,
  ComposerInlineControl,
  ComposerToolbarButton,
} from "../../components/ComposerToolbar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { confirm } from "../../components/ui/Dialog";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { Toast } from "../../components/ui/Toast";
import { useRetryEnvironment } from "../../features/connection/useRetryEnvironment";
import { useSoftKeyboardShowing } from "../../features/keyboard/useSoftKeyboardShowing";
import {
  ComposerDictationButton,
  ComposerDictationError,
  ComposerDictationLevelPill,
} from "../../features/voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../../features/voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../../features/voice-input/voiceInputPresentation";
import type { ExistingThreadSettingsRouteParams } from "../../features/threads/ThreadSettingsSheet";
import { useSubmitAfterNativeImages } from "../../features/threads/useSubmitAfterNativeImages";
import { useDeadlinePassed } from "../../lib/clock";
import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { composerAttachmentUploadKey } from "../../lib/composerAttachmentUploadQueue";
import { composerImageGallery } from "../../lib/composerImageGallery";
import { composerStripAttachments } from "../../lib/composerImages";
import { filePreviewGallery } from "../../lib/filePreviewGallery";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { isModelSelectionUnavailable, serverConfigForCwd } from "../../lib/modelOptions";
import {
  applyProviderOptionSelection,
  resolveProviderOptionDescriptors,
} from "../../lib/providerOptions";
import { ComposerEditor } from "../../native/T3ComposerEditor";
import type { ComposerEditorHandle } from "../../native/T3ComposerEditor.types";
import { appAtomRegistry } from "../../state/atom-registry";
import { composerAttachmentUploadsAtom } from "../../state/composer-attachment-uploads";
import { useProject } from "../../state/entities";
import { mobilePreferencesAtom } from "../../state/preferences";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import {
  clearThreadComposerError,
  threadComposerErrorsAtom,
} from "../../state/thread-composer-error";
import { environmentThreadShells } from "../../state/threads";
import { enqueueThreadOutboxMessage, threadOutboxManager } from "../../state/thread-outbox";
import {
  clearComposerDraft,
  composerDraftsLoadedAtom,
  dismissOrchestratorFailure,
  getComposerDraftSnapshot,
  insertComposerDraftText,
  rememberComposerDraftSelection,
  removeComposerDraftAttachment,
  setComposerDraftText,
  updateComposerDraftSettings,
  useComposerDraft,
  useComposerDraftResetGeneration,
  useComposerDraftSelection,
  useComposerDraftSettings,
} from "../../state/use-composer-drafts";
import { useRemoteEnvironmentRuntime } from "../../state/use-remote-environment-registry";
import {
  dispatchingQueuedMessageIdsAtom,
  useThreadOutboxMessages,
} from "../../state/use-thread-outbox";
import { isQuickModelOption, QuickModelOption } from "../modelOptions/QuickModelOptions";
import { sentDraftContext } from "../pictureNumbers/draftPictureNumbers";
import {
  composerKeyboardLift,
  openOrchestratorAttachments,
  orchestratorEditorHeight,
} from "./composeLayout";
import { clarificationReplyKey } from "./clarificationReply";
import { dismissClarificationReply } from "./clarificationReplyStore";
import { queuedThreadDeliveryStatus } from "../threadConfiguration/outboxDelivery";
import type { DispatcherRecoveryTarget } from "./dispatcherFailure";
import type { AnswerNotice } from "./answerNotices";
import {
  FirstPartyDispatcherHeader,
  ManualThreadBanner,
  ManualThreadButton,
} from "./DispatcherRoutingIdentity";
import { DispatcherFailureRecovery } from "./DispatcherFailureRecovery";
import {
  SwipeableScrollGateProvider,
  useSwipeableScrollGate,
} from "../../features/home/thread-swipe-actions";
import { dispatcherSlotsEnabled, readObservedDispatcherSlot } from "./dispatcherSync";
import {
  ORCHESTRATOR_DIRECT_THREAD_ROUTE,
  OrchestratorThreadLinkContext,
  type OrchestratorDirectThreadParams,
} from "./directThreadNavigation";
import { dispatcherBlockReason, dispatcherWaitReason } from "./dispatcherAvailability";
import { nextDispatcherPreamble } from "./dispatcherPreamble";
import {
  orchestratorDraftKey,
  orchestratorOptionsKey,
  readOrchestratorRequest,
  orchestratorRecoveryDraftKey,
  orchestratorRequest,
  recoverOrchestratorDraft,
  type AnswerReply,
  UNASSIGNED_ORCHESTRATOR_DRAFT,
} from "./draft";
import { editSavedOrchestratorRequest, storeOrchestratorRequest } from "./draftSubmission";
import { OrchestratorClarificationSheet } from "./OrchestratorClarificationSheet";
import { MainsButton } from "./MainsButton";
import { OrchestratorRecoveryNotice } from "./OrchestratorRecoveryNotice";
import { OrchestratorTabSwipeExclusion } from "./OrchestratorTabSwipeSurface";
import { attachOrchestratorPastedImages } from "./pastedImages";
import { requestCardIdentity } from "./requestIdentity";
import { RequestCardHeading, requestAccentRail } from "./RequestCardHeading";
import { isUnknownOrchestratorDelivery } from "./requestRecovery";
import { useDispatcherClarification } from "./useDispatcherClarification";

function dismissComposerKeyboard(editor: ComposerEditorHandle | null) {
  // The native editor is a UITextView, outside React Native's TextInput focus tracking.
  editor?.blur();
  Keyboard.dismiss();
}

export function OrchestratorComposer(props: {
  readonly thread: EnvironmentThreadShell | undefined;
  readonly savedTarget: ScopedThreadRef | null;
  readonly dispatcherSlotRequest?: boolean;
  readonly manualIdentity?:
    | { readonly threadTitle: string; readonly hostLabel: string }
    | undefined;
  readonly manualSaving?: boolean;
  readonly showManualEscape?: boolean;
  readonly firstPartyIdentity: {
    readonly title: string | undefined;
    readonly hostLabel: string | undefined;
    readonly fallbacks: { readonly ready: number; readonly total: number };
  };
  readonly browsingDraft: boolean;
  readonly onUseManualThread?: (() => void) | undefined;
  readonly onReturnToDispatcher?: () => Promise<void>;
  readonly onChooseThread: () => void;
  readonly environmentLabel: string | undefined;
  readonly dispatcherHostLabel?: (id: EnvironmentId) => string;
  readonly setupMessage: string | null;
  readonly onCreateChat: (() => void) | undefined;
  readonly onAddEnvironment: (() => void) | undefined;
  readonly hidden: boolean;
  /** Keep the scroll and open notice state while a direct thread covers the composer. */
  readonly keepStatusMounted: boolean;
  /** Height of the screen's rows under this layout; the keyboard covers them with the options. */
  readonly coveredHeight: number;
  readonly answerReplyDraftKey?: string | undefined;
  readonly answers?: readonly AnswerNotice[];
  readonly renderAnswer?: (answer: AnswerNotice) => ReactNode;
  readonly recoveryTargets?: readonly DispatcherRecoveryTarget[];
  readonly rotationPending?: boolean;
  readonly rotationBusy?: boolean;
  readonly onRetryRotation?: () => void;
  readonly onRotateDispatcher?: (target: DispatcherRecoveryTarget) => void;
  readonly focusRequest?: { readonly draftKey: string } | null;
  readonly onOpenReply?: (reply: AnswerReply) => void;
  readonly onRemoveReply?: () => void;
  readonly onOpenOrdinaryDraft?: () => void;
  /** Shown above the dispatcher row. */
  readonly leading?: ReactNode;
  /** More status rows, shown between the dispatcher's state and its latest receipt. */
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const openDirectThread =
    Platform.OS === "ios"
      ? (params: OrchestratorDirectThreadParams) =>
          navigation.dispatch(StackActions.push(ORCHESTRATOR_DIRECT_THREAD_ROUTE, params))
      : null;
  const target = props.thread;
  const manual = props.manualIdentity !== undefined;
  const dispatcherRef = props.savedTarget;
  const environmentId = dispatcherRef?.environmentId ?? null;
  const dispatcherDraftKey = props.savedTarget
    ? orchestratorDraftKey(props.savedTarget)
    : UNASSIGNED_ORCHESTRATOR_DRAFT;
  const recoveryDraftKey = dispatcherRef ? orchestratorRecoveryDraftKey(dispatcherRef) : null;
  const recoveryDraft = useComposerDraft(recoveryDraftKey);
  const continuingUnknown =
    props.answerReplyDraftKey === undefined &&
    recoveryDraftKey !== null &&
    (recoveryDraft.text !== "" ||
      recoveryDraft.attachments.length > 0 ||
      recoveryDraft.orchestratorSubmission !== undefined);
  const clarification = useDispatcherClarification(
    dispatcherRef,
    !props.hidden || props.keepStatusMounted,
  );
  const draftKey =
    props.answerReplyDraftKey ?? (continuingUnknown ? recoveryDraftKey : dispatcherDraftKey);
  const {
    text,
    attachments: draftAttachments,
    orchestratorSubmission,
    orchestratorAnswerReply,
    orchestratorFailure,
  } = useComposerDraft(draftKey);
  const answerReply = orchestratorAnswerReply?.binding;
  const draftsLoaded = useAtomValue(composerDraftsLoadedAtom);
  const draftBlocked = !draftsLoaded || orchestratorSubmission !== undefined;
  const attachments = openOrchestratorAttachments(
    draftAttachments,
    orchestratorSubmission?.keepsEditorText ? undefined : orchestratorSubmission?.attachmentIds,
  );
  const [pendingImageCount, setPendingImageCount] = useState(0);
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const [optionsHeight, setOptionsHeight] = useState(0);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [measurement, setMeasurement] = useState({ draftKey, height: 0 });
  const { width, height, fontScale } = useWindowDimensions();
  const stackHeader = width < 350 || fontScale > 1.25;
  const openLabel = manual || props.browsingDraft ? gt`Open Thread` : gt`Open Dispatcher`;
  const editorHeight = orchestratorEditorHeight(
    height,
    attachments.length > 0 || pendingImageCount > 0,
    text && measurement.draftKey === draftKey ? measurement.height : 0,
  );
  const editorStyle = useAnimatedStyle(() => ({
    height: withTiming(editorHeight, { duration: 150, reduceMotion: ReduceMotion.System }),
  }));
  const { height: keyboardTranslation } = useReanimatedKeyboardAnimation();
  const coveredHeight = optionsHeight + props.coveredHeight;
  // Layout, not a transform: the status rows above give up the room the composer takes.
  const keyboardLift = useAnimatedStyle(() => ({
    paddingBottom: composerKeyboardLift(-keyboardTranslation.value, coveredHeight),
  }));
  const inputRef = useRef<ComposerEditorHandle>(null);
  const [saving, setSaving] = useState(false);
  const [focusedDraftKey, setFocusedDraftKey] = useState<string | null>(null);
  const keyboardShowing = useSoftKeyboardShowing();
  const editorFocused = focusedDraftKey !== null && focusedDraftKey === draftKey;
  const showHideKeyboard = !props.hidden && (editorFocused || keyboardShowing);
  const dismissKeyboard = useCallback(() => dismissComposerKeyboard(inputRef.current), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases native editor focus when its retained view leaves the screen
  useLayoutEffect(() => {
    if (props.hidden) return;
    // The ref can be detached during the commit that hides or replaces the editor.
    const editor = inputRef.current;
    return () => dismissComposerKeyboard(editor);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- draftKey also keys the native editor, so a replacement needs a new handle
  }, [props.hidden, draftKey]);
  const lastFocusRequest = useRef<typeof props.focusRequest>(null);
  const focusRequest = props.focusRequest;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Focus the new native editor after the answer sheet's dismissal.
  useLayoutEffect(() => {
    if (
      !props.hidden &&
      !draftBlocked &&
      !saving &&
      focusRequest &&
      focusRequest.draftKey === draftKey &&
      focusRequest !== lastFocusRequest.current
    ) {
      lastFocusRequest.current = focusRequest;
      inputRef.current?.focus();
    }
  }, [props.hidden, draftBlocked, draftKey, focusRequest, saving]);
  const readResetGeneration = useComposerDraftResetGeneration(draftKey);
  const optionsKey = dispatcherRef ? orchestratorOptionsKey(dispatcherRef) : null;
  const options = useComposerDraftSettings(optionsKey);
  const runtime = useRemoteEnvironmentRuntime(environmentId);
  const project = useProject(
    target ? { environmentId: target.environmentId, projectId: target.projectId } : null,
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const retryEnvironment = useRetryEnvironment();
  const selection = options.modelSelection ?? target?.modelSelection ?? null;
  const config = serverConfigForCwd(
    runtime?.serverConfig,
    target?.worktreePath ?? project?.workspaceRoot ?? null,
  );
  const provider = config?.providers.find(
    (provider) => provider.instanceId === selection?.instanceId,
  );
  const model = provider?.models.find((candidate) => candidate.slug === selection?.model);
  const modelName = model?.name ?? selection?.model ?? gt`Model`;
  const modelLabel = provider?.displayName ? `${provider.displayName} · ${modelName}` : modelName;
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: model?.capabilities,
    selections: selection?.options,
  });
  const promptTraits = getPromptControlledTraits(descriptors, text);
  const inFlight = useRef(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [lastSubmitted, setLastSubmitted] = useState<
    (ScopedThreadRef & { readonly messageId: MessageId }) | null
  >(null);
  const [dismissedNotices, setDismissedNotices] = useState<ReadonlySet<string>>(() => new Set());
  const threadKey = props.savedTarget
    ? scopedThreadKey(props.savedTarget.environmentId, props.savedTarget.threadId)
    : null;
  const outbox = useThreadOutboxMessages();
  const pending =
    (threadKey ? outbox[threadKey] : undefined)?.filter(
      (message) => message.fromOrchestrator && queuedThreadDeliveryStatus(message) !== "accepted",
    ) ?? [];
  const unknown = pending.filter(isUnknownOrchestratorDelivery);
  const dispatching = useAtomValue(dispatchingQueuedMessageIdsAtom);
  const deliveryError = useAtomValue(threadComposerErrorsAtom, (errors) => errors[draftKey]);
  const editorSelection = useComposerDraftSelection(draftKey, text);
  const rememberSelection = (selection: { start: number; end: number }) =>
    rememberComposerDraftSelection(draftKey, getComposerDraftSnapshot(draftKey).text, selection);
  const voice = useVoiceInputController({
    ownerKey: draftKey,
    label: gt`Orchestrator`,
    readDraftMessage: () => getComposerDraftSnapshot(draftKey).text,
    selection: editorSelection ?? { start: text.length, end: text.length },
    disabled: saving || draftBlocked,
    hidden: props.hidden,
    onChangeDraftMessage: (value) => setComposerDraftText(draftKey, value),
    onChangeSelection: (selection) => {
      rememberSelection(selection);
      inputRef.current?.setSelection(selection);
    },
  });
  const dictation = resolveVoiceComposerPresentation(voice.state, messages);
  const showsDictationLevel =
    voice.state.phase === "recording" ||
    voice.state.phase === "transcribing" ||
    voice.state.phase === "post-processing";
  const offline = runtime?.connectionState !== "connected";
  const legacyUnconfirmedDraft =
    continuingUnknown && recoveryDraft.lastOrchestratorRecoveryId !== undefined;
  const canQueue = dispatcherRef !== null && !legacyUnconfirmedDraft;
  const waitReason = dispatcherWaitReason({
    connected: !offline,
    permitted: canOperate,
    config,
    thread: target,
    selection,
  });
  const blockedReason = dispatcherRef && waitReason ? messages(waitReason) : null;
  const fallbackAvailable =
    !manual &&
    waitReason === null &&
    props.recoveryTargets?.some(
      ({ environmentId, threadId, slot }) =>
        environmentId === dispatcherRef?.environmentId &&
        threadId === dispatcherRef.threadId &&
        (slot?.status === "ready" || slot?.status === "routing"),
    );
  const limitedRouting = target && config && !config.environment.capabilities?.workstreamsPersonal;
  const uploadStates = useAtomValue(composerAttachmentUploadsAtom);
  const stripAttachments = composerStripAttachments(attachments, (attachment) =>
    environmentId
      ? uploadStates[composerAttachmentUploadKey(environmentId, attachment.id)]
      : undefined,
  );
  // An image still being prepared is not content yet; Send enables once it joins the draft.
  const hasContent = text.trim() !== "" || attachments.length > 0;
  const sendDisabled = draftBlocked || !canQueue || voice.blocksSubmission || !hasContent;
  const openModelPicker = (ref: ScopedThreadRef | null) => {
    if (!ref) return;
    dismissKeyboard();
    navigation.dispatch(
      StackActions.push("ThreadSettingsSheet", {
        environmentId: ref.environmentId,
        threadId: ref.threadId,
        draftKey: orchestratorOptionsKey(ref),
        orchestrator: true,
      } satisfies ExistingThreadSettingsRouteParams),
    );
  };
  const openDispatcher = (ref: ScopedThreadRef | null) => {
    if (!ref) return;
    dismissKeyboard();
    if (openDirectThread) openDirectThread(ref);
    else navigation.dispatch(StackActions.push("ThreadInspectorFullscreen", ref));
  };

  const runComposerAction = (action: () => Promise<void>, error: string) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setFeedback(null);
    return action()
      .catch(() => setFeedback(error))
      .finally(() => {
        inFlight.current = false;
        setSaving(false);
      });
  };
  const afterEditorFlush = (action: () => void | Promise<void>) => {
    void runComposerAction(
      async () => {
        await inputRef.current?.flushPendingInput();
        await action();
      },
      gt`Could not save the current editor contents.`,
    );
  };

  const chooseThread = () =>
    afterEditorFlush(() => {
      dismissKeyboard();
      setLastSubmitted(null);
      props.onChooseThread();
    });
  const openManualPicker = () =>
    afterEditorFlush(() => {
      dismissKeyboard();
      props.onUseManualThread?.();
    });

  const queueMessage = async (key: string) => {
    if (!dispatcherRef) return;
    const snapshot = getComposerDraftSnapshot(key);
    const draft = recoverOrchestratorDraft(snapshot.text);
    if (!draft.trim() && snapshot.attachments.length === 0) return;

    await threadOutboxManager.load();
    const preamble = await nextDispatcherPreamble(dispatcherRef);
    const metadata = makeQueuedMessageMetadata();
    const request = orchestratorRequest(
      draft,
      metadata.commandId,
      snapshot.orchestratorAnswerReply?.binding,
      preamble,
    );
    if (request.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
      setFeedback(gt`This request is too long to send. Shorten it and try again.`);
      return;
    }
    const messageId = MessageId.make(metadata.messageId);
    const context = sentDraftContext(snapshot);
    await storeOrchestratorRequest(key, snapshot.text, {
      ...dispatcherRef,
      messageId,
      commandId: CommandId.make(metadata.commandId),
      text: request,
      attachments: snapshot.attachments,
      ...(context ? { context } : {}),
      fromOrchestrator: true,
      ...(!manual &&
      props.dispatcherSlotRequest &&
      dispatcherSlotsEnabled() &&
      key === dispatcherDraftKey &&
      !snapshot.orchestratorAnswerReply
        ? { dispatcherSlotRequest: true }
        : {}),
      ...(options.modelSelection ? { modelSelection: options.modelSelection } : {}),
      modelSelectionExplicit: options.modelSelection !== undefined,
      ...(options.runtimeMode ? { runtimeMode: options.runtimeMode } : {}),
      dispatchMode: "queue",
      createdAt: metadata.createdAt,
    });
    if (key === recoveryDraftKey) {
      const remaining = getComposerDraftSnapshot(key);
      if (!remaining.text && remaining.attachments.length === 0) clearComposerDraft(key);
    } else if (snapshot.orchestratorFailure) {
      dismissOrchestratorFailure(key, snapshot.orchestratorFailure.messageId);
      clearThreadComposerError(key, snapshot.orchestratorFailure.messageId);
    } else if (deliveryError?.messageId == null) {
      clearThreadComposerError(key);
    }
    setLastSubmitted({ ...dispatcherRef, messageId });
  };
  const send = async () => {
    if (inFlight.current || draftBlocked || voice.blocksSubmission || !canQueue) return;
    if (nativeImageSubmit.deferSend()) return;
    await runComposerAction(
      async () => {
        await inputRef.current?.flushPendingInput();
        await queueMessage(draftKey);
      },
      gt`Could not save the message. Your draft is still here.`,
    );
  };
  const startOnFallback = (blocked: {
    readonly requestId: string;
    readonly messageId: MessageId;
    readonly text: string;
    readonly target: ScopedThreadRef;
  }) => {
    if (manual || !dispatcherRef || waitReason !== null || inFlight.current) return;
    const { environmentId, threadId } = dispatcherRef;
    const label = props.environmentLabel ?? environmentId;
    const startLabel = gt`Start on ${{ fallback: label }} instead`;
    confirm({
      title: startLabel,
      message: gt`Start a fresh thread on ${{ fallback: label }} using the original request. Attachments stay with the original message.`,
      confirmText: startLabel,
      onConfirm: () =>
        void runComposerAction(
          async () => {
            const slot = readObservedDispatcherSlot(environmentId);
            if (
              !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
              slot?.binding?.threadId !== threadId ||
              (slot.status !== "ready" && slot.status !== "routing")
            ) {
              setFeedback(
                gt`The fallback dispatcher is unavailable. Try again when it reconnects.`,
              );
              return;
            }
            const metadata = makeQueuedMessageMetadata();
            const instructions =
              `Start a new independent thread on this Dispatcher’s environment (${JSON.stringify(environmentId)}). ` +
              `The original request ${JSON.stringify(blocked.requestId)} (message ${JSON.stringify(blocked.messageId)} in this Dispatcher thread) was blocked before send to ${JSON.stringify(blocked.target)}. ` +
              "Leave the original target untouched. Attachments stay on the original message.";
            const withOriginalText = orchestratorRequest(
              `${instructions}\n\nOriginal request:\n${blocked.text}`,
              metadata.commandId,
            );
            const text =
              blocked.text.trim() && withOriginalText.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS
                ? withOriginalText
                : orchestratorRequest(
                    `${instructions} Read the original user message in this Dispatcher thread for the full request.`,
                    metadata.commandId,
                  );
            const messageId = MessageId.make(metadata.messageId);
            await enqueueThreadOutboxMessage({
              ...dispatcherRef,
              messageId,
              commandId: CommandId.make(metadata.commandId),
              text,
              fromOrchestrator: true,
              attachments: [],
              dispatchMode: "queue",
              createdAt: metadata.createdAt,
            });
            setLastSubmitted({ ...dispatcherRef, messageId });
          },
          gt`Could not save the new request.`,
        ),
    });
  };
  const nativeImageSubmit = useSubmitAfterNativeImages({
    draftKey,
    readResetGeneration,
    blocked: saving || draftBlocked,
    onPasteImages: (uris) => attachOrchestratorPastedImages(draftKey, uris),
    onSubmit: () => void send(),
  });
  const attachmentsLocked = saving || draftBlocked;
  const notice = feedback ? (
    <Notice message={feedback} tone="danger" />
  ) : deliveryError &&
    orchestratorFailure?.messageId !== deliveryError.messageId &&
    !unknown.some((message) => message.messageId === deliveryError.messageId) ? (
    <Notice
      message={deliveryError.message}
      tone="danger"
      onDismiss={() => clearThreadComposerError(draftKey)}
    />
  ) : orchestratorSubmission ? (
    <Notice message={gt`Recovering the saved request…`} />
  ) : null;
  const latestSubmitted =
    lastSubmitted &&
    lastSubmitted.environmentId === dispatcherRef?.environmentId &&
    lastSubmitted.threadId === dispatcherRef?.threadId
      ? lastSubmitted.messageId
      : null;
  const quickOptions = selection && optionsKey ? descriptors.filter(isQuickModelOption) : [];
  const recoveryBlocked = saving || draftBlocked || voice.blocksSubmission || pendingImageCount > 0;
  const dismissNotice = (key: string) =>
    setDismissedNotices((current) => new Set([...current, key]));
  const hideKeyboardButton = showHideKeyboard ? (
    <ComposerToolbarButton
      accessibilityLabel={gt`Hide keyboard`}
      icon={{ ios: "keyboard.chevron.compact.down", android: "keyboard_hide" }}
      showChevron={false}
      onPress={dismissKeyboard}
    />
  ) : null;

  return (
    <View className="flex-1">
      <Animated.View style={[{ flex: 1 }, keyboardLift]}>
        {!props.hidden || props.keepStatusMounted ? (
          <OrchestratorStatusScroll
            openThread={openDirectThread}
            afterEditorFlush={afterEditorFlush}
            onDismissKeyboard={showHideKeyboard ? dismissKeyboard : undefined}
          >
            <OrchestratorTabSwipeExclusion className="w-full max-w-[720px] gap-3 self-center px-4 py-3">
              {props.leading}
              <View className={stackHeader ? "gap-2" : "flex-row items-center gap-2"}>
                <View className={stackHeader ? "gap-2" : "min-w-0 flex-1 gap-2"}>
                  {props.manualIdentity ? (
                    <ManualThreadBanner
                      {...props.manualIdentity}
                      disabled={saving || props.manualSaving === true}
                      onReturn={() =>
                        afterEditorFlush(async () => {
                          dismissKeyboard();
                          await props.onReturnToDispatcher?.();
                        })
                      }
                    />
                  ) : (
                    <FirstPartyDispatcherHeader
                      {...props.firstPartyIdentity}
                      onPress={chooseThread}
                      disabled={saving}
                    />
                  )}
                  {manual ? (
                    <Button
                      label={gt`Change thread`}
                      tone="text"
                      size="compact"
                      onPress={chooseThread}
                      disabled={saving}
                    />
                  ) : null}
                </View>
                <MainsButton onBeforeOpen={dismissKeyboard} />
                {dispatcherRef ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={openLabel}
                    className="min-h-11 items-center justify-center rounded-xl bg-grouped-card px-3 active:opacity-70"
                    onPress={() => openDispatcher(dispatcherRef)}
                  >
                    <Text className="text-center text-sm font-t3-medium text-primary-text">
                      {openLabel}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              {!manual && limitedRouting && !blockedReason ? (
                <Text className="text-sm text-foreground-muted">
                  {gt`This environment does not advertise Jones Code Workstreams. Thread routing depends on the dispatcher’s tools.`}
                </Text>
              ) : null}
              {props.setupMessage || blockedReason ? (
                <Text className="text-sm text-foreground-muted">
                  {props.setupMessage ?? blockedReason}
                </Text>
              ) : null}
              {props.onAddEnvironment ? (
                <Button
                  label={gt`Add environment`}
                  size="compact"
                  onPress={props.onAddEnvironment}
                />
              ) : null}
              {props.onCreateChat ? (
                <Button
                  label={gt`Create a chat`}
                  size="compact"
                  onPress={() =>
                    afterEditorFlush(() => {
                      dismissKeyboard();
                      props.onCreateChat?.();
                    })
                  }
                />
              ) : null}
              {offline && environmentId && runtime?.connectionState !== "connecting" && target ? (
                <Button
                  label={gt`Reconnect`}
                  size="compact"
                  onPress={() => void retryEnvironment(environmentId)}
                />
              ) : null}
              {props.showManualEscape ? <ManualThreadButton onPress={openManualPicker} /> : null}
              {props.children}
              <DispatcherFailureRecovery
                answers={props.answers}
                renderAnswer={props.renderAnswer}
                composerVisible={!props.hidden}
                receipt={
                  target
                    ? {
                        thread: target,
                        latestSubmitted,
                        composerVisible: !props.hidden,
                        fallbackLabel: props.environmentLabel,
                        environmentLabel: props.dispatcherHostLabel,
                        onStartOnFallback: fallbackAvailable ? startOnFallback : undefined,
                      }
                    : undefined
                }
                recoveryTargets={props.recoveryTargets}
                rotationPending={manual ? undefined : props.rotationPending}
                rotationBusy={props.rotationBusy}
                onRetryRotation={manual ? undefined : props.onRetryRotation}
                onRotateDispatcher={manual ? undefined : props.onRotateDispatcher}
                onUseManualThread={props.onUseManualThread ? openManualPicker : undefined}
                onChangeModel={openModelPicker}
                onChangeDispatcher={chooseThread}
                onOpenDispatcher={openDispatcher}
                retryDispatcher={() => {
                  if (waitReason || !target || !selection) return null;
                  const ref = { environmentId: target.environmentId, threadId: target.id };
                  const current = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
                  if (
                    !current ||
                    !readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)
                  )
                    return null;
                  const modelSelection = options.modelSelection ?? current.modelSelection;
                  if (
                    dispatcherBlockReason(current, modelSelection, config) ||
                    isModelSelectionUnavailable(config, modelSelection, current.projectId)
                  )
                    return null;
                  return {
                    ...ref,
                    modelSelection,
                    modelSelectionExplicit: options.modelSelection !== undefined,
                    runtimeMode: options.runtimeMode ?? current.runtimeMode,
                    interactionMode: current.interactionMode,
                  };
                }}
              />
              {clarification.pending.map((request) => {
                const noticeKey = JSON.stringify([threadKey, "clarification", request.requestId]);
                if (dismissedNotices.has(noticeKey)) return null;
                const openClarification = () => {
                  dismissKeyboard();
                  clarification.begin(request);
                };
                return (
                  <OrchestratorRecoveryNotice
                    key={noticeKey}
                    title={gt`Needs clarification`}
                    text={request.text}
                    onOpen={openClarification}
                    actions={[
                      {
                        label: gt`View clarification`,
                        onPress: openClarification,
                      },
                    ]}
                    dismissal={{
                      noticeKey,
                      dismissLabel: gt`Dismiss notice`,
                      onDismiss: () => dismissNotice(noticeKey),
                    }}
                  />
                );
              })}
              {clarification.replies
                .filter((reply) => reply.state !== "accepted")
                .map((reply) => (
                  <OrchestratorRecoveryNotice
                    key={clarificationReplyKey(reply)}
                    title={
                      reply.state === "unavailable"
                        ? gt`Clarification unavailable`
                        : reply.state === "issued"
                          ? gt`Clarification delivery unconfirmed`
                          : gt`Clarification reply saved on device`
                    }
                    text={reply.text}
                    detail={
                      reply.state === "unavailable"
                        ? gt`This question is no longer available here. Your reply is still saved.`
                        : reply.state === "issued"
                          ? gt`The original reply is kept for delivery reconciliation.`
                          : reply.state === "queued"
                            ? (blockedReason ?? gt`Waiting for dispatcher state.`)
                            : undefined
                    }
                    actions={[]}
                    dismissal={
                      reply.state === "unavailable"
                        ? {
                            noticeKey: clarificationReplyKey(reply),
                            dismissLabel: gt`Dismiss notice`,
                            onDismiss: () =>
                              void dismissClarificationReply(reply).catch(() =>
                                setFeedback(gt`Could not dismiss this reply.`),
                              ),
                          }
                        : undefined
                    }
                  />
                ))}
              {!continuingUnknown ? (
                <>
                  {orchestratorFailure ? (
                    <OrchestratorRecoveryNotice
                      key={orchestratorFailure.messageId}
                      title={gt`Send failed · Draft recovered`}
                      text={orchestratorFailure.text}
                      copyMessage
                      detail={orchestratorFailure.reason}
                      actions={[
                        {
                          label: gt`Edit recovered draft`,
                          disabled: recoveryBlocked,
                          onPress: () => inputRef.current?.focus(),
                        },
                        {
                          label: gt`Clear message`,
                          disabled: recoveryBlocked,
                          onPress: () => {
                            if (inFlight.current) return;
                            dismissOrchestratorFailure(
                              draftKey,
                              orchestratorFailure.messageId,
                              true,
                            );
                            clearThreadComposerError(draftKey, orchestratorFailure.messageId);
                          },
                        },
                      ]}
                      dismissal={{
                        noticeKey: JSON.stringify([draftKey, orchestratorFailure.messageId]),
                        dismissLabel: gt`Dismiss failed send`,
                        onDismiss: () => {
                          dismissOrchestratorFailure(draftKey, orchestratorFailure.messageId);
                          clearThreadComposerError(draftKey, orchestratorFailure.messageId);
                        },
                      }}
                    />
                  ) : null}
                </>
              ) : null}
              {pending.map((message, index) => {
                const sending = dispatching[message.messageId] === true;
                const unconfirmed = isUnknownOrchestratorDelivery(message);
                const request = readOrchestratorRequest(message.text);
                const status = sending
                  ? gt`Dispatcher · Sending`
                  : unconfirmed
                    ? gt`Delivery unconfirmed`
                    : gt`Saved on device`;
                const identity = request
                  ? requestCardIdentity(
                      { ...message, requestId: request.id },
                      {
                        availability: request.text ? "resolved" : "attachments_only",
                        text: request.text,
                        attachments: message.attachments.map(({ name }) => ({ name })),
                      },
                      messages,
                    )
                  : undefined;
                const reason =
                  index > 0
                    ? gt`Waiting for earlier requests.`
                    : (blockedReason ?? gt`Waiting to send.`);
                return (
                  <OrchestratorRecoveryNotice
                    key={message.messageId}
                    title={status}
                    accentRail={requestAccentRail(identity)}
                    heading={
                      identity ? (
                        <RequestCardHeading identity={identity} status={status} />
                      ) : undefined
                    }
                    text={recoverOrchestratorDraft(message.text)}
                    copyMessage={unconfirmed}
                    detail={
                      unconfirmed
                        ? gt`The original submission is kept for delivery reconciliation.`
                        : sending
                          ? undefined
                          : reason
                    }
                    actions={
                      message.issuance?.state === "unissued"
                        ? [
                            {
                              label: gt`Move to draft`,
                              disabled: sending || recoveryBlocked,
                              onPress: () =>
                                void runComposerAction(
                                  async () => {
                                    await inputRef.current?.flushPendingInput();
                                    const reply = await editSavedOrchestratorRequest(message);
                                    if (reply) props.onOpenReply?.(reply);
                                    else if (answerReply) props.onOpenOrdinaryDraft?.();
                                    else inputRef.current?.focus();
                                  },
                                  gt`Could not move the request. Check the dispatcher draft and queue.`,
                                ),
                            },
                          ]
                        : []
                    }
                  >
                    {message.reroutedFrom ? (
                      <Text className="text-sm text-foreground-muted">
                        {gt`Rerouted from ${{ host: props.dispatcherHostLabel?.(message.reroutedFrom.environmentId) ?? message.reroutedFrom.environmentId }}`}
                      </Text>
                    ) : null}
                    {message.attachments.length ? (
                      <Text className="text-sm text-foreground-muted">
                        {message.attachments.map(({ name }) => name).join(", ")}
                      </Text>
                    ) : null}
                  </OrchestratorRecoveryNotice>
                );
              })}
            </OrchestratorTabSwipeExclusion>
          </OrchestratorStatusScroll>
        ) : null}
        <OrchestratorTabSwipeExclusion className="w-full max-w-[720px] gap-2 self-center px-4 pb-2 pt-2">
          {notice}
          {answerReply ? (
            <View className="flex-row items-center gap-2 rounded-xl bg-grouped-card px-3 py-2">
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="font-t3-medium text-foreground" numberOfLines={1}>
                  {gt`Replying to ${{ title: answerReply.originTitle }}`}
                </Text>
                {answerReply.excerpt ? (
                  <Text className="text-sm text-foreground-muted" numberOfLines={2}>
                    {answerReply.excerpt}
                  </Text>
                ) : null}
              </View>
              <Button
                label={gt`Remove reply`}
                size="compact"
                tone="text"
                disabled={recoveryBlocked}
                onPress={() => afterEditorFlush(() => props.onRemoveReply?.())}
              />
            </View>
          ) : null}
          {continuingUnknown ? (
            <View className="flex-row items-center justify-between gap-2">
              <Text className="flex-1 text-sm text-foreground-muted">
                {legacyUnconfirmedDraft
                  ? gt`This earlier copy is saved. Check the original submission in the dispatcher.`
                  : gt`Editing an unconfirmed message`}
              </Text>
              <Button
                label={gt`Discard this draft`}
                tone="text"
                size="compact"
                disabled={recoveryBlocked}
                onPress={() =>
                  void runComposerAction(
                    async () => {
                      clearComposerDraft(recoveryDraftKey);
                    },
                    gt`Could not close this draft.`,
                  )
                }
              />
            </View>
          ) : null}
          {/* The composer grows upward from the keyboard; the surface's top-anchored height
              animation would swing it the wrong way. */}
          <ComposerSurface
            animateLayout={false}
            style={{ borderRadius: 24, borderCurve: "continuous", padding: 12 }}
          >
            {stripAttachments.length > 0 || pendingImageCount > 0 ? (
              <View className="gap-1.5 pb-2">
                <ComposerAttachmentStrip
                  environmentId={environmentId ?? undefined}
                  attachments={stripAttachments}
                  pendingImageCount={pendingImageCount}
                  onRemove={
                    attachmentsLocked
                      ? () => undefined
                      : (id) => removeComposerDraftAttachment(draftKey, id)
                  }
                  onPressPreview={
                    attachmentsLocked
                      ? undefined
                      : (source) =>
                          setPreviewFile(
                            (current) =>
                              current ?? {
                                ...source,
                                gallery: filePreviewGallery(
                                  source,
                                  composerImageGallery(attachments),
                                ),
                              },
                          )
                  }
                />
                <Text className="text-xs text-foreground-muted">
                  {gt`The dispatcher can give the destination a reference to these attachments.`}
                </Text>
              </View>
            ) : null}
            <Animated.View style={editorStyle}>
              <ComposerEditor
                key={draftKey}
                ref={inputRef}
                multiline
                value={text}
                onChangeText={(value) => setComposerDraftText(draftKey, value)}
                onFocus={() => setFocusedDraftKey(draftKey)}
                onBlur={() =>
                  setFocusedDraftKey((current) => (current === draftKey ? null : current))
                }
                onSelectionChange={rememberSelection}
                onPasteContext={(paste) => {
                  if (inFlight.current) return;
                  insertComposerDraftText(draftKey, paste.text, {
                    text: paste.value,
                    ...paste.selection,
                  });
                  inputRef.current?.setSelection({
                    start: paste.selection.start + paste.text.length,
                    end: paste.selection.start + paste.text.length,
                  });
                }}
                onPasteImages={(uris) => {
                  if (inFlight.current || draftBlocked) return;
                  setPendingImageCount((count) => count + uris.length);
                  void nativeImageSubmit
                    .pasteImages(uris)
                    .finally(() => setPendingImageCount((count) => count - uris.length));
                }}
                onPasteImagesPending={(delta) => setPendingImageCount((count) => count + delta)}
                readResetGeneration={readResetGeneration}
                readOnly={saving || draftBlocked || voice.freezesEditor}
                placeholder={gt`What should I route?`}
                enterBehavior="newline"
                contentInsetVertical={8}
                onContentSizeChange={({ height }) => setMeasurement({ draftKey, height })}
                onSubmit={() => void send()}
                style={{ flex: 1 }}
              />
            </Animated.View>
            <ComposerDictationError
              error={voice.state.phase === "error" ? voice.state.error : null}
              onDismiss={voice.cancel}
            />
            {showsDictationLevel ? (
              <ComposerDictationLevelPill audioLevels={voice.audioLevels} />
            ) : null}
            <OrchestratorDock onDismissKeyboard={showHideKeyboard ? dismissKeyboard : undefined}>
              {/* One fixed-height row: a long model name truncates instead of wrapping the controls. */}
              <View className="h-11 flex-row items-center">
                <View className="min-w-0 flex-1 items-start">
                  {target ? (
                    <ComposerInlineControl
                      label={modelLabel}
                      accessibilityLabel={gt`Choose dispatcher model`}
                      maxWidth="100%"
                      onPress={() => openModelPicker(props.savedTarget)}
                    />
                  ) : null}
                </View>
                {quickOptions.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Model options`}
                    accessibilityState={{ expanded: optionsOpen }}
                    className="min-h-11 min-w-11 items-center justify-center active:opacity-70"
                    onPress={() => {
                      if (!optionsOpen) dismissKeyboard();
                      setOptionsOpen(!optionsOpen);
                    }}
                  >
                    <SymbolView
                      name="slider.horizontal.3"
                      size={19}
                      tintColorClassName={optionsOpen ? "accent-primary-text" : "accent-icon-muted"}
                    />
                  </Pressable>
                ) : null}
                {hideKeyboardButton}
                <ComposerDictationButton
                  state={voice.state}
                  statusLabel={dictation.statusLabel}
                  isAvailable={voice.isAvailable}
                  disabled={saving}
                  onStart={voice.start}
                  onStop={voice.stop}
                  onCancel={voice.cancel}
                />
                <ComposerActionButton
                  accessibilityLabel={gt`Send`}
                  icon="arrow.up"
                  variant="primary"
                  disabled={sendDisabled || saving}
                  onPress={() => void send()}
                />
              </View>
            </OrchestratorDock>
          </ComposerSurface>
        </OrchestratorTabSwipeExclusion>
        {lastSubmitted ? (
          <DispatcherSentToast
            key={lastSubmitted.messageId}
            submitted={lastSubmitted}
            hidden={props.hidden}
          />
        ) : null}
      </Animated.View>
      <View onLayout={(event) => setOptionsHeight(event.nativeEvent.layout.height)}>
        {optionsOpen && selection && optionsKey && quickOptions.length > 0 ? (
          <View className="w-full max-w-[720px] self-center px-4 pt-1">
            <OrchestratorTabSwipeExclusion className="rounded-2xl bg-grouped-card">
              {quickOptions.map((descriptor) => (
                <QuickModelOption
                  key={descriptor.id}
                  descriptor={descriptor}
                  selection={selection}
                  onMore={() => openModelPicker(props.savedTarget)}
                  onChange={(value) => {
                    if (inFlight.current || draftBlocked) return;
                    const change =
                      descriptor.type === "select" && typeof value === "string"
                        ? getTraitSelectChange(
                            { ...promptTraits, descriptors },
                            descriptor,
                            text,
                            value,
                          )
                        : null;
                    if (descriptor.type === "select" && change === null) return;
                    const selections = change
                      ? (change.modelOptions ?? [])
                      : applyProviderOptionSelection(
                          descriptors,
                          { id: descriptor.id, value },
                          selection.options,
                        );
                    if (selections === null) return;
                    if (change && change.prompt !== text) {
                      setComposerDraftText(draftKey, change.prompt);
                    }
                    const modelSelection: ModelSelection = { ...selection, options: selections };
                    updateComposerDraftSettings(optionsKey, { modelSelection });
                  }}
                />
              ))}
            </OrchestratorTabSwipeExclusion>
          </View>
        ) : null}
      </View>
      <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
      {clarification.active && clarification.draftKey ? (
        <OrchestratorClarificationSheet
          key={clarification.draftKey}
          request={clarification.active}
          visible={!props.hidden}
          draftKey={clarification.draftKey}
          draftsLoaded={draftsLoaded}
          waitReason={
            offline
              ? gt`Waiting for connection.`
              : !canOperate
                ? gt`Waiting for permission to send replies.`
                : !config
                  ? gt`Waiting for dispatcher configuration.`
                  : null
          }
          status={clarification.status}
          structuredWaitReason={
            offline
              ? gt`Waiting for connection.`
              : !canOperate
                ? gt`This connection cannot submit answers.`
                : null
          }
          structuredSubmitting={clarification.structuredSubmitting}
          structuredError={clarification.structuredError}
          structuredRetry={clarification.structuredRetry}
          onSubmitStructured={clarification.submitStructured}
          onSend={clarification.submit}
          onClose={clarification.close}
          onOpenDispatcher={() => {
            if (!openDirectThread) clarification.close();
            openDispatcher(dispatcherRef);
          }}
        />
      ) : null}
    </View>
  );
}

function DispatcherSentToast({
  submitted,
  hidden,
}: {
  readonly submitted: ScopedThreadRef & { readonly messageId: MessageId };
  readonly hidden: boolean;
}) {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  // Only this session's submission can trigger a toast. Removing a queued draft isn't delivery.
  const accepted = AsyncResult.isSuccess(preferences)
    ? preferences.value.mobileDispatcherRecoveries?.findLast((record) => {
        const origin = record.reroutedFrom ?? record;
        return (
          record.messageId === submitted.messageId &&
          origin.environmentId === submitted.environmentId &&
          origin.threadId === submitted.threadId
        );
      })
    : undefined;
  const [until, setUntil] = useState<number | null>(null);
  const expired = useDeadlinePassed(until);
  if (accepted && until === null) setUntil(() => deadlineAfter(2_000));
  if (
    hidden ||
    !accepted ||
    accepted.failure ||
    accepted.attention ||
    (accepted.terminalStatus && accepted.terminalStatus !== "completed") ||
    accepted.dismissed ||
    expired
  )
    return null;
  return (
    <View pointerEvents="none" className="absolute inset-x-4 top-2 z-[100]">
      <Toast message={gt`Sent to Dispatcher`} tone="success" singleLine />
    </View>
  );
}

function OrchestratorDock({
  children,
  onDismissKeyboard,
}: {
  readonly children: ReactNode;
  readonly onDismissKeyboard: (() => void) | undefined;
}) {
  const swipe = useMemo(
    () =>
      // oxlint-disable-next-line react/capitalized-calls -- Gesture.Pan is a gesture factory.
      Gesture.Pan()
        .enabled(onDismissKeyboard !== undefined)
        .runOnJS(true)
        .activeOffsetY(20)
        .failOffsetX([-16, 16])
        .maxPointers(1)
        .onEnd(({ translationX, translationY }, success) => {
          if (success && translationY >= 28 && translationY > Math.abs(translationX)) {
            onDismissKeyboard?.();
          }
        }),
    [onDismissKeyboard],
  );
  return (
    <GestureDetector gesture={swipe}>
      <View collapsable={false}>{children}</View>
    </GestureDetector>
  );
}

function OrchestratorStatusScroll({
  children,
  onDismissKeyboard,
  openThread,
  afterEditorFlush,
}: {
  readonly children: ReactNode;
  readonly onDismissKeyboard: (() => void) | undefined;
  readonly openThread: ((params: OrchestratorDirectThreadParams) => void) | null;
  readonly afterEditorFlush: (action: () => void) => void;
}) {
  const { swipeEnabled, scrollGateHandlers } = useSwipeableScrollGate({
    onScrollBeginDrag: onDismissKeyboard,
  });
  return (
    <ScreenScrollView
      className="flex-1 bg-screen"
      contentInsetAdjustmentBehavior="automatic"
      alwaysBounceVertical
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="always"
      contentContainerStyle={{ flexGrow: 1 }}
      scrollEventThrottle={16}
      {...scrollGateHandlers}
    >
      <Pressable accessible={false} style={{ flexGrow: 1 }} onPress={onDismissKeyboard}>
        <OrchestratorThreadLinkContext value={openThread}>
          <OrchestratorDraftSwitchContext value={afterEditorFlush}>
            <SwipeableScrollGateProvider enabled={swipeEnabled}>
              {children}
            </SwipeableScrollGateProvider>
          </OrchestratorDraftSwitchContext>
        </OrchestratorThreadLinkContext>
      </Pressable>
    </ScreenScrollView>
  );
}
