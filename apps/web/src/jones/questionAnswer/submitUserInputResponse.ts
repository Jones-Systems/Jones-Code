import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  questionAnswerModel,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { UserInputAttachments } from "@t3tools/contracts/providerPolicy";
import { msg } from "gt-react";
import { create } from "zustand";
import { composerDraftContentChanged } from "../../components/chat/composerSend.logic";
import { notifyIfDraftWorkPending } from "../../components/chat/pendingDraftWork";
import { type DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { m } from "../i18n/messages";
import {
  getUploadedAttachments,
  refreshExpiredAttachmentUploads,
} from "../../lib/attachmentUploadQueue";
import { answerContextRecords, projectPendingUserInputAnswer } from "../../pendingUserInput";
import {
  questionAttachmentDraftId,
  usePendingUserInputAnswers,
  useQuestionAttachmentPreparation,
} from "../../questionAttachments";
import type { PendingUserInput } from "../../session-logic";
import { readEnvironmentScope } from "../../state/session";
import { isQuestionCaptureActive, readQuestionCapture } from "../superwhisper/questionCaptures";
import { projectPendingUserInputAnswer as projectJonesAnswer } from "./threadReferenceAnswer";

export type RespondToUserInput = (value: {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly threadId: ThreadId;
    readonly requestId: RuntimeRequestId;
    readonly answers: Record<string, unknown>;
    readonly attachmentsByQuestionId?: UserInputAttachments;
    readonly modelSelection?: ModelSelection;
  };
}) => Promise<AtomCommandResult<unknown, unknown>>;

/** Requests being sent from this window, shared by its cards and arriving recordings. */
export const useSubmittingUserInputs = create<{
  readonly byKey: Readonly<
    Record<string, { readonly ref: ScopedThreadRef; readonly requestId: RuntimeRequestId }>
  >;
}>(() => ({ byKey: {} }));

export function isSubmittingUserInput(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  requestId: RuntimeRequestId,
): boolean {
  return (
    userInputDraftKey(environmentId, threadId, requestId) in
    useSubmittingUserInputs.getState().byKey
  );
}

export function selectSubmittingRequestIds(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
) {
  return (state: ReturnType<typeof useSubmittingUserInputs.getState>): RuntimeRequestId[] =>
    Object.values(state.byKey).flatMap(({ ref, requestId }) =>
      ref.environmentId === environmentId && ref.threadId === threadId ? [requestId] : [],
    );
}

/**
 * The one way a request's answers are sent, from its card or from a recording that completed it.
 * Resolves undefined when nothing was sent.
 */
export async function submitUserInputResponse({
  environmentId,
  threadId,
  request,
  answers,
  composerDraftTarget,
  savedModelSelection,
  respond,
  setThreadError,
  fromRecording = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly request: PendingUserInput;
  readonly answers: Record<string, unknown>;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  /** The model the thread runs on now, which a pick in its composer can replace. */
  readonly savedModelSelection: ModelSelection | undefined;
  readonly respond: RespondToUserInput;
  readonly setThreadError: (threadId: ThreadId, error: string | null) => void;
  /** The recording this request was waiting for has landed and completed it. */
  readonly fromRecording?: boolean;
}) {
  const { requestId } = request;
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
  if (request.responseCapability === "not_resumable") return;
  // An active recording still owes this request text. Its arrival sends the completed answers.
  if (
    !fromRecording &&
    isQuestionCaptureActive(readQuestionCapture({ environmentId, threadId, requestId }))
  )
    return;
  if (isSubmittingUserInput(environmentId, threadId, requestId)) return;
  const key = userInputDraftKey(environmentId, threadId, requestId);
  const answersBeforePreparation = usePendingUserInputAnswers.getState()[key];
  useSubmittingUserInputs.setState(({ byKey }) => ({
    byKey: { ...byKey, [key]: { ref: { environmentId, threadId }, requestId } },
  }));
  try {
    const attachmentsByQuestionId = new Map<string, UserInputAttachments[string]>();
    const providerAnswers = { ...answers };
    const threadDraft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
    const pick =
      typeof composerDraftTarget !== "string" &&
      threadDraft?.modelSelectionExplicit &&
      threadDraft.activeProvider
        ? threadDraft.modelSelectionByProvider[threadDraft.activeProvider]
        : undefined;
    const questionDrafts = request.questions.map((question) => {
      const target = questionAttachmentDraftId(environmentId, threadId, requestId, question.id);
      const draft = useComposerDraftStore.getState().getComposerDraft(target);
      return { question, target, draft };
    });
    for (const { question, target, draft } of questionDrafts) {
      if ((useQuestionAttachmentPreparation.getState().counts[target] ?? 0) > 0) return;
      providerAnswers[question.id] = projectPendingUserInputAnswer(
        projectJonesAnswer(answers[question.id], draft?.threadContexts ?? [], environmentId),
        answerContextRecords(draft, threadDraft),
      );
      const attachments = draft ? [...draft.images, ...draft.files] : [];
      if (attachments.length === 0) continue;
      await refreshExpiredAttachmentUploads({
        environmentId,
        images: attachments,
        draftTarget: target,
      });
      if (
        composerDraftContentChanged(
          draft,
          useComposerDraftStore.getState().getComposerDraft(target),
        )
      ) {
        setThreadError(
          threadId,
          m(msg("Answer changed while preparing attachments. Review it and send again.")),
        );
        return;
      }
      const uploaded = getUploadedAttachments({ environmentId, images: attachments });
      if (!uploaded) {
        setThreadError(
          threadId,
          m(msg("Wait for attachments to finish uploading, or remove failed uploads.")),
        );
        return;
      }
      attachmentsByQuestionId.set(question.id, uploaded as UserInputAttachments[string]);
    }
    if (
      usePendingUserInputAnswers.getState()[key] !== answersBeforePreparation ||
      questionDrafts.some(
        ({ target, draft }) =>
          (useQuestionAttachmentPreparation.getState().counts[target] ?? 0) > 0 ||
          composerDraftContentChanged(
            draft,
            useComposerDraftStore.getState().getComposerDraft(target),
          ),
      )
    ) {
      setThreadError(
        threadId,
        m(msg("Answer changed while preparing attachments. Review it and send again.")),
      );
      return;
    }
    if (questionDrafts.some(({ target }) => notifyIfDraftWorkPending(target, m))) return;
    const result = await respond({
      environmentId,
      input: {
        threadId,
        requestId,
        answers: providerAnswers,
        ...questionAnswerModel(request, savedModelSelection, pick),
        ...(attachmentsByQuestionId.size > 0
          ? { attachmentsByQuestionId: Object.fromEntries(attachmentsByQuestionId) }
          : {}),
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setThreadError(
        threadId,
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          m(msg("Failed to submit user input.")),
      );
    }
    return result;
  } finally {
    useSubmittingUserInputs.setState(({ byKey }) => {
      const next = { ...byKey };
      delete next[key];
      return { byKey: next };
    });
  }
}
