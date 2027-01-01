import { useMessages, msg, plural, part } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import {
  resolveFirstSendWorktreePreparation,
  usesVerifiedDefault,
} from "../../jones/composer/firstSendWorktree";
import { withMessageContext } from "../../jones/composer/messageContext";
import { environmentServerConfigsAtom } from "../../state/server";
import { pendingNewThread } from "../../jones/pendingSends/newThread";
import { pendingSends } from "../../jones/pendingSends/store";
import { usePendingTurn } from "../../jones/pendingSends/usePendingTurn";
import { clearSubmittedComposer } from "./composerSendRecovery";
import type { ComposerThreadDraftState } from "../../composerDraftStore";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentThreadShell,
  EnvironmentProject,
} from "@t3tools/client-runtime/state/shell";
import { useNavigate } from "@tanstack/react-router";
import { newMessageId, newThreadId } from "~/lib/utils";
import { collapseExpandedComposerCursor } from "../../composer-logic";
import {
  type ComposerThreadTarget,
  composerDraftHasUserContent,
  type DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { releaseDraftAttachments } from "../../lib/attachmentUploadQueue";
import type { buildMessageContext } from "../../lib/composerContextRecords";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { draftSendGroup } from "../../lib/draftThreadGroup";
import { buildThreadRouteParams } from "../../threadRoutes";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  boundAttachmentIds,
  optimisticMessageAttachments,
  type ComposerSendSnapshot,
  deriveComposerSendTitle,
  type makeThreadErrorSetter,
} from "../ChatView.logic";
import {
  draftFanoutSelectionsAtom,
  draftSendState,
  type MultipleModelTarget,
  type prepareTurnAttachments,
  restoreComposerDraft,
  startFanoutThread,
} from "./chatViewSend";
import type { useLocalDispatchState } from "./useLocalDispatchState";

interface MultipleModelSendInput {
  readonly environmentId: EnvironmentId;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly draftId: DraftId | null;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly composerRef: ComposerHandleRef;
  readonly promptRef: { current: string };
  readonly runtimeMode: RuntimeMode;
  readonly projectIsGitRepo: boolean;
  readonly tracksGitRepositories: boolean;
  readonly startFromOrigin: boolean;
  readonly worktreeRepositories: ReadonlyArray<{ readonly path: string }> | undefined;
  readonly resetLocalDispatch: ReturnType<typeof useLocalDispatchState>["resetLocalDispatch"];
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
}

/**
 * Starts one background thread per selected model, each in its own worktree. Failed models
 * stay selected and the prompt comes back, either straight into this composer or, when the
 * user has moved on, through a "Restore prompt" toast.
 */
