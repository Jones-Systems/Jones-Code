import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ModelSelection,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  getPromptControlledTraits,
  getTraitSelectChange,
} from "@t3tools/client-runtime/model-traits";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT, useMessages } from "gt-react-native";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Keyboard, Platform, Pressable, useWindowDimensions, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle } from "react-native-reanimated";

import { ComposerAttachmentStrip } from "../../components/ComposerAttachmentStrip";
import { ComposerSurface } from "../../components/ComposerSurface";
import {
  ComposerActionButton,
  ComposerInlineControl,
  ComposerToolbarButton,
} from "../../components/ComposerToolbar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useRetryEnvironment } from "../../features/connection/useRetryEnvironment";
import { useSoftKeyboardShowing } from "../../features/keyboard/useSoftKeyboardShowing";
import {
  ComposerDictationCancelAction,
  ComposerDictationError,
  ComposerDictationPrimaryAction,
  ComposerDictationStartAction,
  ComposerDictationStatus,
  ComposerDictationToolbar,
} from "../../features/voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../../features/voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../../features/voice-input/voiceInputPresentation";
import type { ExistingThreadSettingsRouteParams } from "../../features/threads/ThreadSettingsSheet";
import { useSubmitAfterNativeImages } from "../../features/threads/useSubmitAfterNativeImages";
import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import {
  composerAttachmentUploadBlockReason,
  composerAttachmentUploadKey,
} from "../../lib/composerAttachmentUploadQueue";
import { composerImageGallery } from "../../lib/composerImageGallery";
import { composerStripAttachments } from "../../lib/composerImages";
import { filePreviewGallery } from "../../lib/filePreviewGallery";
import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  describeUnavailableModelSelection,
  isModelSelectionUnavailable,
  serverConfigForCwd,
} from "../../lib/modelOptions";
import {
  applyProviderOptionSelection,
  resolveProviderOptionDescriptors,
} from "../../lib/providerOptions";
import { ComposerEditor } from "../../native/T3ComposerEditor";
import type { ComposerEditorHandle } from "../../native/T3ComposerEditor.types";
import { appAtomRegistry } from "../../state/atom-registry";
import { composerAttachmentUploadsAtom } from "../../state/composer-attachment-uploads";
import { useProject } from "../../state/entities";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/session";
import {
  clearThreadComposerError,
  threadComposerErrorsAtom,
} from "../../state/thread-composer-error";
import { threadOutboxRevision, type QueuedThreadMessage } from "../../state/thread-outbox";
import { environmentThreadShells } from "../../state/threads";
import {
  clearComposerDraft,
  composerDraftsLoadedAtom,
  dismissOrchestratorFailure,
  flushComposerDrafts,
  getComposerDraftSnapshot,
  insertComposerDraftText,
  rememberComposerDraftSelection,
  recoverOrchestratorSubmission,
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
import {
  composerKeyboardLift,
  openOrchestratorAttachments,
  orchestratorEditorHeight,
} from "./composeLayout";
import { DispatcherFailureRecovery } from "./DispatcherFailureRecovery";
import { DispatcherReceipt } from "./DispatcherReceipt";
import {
  ORCHESTRATOR_DIRECT_THREAD_ROUTE,
  OrchestratorThreadLinkContext,
  type OrchestratorDirectThreadParams,
} from "./directThreadNavigation";
import { dispatcherBlockReason } from "./dispatcherAvailability";
import {
  orchestratorDraftKey,
  orchestratorOptionsKey,
  orchestratorRecoveryDraftKey,
  orchestratorRequest,
  readOrchestratorRequest,
  recoverOrchestratorDraft,
  UNASSIGNED_ORCHESTRATOR_DRAFT,
} from "./draft";
import {
  isCurrentUnknownOrchestratorMessage,
  removeUnknownOrchestratorMessage,
  storeOrchestratorRequest,
} from "./draftSubmission";
import { OrchestratorRecoveryNotice } from "./OrchestratorRecoveryNotice";
import { attachOrchestratorPastedImages } from "./pastedImages";
import { orchestratorThreadRef } from "./queues";
import { isUnknownOrchestratorDelivery, uncertainDispatcherResend } from "./requestRecovery";
import { useDispatcherClarification } from "./useDispatcherClarification";

function dismissComposerKeyboard(editor: ComposerEditorHandle | null) {
  // The native editor is a UITextView, outside React Native's TextInput focus tracking.
  editor?.blur();
  Keyboard.dismiss();
}

export function OrchestratorComposer(props: {
  readonly thread: EnvironmentThreadShell | undefined;
  readonly savedTarget: ScopedThreadRef | null;
  readonly onChooseThread: () => void;
  readonly environmentLabel: string | undefined;
  readonly setupMessage: string | null;
  readonly onCreateChat: (() => void) | undefined;
  readonly onAddEnvironment: (() => void) | undefined;
  readonly hidden: boolean;
  /** Keep the scroll and open notice state while a direct thread covers the composer. */
  readonly keepStatusMounted: boolean;
  /** Height of the screen's rows under this layout; the keyboard covers them with the options. */
  readonly coveredHeight: number;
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
  const environmentId = target?.environmentId ?? null;
  const dispatcherDraftKey = props.savedTarget
    ? orchestratorDraftKey(props.savedTarget)
    : UNASSIGNED_ORCHESTRATOR_DRAFT;
  const recoveryDraftKey = target
    ? orchestratorRecoveryDraftKey(orchestratorThreadRef(target))
    : null;
  const recoveryDraft = useComposerDraft(recoveryDraftKey);
  const continuingUnknown =
    recoveryDraftKey !== null &&
    (recoveryDraft.text !== "" ||
      recoveryDraft.attachments.length > 0 ||
      recoveryDraft.orchestratorSubmission !== undefined);
  const clarification = useDispatcherClarification(
    target ? { environmentId: target.environmentId, threadId: target.id } : null,
    !props.hidden,
  );
  const draftKey =
    clarification.draftKey ?? (continuingUnknown ? recoveryDraftKey : dispatcherDraftKey);
  const { orchestratorFailure } = useComposerDraft(dispatcherDraftKey);
  const {
    text,
    attachments: draftAttachments,
    orchestratorSubmission,
  } = useComposerDraft(draftKey);
  const draftsLoaded = useAtomValue(composerDraftsLoadedAtom);
  const draftBlocked = !draftsLoaded || orchestratorSubmission !== undefined;
  const attachments = openOrchestratorAttachments(
    draftAttachments,
    orchestratorSubmission?.attachmentIds,
  );
  const [pendingImageCount, setPendingImageCount] = useState(0);
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const [optionsHeight, setOptionsHeight] = useState(0);
  const editorHeight = orchestratorEditorHeight(
    useWindowDimensions().height,
    attachments.length > 0 || pendingImageCount > 0,
  );
  const { height: keyboardTranslation } = useReanimatedKeyboardAnimation();
  const coveredHeight = optionsHeight + props.coveredHeight;
  // Layout, not a transform: the status rows above give up the room the composer takes.
  const keyboardLift = useAnimatedStyle(() => ({
    paddingBottom: composerKeyboardLift(-keyboardTranslation.value, coveredHeight),
  }));
  const inputRef = useRef<ComposerEditorHandle>(null);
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
  const readResetGeneration = useComposerDraftResetGeneration(draftKey);
  const optionsKey = target ? orchestratorOptionsKey(orchestratorThreadRef(target)) : null;
  const options = useComposerDraftSettings(optionsKey);
  const runtime = useRemoteEnvironmentRuntime(environmentId);
  const project = useProject(
    target ? { environmentId: target.environmentId, projectId: target.projectId } : null,
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const operateDenied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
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
  const modelName = model?.name ?? selection?.model ?? gt("Model");
  const modelLabel = provider?.displayName ? `${provider.displayName} · ${modelName}` : modelName;
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: model?.capabilities,
    selections: selection?.options,
  });
  const promptTraits = getPromptControlledTraits(descriptors, text);
  const inFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [lastSubmitted, setLastSubmitted] = useState<MessageId | null>(null);
  const [dismissedNotices, setDismissedNotices] = useState<ReadonlySet<string>>(() => new Set());
  const threadKey = props.savedTarget
    ? scopedThreadKey(props.savedTarget.environmentId, props.savedTarget.threadId)
    : null;
  const outbox = useThreadOutboxMessages();
  const pending =
    (threadKey ? outbox[threadKey] : undefined)?.filter((message) => message.fromOrchestrator) ??
    [];
  const unknown = pending.filter(isUnknownOrchestratorDelivery);
  const dispatching = useAtomValue(dispatchingQueuedMessageIdsAtom);
  const deliveryError = useAtomValue(
    threadComposerErrorsAtom,
    (errors) => errors[dispatcherDraftKey],
  );
  const editorSelection = useComposerDraftSelection(draftKey, text);
  const rememberSelection = (selection: { start: number; end: number }) =>
    rememberComposerDraftSelection(draftKey, getComposerDraftSnapshot(draftKey).text, selection);
  const voice = useVoiceInputController({
    ownerKey: draftKey,
    label: gt("Orchestrator"),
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
  const dictation = resolveVoiceComposerPresentation(voice.state, voice.elapsedSeconds, messages);
  const showsDictation = dictation.statusKind === "active";
  const offline = target !== undefined && runtime?.connectionState !== "connected";
  const modelUnavailable =
    target !== undefined &&
    selection !== null &&
    isModelSelectionUnavailable(config, selection, target.projectId);
  const admissionBlock =
    target && selection ? dispatcherBlockReason(target, selection, config) : null;
  const canQueue =
    target !== undefined && canOperate && config != null && !admissionBlock && !modelUnavailable;
  const canSubmit = clarification.active ? canOperate && !offline : canQueue;
  const limitedRouting = target && config && !config.environment.capabilities?.workstreamsPersonal;
  const uploadStates = useAtomValue(composerAttachmentUploadsAtom);
  const stripAttachments = composerStripAttachments(attachments, (attachment) =>
    environmentId
      ? uploadStates[composerAttachmentUploadKey(environmentId, attachment.id)]
      : undefined,
  );
  const attachmentBlockReason = environmentId
    ? composerAttachmentUploadBlockReason(
        {
          environmentId,
          attachments,
          connected: runtime?.connectionState === "connected",
          serverConfig: config ?? null,
          states: uploadStates,
        },
        messages,
      )
    : null;
  // An image still being prepared is not content yet; Send enables once it joins the draft.
  const hasContent = clarification.active
    ? text.trim() !== "" && text.trim() !== clarification.active.text.trim()
    : text.trim() !== "" || attachments.length > 0;
  const sendDisabled =
    draftBlocked ||
    !canSubmit ||
    voice.blocksSubmission ||
    !hasContent ||
    attachmentBlockReason !== null;
  const blockedReason = admissionBlock
    ? messages(admissionBlock)
    : operateDenied
      ? gt("This pairing does not have permission to send messages.")
      : modelUnavailable && target && selection
        ? describeUnavailableModelSelection(config, selection, target.projectId).detail
        : offline
          ? canQueue
            ? gt("Requests will wait on this device until the dispatcher reconnects.")
            : gt("Reconnect to the dispatcher to check its models and permissions.")
          : target && !canQueue
            ? gt("Checking dispatcher permissions and models…")
            : null;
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
  const chooseThread = () => {
    dismissKeyboard();
    setFeedback(null);
    setLastSubmitted(null);
    props.onChooseThread();
  };

  const runComposerAction = async (action: () => Promise<void>, error: string) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setFeedback(null);
    try {
      await action();
    } catch {
      setFeedback(error);
    }
    inFlight.current = false;
    setSaving(false);
  };

  const queueMessage = async (
    key: string,
    original?: { readonly message: QueuedThreadMessage; readonly revision: number },
  ) => {
    if (!target) return;
    const snapshot = getComposerDraftSnapshot(key);
    const draft = snapshot.text;
    if (!draft.trim() && snapshot.attachments.length === 0) return;

    const current = appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({
        environmentId: target.environmentId,
        threadId: target.id,
      }),
    );
    if (!current || !readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)) {
      setFeedback(gt("The routing thread is unavailable. Your draft is still here."));
      return;
    }

    const currentSelection = options.modelSelection ?? current.modelSelection;
    const currentBlock = dispatcherBlockReason(current, currentSelection, config);
    if (currentBlock) {
      setFeedback(messages(currentBlock));
      return;
    }
    if (isModelSelectionUnavailable(config, currentSelection, current.projectId)) {
      setFeedback(
        describeUnavailableModelSelection(config, currentSelection, current.projectId).detail,
      );
      return;
    }

    const metadata = makeQueuedMessageMetadata();
    const request = orchestratorRequest(draft, metadata.commandId);
    if (request.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
      setFeedback(gt("This request is too long to send. Shorten it and try again."));
      return;
    }
    if (original) {
      // Keep the replacement draft durable before giving up the original row or its files.
      await flushComposerDrafts();
      if (!(await removeUnknownOrchestratorMessage(original.message, original.revision))) {
        setFeedback(
          gt("Delivery changed while this message was open. Review your draft before sending."),
        );
        return;
      }
      clearThreadComposerError(dispatcherDraftKey, original.message.messageId);
    }
    const messageId = MessageId.make(metadata.messageId);
    await storeOrchestratorRequest(key, draft, {
      environmentId: target.environmentId,
      threadId: target.id,
      messageId,
      commandId: CommandId.make(metadata.commandId),
      text: request,
      attachments: snapshot.attachments,
      fromOrchestrator: true,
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
    setLastSubmitted(messageId);
  };
  const send = async () => {
    if (inFlight.current || draftBlocked || voice.blocksSubmission || !canSubmit || !target) return;
    if (attachmentBlockReason !== null || nativeImageSubmit.deferSend()) return;
    await runComposerAction(async () => {
      await inputRef.current?.flushPendingInput();
      if (clarification.active) {
        const result = await clarification.submit(getComposerDraftSnapshot(draftKey).text);
        if (result === "unavailable") {
          setFeedback(
            gt("This question is no longer available here. Open the dispatcher to check it."),
          );
        } else if (result === "failed") {
          setFeedback(gt("Could not submit the clarification. Your reply is still here."));
        } else if (result === "too-long") {
          setFeedback(gt("This reply is too long. Shorten it and try again."));
        }
        return;
      }
      const original = continuingUnknown
        ? unknown.find((message) => message.messageId === recoveryDraft.lastOrchestratorRecoveryId)
        : undefined;
      await queueMessage(
        draftKey,
        original && {
          message: original,
          revision: threadOutboxRevision(original.messageId),
        },
      );
    }, gt("Could not save the message. Your draft is still here."));
  };
  const recoverUnknown = (
    message: QueuedThreadMessage,
    revision: number,
    action: "resend" | "add" | "clear",
  ) => {
    if (!recoveryDraftKey || !isCurrentUnknownOrchestratorMessage(message, revision)) return;
    void runComposerAction(async () => {
      if (action === "clear") {
        if (await removeUnknownOrchestratorMessage(message, revision)) {
          clearThreadComposerError(dispatcherDraftKey, message.messageId);
        } else {
          setFeedback(gt("Delivery changed before this message could be cleared."));
        }
        return;
      }
      await inputRef.current?.flushPendingInput();
      if (!isCurrentUnknownOrchestratorMessage(message, revision)) {
        setFeedback(gt("Delivery changed before this message could be recovered."));
        return;
      }
      const original = readOrchestratorRequest(message.text);
      const replacement = uncertainDispatcherResend(
        original?.id ?? message.commandId,
        original?.text ?? message.text,
      );
      const text = action === "add" ? replacement + "\n\n" : replacement;
      recoverOrchestratorSubmission(recoveryDraftKey, message.messageId, text, message.attachments);
      rememberComposerDraftSelection(recoveryDraftKey, text, {
        start: text.length,
        end: text.length,
      });
      await flushComposerDrafts();
      if (action === "resend") await queueMessage(recoveryDraftKey, { message, revision });
    }, gt("Could not recover this message. Check the draft and try again."));
  };
  const nativeImageSubmit = useSubmitAfterNativeImages({
    draftKey,
    readResetGeneration,
    blocked: saving || draftBlocked || attachmentBlockReason !== null,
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
      onDismiss={() => clearThreadComposerError(dispatcherDraftKey)}
    />
  ) : orchestratorSubmission ? (
    <Notice message={gt("Recovering the saved request…")} />
  ) : pending.length > unknown.length ? (
    <Notice message={gt("Waiting to reach the dispatcher.")} />
  ) : null;
  const quickOptions =
    selection && optionsKey && !clarification.active ? descriptors.filter(isQuickModelOption) : [];
  const recoveryBlocked = saving || draftBlocked || voice.blocksSubmission || pendingImageCount > 0;
  const dismissNotice = (key: string) =>
    setDismissedNotices((current) => new Set([...current, key]));
  const hideKeyboardButton = showHideKeyboard ? (
    <ComposerToolbarButton
      accessibilityLabel={gt("Hide keyboard")}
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
            onDismissKeyboard={showHideKeyboard ? dismissKeyboard : undefined}
          >
            <View className="w-full max-w-[720px] gap-3 self-center px-4 py-3">
              {props.leading}
              <View className="flex-row items-center gap-2">
                <View className="min-w-0 flex-1 gap-2">
                  <View className="flex-row flex-wrap items-center gap-2">
                    <Button
                      label={target ? target.title : gt("Choose dispatcher")}
                      accessibilityLabel={
                        target
                          ? gt("Change dispatcher, currently {thread}", { thread: target.title })
                          : undefined
                      }
                      icon="point.3.connected.trianglepath.dotted"
                      size="compact"
                      onPress={chooseThread}
                      disabled={saving}
                    />
                    {target ? (
                      <Button
                        label={gt("Open dispatcher")}
                        tone="text"
                        size="compact"
                        onPress={() => openDispatcher(props.savedTarget)}
                      />
                    ) : null}
                  </View>
                  {target ? (
                    <Text className="text-sm text-foreground-muted">
                      {[props.environmentLabel, project?.title].filter(Boolean).join(" · ")}
                    </Text>
                  ) : null}
                </View>
                {/* Stays in place while dictating, so the row never reflows under the thumb. */}
                <View className="w-32 shrink-0">
                  <Button
                    label={gt("Send")}
                    icon="arrow.up"
                    tone="primary"
                    fullWidth
                    loading={saving}
                    disabled={sendDisabled}
                    accessibilityHint={
                      voice.blocksSubmission
                        ? gt("Finish dictation to send.")
                        : (attachmentBlockReason ?? undefined)
                    }
                    onPress={() => void send()}
                  />
                </View>
              </View>
              {limitedRouting && !blockedReason ? (
                <Text className="text-sm text-foreground-muted">
                  {gt(
                    "This environment does not advertise Jones Code Workstreams. Thread routing depends on the dispatcher’s tools.",
                  )}
                </Text>
              ) : null}
              {props.setupMessage || blockedReason ? (
                <Text className="text-sm text-foreground-muted">
                  {props.setupMessage ?? blockedReason}
                </Text>
              ) : null}
              {props.onAddEnvironment ? (
                <Button
                  label={gt("Add environment")}
                  size="compact"
                  onPress={props.onAddEnvironment}
                />
              ) : null}
              {props.onCreateChat ? (
                <Button label={gt("Create a chat")} size="compact" onPress={props.onCreateChat} />
              ) : null}
              {offline &&
              environmentId &&
              runtime?.connectionState !== "connecting" &&
              !canQueue ? (
                <Button
                  label={gt("Reconnect")}
                  size="compact"
                  onPress={() => void retryEnvironment(environmentId)}
                />
              ) : null}
              {props.children}
              <DispatcherFailureRecovery
                onChangeModel={openModelPicker}
                onChangeDispatcher={chooseThread}
                onOpenDispatcher={openDispatcher}
                retryDispatcher={() => {
                  if (!canQueue || !target || !selection || offline) return null;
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
              {!clarification.active && !continuingUnknown ? (
                <>
                  {clarification.pending.map((request) => {
                    const noticeKey = JSON.stringify([
                      threadKey,
                      "clarification",
                      request.requestId,
                    ]);
                    if (dismissedNotices.has(noticeKey)) return null;
                    return (
                      <OrchestratorRecoveryNotice
                        key={noticeKey}
                        title={gt("Delivered · Needs clarification")}
                        text={request.text}
                        detail={request.question}
                        actions={[
                          {
                            label: gt("Add to message"),
                            disabled: recoveryBlocked || !request.questionId,
                            onPress: () =>
                              void runComposerAction(async () => {
                                await inputRef.current?.flushPendingInput();
                                clarification.begin(request);
                              }, gt("Could not open the clarification.")),
                          },
                          {
                            label: gt("Open dispatcher"),
                            onPress: () => openDispatcher(props.savedTarget),
                          },
                        ]}
                        onDismiss={() => dismissNotice(noticeKey)}
                      />
                    );
                  })}
                  {orchestratorFailure ? (
                    <OrchestratorRecoveryNotice
                      key={orchestratorFailure.messageId}
                      title={gt("Send failed · Draft recovered")}
                      text={orchestratorFailure.text}
                      detail={orchestratorFailure.reason}
                      actions={[
                        {
                          label: gt("Edit recovered draft"),
                          disabled: recoveryBlocked,
                          onPress: () => inputRef.current?.focus(),
                        },
                        {
                          label: gt("Clear message"),
                          disabled: recoveryBlocked,
                          onPress: () => {
                            if (inFlight.current) return;
                            dismissOrchestratorFailure(
                              dispatcherDraftKey,
                              orchestratorFailure.messageId,
                              true,
                            );
                            clearThreadComposerError(
                              dispatcherDraftKey,
                              orchestratorFailure.messageId,
                            );
                          },
                        },
                      ]}
                      onDismiss={() => {
                        dismissOrchestratorFailure(
                          dispatcherDraftKey,
                          orchestratorFailure.messageId,
                        );
                        clearThreadComposerError(dispatcherDraftKey, orchestratorFailure.messageId);
                      }}
                    />
                  ) : null}
                  {unknown.map((message) => {
                    const noticeKey = JSON.stringify([threadKey, "delivery", message.messageId]);
                    if (dismissedNotices.has(noticeKey)) return null;
                    const revision = threadOutboxRevision(message.messageId);
                    const disabled = recoveryBlocked || dispatching[message.messageId] === true;
                    return (
                      <OrchestratorRecoveryNotice
                        key={noticeKey}
                        title={gt("Delivery unknown")}
                        text={recoverOrchestratorDraft(message.text)}
                        actions={[
                          {
                            label: gt("Resend"),
                            disabled: disabled || !canQueue,
                            onPress: () => recoverUnknown(message, revision, "resend"),
                          },
                          {
                            label: gt("Add to message"),
                            disabled,
                            onPress: () => recoverUnknown(message, revision, "add"),
                          },
                          {
                            label: gt("Clear message"),
                            disabled,
                            onPress: () => recoverUnknown(message, revision, "clear"),
                          },
                        ]}
                        onDismiss={() => dismissNotice(noticeKey)}
                      />
                    );
                  })}
                </>
              ) : null}
              {target && !clarification.active ? (
                <DispatcherReceipt thread={target} latestSubmitted={lastSubmitted} />
              ) : null}
            </View>
          </OrchestratorStatusScroll>
        ) : null}
        <View className="w-full max-w-[720px] gap-2 self-center px-4 pb-2 pt-2">
          {notice}
          {clarification.active || continuingUnknown ? (
            <View className="flex-row items-center justify-between gap-2">
              <Text className="flex-1 text-sm text-foreground-muted">
                {clarification.active
                  ? gt("Completing your message")
                  : gt("Editing an unconfirmed message")}
              </Text>
              <Button
                label={clarification.active ? gt("Back to composer") : gt("Discard this draft")}
                tone="text"
                size="compact"
                disabled={recoveryBlocked}
                onPress={() =>
                  void runComposerAction(async () => {
                    if (clarification.active) {
                      await inputRef.current?.flushPendingInput();
                      clarification.cancel();
                    } else if (recoveryDraftKey) {
                      clearComposerDraft(recoveryDraftKey);
                    }
                  }, gt("Could not close this draft."))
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
                  {attachmentBlockReason ??
                    gt("The dispatcher can give the destination a reference to these images.")}
                </Text>
              </View>
            ) : null}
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
              onPasteImages={
                clarification.active
                  ? undefined
                  : (uris) => {
                      if (inFlight.current || draftBlocked) return;
                      setPendingImageCount((count) => count + uris.length);
                      void nativeImageSubmit
                        .pasteImages(uris)
                        .finally(() => setPendingImageCount((count) => count - uris.length));
                    }
              }
              onPasteImagesPending={
                clarification.active
                  ? undefined
                  : (delta) => setPendingImageCount((count) => count + delta)
              }
              readResetGeneration={readResetGeneration}
              readOnly={saving || draftBlocked || voice.freezesEditor}
              placeholder={
                clarification.active ? gt("Finish your message") : gt("What should I route?")
              }
              enterBehavior="newline"
              contentInsetVertical={8}
              style={{ height: editorHeight }}
            />
            <ComposerDictationError
              error={voice.state.phase === "error" ? voice.state.error : null}
              onDismiss={voice.cancel}
            />
            <OrchestratorDock onDismissKeyboard={showHideKeyboard ? dismissKeyboard : undefined}>
              {showsDictation ? (
                <ComposerDictationToolbar showsDictation>
                  <View className="h-11 flex-row items-center">
                    <ComposerDictationCancelAction
                      presentation={dictation}
                      onCancel={voice.cancel}
                    />
                    <ComposerDictationStatus
                      audioLevels={voice.audioLevels}
                      elapsedSeconds={voice.elapsedSeconds}
                      phase={voice.state.phase}
                      presentation={dictation}
                    />
                    {hideKeyboardButton}
                    <ComposerDictationPrimaryAction
                      state={voice.state}
                      presentation={dictation}
                      isAvailable={voice.isAvailable}
                      disabled={saving}
                      onStart={voice.start}
                      onConfirm={voice.stop}
                      onCancel={voice.cancel}
                    />
                  </View>
                </ComposerDictationToolbar>
              ) : (
                // One fixed-height row: a long model name truncates instead of wrapping the controls.
                <View className="h-11 flex-row items-center">
                  <View className="min-w-0 flex-1 items-start">
                    {target && !clarification.active ? (
                      <ComposerInlineControl
                        label={modelLabel}
                        accessibilityLabel={gt("Choose dispatcher model")}
                        maxWidth="100%"
                        onPress={() => openModelPicker(props.savedTarget)}
                      />
                    ) : null}
                  </View>
                  {hideKeyboardButton}
                  <ComposerDictationStartAction
                    state={voice.state}
                    isAvailable={voice.isAvailable}
                    disabled={saving}
                    onStart={voice.start}
                    onCancel={voice.cancel}
                  />
                  <ComposerActionButton
                    accessibilityLabel={gt("Send")}
                    icon="arrow.up"
                    variant="primary"
                    disabled={sendDisabled || saving}
                    onPress={() => void send()}
                  />
                </View>
              )}
            </OrchestratorDock>
          </ComposerSurface>
        </View>
      </Animated.View>
      <View onLayout={(event) => setOptionsHeight(event.nativeEvent.layout.height)}>
        {selection && optionsKey && quickOptions.length > 0 ? (
          <View className="w-full max-w-[720px] self-center px-4 pt-1">
            <View className="rounded-2xl bg-grouped-card">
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
            </View>
          </View>
        ) : null}
      </View>
      <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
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
}: {
  readonly children: ReactNode;
  readonly onDismissKeyboard: (() => void) | undefined;
  readonly openThread: ((params: OrchestratorDirectThreadParams) => void) | null;
}) {
  return (
    <ScreenScrollView
      className="flex-1 bg-screen"
      contentInsetAdjustmentBehavior="automatic"
      alwaysBounceVertical
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="always"
      contentContainerStyle={{ flexGrow: 1 }}
      onScrollBeginDrag={onDismissKeyboard}
    >
      <Pressable accessible={false} style={{ flexGrow: 1 }} onPress={onDismissKeyboard}>
        <OrchestratorThreadLinkContext value={openThread}>{children}</OrchestratorThreadLinkContext>
      </Pressable>
    </ScreenScrollView>
  );
}
