import type { PendingUserInput } from "../../session-logic";
import { normalizeSelectedOptionValues, type PendingUserInputDraftAnswer } from "./pendingAnswers";

/**
 * Questions without text, a choice or a ready attachment. Stricter than a manual Send, which
 * lets an untouched optional question through.
 */
export function unansweredQuestionIndexes(
  request: Pick<PendingUserInput, "questions">,
  drafts: Readonly<Record<string, PendingUserInputDraftAnswer>>,
): number[] {
  return request.questions.flatMap((question, index) => {
    const draft = drafts[question.id];
    const answered =
      !draft?.attachmentsBlocked &&
      ((question.allowCustomAnswer !== false && Boolean(draft?.customAnswer?.trim())) ||
        normalizeSelectedOptionValues(question, draft?.selectedOptionValues).length > 0 ||
        (draft?.attachmentCount ?? 0) > 0);
    return answered ? [] : [index];
  });
}
