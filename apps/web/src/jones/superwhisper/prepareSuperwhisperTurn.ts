import { scopeProjectRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { threadSupportsProviderHandoff } from "@t3tools/client-runtime/state/thread-workflows";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  missingWorkspacePath,
  WORKSPACE_MISSING_ERROR_CODE,
} from "@t3tools/contracts/orchestrationV2";
import { threadContextsOutsideEnvironment } from "@t3tools/shared/composerContextReferences";
import { createModelSelection } from "@t3tools/shared/model";
import { resolveProjectSettings, resolveSendEnvMode } from "@t3tools/shared/projectSettings";
import { msg } from "gt-react";
import {
  composerTargetKey,
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  type DraftSessionState,
} from "../../composerDraftStore";
import {
  boundAttachmentIds,
  deriveComposerSendState,
  deriveComposerSendTitle,
  deriveLockedProvider,
  formatOutgoingPrompt,
  getAntigravitySendBlockReason,
  planComposerTurn,
  snapshotComposerSend,
} from "../../components/ChatView.logic";
import { draftSendState, prepareTurnAttachments } from "../../components/chat/chatViewSend";
import {
  environmentFileUploadLimit,
  fileAttachmentCapabilityBlockReason,
} from "../../components/chat/composerAttachmentFiles";
import { getComposerPromptInjectionState } from "../../components/chat/composerProviderState";
import { pendingDraftWork } from "../../components/chat/pendingDraftWork";
import { countPreparingComposerImages } from "../../components/chat/preparingComposerImages";
import { resolveComposerProviderModel } from "../../components/chat/useComposerProviderModel";
import { threadHandoffSendBlockReason } from "../../components/chat/ThreadHandoffBanner";
import { getClientSettings, mergeEnvironmentSettings } from "../../hooks/useSettings";
import { m } from "../i18n/messages";
import { startAttachmentUpload } from "../../lib/attachmentUploadQueue";
import { threadHasStarted } from "../../lib/chatThreadActions";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { buildMessageContext, responseContextReference } from "../../lib/composerContextRecords";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { derivePhase } from "../../session-logic";
import { readProject, readThreadShell } from "../../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../../state/environments";
import { offersLinkedEnvironmentsAtom, peerLinkEnvironment } from "../../state/peerLinks";
import { environmentPresentations } from "../../state/presentation";
import { ensureEnvironmentScope, readPreparedConnection } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { vcsEnvironment } from "../../state/vcs";
import { waitForAtomValue } from "../../state/waitForAtomValue";
import { ensureWorktreeLayoutApproved } from "../../worktreeLayoutApproval";
import { readWorktreeBaseBranch } from "../../worktreeRepositoryChoiceStore";
import {
  resolveFirstSendWorktreePreparation,
  usesVerifiedDefault,
} from "../composer/firstSendWorktree";
import { withMessageContext } from "../composer/messageContext";
import { pendingSends } from "../pendingSends/store";
import {
  composerSelectionForDispatch,
  requiredComposerProvider,
} from "../threadConfiguration/composerSelection";
import { canRouteAccountForSelection } from "../accountRouting/composerAccountRouting";
import * as AsyncResult from "effect/reactivity/AsyncResult";

