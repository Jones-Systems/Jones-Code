import {
  getSuperwhisperTargetKey,
  type SuperwhisperDeliveryPayload,
  type SuperwhisperQuestionTarget,
} from "@t3tools/contracts/jones/superwhisper";
import { supportsUserResponseAnswerNotes } from "@t3tools/contracts/jones/userResponseRequest";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import type { AnyRouter } from "@tanstack/react-router";
import { msg } from "gt-react";
import { toastManager } from "../../components/ui/toast";
import { flushComposerDraftStorage, useComposerDraftStore } from "../../composerDraftStore";
import { m } from "../i18n/messages";
import { carryDisplacedCustomAnswerIntoPrompt } from "../../pendingUserInput";
import { usePendingUserInputAnswers } from "../../questionAttachments";
import { setPendingUserInputCustomAnswer } from "../questionAnswer/pendingAnswers";
import { unansweredQuestionIndexes } from "../questionAnswer/realAnswers";
import type { RespondToUserInput } from "../questionAnswer/submitUserInputResponse";
import { recordDeliveryStep } from "./captureRecords";
import {
  finishQuestionFill,
  readQuestionAnswers,
  withPendingQuestionRequest,
  type QuestionFill,
} from "./finishQuestionFill";
import { holdQuestionDraftForReview } from "./questionCaptures";
import { settleQuestionCapture, useQuestionMarks } from "./questionMarks";
import { splitTranscript } from "./splitTranscript";
import {
  archivedThreadText,
  deletedThreadText,
  interruptedSendText,
} from "./superwhisperPresentation";
import { superwhisperTargetToast } from "./SuperwhisperToastLink";
import { useSuperwhisperStore } from "./superwhisperStore";

export type QuestionDelivery = SuperwhisperDeliveryPayload & {
  readonly target: SuperwhisperQuestionTarget;
};

export function isQuestionDelivery(
  delivery: SuperwhisperDeliveryPayload,
): delivery is QuestionDelivery {
  return delivery.target.kind === "question";
}

/** Puts a recording into the questions it answers, and sends them if that was all they needed. */
export async function deliverQuestionTranscript(
  delivery: QuestionDelivery,
  {
    router,
    respondToUserInput,
  }: { readonly router: AnyRouter; readonly respondToUserInput: RespondToUserInput },
): Promise<void> {
  const { target, armId, folderId, deliveryId } = delivery;
  const recorder = useSuperwhisperStore.getState();
  const entry = useQuestionMarks.getState().entries[getSuperwhisperTargetKey(target)];
  const verifiedMarks =
    entry?.armId === armId &&
    entry.marks[0]?.questionId === target.questionId &&
    entry.marks.every((mark, i) => i === 0 || mark.pressedAt >= entry.marks[i - 1]!.pressedAt);
  // Only the starting question is known when the capture's own marks are gone.
  const marks = verifiedMarks ? entry.marks : [{ questionId: target.questionId, pressedAt: 0 }];

  const fill = await withPendingQuestionRequest(
    target,
    ({ ref, request, loaded, removed }): QuestionFill | null => {
      if (recorder.isDeliveryBlocked(delivery)) return null;
      const warn = (title: string, description?: string) =>
        toastManager.add(
          superwhisperTargetToast({
            type: "warning",
            title,
            description,
            router,
            target: removed ? null : ref,
            fallbackLabel: target.label,
          }),
        );
      if (!delivery.text.trim()) {
        warn(m(msg("Superwhisper returned an empty transcript")));
        return null;
      }
      if (recorder.isDuplicateAutoSentFolder(folderId, deliveryId)) {
        warn(
          m(msg("Couldn't send Superwhisper recording")),
          m(msg("No message was sent. The recording is still available in Superwhisper.")),
        );
        return null;
      }
      if (removed === "deleted") {
        warn(...deletedThreadText());
        return null;
      }
      // After a reload the desktop repeats a delivery whose receipt it never saw.
      const replayed = recorder.isRecordedAutoSentDelivery(folderId, deliveryId);
      const { textByQuestionId, mode } = splitTranscript(delivery, marks);
      // An archived thread keeps its questions, but an answer would set it to work again.
      const answerable =
        request !== null && !removed && request.responseCapability !== "not_resumable";
      const answers: Record<string, string> = {};
      const unplaced = new Set<string>();
      if (request && answerable) {
        const key = userInputDraftKey(ref.environmentId, ref.threadId, request.requestId);
        const shown = readQuestionAnswers(ref, request).activePendingDraftAnswers;
        const notes = supportsUserResponseAnswerNotes(request.responseCapability);
        const stored = { ...usePendingUserInputAnswers.getState()[key] };
        for (const [questionId, text] of textByQuestionId) {
          const question = request.questions.find(({ id }) => id === questionId);
          if (!question || question.allowCustomAnswer === false) {
            unplaced.add(text);
            continue;
          }
          const existing = shown[questionId]?.customAnswer ?? "";
          const answer =
            replayed && existing.includes(text)
              ? existing
              : carryDisplacedCustomAnswerIntoPrompt(existing, text);
          stored[questionId] = setPendingUserInputCustomAnswer(
            question,
            stored[questionId],
            answer,
            { notes },
          );
          answers[questionId] = answer;
        }
        const unansweredIds = new Set(
          unansweredQuestionIndexes(request, shown).map((index) => request.questions[index]!.id),
        );
        // A question that was pressed but got no words may still hold an earlier answer.
        const keptEarlierAnswer = marks.some(
          ({ questionId }) => !textByQuestionId.has(questionId) && !unansweredIds.has(questionId),
        );
        if (
          !verifiedMarks ||
          mode === "shared" ||
          mode === "unverified" ||
          unplaced.size > 0 ||
          keptEarlierAnswer
        ) {
          holdQuestionDraftForReview(key);
        }
        usePendingUserInputAnswers.setState({ [key]: stored });
      } else {
        // Every part, in order, is the whole recording once the questions are gone.
        unplaced.add(delivery.text);
      }
      if (replayed && !answerable) {
        // Its answer may have been sent, or the question may have gone without it.
        warn(...interruptedSendText());
      } else if (unplaced.size > 0 && !replayed) {
        const drafts = useComposerDraftStore.getState();
        drafts.setPrompt(
          ref,
          [...unplaced].reduce(
            carryDisplacedCustomAnswerIntoPrompt,
            drafts.getComposerDraft(ref)?.prompt ?? "",
          ),
        );
        flushComposerDraftStorage();
        warn(
          m(msg("Superwhisper recording kept in draft")),
          removed
            ? archivedThreadText()
            : answerable
              ? m(msg("A question it was for doesn't take a written answer."))
              : loaded
                ? m(msg("The question is no longer waiting for an answer."))
                : m(msg("The question couldn't be loaded.")),
        );
      }
      recorder.recordAutoSentFolder(folderId, deliveryId);
      recordDeliveryStep(delivery, "sending");
      return Object.keys(answers).length === 0
        ? null
        : {
            environmentId: ref.environmentId,
            threadId: ref.threadId,
            requestId: target.requestId,
            answers,
            shared: mode === "shared",
            label: target.label,
          };
    },
  );
  if (recorder.isDeliveryBlocked(delivery)) return;
  try {
    if (fill === null) return;
    await finishQuestionFill(fill, { router, respondToUserInput });
  } finally {
    settleQuestionCapture(armId);
  }
}
