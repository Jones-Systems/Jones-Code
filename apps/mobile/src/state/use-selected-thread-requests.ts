import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { supportsUserResponseAnswerNotes } from "@t3tools/contracts/jones/userResponseRequest";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import * as Dialog from "../components/ui/Dialog";
import { useMessages, msg } from "gt-react-native";

import { useEnvironmentServerConfig } from "./entities";
import {
  questionAttachmentDraftKey,
  questionAttachmentDraftPrefix,
  questionAttachmentPreparationAtom,
} from "./question-attachments";
import {
  appendUnsentQuestionAttachments,
  moveQuestionAttachmentsToThread,
  resolveQuestionImagePreparations,
} from "./question-attachment-preparation";
import { scopedThreadKey } from "../lib/scopedEntities";
import {
  clearComposerDraft,
  composerDraftsAtom,
  composerDraftsLoadedAtom,
  getComposerDraftSnapshot,
  questionAttachmentDraftsAtom,
  setComposerDraftText,
} from "./use-composer-drafts";
import {
  composerAttachmentUploadsAtom,
  composerAttachmentUploadBlockReason,
  composerAttachmentsStillUploading,
} from "./composer-attachment-uploads";
import { useAtomValue } from "@effect/atom-react";

import {
  type PendingThreadRequests,
  type ThreadUserInputQuestion,
  appendUnsentAnswers,
  displacedCustomAnswer,
  onThreadRequestsResolved,
  pruneResolvedUserInputDrafts,
  questionAnswerModel,
  resolvedQuestionDraftKeys,
  seedUserInputDraftAnswers,
  unsentCustomAnswers,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import * as Atom from "effect/reactivity/Atom";

import { threadEnvironment } from "./threads";
import {
  requestActionStateAtom,
  runRequestAction,
} from "../jones/questionAnswer/requestActionErrors";
import { useInputRequestSelection } from "../jones/questionAnswer/requestSelection";
import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  withSavedTypedAnswers,
  type PendingUserInputDraftAnswer,
} from "../jones/questionAnswer/answers";
import { appAtomRegistry } from "./atom-registry";
import { useSelectedThreadPendingRequests } from "./use-thread-detail";
import { useThreadSelection } from "./use-thread-selection";
import { useAtomCommand } from "./use-atom-command";
import { readEnvironmentScope } from "./session";

const EMPTY_PENDING_REQUESTS: PendingThreadRequests = { approvals: [], userInputs: [] };

const userInputDraftsByRequestKeyAtom = Atom.make<
  Record<string, Record<string, PendingUserInputDraftAnswer>>
>({}).pipe(Atom.keepAlive, Atom.withLabel("mobile:user-input-drafts"));

// Typed answers from before the app was closed come back with the drafts they were saved in.
appAtomRegistry.subscribe(
  composerDraftsLoadedAtom,
  (loaded) => {
    if (!loaded) return;
    const saved = appAtomRegistry.get(composerDraftsAtom);
    appAtomRegistry.update(userInputDraftsByRequestKeyAtom, (drafts) =>
      withSavedTypedAnswers(drafts, saved),
    );
  },
  { immediate: true },
);

// Writes start from the suggested answer the user was looking at.
function seededDraft(
  drafts: Record<string, PendingUserInputDraftAnswer> | undefined,
  question: ThreadUserInputQuestion,
): PendingUserInputDraftAnswer | undefined {
  return seedUserInputDraftAnswers([question], drafts ?? {})[question.id];
}

/** Returns the new draft and the typed answer text the option replaced, "" when none. */
function setUserInputDraftOption(
  requestKey: string,
  question: ThreadUserInputQuestion,
  value: string,
  notes: boolean,
): { readonly draft: PendingUserInputDraftAnswer; readonly displaced: string } {
  const current = appAtomRegistry.get(userInputDraftsByRequestKeyAtom);
  const before = seededDraft(current[requestKey], question);
  const draft = togglePendingUserInputOptionSelection(
    question,
    question.multiSelect ? before : { ...before, selectedOptionValues: [] },
    value,
    { notes },
  );
  appAtomRegistry.set(userInputDraftsByRequestKeyAtom, {
    ...current,
    [requestKey]: { ...current[requestKey], [question.id]: draft },
  });
  return { draft, displaced: displacedCustomAnswer(before, draft) };
}

function setUserInputDraftCustomAnswer(
  requestKey: string,
  question: ThreadUserInputQuestion,
  customAnswer: string,
  notes: boolean,
): void {
  const current = appAtomRegistry.get(userInputDraftsByRequestKeyAtom);
  appAtomRegistry.set(userInputDraftsByRequestKeyAtom, {
    ...current,
    [requestKey]: {
      ...current[requestKey],
      [question.id]: setPendingUserInputCustomAnswer(
        question,
        seededDraft(current[requestKey], question),
        customAnswer,
        { notes },
      ),
    },
  });
}

