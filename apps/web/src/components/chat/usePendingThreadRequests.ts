import { DisplacedAnswerLedger } from "../../jones/questionAnswer/displacedAnswer";
import { derivePendingUserInputProgress } from "../../jones/questionAnswer/answerProgress";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { supportsUserResponseAnswerNotes } from "@t3tools/contracts/jones/userResponseRequest";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  type PendingThreadRequests,
  seedUserInputDraftAnswers,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useEffect, useRef, useState, type SetStateAction } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  type ComposerThreadDraftState,
  type DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";
import {
  isSubmittingUserInput,
  selectSubmittingRequestIds,
  submitUserInputResponse,
  useSubmittingUserInputs,
} from "../../jones/questionAnswer/submitUserInputResponse";
import {
  captureCoversQuestion,
  questionDraftNeedsReview,
  readQuestionCapture,
} from "../../jones/superwhisper/questionCaptures";
import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "../../jones/questionAnswer/pendingAnswers";
import {
  carryDisplacedCustomAnswerIntoPrompt,
  threadContextsReferencedByAnswer,
} from "../../pendingUserInput";
import {
  changeQuestionAttachmentPreparation,
  hasActiveVoiceInputForQuestionRequest,
  moveDraftAttachments,
  questionAttachmentDraftId,
  setQuestionAttachmentsAside,
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
  useQuestionAttachmentPreparation,
} from "../../questionAttachments";
import {
  derivePendingApprovals,
  derivePendingUserInputs,
  type PendingUserInput,
} from "../../session-logic";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { toastManager } from "../ui/toast";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useMessages, msg } from "gt-react";
import { returnPreparingComposerImagesFromThread } from "./preparingComposerImages";
import { notifyIfDraftWorkPending } from "./pendingDraftWork";

const EMPTY_PENDING_USER_INPUT_ANSWERS: Record<string, PendingUserInputDraftAnswer> = {};
const NO_PENDING_REQUESTS = { approvals: [], userInputs: [] } as const;
const NO_PENDING_APPROVALS: ReturnType<typeof derivePendingApprovals> = [];
const NO_PENDING_USER_INPUTS: ReturnType<typeof derivePendingUserInputs> = [];

interface PendingUserInputDraftScope {
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly activePendingUserInput: PendingUserInput | null;
  readonly supportsQuestionAttachments: boolean;
}

function pendingUserInputDraftKeys(scope: PendingUserInputDraftScope) {
  const { environmentId, activeThreadId, activePendingUserInput } = scope;
  return {
    requestKey: userInputDraftKey(environmentId, activeThreadId, activePendingUserInput?.requestId),
    questionKeys:
      activeThreadId && activePendingUserInput
        ? activePendingUserInput.questions.map((question) =>
            questionAttachmentDraftId(
              environmentId,
              activeThreadId,
              activePendingUserInput.requestId,
              question.id,
            ),
          )
        : [],
  };
}

const selectQuestionComposerDrafts =
  (keys: ReadonlyArray<string>) =>
  (state: { readonly draftsByThreadKey: Record<string, ComposerThreadDraftState> }) =>
    Object.fromEntries(keys.map((key) => [key, state.draftsByThreadKey[key]]));

const selectQuestionUploadsBlocked =
  (
    keys: ReadonlyArray<string>,
    questionComposerDrafts: Record<string, ComposerThreadDraftState | undefined>,
    environmentId: EnvironmentId,
  ) =>
  (state: ReturnType<typeof useAttachmentUploadStore.getState>) =>
    Object.fromEntries(
      keys.map((key) => {
        const draft = questionComposerDrafts[key];
        const attachments = draft ? [...draft.images, ...draft.files] : [];
        return [
          key,
          attachments.some((attachment) => {
            const upload = state.uploadsByImageId[attachment.id];
            return upload?.status !== "ready" || upload.environmentId !== environmentId;
          }),
        ];
      }),
    );

const selectQuestionPreparations =
  (keys: ReadonlyArray<string>) => (state: { readonly counts: Record<string, number> }) =>
    Object.fromEntries(keys.map((key) => [key, state.counts[key] ?? 0]));

