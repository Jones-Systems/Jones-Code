import type {
  OrchestrationV2UserInputQuestion,
  UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { composerContextProviderTextForDisplay } from "./composerContextReferences.ts";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export interface QuestionOptionLabelSource {
  readonly label: string;
  readonly value?: string | undefined;
}

export interface QuestionLabelSource {
  readonly id: string;
  readonly options?: ReadonlyArray<QuestionOptionLabelSource> | undefined;
}

/** A question, or its options as callers hand them over. */
type AnswerOptionSource =
  | ReadonlyArray<QuestionOptionLabelSource>
  | { readonly options?: ReadonlyArray<QuestionOptionLabelSource> | undefined };

// `in` leaves the optional-options object in both branches; the array test separates the two.
const isOptionList = (
  source: AnswerOptionSource,
): source is ReadonlyArray<QuestionOptionLabelSource> => Array.isArray(source);

function labelForOptionValue(
  value: string,
  source: AnswerOptionSource | undefined,
): string | undefined {
  if (!source) return undefined;
  const options = isOptionList(source) ? source : source.options;
  // Options with an explicit value were submitted as that value, not their label.
  return options?.find((option) => option.value === value)?.label || undefined;
}

export function getQuestionAnswerText(value: unknown, question?: AnswerOptionSource): string {
  // Answers holding context chips are stored in provider form.
  if (typeof value === "string") {
    return labelForOptionValue(value, question) ?? composerContextProviderTextForDisplay(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => getQuestionAnswerText(entry, question))
      .filter(Boolean)
      .join(", ");
  }
  const nested = record(value);
  return nested ? getQuestionAnswerText(nested.answers, question) : "";
}

/** Each answered question as an answered question card shows it. */
export function questionAnswerEntries(
  answer: UserInputAttachmentAnswerPayload,
  questions: readonly OrchestrationV2UserInputQuestion[] | undefined,
) {
  const ids = new Set([
    ...Object.keys(answer.questionTextById ?? {}),
    ...Object.keys(answer.answers),
    ...Object.keys(answer.attachmentsByQuestionId),
  ]);
  return Array.from(ids, (id) => {
    const question = questions?.find((candidate) => candidate.id === id);
    const value = answer.answers[id];
    return {
      id,
      question: answer.questionTextById?.[id] || question?.question,
      text: getQuestionAnswerText(value, question),
      // Shown as translated copy, not as the answer's own text.
      noneSelected: Boolean(
        question?.multiSelect && !question.required && Array.isArray(value) && value.length === 0,
      ),
      attachments: answer.attachmentsByQuestionId[id] ?? [],
    };
  });
}