/** Drops a thread's answer and attachment drafts for every request outside `pendingRequestIds`. */
function pruneResolvedRequestDrafts(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  pendingRequestIds: ReadonlyArray<RuntimeRequestId>,
  unansweredRequestIds: ReadonlyArray<RuntimeRequestId> = [],
): void {
  const drafts = appAtomRegistry.get(userInputDraftsByRequestKeyAtom);
  const prunedDrafts = pruneResolvedUserInputDrafts(
    drafts,
    environmentId,
    threadId,
    pendingRequestIds,
  );
  if (prunedDrafts !== drafts) appAtomRegistry.set(userInputDraftsByRequestKeyAtom, prunedDrafts);

  const prefix = questionAttachmentDraftPrefix(environmentId, threadId);
  const attachmentDrafts = appAtomRegistry.get(questionAttachmentDraftsAtom(prefix));
  const counts = appAtomRegistry.get(questionAttachmentPreparationAtom);
  const resolved = resolvedQuestionDraftKeys(
    new Set([...Object.keys(attachmentDrafts), ...Object.keys(counts)]),
    prefix,
    pendingRequestIds,
  );
  const discard = new Set(resolvedQuestionDraftKeys(resolved, prefix, unansweredRequestIds));
  clearResolvedQuestionAttachments(environmentId, threadId, resolved, discard);
}

function clearResolvedQuestionAttachments(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  resolved: readonly string[],
  discard: ReadonlySet<string> = new Set(),
) {
  const drafts = appAtomRegistry.get(
    questionAttachmentDraftsAtom(questionAttachmentDraftPrefix(environmentId, threadId)),
  );
  const counts = { ...appAtomRegistry.get(questionAttachmentPreparationAtom) };
  const threadKey = scopedThreadKey(environmentId, threadId);
  let changed = false;
  for (const key of resolved) {
    resolveQuestionImagePreparations(key, discard.has(key) ? null : threadKey);
    if (drafts[key]) clearComposerDraft(key);
    if (key in counts) {
      delete counts[key];
      changed = true;
    }
  }
  if (changed) appAtomRegistry.set(questionAttachmentPreparationAtom, counts);
}

/**
 * A question closed by Stop, a provider timeout or a dismissal never sent
 * its typed answers or attachments, so they move to the thread's own draft before pruning.
 */
function returnUnsentAnswersToThreadDraft(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  unansweredRequestIds: ReadonlyArray<RuntimeRequestId>,
): void {
  if (unansweredRequestIds.length === 0) return;
  const threadKey = scopedThreadKey(environmentId, threadId);
  const unsentAnswers = unsentCustomAnswers(
    appAtomRegistry.get(userInputDraftsByRequestKeyAtom),
    environmentId,
    threadId,
    unansweredRequestIds,
  );
  if (unsentAnswers.length > 0) {
    setComposerDraftText(
      threadKey,
      appendUnsentAnswers(getComposerDraftSnapshot(threadKey).text, unsentAnswers),
    );
  }

  const prefix = questionAttachmentDraftPrefix(environmentId, threadId);
  const drafts = appAtomRegistry.get(questionAttachmentDraftsAtom(prefix));
  const otherRequestKeys = new Set(
    resolvedQuestionDraftKeys(Object.keys(drafts), prefix, unansweredRequestIds),
  );
  const attachments = Object.entries(drafts).flatMap(([key, draft]) =>
    otherRequestKeys.has(key) ? [] : draft.attachments,
  );
  // Whatever the caps rejected here would be deleted.
  appendUnsentQuestionAttachments(threadKey, attachments, { uncapped: true });
}

// Resolution can come from anywhere: another device, an interrupt, the turn
// ending, or a reload over drafts for requests that resolved meanwhile.
onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds, unansweredRequestIds }) => {
  returnUnsentAnswersToThreadDraft(environmentId, threadId, unansweredRequestIds);
  pruneResolvedRequestDrafts(environmentId, threadId, pendingRequestIds, unansweredRequestIds);
});

/**
 * Drops `answeredRequestId`'s drafts as soon as the server accepts the
 * response, before the projection push that resolves it lands.
 */
