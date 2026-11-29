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
import { useRef, useState } from "react";
import { Keyboard, View } from "react-native";

import { ComposerSurface } from "../../components/ComposerSurface";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { useRetryEnvironment } from "../../features/connection/useRetryEnvironment";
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
import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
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
import { environmentThreadShells } from "../../state/threads";
import {
  composerDraftsLoadedAtom,
  getComposerDraftSnapshot,
  insertComposerDraftText,
  rememberComposerDraftSelection,
  setComposerDraftText,
  updateComposerDraftSettings,
  useComposerDraft,
  useComposerDraftResetGeneration,
  useComposerDraftSelection,
  useComposerDraftSettings,
} from "../../state/use-composer-drafts";
import { useRemoteEnvironmentRuntime } from "../../state/use-remote-environment-registry";
import { useThreadOutboxMessages } from "../../state/use-thread-outbox";
import { isQuickModelOption, QuickModelOption } from "../modelOptions/QuickModelOptions";
import { DispatcherReceipt } from "./DispatcherReceipt";
import { dispatcherBlockReason } from "./dispatcherAvailability";
import {
  orchestratorDraftKey,
  orchestratorOptionsKey,
  orchestratorRequest,
  UNASSIGNED_ORCHESTRATOR_DRAFT,
} from "./draft";
import { storeOrchestratorRequest } from "./draftSubmission";
import { orchestratorThreadRef } from "./queues";