function deriveActivePendingDraft(
  scope: PendingUserInputDraftScope,
  storedPendingAnswerDrafts: Record<string, PendingUserInputDraftAnswer>,
  activePendingQuestionIndex: number,
  questionComposerDrafts: Record<string, ComposerThreadDraftState | undefined>,
  questionUploadsBlocked: Record<string, boolean>,
  questionPreparations: Record<string, number>,
) {
  const { environmentId, activeThreadId, activePendingUserInput, supportsQuestionAttachments } =
    scope;
  // Suggested answers are shown until the user edits them; only edits are stored.
  const activePendingAnswerDrafts: Record<string, PendingUserInputDraftAnswer> =
    activePendingUserInput
      ? seedUserInputDraftAnswers(activePendingUserInput.questions, storedPendingAnswerDrafts)
      : storedPendingAnswerDrafts;
  const activePendingDraftAnswers =
    !activePendingUserInput || !activeThreadId
      ? EMPTY_PENDING_USER_INPUT_ANSWERS
      : Object.fromEntries(
          activePendingUserInput.questions.map((question) => {
            const key = questionAttachmentDraftId(
              environmentId,
              activeThreadId,
              activePendingUserInput.requestId,
              question.id,
            );
            const draft = questionComposerDrafts[key];
            const attachments = draft ? [...draft.images, ...draft.files] : [];
            return [
              question.id,
              {
                ...activePendingAnswerDrafts[question.id],
                attachmentCount: attachments.length,
                attachmentsBlocked:
                  (attachments.length > 0 && !supportsQuestionAttachments) ||
                  (questionPreparations[key] ?? 0) > 0 ||
                  questionUploadsBlocked[key] === true,
              },
            ];
          }),
        );
  const activePendingProgress = activePendingUserInput
    ? derivePendingUserInputProgress(
        activePendingUserInput.questions,
        activePendingDraftAnswers,
        activePendingQuestionIndex,
        { notes: supportsUserResponseAnswerNotes(activePendingUserInput.responseCapability) },
      )
    : null;
  const activePendingResolvedAnswers = activePendingUserInput
    ? buildPendingUserInputAnswers(activePendingUserInput.questions, activePendingDraftAnswers, {
        notes: supportsUserResponseAnswerNotes(activePendingUserInput.responseCapability),
      })
    : null;
  return {
    activePendingDraftAnswers,
    activePendingQuestionIndex,
    activePendingProgress,
    activePendingResolvedAnswers,
  };
}

/**
 * The open question's answers, position and progress. These change on every keystroke, so
 * the composer subscribes to them rather than the chat view.
 */
export function usePendingUserInputDraft(scope: PendingUserInputDraftScope) {
  const { requestKey, questionKeys: keys } = pendingUserInputDraftKeys(scope);
  const storedPendingAnswerDrafts = usePendingUserInputAnswers(
    (state) => state[requestKey] ?? EMPTY_PENDING_USER_INPUT_ANSWERS,
  );
  const activePendingQuestionIndex = usePendingUserInputQuestionIndex(
    (state) => state[requestKey] ?? 0,
  );
  const questionComposerDrafts = useComposerDraftStore(
    useShallow(selectQuestionComposerDrafts(keys)),
  );
  const questionUploadsBlocked = useAttachmentUploadStore(
    useShallow(selectQuestionUploadsBlocked(keys, questionComposerDrafts, scope.environmentId)),
  );
  const questionPreparations = useQuestionAttachmentPreparation(
    useShallow(selectQuestionPreparations(keys)),
  );
  return deriveActivePendingDraft(
    scope,
    storedPendingAnswerDrafts,
    activePendingQuestionIndex,
    questionComposerDrafts,
    questionUploadsBlocked,
    questionPreparations,
  );
}

// Request callbacks read drafts when called, so the chat view never subscribes to them.
export function readPendingUserInputDraft(scope: PendingUserInputDraftScope) {
  const { requestKey, questionKeys: keys } = pendingUserInputDraftKeys(scope);
  const questionComposerDrafts = selectQuestionComposerDrafts(keys)(
    useComposerDraftStore.getState(),
  );
  return deriveActivePendingDraft(
    scope,
    usePendingUserInputAnswers.getState()[requestKey] ?? EMPTY_PENDING_USER_INPUT_ANSWERS,
    usePendingUserInputQuestionIndex.getState()[requestKey] ?? 0,
    questionComposerDrafts,
    selectQuestionUploadsBlocked(
      keys,
      questionComposerDrafts,
      scope.environmentId,
    )(useAttachmentUploadStore.getState()),
    selectQuestionPreparations(keys)(useQuestionAttachmentPreparation.getState()),
  );
}

