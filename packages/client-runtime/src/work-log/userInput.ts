import { type UserInputAttachmentAnswerPayload } from "@t3tools/contracts";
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

function labelForOptionValue(
  value: string,
  options?: ReadonlyArray<QuestionOptionLabelSource>,
): string | undefined {
  if (!options) return undefined;
  const match = options.find((option) => option.value === value);
  return match?.label || undefined;
}

export function getQuestionAnswerText(
  value: unknown,
  options?: ReadonlyArray<QuestionOptionLabelSource>,
): string {
  // Answers holding context chips are stored in provider form.
  if (typeof value === "string") {
    return labelForOptionValue(value, options) ?? composerContextProviderTextForDisplay(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => getQuestionAnswerText(entry, options))
      .filter(Boolean)
      .join(", ");
  }
  const nested = record(value);
  return nested ? getQuestionAnswerText(nested.answers, options) : "";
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
  const optionsByQuestionId = questions
    ? new Map(questions.map((question) => [question.id, question.options]))
    : undefined;
  const answers = Object.entries(answer.answers)
    .map(([questionId, value]) =>
      getQuestionAnswerText(value, optionsByQuestionId?.get(questionId)),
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