export function useMultipleModelSend(input: MultipleModelSendInput) {
  const m = useMessages();
  const {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    composerDraftTarget,
    composerRef,
    promptRef,
    runtimeMode,
    projectIsGitRepo,
    tracksGitRepositories,
    startFromOrigin,
    worktreeRepositories,
    resetLocalDispatch,
    setThreadError,
  } = input;
  const navigate = useNavigate();
  const startThreadTurn = usePendingTurn();
  const fanoutSelectionsAtom = draftFanoutSelectionsAtom(routeThreadKey);
  const { sendInFlight: sendInFlightRef, uncertainSubmissions: uncertainSubmissionsRef } =
    draftSendState(routeThreadKey);

  return async ({
    threadId,
    project,
    branch,
    hasCustomLayout,
    selections,
    targets,
    sendSnapshot,
    createdAt,
    attachmentsPromise,
    usesAttachmentUploads,
    readFileBlockReason,
    buildOutgoingMessageContext,
    isCurrentSend,
    draftChangedDuringPreparation,
    submittedComposerDraft,
    onNewThreadAccepted,
  }: {
    readonly threadId: ThreadId;
    readonly project: EnvironmentProject;
    readonly branch: string | null;
    readonly hasCustomLayout: boolean;
    readonly submittedComposerDraft: ComposerThreadDraftState | null;
    readonly selections: ReadonlyArray<ModelSelection>;
    readonly targets: ReadonlyArray<MultipleModelTarget>;
    readonly sendSnapshot: ComposerSendSnapshot;
    readonly createdAt: string;
    readonly attachmentsPromise: ReturnType<typeof prepareTurnAttachments>;
    readonly usesAttachmentUploads: boolean;
    readonly readFileBlockReason: () => string | null;
    readonly buildOutgoingMessageContext: (
      attachmentIds: ReadonlyArray<string>,
    ) => ReturnType<typeof buildMessageContext>;
    /** False once a newer send from this composer started. */
    readonly isCurrentSend: () => boolean;
    readonly draftChangedDuringPreparation: () => boolean;
    readonly onNewThreadAccepted?: ((thread: ScopedThreadRef) => void) | undefined;
  }) => {
    const { attachments: attachmentsSnapshot } = sendSnapshot;
    const planned = targets.map((target) => {
      const retryKey = JSON.stringify([
        routeThreadKey,
        target.selection.instanceId,
        target.selection.model,
      ]);
      const uncertainThreadId = uncertainSubmissionsRef.current.get(retryKey);
      const targetThreadId = uncertainThreadId ?? newThreadId();
      const messageId = newMessageId();
      if (!uncertainThreadId) {
        pendingSends.admit(environmentId, targetThreadId, {
          id: messageId,
          role: "user",
          text: target.text,
          runId: null,
          createdAt,
          updatedAt: createdAt,
          streaming: false,
          attachments: optimisticMessageAttachments(attachmentsSnapshot),
        });
        if (input.activeThread)
          pendingSends.attachThread(
            environmentId,
            targetThreadId,
            pendingNewThread(
              input.activeThread,
              targetThreadId,
              target.text.slice(0, 80),
              target.selection,
              createdAt,
            ),
          );
      }
      return { target, retryKey, targetThreadId, messageId };
    });
    const failedSelections: ModelSelection[] = [];
    let clearedDraft = false;
    let releasedComposer = false;
    let canRestoreDraft = () => false;
    let startedCount = 0;
    // Anything thrown here (an attachment the server can no longer take)
    // fails every selection; the draft restore below still runs.
    const sendResult = await settlePromise(async () => {
      const attachments = await attachmentsPromise;
      if (draftChangedDuringPreparation())
        throw new Error(
          m(msg("Draft changed while preparing this message. Review it and send again.")),
        );
      const fileBlockReason = readFileBlockReason();
      if (fileBlockReason !== null) throw new Error(fileBlockReason);
      const context = buildOutgoingMessageContext(
        boundAttachmentIds(attachments, attachmentsSnapshot),
      );
      const title = deriveComposerSendTitle(sendSnapshot, m);
      clearedDraft =
        clearSubmittedComposer({
          routeThreadKey,
          currentRouteThreadKeyRef,
          composerDraftTarget,
          promptRef,
          expectedDraft: submittedComposerDraft,
          isCurrentSend,
          resetCursor: () => composerRef.current?.resetCursorState(),
        }) !== null;
      const clearedDraftSnapshot = useComposerDraftStore
        .getState()
        .getComposerDraft(composerDraftTarget);
      const submittedSelections = appAtomRegistry.get(fanoutSelectionsAtom);
      canRestoreDraft = () =>
        clearedDraft &&
        currentRouteThreadKeyRef.current === routeThreadKey &&
        isCurrentSend() &&
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget) ===
          clearedDraftSnapshot &&
        appAtomRegistry.get(fanoutSelectionsAtom) === submittedSelections;
      setThreadError(threadId, null);
      // Every thread a group draft starts joins the draft's group.
      const group = draftSendGroup(
        draftId ? useComposerDraftStore.getState().getDraftSession(draftId)?.group : undefined,
        environmentId,
      );
      const starts = Promise.all(
        planned.map(async ({ target, retryKey, targetThreadId, messageId }) => {
          const started = await startFanoutThread({
            retryKey,
            targetThreadId,
            whenAccepted: (callback) =>
              pendingSends.whenAccepted(environmentId, targetThreadId, messageId, () => {
                callback();
                onNewThreadAccepted?.(scopeThreadRef(environmentId, targetThreadId));
              }),
            failureKnownUnsent: () =>
              pendingSends.get(environmentId, targetThreadId, messageId)?.delivery === "failed",
            model: target.selection.model,
            uncertainSubmissions: uncertainSubmissionsRef.current,
            start: (targetThreadId) => {
              return startThreadTurn({
                environmentId,
                input: {
                  threadId: targetThreadId,
                  serverResolvesWorktreeBase:
                    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)
                      ?.environment.capabilities.worktreeDefaultBase === true,
                  message: {
                    messageId,
                    role: "user",
                    attachments,
                    ...withMessageContext({
                      text: target.text,
                      context,
                      supportsInlineMessageContext:
                        appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)
                          ?.environment.capabilities.inlineMessageContext === true,
                    }),
                  },
                  modelSelection: target.selection,
                  titleSeed: title,
                  runtimeMode,
                  interactionMode: DEFAULT_INTERACTION_MODE,
                  bootstrap: {
                    createThread: {
                      projectId: project.id,
                      title,
                      modelSelection: target.selection,
                      runtimeMode,
                      interactionMode: DEFAULT_INTERACTION_MODE,
                      branch,
                      worktreePath: null,
                      createdAt: createdAt,
                      ...(group ? { group } : {}),
                    },
                    prepareWorktree: {
                      projectCwd: project.workspaceRoot,
                      ...resolveFirstSendWorktreePreparation({
                        isFirstMessage: true,
                        sendEnvMode: "worktree",
                        worktreePath: null,
                        projectCwd: project.workspaceRoot,
                        projectIsGitRepo,
                        tracksGitRepositories,
                        hasCustomLayout,
                        repositories: worktreeRepositories,
                        baseBranch: branch,
                        startFromOrigin,
                        verifiedDefault: usesVerifiedDefault(
                          appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId),
                          project.id,
                        ),
                      }),
                      requireWorktree: true,
                    },
                    runSetupScript: true,
                  },
                  createdAt: createdAt,
                },
              });
            },
            openThread: (threadId) =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
              }),
          });
          if (started) startedCount += 1;
          else failedSelections.push(target.selection);
        }),
      );
      sendInFlightRef.current = false;
      resetLocalDispatch();
      releasedComposer = true;
      await starts;
      if (startedCount > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: m(
              msg`${plural(
                { count: startedCount },
                {
                  one: part`Started ${{ count: startedCount }} thread in background`,
                  other: part`Started ${{ count: startedCount }} threads in background`,
                },
              )}`,
            ),
          }),
        );
      }
      if (failedSelections.length === 0 && usesAttachmentUploads) {
        releaseDraftAttachments(attachmentsSnapshot);
      }
    });
    if (sendResult._tag === "Failure") {
      const error = squashAtomCommandFailure(sendResult);
      for (const plannedTarget of planned)
        pendingSends.failBeforeDispatch(
          environmentId,
          plannedTarget.targetThreadId,
          plannedTarget.messageId,
        );
      failedSelections.push(...selections);
      setThreadError(threadId, thrownErrorMessage(error, m) ?? m(msg("Failed to send messages.")));
    }
    const restoreFailedDraft = () => {
      for (const { targetThreadId, messageId } of planned) {
        const entry = pendingSends.get(environmentId, targetThreadId, messageId);
        if (entry?.delivery === "failed") pendingSends.forgetSaved(entry.key);
      }
      appAtomRegistry.set(fanoutSelectionsAtom, failedSelections);
      if (clearedDraft) {
        restoreComposerDraft(composerDraftTarget, sendSnapshot);
        if (composerRef.current && currentRouteThreadKeyRef.current === routeThreadKey) {
          promptRef.current = sendSnapshot.draftText;
          composerRef.current.resetCursorState({
            cursor: collapseExpandedComposerCursor(
              sendSnapshot.draftText,
              sendSnapshot.draftText.length,
            ),
            prompt: sendSnapshot.draftText,
            detectTrigger: true,
          });
        }
      }
    };
    if (failedSelections.length > 0) {
      if (canRestoreDraft() && composerRef.current) {
        restoreFailedDraft();
      } else if (clearedDraft) {
        const recoveryToastId = toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("A background prompt could not be sent")),
            description: m(
              msg(
                "Your newer draft is unchanged. Restore the failed prompt when this composer is empty.",
              ),
            ),
            timeout: 0,
            actionProps: {
              children: m(msg("Restore prompt")),
              onClick: () => {
                if (
                  !draftId ||
                  !useComposerDraftStore.getState().getDraftSession(draftId) ||
                  sendInFlightRef.current ||
                  composerDraftHasUserContent(
                    useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
                  )
                ) {
                  toastManager.update(recoveryToastId, {
                    description: m(
                      msg(
                        "Return to the original draft and send or clear its current prompt before restoring.",
                      ),
                    ),
                  });
                  return;
                }
                restoreFailedDraft();
                void navigate({ to: "/draft/$draftId", params: { draftId } });
                toastManager.close(recoveryToastId);
              },
            },
          }),
        );
      }
    }
    if (!releasedComposer) {
      sendInFlightRef.current = false;
      resetLocalDispatch();
    }
  };
}