function makePendingCustomAnswerSetter(input: {
  readonly activePendingUserInput: PendingUserInput | null;
  readonly activePendingRequestKey: string;
  readonly withdrawRestoredAnswer: (questionId: string, value: string) => void;
  readonly setPendingUserInputAnswersByRequestId: (
    update: SetStateAction<Record<string, Record<string, PendingUserInputDraftAnswer>>>,
  ) => void;
}) {
  return (questionId: string, value: string) => {
    const { activePendingUserInput, activePendingRequestKey } = input;
    if (!activePendingUserInput) {
      return;
    }
    const question = activePendingUserInput.questions.find((entry) => entry.id === questionId);
    if (!question || question.allowCustomAnswer === false) {
      return;
    }
    input.withdrawRestoredAnswer(questionId, value);
    input.setPendingUserInputAnswersByRequestId((existing) => ({
      ...existing,
      [activePendingRequestKey]: {
        ...existing[activePendingRequestKey],
        [questionId]: setPendingUserInputCustomAnswer(
          question,
          existing[activePendingRequestKey]?.[questionId],
          value,
          { notes: supportsUserResponseAnswerNotes(activePendingUserInput.responseCapability) },
        ),
      },
    }));
    // Resetting selection before rendering can re-enter Lexical with stale skill-token offsets.
  };
}