async function prepareWorkspace(
  session: DraftSessionState,
  project: EnvironmentProject,
  config: EnvironmentServerConfig,
  text: string,
  modelSelection: NonNullable<StartThreadTurnInput["modelSelection"]>,
  runtimeMode: StartThreadTurnInput["runtimeMode"],
  interactionMode: StartThreadTurnInput["interactionMode"],
  title: string,
): Promise<NonNullable<StartThreadTurnInput["bootstrap"]>> {
  const scratch = isScratchProject(project, config.scratchWorkspaceRoot);
  const trackedFolders = project.trackedFolders?.length ?? 0;
  const tracksGitRepositories = trackedFolders > 0;
  const status =
    session.envMode !== "local" && session.worktreePath === null && !scratch
      ? await runAtomCommand(
          appAtomRegistry,
          vcsEnvironment.refreshStatus,
          {
            environmentId: project.environmentId,
            // Only `isRepo` is read. A full refresh fetches the remote, which holds the send for
            // seconds while the transcript already sits in the draft.
            input: { cwd: project.workspaceRoot, localOnly: true },
          },
          { reportFailure: false },
        )
      : null;
  const isGitRepo =
    status?._tag === "Success" && !("omitted" in status.value) ? status.value.isRepo : !scratch;
  // An explicit New worktree choice must reach the server even when status is unavailable.
  const sendEnvMode =
    session.workspaceExplicit || session.worktreePath !== null
      ? session.envMode
      : resolveSendEnvMode({ requestedEnvMode: session.envMode, isGitRepo, tracksGitRepositories });
  const plan = planComposerTurn({
    messageText: text,
    sendQueuesBehindSetup: false,
    isServerThread: false,
    activeMessageCount: 0,
    sendEnvMode,
    worktreePath: session.worktreePath,
    activeThreadBranch: session.branch,
    projectIsGitRepo: isGitRepo,
    plainProjectBaseBranch: readWorktreeBaseBranch(project),
    isScratchProject: scratch,
    resumeCompactionTokens: null,
    keepFullHistory: false,
    phase: "disconnected",
    dispatchMode: "auto",
    freshContext: false,
  });
  if (plan.missingWorktreeBaseBranch && !config.environment.capabilities.worktreeDefaultBase) {
    throw new Error(m(msg("Select a base branch before sending in New worktree mode.")));
  }
  const layout =
    sendEnvMode === "worktree" && session.worktreePath === null
      ? await ensureWorktreeLayoutApproved({
          environmentId: project.environmentId,
          projectId: project.id,
          projectTitle: project.title,
        })
      : { status: "proceed" as const };
  if (layout.status === "blocked") throw new Error(layout.message);
  if (layout.status === "cancelled") throw new Error(m(msg("Worktree setup was cancelled.")));
  const prepareWorktree = resolveFirstSendWorktreePreparation({
    verifiedDefault: usesVerifiedDefault(config, project.id, trackedFolders),
    isFirstMessage: true,
    sendEnvMode,
    worktreePath: session.worktreePath,
    projectCwd: project.workspaceRoot,
    projectIsGitRepo: isGitRepo,
    tracksGitRepositories,
    hasCustomLayout: layout.hasCustomLayout === true,
    repositories: session.worktreeRepositories?.map((path) => ({ path })),
    baseBranch: plan.baseBranchForWorktree,
    startFromOrigin: session.startFromOrigin,
  });
  return {
    createThread: {
      projectId: project.id,
      title,
      modelSelection,
      runtimeMode,
      interactionMode,
      branch: session.branch,
      worktreePath: session.worktreePath,
      createdAt: session.createdAt,
    },
    ...(prepareWorktree ? { prepareWorktree, runSetupScript: true } : {}),
    ...(plan.shouldStartConversation
      ? { conversation: session.branch === null ? {} : { baseRef: session.branch } }
      : {}),
  };
}

function existingThreadIsBusy(thread: EnvironmentThreadShell) {
  const phase = derivePhase(thread.runtime);
  const ref = { environmentId: thread.environmentId, threadId: thread.id };
  return (
    phase === "running" ||
    phase === "connecting" ||
    thread.runtime?.activeRunId != null ||
    (thread.latestRun !== null &&
      ["preparing", "queued", "starting", "running", "waiting"].includes(
        thread.latestRun.status,
      )) ||
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    draftSendState(scopedThreadKey(ref)).sendInFlight.current ||
    pendingSends
      .getSnapshot()
      .some(
        (entry) =>
          entry.environmentId === thread.environmentId &&
          entry.threadId === thread.id &&
          entry.working,
      )
  );
}

