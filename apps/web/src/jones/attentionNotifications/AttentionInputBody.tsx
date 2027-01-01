import { clampFileAttachmentUploadBytes } from "@t3tools/client-runtime/state/attachments";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { projectScriptCwd } from "@t3tools/shared/projectScripts";
import { T } from "gt-react";
import { useEffect, useRef, type ReactNode } from "react";

import { ComposerPendingUserInputPanel } from "../../components/chat/ComposerPendingUserInputPanel";
import {
  usePendingThreadRequests,
  usePendingUserInputDraft,
} from "../../components/chat/usePendingThreadRequests";
import { toastManager } from "../../components/ui/toast";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useEnvironment } from "../../state/environments";
import { useProject, useQuietThreadProjection, useThreadShell } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { SuperwhisperEnterShortcut } from "../superwhisper/SuperwhisperEnterShortcut";
import { markAnsweredLocally } from "./attentionStores";
import type { AttentionEntry } from "./attentionStack";
import { AttentionContextBody } from "./AttentionContextDrawer";

type InputEntry = Extract<AttentionEntry, { kind: "input" }>;

/**
 * Answers a thread's pending question from the notification stack. It is the thread's own
 * question panel, driven by the same request hooks as the thread's composer, so options,
 * typed answers, attachments and the submit path behave identically; only the chrome around it
 * differs.
 */
export function AttentionInputBody({
  entry,
  contextOpen,
  shortcutsEnabled,
  headerActions,
}: {
  entry: InputEntry;
  /** Whether the header's `Context` pill is open. */
  contextOpen: boolean;
  shortcutsEnabled: boolean;
  headerActions?: ReactNode;
}) {
  const { environmentId, threadId } = entry;
  const questionRef = useRef<HTMLDivElement>(null);
  const threadRef = scopeThreadRef(environmentId, threadId);
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const shell = useThreadShell(threadRef);
  const projectId = shell?.projectId ?? entry.projectId;
  const project = useProject(projectId === null ? null : scopeProjectRef(environmentId, projectId));
  const serverConfig = useEnvironment(environmentId)?.serverConfig ?? null;
  const canOperateThread = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const cwd = project
    ? projectScriptCwd({
        project: { cwd: project.workspaceRoot },
        worktreePath: shell?.worktreePath ?? null,
      })
    : undefined;
  const advertisedFileBytes =
    serverConfig?.environment.capabilities.fileAttachments?.maxUploadBytes;
  const capabilities = {
    supportsQuestionAttachments: serverConfig !== null,
    attachmentUploadsCapabilityKnown: serverConfig !== null,
    supportsAttachmentUploads: serverConfig !== null,
    maxFileAttachmentBytes:
      advertisedFileBytes === undefined
        ? null
        : clampFileAttachmentUploadBytes(advertisedFileBytes),
  };
  // The inbox can list more than one question for the same thread. The composer edits
  // the first pending request, so scope it to this card before it chooses a draft or sends.
  const pending = projection === null ? null : derivePendingThreadRequests(projection);
  const requests = usePendingThreadRequests({
    environmentId,
    activeThreadId: threadId,
    serverProjection: projection,
    pendingRequests: pending && {
      ...pending,
      userInputs: pending.userInputs.filter((request) => request.requestId === entry.requestId),
    },
    supportsQuestionAttachments: capabilities.supportsQuestionAttachments,
    composerDraftTarget: threadRef,
    setComposerDraftPrompt,
    setThreadError: (_threadId, error) => {
      if (error === null) return;
      toastManager.add({ type: "error", title: error, data: { threadRef } });
    },
  });
  const draft = usePendingUserInputDraft({
    environmentId,
    activeThreadId: threadId,
    activePendingUserInput: requests.activePendingUserInput,
    supportsQuestionAttachments: capabilities.supportsQuestionAttachments,
  });
  const requestId = requests.activePendingUserInput?.requestId ?? null;
  const responding = requestId !== null && requests.respondingRequestIds.includes(requestId);
  // Remember that this window sent the answer, so the request leaving is not read as an answer
  // from elsewhere.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records a local submission in the module registry the stack reads when a request disappears
  useEffect(() => {
    if (responding) markAnsweredLocally(entry.key);
  }, [entry.key, responding]);

  return (
    <div ref={questionRef} data-slot="attention-input-body" className="flex min-w-0 flex-col gap-2">
      {contextOpen ? (
        <AttentionContextBody threadRef={threadRef} requestId={entry.requestId} cwd={cwd} />
      ) : null}
      {requests.pendingUserInputs.length === 0 ? (
        <p data-slot="attention-input-loading" className="px-3 pb-3 text-xs text-muted-foreground">
          <T>Loading the question…</T>
        </p>
      ) : (
        <ComposerPendingUserInputPanel
          pendingUserInputs={requests.pendingUserInputs}
          cwd={cwd}
          threadRef={threadRef}
          disabled={!canOperateThread}
          respondingRequestIds={requests.respondingRequestIds}
          answers={draft.activePendingDraftAnswers}
          questionIndex={draft.activePendingQuestionIndex}
          onToggleOption={requests.onSelectActivePendingUserInputOption}
          onChangeCustomAnswer={requests.onChangeActivePendingUserInputCustomAnswer}
          onPrevious={requests.onPreviousActivePendingUserInputQuestion}
          onSelectQuestion={requests.onSelectActivePendingUserInputQuestion}
          onAdvance={requests.onAdvanceActivePendingUserInputStable}
          onDismiss={requests.onDismissUserInput}
          attachmentCapabilities={capabilities}
          collapsible={false}
          expandableOptionPreviews
          shortcutsEnabled={shortcutsEnabled}
          headerActions={headerActions}
        />
      )}
      {requestId !== null && (
        <SuperwhisperEnterShortcut
          target={{ kind: "thread", ...threadRef }}
          questionRef={questionRef}
        />
      )}
    </div>
  );
}
