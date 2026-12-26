import type { AnyRouter } from "@tanstack/react-router";
import {
  getSuperwhisperTargetKey,
  type SuperwhisperQuestionTarget,
} from "@t3tools/contracts/jones/superwhisper";
import { armSuperwhisperTarget, toggleSuperwhisperTarget } from "./armSuperwhisperTarget";
import { useQuestionCaptures } from "./questionCaptures";
import { MAX_QUESTION_MARKS, setQuestionMarks } from "./questionMarks";
import { useSuperwhisperStore } from "./superwhisperStore";

/** The recorder button on one question: start here, move here, or take this question back out. */
export function pressQuestionCapture(
  target: SuperwhisperQuestionTarget,
  router?: AnyRouter,
  pressedAt = Date.now(),
) {
  const key = getSuperwhisperTargetKey(target);
  const mark = { questionId: target.questionId, pressedAt };
  const capture = useQuestionCaptures.getState().captures[key];
  if (!capture) {
    setQuestionMarks(key, { armId: null, marks: [mark] });
    void armSuperwhisperTarget(target, router);
    return;
  }
  const { phase, marks } = capture;
  if (phase === "cancelling" || phase === "delivering" || phase === "settled") return;
  const armId = useSuperwhisperStore.getState().armIdByTargetKey[key] ?? null;
  if (marks.at(-1)?.questionId !== target.questionId) {
    // The recording has ended, so there is no speech left for another question.
    if (phase === "stabilizing" || marks.length >= MAX_QUESTION_MARKS) return;
    setQuestionMarks(key, { armId, marks: [...marks, mark] });
  } else if (marks.length > 1) {
    setQuestionMarks(key, { armId, marks: marks.slice(0, -1) });
  } else {
    toggleSuperwhisperTarget(target, router);
  }
}