export function usePendingThreadRequests(input: {
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly serverProjection: Pick<ThreadStructure, "thread"> | null;
  /** The thread's pending requests, read apart from `serverProjection` so tool calls leave it be. */
  readonly pendingRequests: PendingThreadRequests | null;
  readonly supportsQuestionAttachments: boolean;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly setComposerDraftPrompt: (target: ScopedThreadRef | DraftId, prompt: string) => void;
  readonly setThreadError: (threadId: ThreadId, error: string | null) => void;
}) {
  const m = useMessages();
  const {
    environmentId,
    activeThreadId,
    serverProjection,
    pendingRequests: threadPendingRequests,
    supportsQuestionAttachments,
    composerDraftTarget,
    setComposerDraftPrompt,
    setThreadError,
  } = input;
  const respondToThreadApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondToThreadUserInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const dismissThreadUserInput = useAtomCommand(threadEnvironment.dismissUserInput, {
    reportFailure: false,
  });
  // In the order the text went into the thread draft, which is how a copy is found again.
  const displacedAnswers = useRef(new DisplacedAnswerLedger());
  // This hook outlives a thread switch, and each thread has its own draft.
  const displacedDraftKey =
    typeof composerDraftTarget === "string"
      ? composerDraftTarget
      : `${composerDraftTarget.environmentId}:${composerDraftTarget.threadId}`;
  const [respondingRequestIds, setRespondingRequestIds] = useState<RuntimeRequestId[]>([]);
  const [dismissingUserInputRequestIds, setDismissingUserInputRequestIds] = useState<
    RuntimeRequestId[]
  >([]);
  const submittingUserInputRequestIds = useSubmittingUserInputs(
    useShallow(selectSubmittingRequestIds(environmentId, activeThreadId)),
  );
  const respondingUserInputRequestIds = [
    ...dismissingUserInputRequestIds,
    ...submittingUserInputRequestIds,
  ];
  const setPendingUserInputAnswersByRequestId = usePendingUserInputAnswers.setState;
  const setPendingUserInputQuestionIndexByRequestId = usePendingUserInputQuestionIndex.setState;
  const pendingRequests =
    serverProjection !== null &&
    serverProjection.thread.id === activeThreadId &&
    threadPendingRequests !== null
      ? threadPendingRequests
      : NO_PENDING_REQUESTS;
  // The projection changes on every streamed event, so shared empties keep the
  // composer and approval panel from re-rendering while nothing is pending.
  const pendingApprovals =
    pendingRequests.approvals.length === 0
      ? NO_PENDING_APPROVALS
      : derivePendingApprovals(pendingRequests.approvals);
  const pendingUserInputs =
    pendingRequests.userInputs.length === 0
      ? NO_PENDING_USER_INPUTS
      : derivePendingUserInputs(pendingRequests.userInputs);
  const activePendingUserInput = pendingUserInputs[0] ?? null;
  const activePendingRequestKey = userInputDraftKey(
    environmentId,
    activeThreadId,
    activePendingUserInput?.requestId,
  );
  const draftScope = {
    environmentId,
    activeThreadId,
    activePendingUserInput,
    supportsQuestionAttachments,
  };
  const activePendingIsResponding = activePendingUserInput
    ? activePendingUserInput.responseCapability === "not_resumable" ||
      respondingUserInputRequestIds.includes(activePendingUserInput.requestId)
    : false;
  const activePendingApproval = pendingApprovals[0] ?? null;

  const onRespondToApproval = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    feedback?: string,
  ) => {
    if (!activeThreadId || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return;
    if (
      pendingApprovals.find((approval) => approval.requestId === requestId)?.responseCapability !==
      "live"
    )
      return;

    setRespondingRequestIds((existing) =>
      existing.includes(requestId) ? existing : [...existing, requestId],
    );
    const result = await respondToThreadApproval({
      environmentId,
      input: {
        threadId: activeThreadId,
        requestId,
        decision,
        ...(feedback === undefined ? {} : { feedback }),
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setThreadError(
        activeThreadId,
        thrownErrorMessage(error, m) ?? m(msg("Failed to submit approval decision.")),
      );
    }
    setRespondingRequestIds((existing) => existing.filter((id) => id !== requestId));
    return result;
  };
  const onRespondToApprovalStable = useStableCallback(onRespondToApproval);

  const onRespondToUserInput = async (
    requestId: RuntimeRequestId,
    answers: Record<string, unknown>,
  ) => {
    if (!activeThreadId) return;
    const request = pendingUserInputs.find((input) => input.requestId === requestId);
    if (!request) return;
    return submitUserInputResponse({
      environmentId,
      threadId: activeThreadId,
      request,
      answers,
      composerDraftTarget,
      savedModelSelection: serverProjection?.thread.modelSelection,
      respond: respondToThreadUserInput,
      setThreadError,
    });
  };

  const onDismissUserInput = async (requestId: RuntimeRequestId) => {
    if (!activeThreadId) return;

    setDismissingUserInputRequestIds((existing) =>
      existing.includes(requestId) ? existing : [...existing, requestId],
    );
    const result = await dismissThreadUserInput({
      environmentId,
      input: { threadId: activeThreadId, requestId },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setThreadError(
        activeThreadId,
        thrownErrorMessage(error, m) ?? m(msg("Failed to dismiss the question.")),
      );
    }
    setDismissingUserInputRequestIds((existing) => existing.filter((id) => id !== requestId));
    return result;
  };
  const onDismissUserInputStable = useStableCallback(onDismissUserInput);

  const pendingAutoAdvanceRef = useRef<{
    readonly requestKey: string;
    readonly timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const clearPendingAutoAdvance = () => {
    const pending = pendingAutoAdvanceRef.current;
    if (pending !== null) {
      clearTimeout(pending.timer);
      pendingAutoAdvanceRef.current = null;
    }
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears a pending option auto-advance timer when the active request changes or unmounts
  useEffect(() => {
    const pending = pendingAutoAdvanceRef.current;
    if (pending !== null && pending.requestKey !== activePendingRequestKey) {
      clearTimeout(pending.timer);
      pendingAutoAdvanceRef.current = null;
    }
    return () => {
      const active = pendingAutoAdvanceRef.current;
      if (active !== null) {
        clearTimeout(active.timer);
        pendingAutoAdvanceRef.current = null;
      }
    };
  }, [activePendingRequestKey]);

  const setActivePendingUserInputQuestionIndex = (nextQuestionIndex: number) => {
    clearPendingAutoAdvance();
    if (!activePendingUserInput) {
      return;
    }
    setPendingUserInputQuestionIndexByRequestId((existing) => ({
      ...existing,
      [activePendingRequestKey]: Math.max(
        0,
        Math.min(nextQuestionIndex, activePendingUserInput.questions.length - 1),
      ),
    }));
  };

  const onSelectActivePendingUserInputOption = (questionId: string, optionValue: string) => {
    if (!activePendingUserInput || activePendingIsResponding) return false;
    const question = activePendingUserInput.questions.find((entry) => entry.id === questionId);
    if (
      !question ||
      !question.options.some((option) => (option.value ?? option.label) === optionValue)
    )
      return false;
    const fresh = readPendingUserInputDraft(draftScope);
    const currentAnswers = fresh.activePendingDraftAnswers;
    const notes =
      supportsUserResponseAnswerNotes(activePendingUserInput.responseCapability) &&
      !question.multiSelect;
    const displacedAnswer = notes ? undefined : currentAnswers[questionId]?.customAnswer;
    const currentPrompt =
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ?? "";
    const nextPrompt = carryDisplacedCustomAnswerIntoPrompt(currentPrompt, displacedAnswer);
    const questionTarget = activeThreadId
      ? questionAttachmentDraftId(
          environmentId,
          activeThreadId,
          activePendingUserInput.requestId,
          questionId,
        )
      : null;
    // The answer can be attachments alone, so they leave the question with or without text.
    // Without room for them the option is not taken: they would be sent with it.
    const attachmentIds =
      activeThreadId && questionTarget
        ? setQuestionAttachmentsAside(questionTarget, composerDraftTarget, {
            environmentId,
            threadId: activeThreadId,
          })
        : [];
    if (attachmentIds === null) {
      toastManager.add({
        type: "error",
        title: m(msg("The attachment limit has been reached.")),
        data: { threadRef: activeThreadId ? { environmentId, threadId: activeThreadId } : null },
      });
      return false;
    }
    if (nextPrompt !== currentPrompt) {
      setComposerDraftPrompt(composerDraftTarget, nextPrompt);
      displacedAnswers.current.record(
        displacedDraftKey,
        `${activePendingRequestKey}:${questionId}`,
        displacedAnswer ?? "",
        currentPrompt,
        nextPrompt,
        attachmentIds,
      );
      toastManager.add({
        type: "info",
        title: m(msg("Your typed text was set aside")),
        description: m(msg("It will be back in the composer once the question is answered.")),
        data: { threadRef: activeThreadId ? { environmentId, threadId: activeThreadId } : null },
      });
      if (questionTarget) {
        const store = useComposerDraftStore.getState();
        store.addThreadContexts(
          composerDraftTarget,
          threadContextsReferencedByAnswer(
            displacedAnswer ?? "",
            store.getComposerDraft(questionTarget)?.threadContexts ?? [],
          ),
          { appendReference: false },
        );
      }
    }
    const nextAnswer = togglePendingUserInputOptionSelection(
      question,
      question.multiSelect
        ? currentAnswers[questionId]
        : { ...currentAnswers[questionId], selectedOptionValues: [] },
      optionValue,
      { notes },
    );
    const drafts = { ...currentAnswers, [questionId]: nextAnswer };
    setPendingUserInputAnswersByRequestId((existing) => ({
      ...existing,
      [activePendingRequestKey]: drafts,
    }));
    if (question.multiSelect) return true;
    // Jones answers and moves on from the option itself, so it keeps upstream's hold on a
    // question whose attachments are still being prepared.
    if (questionTarget && notifyIfDraftWorkPending(questionTarget, m)) return true;
    const answers = buildPendingUserInputAnswers(activePendingUserInput.questions, drafts, {
      notes,
    });
    if (answers) {
      clearPendingAutoAdvance();
      if (questionDraftNeedsReview(activePendingRequestKey)) return true;
      void onRespondToUserInput(activePendingUserInput.requestId, answers);
    } else {
      const nextIndex = derivePendingUserInputProgress(
        activePendingUserInput.questions,
        drafts,
        fresh.activePendingQuestionIndex,
        { notes },
      ).firstUnansweredIndex;
      if (notes) {
        setActivePendingUserInputQuestionIndex(nextIndex);
      } else {
        clearPendingAutoAdvance();
        // Live questions replace the choice when the user types an own answer right after picking.
        const scheduledRequestKey = activePendingRequestKey;
        const timer = setTimeout(() => {
          if (pendingAutoAdvanceRef.current?.timer !== timer) return;
          pendingAutoAdvanceRef.current = null;
          setActivePendingUserInputQuestionIndex(nextIndex);
        }, 200);
        pendingAutoAdvanceRef.current = { requestKey: scheduledRequestKey, timer };
      }
    }
    return true;
  };
  const onSelectActivePendingUserInputOptionStable = useStableCallback(
    onSelectActivePendingUserInputOption,
  );

  // Undo can put set-aside text back into the answer; left in the draft too, it is sent twice.
  const withdrawRestoredAnswer = useStableCallback((questionId: string, value: string) => {
    const key = `${activePendingRequestKey}:${questionId}`;
    const currentPrompt =
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ?? "";
    const withdrawn = displacedAnswers.current.withdrawEntry(
      displacedDraftKey,
      key,
      value,
      currentPrompt,
    );
    const nextPrompt = withdrawn.prompt;
    if (nextPrompt !== currentPrompt) setComposerDraftPrompt(composerDraftTarget, nextPrompt);
    if (activeThreadId && activePendingUserInput && withdrawn.attachmentIds.length > 0) {
      const questionTarget = questionAttachmentDraftId(
        environmentId,
        activeThreadId,
        activePendingUserInput.requestId,
        questionId,
      );
      const ids = new Set(withdrawn.attachmentIds);
      const moved = moveDraftAttachments(composerDraftTarget, questionTarget, ids);
      for (const id of moved) ids.delete(id);
      // Images set aside while preparing finish, or are still preparing, in the thread draft.
      if (ids.size > 0) {
        const thread = { environmentId, threadId: activeThreadId };
        for (const id of moveDraftAttachments(thread, questionTarget, ids)) ids.delete(id);
        const preparing = returnPreparingComposerImagesFromThread(thread, questionTarget, ids);
        changeQuestionAttachmentPreparation(questionTarget, preparing.length);
      }
    }
  });
  const changeAnswer = makePendingCustomAnswerSetter({
    activePendingUserInput,
    activePendingRequestKey,
    withdrawRestoredAnswer,
    setPendingUserInputAnswersByRequestId,
  });

  const onChangeActivePendingUserInputCustomAnswer = useStableCallback(
    (questionId: string, value: string) => {
      if (
        !activePendingUserInput ||
        activePendingIsResponding ||
        isSubmittingUserInput(environmentId, activeThreadId, activePendingUserInput.requestId)
      )
        return;
      if (value.length > 0) clearPendingAutoAdvance();
      changeAnswer(questionId, value);
    },
  );

  const onAdvanceActivePendingUserInput = () => {
    clearPendingAutoAdvance();
    if (!activePendingUserInput || activePendingUserInput.responseCapability === "not_resumable") {
      return;
    }
    const { activePendingProgress, activePendingResolvedAnswers } =
      readPendingUserInputDraft(draftScope);
    if (!activePendingProgress) return;
    if (
      activeThreadId &&
      activePendingProgress.activeQuestion &&
      notifyIfDraftWorkPending(
        questionAttachmentDraftId(
          environmentId,
          activeThreadId,
          activePendingUserInput.requestId,
          activePendingProgress.activeQuestion.id,
        ),
        m,
      )
    ) {
      return;
    }
    if (activePendingProgress.isLastQuestion) {
      if (
        activeThreadId &&
        hasActiveVoiceInputForQuestionRequest(
          environmentId,
          activeThreadId,
          activePendingUserInput.requestId,
          activePendingUserInput.questions,
        )
      ) {
        return;
      }
      if (activePendingResolvedAnswers) {
        void onRespondToUserInput(activePendingUserInput.requestId, activePendingResolvedAnswers);
      }
      return;
    }
    // A question the current recording answers can be left before its text arrives.
    const recording =
      activeThreadId !== null &&
      captureCoversQuestion(
        readQuestionCapture({
          environmentId,
          threadId: activeThreadId,
          requestId: activePendingUserInput.requestId,
        }),
        activePendingProgress.activeQuestion?.id ?? "",
      );
    if (!activePendingProgress.canAdvance && !recording) return;
    setActivePendingUserInputQuestionIndex(activePendingProgress.questionIndex + 1);
  };
  const onAdvanceActivePendingUserInputStable = useStableCallback(onAdvanceActivePendingUserInput);

  const onPreviousActivePendingUserInputQuestion = () => {
    const { activePendingProgress } = readPendingUserInputDraft(draftScope);
    if (!activePendingProgress) {
      return;
    }
    setActivePendingUserInputQuestionIndex(Math.max(activePendingProgress.questionIndex - 1, 0));
  };
  const onPreviousActivePendingUserInputQuestionStable = useStableCallback(
    onPreviousActivePendingUserInputQuestion,
  );

  return {
    pendingApprovals,
    pendingUserInputs,
    activePendingApproval,
    activePendingUserInput,
    activePendingIsResponding,
    respondingRequestIds: [...respondingRequestIds, ...respondingUserInputRequestIds],
    onRespondToApproval: onRespondToApprovalStable,
    onDismissUserInput: onDismissUserInputStable,
    onSelectActivePendingUserInputQuestion: setActivePendingUserInputQuestionIndex,
    onSelectActivePendingUserInputOption: onSelectActivePendingUserInputOptionStable,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
    onAdvanceActivePendingUserInputStable,
    onPreviousActivePendingUserInputQuestion: onPreviousActivePendingUserInputQuestionStable,
  };
}
