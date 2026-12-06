import {
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { composerContextProviderTextForDisplay } from "@t3tools/shared/composerContextReferences";

export interface QuestionOptionLabelSource {
  readonly label: string;
  readonly value?: string | undefined;
}

export interface QuestionLabelSource {
  readonly id: string;
  readonly options?: ReadonlyArray<QuestionOptionLabelSource> | undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

type AnsweredQuestion = Pick<OrchestrationV2UserInputQuestion, "id" | "options">;

export function userInputRequestQuestions(
  item: OrchestrationV2TurnItem | undefined,
): ReadonlyArray<AnsweredQuestion> | undefined {
  return item?.type === "user_input_request" ? item.questions : undefined;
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

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}

export function getQuestionAnswerPreview(
  answer: UserInputAttachmentAnswerPayload,
  questions?: ReadonlyArray<QuestionLabelSource>,
): string {
  const answers = Object.entries(answer.answers)
    .map(([questionId, value]) =>
      getQuestionAnswerText(
        value,
        questions?.find((question) => question.id === questionId),
      ),
    )
    .filter(Boolean);
  const attachments = Object.values(answer.attachmentsByQuestionId)
    .flat()
    .map((attachment) => attachment.name);
  return (
    answers.length > 0
      ? answers.join(" · ")
      : attachments.length > 0
        ? attachments.join(", ")
        : Object.values(answer.questionTextById ?? {}).join(" · ")
  )
    .replace(/\s+/g, " ")
    .trim();
}

export function hasQuestionAnswer(answer: UserInputAttachmentAnswerPayload): boolean {
  return (
    Object.values(answer.answers).some((value) => getQuestionAnswerText(value)) ||
    Object.values(answer.attachmentsByQuestionId).some((attachments) => attachments.length > 0)
  );
}
