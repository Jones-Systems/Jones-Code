import {
  isPendingUserInputOptionSelected as upstreamOptionSelected,
  normalizeSelectedOptionValues,
  resolvePendingUserInputAnswer as upstreamAnswer,
  setPendingUserInputCustomAnswer as upstreamSetCustomAnswer,
  togglePendingUserInputOptionSelection as upstreamToggleOption,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  userInputDraftKey,
  type ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import { formatUserResponseChoiceWithNote } from "@t3tools/contracts/jones/userResponseRequest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
type AnswerOptions = { readonly notes?: boolean };

export function resolvePendingUserInputAnswer(
  question: ThreadUserInputQuestion,
  draft: PendingUserInputDraftAnswer | undefined,
  options: AnswerOptions = {},
): string | ReadonlyArray<string> | null {
  if (draft?.attachmentsBlocked) return null;
  const selected = normalizeSelectedOptionValues(question, draft?.selectedOptionValues)[0];
  if (options.notes && !question.multiSelect && selected !== undefined) {
    const custom = upstreamAnswer(question, { ...draft, selectedOptionValues: [] });
    return formatUserResponseChoiceWithNote(selected, typeof custom === "string" ? custom : "");
  }
  return upstreamAnswer(question, draft);
}

export function setPendingUserInputCustomAnswer(
  question: ThreadUserInputQuestion,
  draft: PendingUserInputDraftAnswer | undefined,
  customAnswer: string,
  options: AnswerOptions = {},
): PendingUserInputDraftAnswer {
  const next = upstreamSetCustomAnswer(question, draft, customAnswer);
  if (!options.notes || question.multiSelect || question.allowCustomAnswer === false) return next;
  const selectedOptionValues = normalizeSelectedOptionValues(question, draft?.selectedOptionValues);
  return { ...next, ...(selectedOptionValues.length > 0 ? { selectedOptionValues } : {}) };
}

export function isPendingUserInputOptionSelected(
  question: ThreadUserInputQuestion,
  draft: PendingUserInputDraftAnswer | undefined,
  optionValue: string,
  options: AnswerOptions = {},
): boolean {
  return options.notes && !question.multiSelect
    ? upstreamOptionSelected(question, { ...draft, customAnswer: "" }, optionValue)
    : upstreamOptionSelected(question, draft, optionValue);
}

export function togglePendingUserInputOptionSelection(
  question: ThreadUserInputQuestion,
  draft: PendingUserInputDraftAnswer | undefined,
  optionValue: string,
  options: AnswerOptions = {},
): PendingUserInputDraftAnswer {
  if (!options.notes || question.multiSelect)
    return upstreamToggleOption(question, draft, optionValue);
  const value = normalizeSelectedOptionValues(question, [optionValue])[0];
  if (value === undefined) return draft ?? {};
  const selected = normalizeSelectedOptionValues(question, draft?.selectedOptionValues);
  return { ...draft, selectedOptionValues: selected.includes(value) ? [] : [value] };
}

export function buildPendingUserInputAnswers(
  questions: ReadonlyArray<ThreadUserInputQuestion>,
  drafts: Record<string, PendingUserInputDraftAnswer>,
  options: AnswerOptions = {},
): Record<string, string | ReadonlyArray<string>> | null {
  const answers: Record<string, string | ReadonlyArray<string>> = {};
  for (const question of questions) {
    const answer = resolvePendingUserInputAnswer(question, drafts[question.id], options);
    if (answer === null) return null;
    answers[question.id] = answer;
  }
  return answers;
}

/** `questionAttachmentDraftKey`: the environment, the encoded thread, then the encoded question. */
const QUESTION_DRAFT_KEY = /^(.+?):question-(%22.+?%22)-(%5B.+%5D)$/;
const decodeQuestionIds = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Tuple([Schema.String, Schema.Tuple([Schema.String, Schema.String])]),
  ),
);

/**
 * Answers in progress live in memory. A typed one is also the text of its question's saved draft,
 * which outlives the app; this puts it back unless the question was edited since.
 */
export function withSavedTypedAnswers(
  answers: Readonly<Record<string, Record<string, PendingUserInputDraftAnswer>>>,
  savedDrafts: Readonly<Record<string, { readonly text: string }>>,
): Record<string, Record<string, PendingUserInputDraftAnswer>> {
  const restored = { ...answers };
  for (const [key, { text }] of Object.entries(savedDrafts)) {
    const [, environmentId, thread, question] = QUESTION_DRAFT_KEY.exec(key) ?? [];
    if (!text || environmentId === undefined) continue;
    const ids = decodeQuestionIds(`[${decodeURIComponent(`${thread},${question}`)}]`);
    if (Option.isNone(ids)) continue;
    const [threadId, [requestId, questionId]] = ids.value;
    const requestKey = userInputDraftKey(environmentId, threadId, requestId);
    restored[requestKey] = { [questionId]: { customAnswer: text }, ...restored[requestKey] };
  }
  return restored;
}