export async function persistSuperwhisperThreadModes(
  ref: ScopedThreadRef,
  runtimeMode: StartThreadTurnInput["runtimeMode"],
  interactionMode: StartThreadTurnInput["interactionMode"],
  createdAt: string,
) {
  const thread = readThreadShell(ref);
  if (!thread) throw new Error(m(msg("The destination thread is unavailable.")));
  const { environmentId, threadId } = ref;
  if (thread.runtimeMode !== runtimeMode) {
    const runtime = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.setRuntimeMode,
      {
        environmentId,
        input: { threadId, runtimeMode, createdAt },
      },
      { reportFailure: false },
    );
    if (runtime._tag === "Failure") throw squashAtomCommandFailure(runtime);
  }
  if (thread.interactionMode !== interactionMode) {
    const interaction = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.setInteractionMode,
      {
        environmentId,
        input: { threadId, interactionMode, createdAt },
      },
      { reportFailure: false },
    );
    if (interaction._tag === "Failure") throw squashAtomCommandFailure(interaction);
  }
}

export async function prepareSuperwhisperTurn(args: {
  ref: ScopedThreadRef;
  target: ComposerThreadTarget;
  session: DraftSessionState | null;
  draft: ComposerThreadDraftState;
}) {
  const { ref, target, session, draft } = args;
  const { environmentId, threadId } = ref;
  let environment = readEnvironment(environmentId);
  // Native replay can arrive during renderer bootstrap, before this route has a server config.
  if (
    environment === null ||
    environment.connection.phase === "connecting" ||
    (environment.connection.phase === "available" && !environment.serverConfig) ||
    (environment.connection.phase === "connected" && !environment.serverConfig)
  ) {
    await waitForAtomValue({
      registry: appAtomRegistry,
      atom: environmentPresentations.presentationsAtom,
      predicate: (presentations) => {
        const entry = presentations.get(environmentId);
        if (
          !entry ||
          entry.connection.phase === "connecting" ||
          (entry.connection.phase === "available" && !entry.serverConfig)
        )
          return false;
        return entry.connection.phase !== "connected" || entry.serverConfig !== null;
      },
      timeoutMs: 5_000,
    });
    environment = readEnvironment(environmentId);
  }
  const config = environment?.serverConfig ?? null;
  if (environment?.connection.phase !== "connected" || config === null) {
    throw new Error(m(msg("The destination environment is disconnected.")));
  }
  if (
    (await ensureEnvironmentScope(environmentId, AuthOrchestrationOperateScope)).status !==
    "granted"
  ) {
    throw new Error(m(msg("This connection cannot send messages.")));
  }
  const readDestinationProject = (thread: EnvironmentThreadShell | null) => {
    const id = session?.projectId ?? thread?.projectId;
    return id === undefined ? null : readProject(scopeProjectRef(environmentId, id));
  };
  let thread = session === null ? readThreadShell(ref) : null;
  let project = readDestinationProject(thread);
  if (project === null) {
    await waitForAtomValue({
      registry: appAtomRegistry,
      atom: environmentShell.statusAtom(environmentId),
      predicate: (status) => status === "live",
      timeoutMs: 5_000,
    });
    thread = session === null ? readThreadShell(ref) : null;
    project = readDestinationProject(thread);
  }
  if (session === null && !thread)
    throw new Error(m(msg("The destination thread is unavailable.")));
  const handoffBlock = threadHandoffSendBlockReason(thread);
  if (handoffBlock) throw new Error(handoffBlock);
  if (session && draftSendState(scopedThreadKey(ref)).sendInFlight.current) {
    throw new Error(m(msg("The draft is already being sent.")));
  }
  if (!project) throw new Error(m(msg("The destination project is unavailable.")));
  if (session === null && thread !== null) {
    const workspacePath = thread.worktreePath ?? project.workspaceRoot;
    const lastError = thread.runtime?.lastError ?? thread.source?.lastError ?? null;
    const lastErrorCode = thread.runtime?.lastErrorCode ?? thread.source?.lastErrorCode ?? null;
    const missingPath = missingWorkspacePath(lastError);
    const hasCheckoutRecoveryRequest =
      thread.source?.pendingRuntimeRequest?.id.startsWith("checkout-recovery:") === true;
    const hasCheckoutRecoveryError =
      lastErrorCode === "checkout_recovery_needed" || lastErrorCode === "checkout_recovery_failed";
    const workspaceMissing =
      hasCheckoutRecoveryRequest ||
      hasCheckoutRecoveryError ||
      (lastErrorCode === WORKSPACE_MISSING_ERROR_CODE
        ? missingPath === undefined || missingPath === workspacePath
        : missingPath !== undefined && missingPath === workspacePath);
    if (workspaceMissing) {
      throw new Error(m(msg("The workspace folder could not be accessed.")));
    }
  }
  const draftKey = composerTargetKey(target);
  if (pendingDraftWork.has(draftKey) || countPreparingComposerImages(draftKey) > 0) {
    throw new Error(m(msg("Attachments are still preparing. Review the draft and send again.")));
  }

  const reply = draft.replyTo;
  const prompt =
    reply && !collectInlineContextIds(draft.prompt).includes(reply.contextId)
      ? `${formatInlineContextReference(responseContextReference(reply))} ${draft.prompt}`
      : draft.prompt;
  if (draft.threadContexts.some((record) => record.environmentId !== environmentId)) {
    const links = appAtomRegistry.get(offersLinkedEnvironmentsAtom(environmentId))
      ? (AsyncResult.getOrElse(
          appAtomRegistry.get(peerLinkEnvironment.names({ environmentId, input: {} })),
          () => null,
        )?.links ?? [])
      : [];
    const linkedEnvironments = new Map(links.map((link) => [link.environmentId, link.label]));
    if (
      threadContextsOutsideEnvironment({
        text: prompt,
        records: draft.threadContexts,
        environmentId,
        linkedEnvironments,
      }).length > 0
    )
      throw new Error(m(msg("An attached thread is unavailable on the destination environment.")));
  }
  let rawProviders = readEnvironmentProviders(environmentId);
  if (rawProviders === undefined) {
    await waitForAtomValue({
      registry: appAtomRegistry,
      atom: environmentPresentations.providersByEnvironmentAtom,
      predicate: (providersByEnv) => providersByEnv.has(environmentId),
      timeoutMs: 5_000,
    });
    rawProviders = readEnvironmentProviders(environmentId);
  }
  const providers = resolveProvidersForCwd(
    rawProviders ?? [],
    thread?.worktreePath ?? project.workspaceRoot,
  );
  const settings = mergeEnvironmentSettings(config.settings, getClientSettings());
  const projectSettings = resolveProjectSettings(settings, project.id, project).settings;
  const projectModelSelection = projectSettings.defaultModelSelection;
  const threadModelSelection = thread?.modelSelection;
  const threadProjection =
    thread === null
      ? null
      : (appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref))?.projection ?? null);
  const supportsProviderSwitchingViaHandoff =
    threadProjection !== null
      ? threadSupportsProviderHandoff(threadProjection)
      : thread !== null &&
        thread.runtime?.activeRunId == null &&
        (thread.activeProviderThreadId !== null ||
          thread.source?.historyOrigin === "v1_import" ||
          !threadHasStarted(thread));
  const derivedLockedProvider = deriveLockedProvider({
    thread,
    selectedProvider: draft.activeProvider,
    threadProvider: threadModelSelection?.instanceId ?? projectModelSelection?.instanceId ?? null,
    providers,
  });
  const provider = resolveComposerProviderModel(
    {
      providerStatuses: providers,
      settings,
      activeProjectId: project.id,
      threadModelSelection,
      projectModelSelection,
      promptInjectionState: getComposerPromptInjectionState(prompt),
      threadStarted: threadHasStarted(thread),
      requiredInstanceId:
        (draft.modelSelectionExplicit ? draft.activeProvider : null) ??
        requiredComposerProvider(draft, threadModelSelection, session !== null),
      candidateInstanceIds: [
        thread?.runtime?.providerInstanceId,
        threadModelSelection?.instanceId,
        projectModelSelection?.instanceId,
      ],
      lockedProvider: supportsProviderSwitchingViaHandoff ? null : derivedLockedProvider,
      lockedInstanceId: thread?.runtime?.providerInstanceId ?? threadModelSelection?.instanceId,
    },
    draft,
  );
  const selected = provider.selectedProviderEntry;
  if (!selected) {
    throw new Error(m(msg("The selected provider is unavailable on the destination environment.")));
  }
  const providerBlock = getAntigravitySendBlockReason(selected.snapshot, provider.selectedModel);
  if (providerBlock) throw new Error(providerBlock);
  const modelSelection = createModelSelection(
    provider.selectedInstanceId,
    provider.selectedModel,
    provider.composerProviderState.modelOptionsForDispatch,
  );
  const runtimeMode =
    draft.runtimeMode ??
    session?.runtimeMode ??
    thread?.runtimeMode ??
    projectSettings.defaultRuntimeMode;
  const interactionMode =
    draft.interactionMode ?? session?.interactionMode ?? thread?.interactionMode ?? "default";
  const { sendableTerminalContexts } = deriveComposerSendState({
    prompt,
    imageCount: draft.images.length + draft.files.length,
    terminalContexts: draft.terminalContexts,
  });
  const snapshot = snapshotComposerSend({ ...draft, prompt, sendableTerminalContexts });
  const title = deriveComposerSendTitle(snapshot);
  const bootstrap =
    session === null
      ? undefined
      : await prepareWorkspace(
          session,
          project,
          config,
          snapshot.messageText,
          modelSelection,
          runtimeMode,
          interactionMode,
          title,
        );
  const accountRouting = draft.accountRouting;
  if (
    accountRouting &&
    (bootstrap === undefined ||
      bootstrap.prepareWorktree ||
      bootstrap.conversation ||
      config.environment.capabilities.accountAutoRouting !== true ||
      !canRouteAccountForSelection(provider.providerInstanceEntries, modelSelection.instanceId))
  )
    throw new Error(m(msg("Automatic account selection is unavailable for this workspace.")));

  const fileBlock = fileAttachmentCapabilityBlockReason({
    files: snapshot.files,
    environmentId,
    attachmentUploadsCapabilityKnown: true,
    supportsAttachmentUploads: true,
    ...environmentFileUploadLimit(config, readPreparedConnection(environmentId)),
  });
  if (fileBlock) throw new Error(fileBlock);
  for (const image of snapshot.attachments)
    startAttachmentUpload({ environmentId, image, draftTarget: target });
  const attachments = await prepareTurnAttachments({
    environmentId,
    attachments: snapshot.attachments,
    usesAttachmentUploads: true,
    draftTarget: target,
  });
  const ids = boundAttachmentIds(attachments, snapshot.attachments);
  const context = buildMessageContext({
    ...snapshot,
    attachments: snapshot.attachments.map((attachment, index) => ({
      attachment,
      attachmentId: ids[index] ?? attachment.id,
    })),
  });
  const text = formatOutgoingPrompt({
    provider: provider.selectedProvider,
    model: provider.selectedModel,
    models: provider.selectedProviderModels,
    effort: provider.composerProviderState.promptEffort,
    text: snapshot.messageText,
  });
  const latestThread = thread === null ? null : readThreadShell(ref);
  if (thread !== null && latestThread === null) {
    throw new Error(m(msg("The destination thread is unavailable.")));
  }
  // An immediate dispatch can still queue if the run starts after this live read.
  // Unlike automatic follow-up delivery, it cannot steer that new run.
  const dispatchMode = latestThread && existingThreadIsBusy(latestThread) ? "queue" : "start";
  return {
    input: {
      threadId,
      ...composerSelectionForDispatch(modelSelection, draft),
      ...(accountRouting ? { accountRouting, serverSupportsAccountAutoRouting: true } : {}),
      runtimeMode,
      interactionMode,
      dispatchMode,
      allowQueuedToolBoundaryDelivery: false,
      ...(bootstrap ? { bootstrap, titleSeed: title } : {}),
      serverResolvesWorktreeBase: config.environment.capabilities.worktreeDefaultBase === true,
      message: {
        role: "user",
        attachments,
        ...withMessageContext({
          text,
          context,
          supportsInlineMessageContext:
            config.environment.capabilities.inlineMessageContext === true,
        }),
      },
    } satisfies Omit<StartThreadTurnInput, "message"> & {
      message: Omit<StartThreadTurnInput["message"], "messageId">;
    },
    snapshot,
  };
}
