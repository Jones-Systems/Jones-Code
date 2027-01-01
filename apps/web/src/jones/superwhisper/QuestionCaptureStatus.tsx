import type { SuperwhisperQuestionTarget } from "@t3tools/contracts/jones/superwhisper";
import { part, plural, useGT, useLocale } from "gt-react";
import { Button } from "../../components/ui/button";
import { toggleSuperwhisperTarget } from "./armSuperwhisperTarget";
import { isQuestionCaptureActive, useQuestionCapture } from "./questionCaptures";

/** Says which questions the recording answers, and what still keeps the request from sending. */
export function QuestionCaptureStatus({
  id,
  target,
  questionIds,
  unanswered,
  showCancel,
}: {
  id: string;
  target: SuperwhisperQuestionTarget;
  questionIds: ReadonlyArray<string>;
  /** Indexes of questions without a real answer yet. */
  unanswered: ReadonlyArray<number>;
  /** The open question takes only a choice, so it has no recorder button to cancel from. */
  showCancel: boolean;
}) {
  const gt = useGT();
  const list = new Intl.ListFormat(useLocale());
  const capture = useQuestionCapture(target);
  if (!isQuestionCaptureActive(capture)) return null;
  const covered = new Set(capture.marks.map(({ questionId }) => questionId));
  const numbers = (indexes: ReadonlyArray<number>) => list.format(indexes.map((i) => `${i + 1}`));
  const coveredIndexes = questionIds.flatMap((questionId, i) =>
    covered.has(questionId) ? [i] : [],
  );
  const left = unanswered.filter((i) => !covered.has(questionIds[i]!));
  const questions = numbers(coveredIndexes);
  const missing = numbers(left);
  const count = coveredIndexes.length;
  const phase =
    capture.phase === "bound"
      ? gt`Recording…`
      : capture.phase === "stabilizing"
        ? gt`Post-processing…`
        : capture.phase === "delivering"
          ? gt`Adding the recording…`
          : capture.phase === "cancelling"
            ? gt`Cancelling…`
            : gt`Waiting for your recording…`;
  return (
    <div
      id={id}
      role="status"
      data-slot="question-capture-status"
      className="space-y-0.5 text-xs text-muted-foreground"
    >
      <p>
        <span className="font-medium text-destructive">{phase}</span>{" "}
        {questionIds.length > 1 && count > 0
          ? gt`${plural(
              { count },
              {
                one: part`Answers question ${{ questions }}.`,
                other: part`Answers questions ${{ questions }}.`,
              },
            )}`
          : null}
      </p>
      <p>
        {left.length > 0
          ? gt`Can't send yet. Still to answer: ${{ missing }}.`
          : gt`Sends when the recording arrives.`}
      </p>
      {showCancel ? (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={capture.phase === "cancelling" || capture.phase === "delivering"}
          onClick={() => toggleSuperwhisperTarget(target)}
        >
          {gt`Cancel recording`}
        </Button>
      ) : null}
    </div>
  );
}