function collectAnsweredRequestDrafts(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  answeredRequestId: RuntimeRequestId,
) {
  const requestKey = userInputDraftKey(environmentId, threadId, answeredRequestId);
  const drafts = appAtomRegistry.get(userInputDraftsByRequestKeyAtom);
  if (Object.hasOwn(drafts, requestKey)) {
    const nextDrafts = { ...drafts };
    delete nextDrafts[requestKey];
    appAtomRegistry.set(userInputDraftsByRequestKeyAtom, nextDrafts);
  }

  const prefix = questionAttachmentDraftPrefix(environmentId, threadId);
  const attachmentDrafts = appAtomRegistry.get(questionAttachmentDraftsAtom(prefix));
  const counts = appAtomRegistry.get(questionAttachmentPreparationAtom);
  const keys = new Set([...Object.keys(attachmentDrafts), ...Object.keys(counts)]);
  const otherRequests = new Set(resolvedQuestionDraftKeys(keys, prefix, [answeredRequestId]));
  clearResolvedQuestionAttachments(
    environmentId,
    threadId,
    [...keys].filter((key) => key.startsWith(prefix) && !otherRequests.has(key)),
  );
}

export function useSelectedThreadRequests() {
  const m = useMessages();
  const respondToApproval = useAtomCommand(
    threadEnvironment.respondToApproval,
    "thread approval response",
  );
  const respondToUserInput = useAtomCommand(
    threadEnvironment.respondToUserInput,
    "thread user input response",
  );
  const dismissUserInput = useAtomCommand(
    threadEnvironment.dismissUserInput,
    "thread user input dismissal",
  );
  const { selectedThread: selectedThreadShell } = useThreadSelection();
  const pendingRequests = useSelectedThreadPendingRequests();
  const userInputDraftsByRequestKey = useAtomValue(userInputDraftsByRequestKeyAtom);
  const requestActions = useAtomValue(requestActionStateAtom);
  const requestAction = (requestId: RuntimeRequestId) =>
    selectedThreadShell
      ? requestActions[
          userInputDraftKey(selectedThreadShell.environmentId, selectedThreadShell.id, requestId)
        ]
      : undefined;

  const activePendingApprovals = pendingRequests?.approvals ?? EMPTY_PENDING_REQUESTS.approvals;
  const activePendingApproval = activePendingApprovals[0] ?? null;
  const respondingApprovalId =
    activePendingApprovals.find(({ requestId }) => requestAction(requestId)?.attempt)?.requestId ??
    null;
  const activePendingUserInputs = pendingRequests?.userInputs ?? EMPTY_PENDING_REQUESTS.userInputs;
  const selection = useInputRequestSelection(
    selectedThreadShell,
    pendingRequests?.userInputs ?? null,
  );
  const activePendingUserInput =
    activePendingUserInputs.find((request) => request.requestId === selection.requestId) ?? null;
  const respondingUserInputId =
    activePendingUserInput && requestAction(activePendingUserInput.requestId)?.attempt
      ? activePendingUserInput.requestId
      : null;
  const questionServerConfig = useEnvironmentServerConfig(
    activePendingUserInput ? (selectedThreadShell?.environmentId ?? null) : null,
  );
  const attachmentDrafts = useAtomValue(
    questionAttachmentDraftsAtom(
      selectedThreadShell
        ? questionAttachmentDraftPrefix(selectedThreadShell.environmentId, selectedThreadShell.id)
        : "",
    ),
  );
  const preparationCounts = useAtomValue(questionAttachmentPreparationAtom);
  const uploadStates = useAtomValue(composerAttachmentUploadsAtom);
  // Suggested answers are shown until the user edits them; only edits are stored.
  const activePendingUserInputAnswerDrafts =
    activePendingUserInput && selectedThreadShell
      ? seedUserInputDraftAnswers(
          activePendingUserInput.questions,
          userInputDraftsByRequestKey[
            userInputDraftKey(
              selectedThreadShell.environmentId,
              selectedThreadShell.id,
              activePendingUserInput.requestId,
            )
          ] ?? {},
        )
      : {};
  const activePendingUserInputDrafts: Record<string, PendingUserInputDraftAnswer> =
    activePendingUserInput && selectedThreadShell
      ? Object.fromEntries(
          activePendingUserInput.questions.map((question) => {
            const key = questionAttachmentDraftKey(
              selectedThreadShell.environmentId,
              selectedThreadShell.id,
              activePendingUserInput.requestId,
              question.id,
            );
            const attachments = attachmentDrafts[key]?.attachments ?? [];
            const uploadInput = {
              environmentId: selectedThreadShell.environmentId,
              attachments,
              serverConfig: questionServerConfig,
              states: uploadStates,
            };
            return [
              question.id,
              {
                ...activePendingUserInputAnswerDrafts[question.id],
                attachmentCount: attachments.length,
                attachmentsBlocked:
                  (attachments.length > 0 && questionServerConfig === null) ||
                  (preparationCounts[key] ?? 0) > 0 ||
                  composerAttachmentsStillUploading(uploadInput) ||
                  composerAttachmentUploadBlockReason(
                    {
                      ...uploadInput,
                      connected: true,
                    },
                    m,
                  ) !== null,
              },
            ];
          }),
        )
      : {};
  const activePendingUserInputAnswers = activePendingUserInput
    ? buildPendingUserInputAnswers(activePendingUserInput.questions, activePendingUserInputDrafts, {
        notes: supportsUserResponseAnswerNotes(activePendingUserInput.responseCapability),
      })
    : null;

  const onChangeUserInputCustomAnswer = (
    requestId: RuntimeRequestId,
    questionId: string,
    customAnswer: string,
  ) => {
    const request = activePendingUserInputs.find((entry) => entry.requestId === requestId);
    const question = request?.questions.find((entry) => entry.id === questionId);
    if (!selectedThreadShell || !request || !question) {
      return;
    }

    const requestKey = userInputDraftKey(
      selectedThreadShell.environmentId,
      selectedThreadShell.id,
      requestId,
    );
    setUserInputDraftCustomAnswer(
      requestKey,
      question,
      customAnswer,
      supportsUserResponseAnswerNotes(request.responseCapability),
    );
    // Saved with the question's attachments, so closing the app does not lose it.
    setComposerDraftText(
      questionAttachmentDraftKey(
        selectedThreadShell.environmentId,
        selectedThreadShell.id,
        requestId,
        questionId,
      ),
      customAnswer,
    );
  };

  const onRespondToApproval = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    feedback?: string,
  ) => {
    if (
      !selectedThreadShell ||
      !readEnvironmentScope(selectedThreadShell.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    if (
      activePendingApprovals.find((approval) => approval.requestId === requestId)
        ?.responseCapability !== "live"
    ) {
      return;
    }

    const { environmentId, id: threadId } = selectedThreadShell;
    return runRequestAction(
      { environmentId, threadId },
      requestId,
      m(msg("Failed to submit approval decision.")),
      () =>
        respondToApproval({
          environmentId,
          input: {
            threadId,
            requestId,
            decision,
            ...(feedback === undefined ? {} : { feedback }),
          },
        }),
    );
  };

  const submitUserInputAnswers = async (
    requestId: RuntimeRequestId,
    answers: Record<string, string | ReadonlyArray<string>>,
  ) => {
    if (
      !selectedThreadShell ||
      activePendingUserInput?.requestId !== requestId ||
      activePendingUserInput.responseCapability === "not_resumable" ||
      !readEnvironmentScope(selectedThreadShell.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }

    const { environmentId, id: threadId } = selectedThreadShell;
    const attachmentsByQuestionId = new Map<
      string,
      import("@t3tools/contracts/providerPolicy").UserInputAttachments[string]
    >();
    for (const question of activePendingUserInput.questions) {
      const key = questionAttachmentDraftKey(
        selectedThreadShell.environmentId,
        selectedThreadShell.id,
        activePendingUserInput.requestId,
        question.id,
      );
      if ((appAtomRegistry.get(questionAttachmentPreparationAtom)[key] ?? 0) > 0) return;
      const attachments = appAtomRegistry.get(composerDraftsAtom)[key]?.attachments ?? [];
      if (attachments.length === 0) continue;
      if (
        attachments.some(
          (attachment) =>
            !attachment.uploadedAttachmentId ||
            attachment.uploadEnvironmentId !== selectedThreadShell.environmentId,
        )
      ) {
        Dialog.alert(
          m(msg("Attachments are not ready")),
          m(msg("Wait for uploads to finish, or retry failed uploads.")),
        );
        return;
      }
      attachmentsByQuestionId.set(
        question.id,
        attachments.map((attachment) => ({
          type: attachment.type,
          id: attachment.uploadedAttachmentId!,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
        })),
      );
    }
    const threadKey = scopedThreadKey(environmentId, threadId);
    const pick = appAtomRegistry.get(composerDraftsAtom)[threadKey]?.modelSelection;
    const answerModel = questionAnswerModel(
      activePendingUserInput,
      selectedThreadShell.modelSelection,
      pick,
    );
    return runRequestAction(
      { environmentId, threadId },
      requestId,
      m(msg("Failed to submit user input.")),
      () =>
        respondToUserInput({
          environmentId,
          input: {
            threadId,
            requestId,
            answers,
            ...answerModel,
            ...(attachmentsByQuestionId.size > 0
              ? { attachmentsByQuestionId: Object.fromEntries(attachmentsByQuestionId) }
              : {}),
          },
        }),
      () => collectAnsweredRequestDrafts(environmentId, threadId, requestId),
    );
  };

  const onSubmitUserInput = async (requestId: RuntimeRequestId) => {
    if (activePendingUserInputAnswers) {
      return submitUserInputAnswers(requestId, activePendingUserInputAnswers);
    }
  };

  const onSelectUserInputOption = (
    requestId: RuntimeRequestId,
    question: ThreadUserInputQuestion,
    value: string,
  ): number | undefined => {
    if (
      !selectedThreadShell ||
      activePendingUserInput?.requestId !== requestId ||
      activePendingUserInput.responseCapability === "not_resumable" ||
      !readEnvironmentScope(selectedThreadShell.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const currentQuestion = activePendingUserInput.questions.find(
      (entry) => entry.id === question.id,
    );
    if (
      !currentQuestion ||
      !currentQuestion.options.some((option) => (option.value ?? option.label.trim()) === value)
    )
      return;
    const requestKey = userInputDraftKey(
      selectedThreadShell.environmentId,
      selectedThreadShell.id,
      requestId,
    );
    if (appAtomRegistry.get(requestActionStateAtom)[requestKey]?.attempt) return;
    // The option replaces the custom answer, which can be attachments alone. Left on the
    // question they would be sent with the option, so they move to the thread's own draft,
    // and the option is not taken while they cannot: still being prepared, or no room.
    const key = questionAttachmentDraftKey(
      selectedThreadShell.environmentId,
      selectedThreadShell.id,
      requestId,
      currentQuestion.id,
    );
    if (currentQuestion.allowCustomAnswer !== false) {
      if ((appAtomRegistry.get(questionAttachmentPreparationAtom)[key] ?? 0) > 0) {
        Dialog.alert(m(msg("Attachments are not ready")));
        return;
      }
      if (
        !moveQuestionAttachmentsToThread(
          key,
          scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id),
        )
      ) {
        Dialog.alert(m(msg("Too many attachments")));
        return;
      }
    }
    const notes = supportsUserResponseAnswerNotes(activePendingUserInput.responseCapability);
    const { draft, displaced } = setUserInputDraftOption(requestKey, currentQuestion, value, notes);
    // The typed text is the user's own words: keep it in the thread's draft, not nowhere.
    if (displaced) {
      setComposerDraftText(key, "");
      const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
      setComposerDraftText(
        threadKey,
        appendUnsentAnswers(getComposerDraftSnapshot(threadKey).text, [displaced]),
      );
    }
    if (currentQuestion.multiSelect) return;
    const latest = appAtomRegistry.get(userInputDraftsByRequestKeyAtom)[requestKey] ?? {};
    const drafts = Object.fromEntries(
      activePendingUserInput.questions.map((entry) => [
        entry.id,
        { ...activePendingUserInputDrafts[entry.id], ...latest[entry.id] },
      ]),
    );
    drafts[question.id] = { ...drafts[question.id], ...draft };
    const answers = buildPendingUserInputAnswers(activePendingUserInput.questions, drafts, {
      notes,
    });
    if (answers) void submitUserInputAnswers(requestId, answers);
    else
      return activePendingUserInput.questions.findIndex(
        (entry) => buildPendingUserInputAnswers([entry], drafts, { notes }) === null,
      );
  };

  const onDismissUserInput = async (requestId: RuntimeRequestId) => {
    if (
      !selectedThreadShell ||
      activePendingUserInput?.requestId !== requestId ||
      !activePendingUserInput.dismissible ||
      !readEnvironmentScope(selectedThreadShell.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }

    const { environmentId, id: threadId } = selectedThreadShell;
    return runRequestAction(
      { environmentId, threadId },
      requestId,
      m(msg("Failed to dismiss the question.")),
      () => dismissUserInput({ environmentId, input: { threadId, requestId } }),
    );
  };

  return {
    activePendingApproval,
    activePendingApprovals,
    activePendingUserInput,
    userInputPager: selection.pager,
    activePendingUserInputDrafts,
    activePendingUserInputAnswers,
    respondingApprovalId,
    respondingUserInputId,
    activeApprovalError: activePendingApproval
      ? requestAction(activePendingApproval.requestId)?.error
      : undefined,
    activeUserInputError: activePendingUserInput
      ? requestAction(activePendingUserInput.requestId)?.error
      : undefined,
    onRespondToApproval,
    onSelectUserInputOption,
    onChangeUserInputCustomAnswer,
    onSubmitUserInput,
    onDismissUserInput,
  };
}