export function OrchestratorComposer(props: {
  readonly thread: EnvironmentThreadShell | undefined;
  readonly savedTarget: ScopedThreadRef | null;
  readonly onChooseThread: () => void;
  readonly environmentLabel: string | undefined;
  readonly setupMessage: string | null;
  readonly onCreateChat: (() => void) | undefined;
  readonly onAddEnvironment: (() => void) | undefined;
  readonly hidden: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const target = props.thread;
  const environmentId = target?.environmentId ?? null;
  const draftKey = props.savedTarget
    ? orchestratorDraftKey(props.savedTarget)
    : UNASSIGNED_ORCHESTRATOR_DRAFT;
  const { text, orchestratorSubmission } = useComposerDraft(draftKey);
  const draftsLoaded = useAtomValue(composerDraftsLoadedAtom);
  const draftBlocked = !draftsLoaded || orchestratorSubmission !== undefined;
  const inputRef = useRef<ComposerEditorHandle>(null);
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
  const submittedText = useRef<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [lastSubmitted, setLastSubmitted] = useState<MessageId | null>(null);
  const threadKey = props.savedTarget
    ? scopedThreadKey(props.savedTarget.environmentId, props.savedTarget.threadId)
    : null;
  const outbox = useThreadOutboxMessages();
  const pending = threadKey ? outbox[threadKey]?.filter((message) => message.fromOrchestrator) : [];
  const deliveryError = useAtomValue(threadComposerErrorsAtom, (errors) => errors[draftKey]);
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
  const limitedRouting = target && config && !config.environment.capabilities?.workstreamsPersonal;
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
  const openModelPicker = () => {
    if (!target || !optionsKey) return;
    Keyboard.dismiss();
    navigation.dispatch(
      StackActions.push("ThreadSettingsSheet", {
        environmentId: target.environmentId,
        threadId: target.id,
        draftKey: optionsKey,
        orchestrator: true,
      } satisfies ExistingThreadSettingsRouteParams),
    );
  };
  const chooseThread = () => {
    Keyboard.dismiss();
    setFeedback(null);
    setLastSubmitted(null);
    props.onChooseThread();
  };

  const send = async () => {
    if (inFlight.current || draftBlocked || voice.blocksSubmission || !canQueue || !target) return;
    inFlight.current = true;
    setSaving(true);
    setFeedback(null);
    const saveMessage = async () => {
      await inputRef.current?.flushPendingInput();
      const draft = getComposerDraftSnapshot(draftKey).text;
      if (!draft.trim()) return;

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
      const request = orchestratorRequest(draft.trim(), metadata.commandId);
      if (request.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
        setFeedback(gt("This request is too long to send. Shorten it and try again."));
        return;
      }
      const messageId = MessageId.make(metadata.messageId);
      submittedText.current = draft;
      clearThreadComposerError(draftKey);
      await storeOrchestratorRequest(draftKey, draft, {
        environmentId: target.environmentId,
        threadId: target.id,
        messageId,
        commandId: CommandId.make(metadata.commandId),
        text: request,
        attachments: [],
        fromOrchestrator: true,
        ...(options.modelSelection ? { modelSelection: options.modelSelection } : {}),
        modelSelectionExplicit: options.modelSelection !== undefined,
        ...(options.runtimeMode ? { runtimeMode: options.runtimeMode } : {}),
        dispatchMode: "queue",
        createdAt: metadata.createdAt,
      });
      setLastSubmitted(messageId);
    };
    await saveMessage()
      .catch(() => {
        setFeedback(gt("Could not save the message. Your draft is still here."));
      })
      .finally(() => {
        inFlight.current = false;
        submittedText.current = null;
        setSaving(false);
      });
  };

  return (
    <View className="gap-3">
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
            onPress={() =>
              navigation.dispatch(
                StackActions.push("ThreadInspectorFullscreen", orchestratorThreadRef(target)),
              )
            }
          />
        ) : null}
      </View>
      {target ? (
        <Text className="text-sm text-foreground-muted">
          {[props.environmentLabel, project?.title].filter(Boolean).join(" · ")}
        </Text>
      ) : null}
      {limitedRouting && !blockedReason ? (
        <Text className="text-sm text-foreground-muted">
          {gt(
            "This environment does not advertise Jones Code Workstreams. Thread routing depends on the dispatcher’s tools.",
          )}
        </Text>
      ) : null}
      {props.setupMessage || blockedReason ? (
        <Text className="text-sm text-foreground-muted">{props.setupMessage ?? blockedReason}</Text>
      ) : null}
      {props.onAddEnvironment ? (
        <Button label={gt("Add environment")} size="compact" onPress={props.onAddEnvironment} />
      ) : null}
      {props.onCreateChat ? (
        <Button label={gt("Create a chat")} size="compact" onPress={props.onCreateChat} />
      ) : null}
      {offline && environmentId && runtime?.connectionState !== "connecting" && !canQueue ? (
        <Button
          label={gt("Reconnect")}
          size="compact"
          onPress={() => void retryEnvironment(environmentId)}
        />
      ) : null}
      <ComposerSurface style={{ borderRadius: 24, borderCurve: "continuous", padding: 12 }}>
        <ComposerEditor
          ref={inputRef}
          multiline
          value={text}
          onChangeText={(value) => {
            const submitted = submittedText.current;
            if (submitted === null) {
              setComposerDraftText(draftKey, value);
            } else if (value.startsWith(submitted) && value.length > submitted.length) {
              // A native event already in flight can still carry text typed after the saved prefix.
              setComposerDraftText(draftKey, value.slice(submitted.length));
            }
          }}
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
          readResetGeneration={readResetGeneration}
          readOnly={saving || draftBlocked || voice.freezesEditor}
          placeholder={gt("What should I route?")}
          enterBehavior="newline"
          contentInsetVertical={8}
          style={{ minHeight: 160 }}
        />
        <ComposerDictationError
          error={voice.state.phase === "error" ? voice.state.error : null}
          onDismiss={voice.cancel}
        />
        {showsDictation ? (
          <ComposerDictationToolbar showsDictation>
            <View className="h-11 flex-row items-center">
              <ComposerDictationCancelAction presentation={dictation} onCancel={voice.cancel} />
              <ComposerDictationStatus
                audioLevels={voice.audioLevels}
                elapsedSeconds={voice.elapsedSeconds}
                phase={voice.state.phase}
                presentation={dictation}
              />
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
          <View className="flex-row flex-wrap items-center justify-between gap-2">
            {target ? (
              <Button
                label={modelLabel}
                accessibilityLabel={gt("Choose dispatcher model")}
                tone="text"
                size="compact"
                onPress={openModelPicker}
              />
            ) : null}
            <View className="ml-auto flex-row items-center gap-2">
              <ComposerDictationStartAction
                state={voice.state}
                isAvailable={voice.isAvailable}
                disabled={saving}
                onStart={voice.start}
                onCancel={voice.cancel}
              />
              <Button
                label={gt("Send")}
                icon="arrow.up"
                tone="primary"
                loading={saving}
                disabled={draftBlocked || !canQueue || voice.blocksSubmission || text.trim() === ""}
                onPress={() => void send()}
              />
            </View>
          </View>
        )}
      </ComposerSurface>
      {selection && optionsKey ? (
        <View className="rounded-2xl bg-grouped-card">
          {descriptors.filter(isQuickModelOption).map((descriptor) => (
            <QuickModelOption
              key={descriptor.id}
              descriptor={descriptor}
              selection={selection}
              onMore={openModelPicker}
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
                if (change && change.prompt !== text) setComposerDraftText(draftKey, change.prompt);
                const modelSelection: ModelSelection = { ...selection, options: selections };
                updateComposerDraftSettings(optionsKey, { modelSelection });
              }}
            />
          ))}
        </View>
      ) : null}
      {feedback ? (
        <Notice message={feedback} tone="danger" />
      ) : deliveryError ? (
        <Notice
          message={deliveryError.message}
          tone="danger"
          onDismiss={() => clearThreadComposerError(draftKey)}
        />
      ) : orchestratorSubmission ? (
        <Notice message={gt("Recovering the saved request…")} />
      ) : (pending?.length ?? 0) > 0 ? (
        <Notice message={gt("Waiting to reach the dispatcher.")} />
      ) : null}
      {target && !props.hidden ? (
        <DispatcherReceipt thread={target} latestSubmitted={lastSubmitted} />
      ) : null}
    </View>
  );
}
