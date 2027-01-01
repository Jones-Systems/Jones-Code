import { useRouter } from "@tanstack/react-router";
import type { SuperwhisperQuestionTarget } from "@t3tools/contracts/jones/superwhisper";
import { useGT } from "gt-react";
import { AudioLinesIcon } from "lucide-react";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { pressQuestionCapture, questionCaptureTargets } from "./pressQuestionCapture";
import { useQuestionCapture, useQuestionCaptures } from "./questionCaptures";

export function useQuestionCaptureSupported() {
  return useQuestionCaptures((state) => state.supported);
}

/** Records an answer for this question, or moves a running recording on to it. */
export function QuestionSuperwhisperButton({
  target,
  disabled,
}: {
  target: SuperwhisperQuestionTarget;
  disabled: boolean;
}) {
  const gt = useGT();
  const router = useRouter();
  const capture = useQuestionCapture(target);
  const phase = capture?.phase;
  const current = capture?.marks.at(-1)?.questionId === target.questionId;
  const covered = capture?.marks.some(({ questionId }) => questionId === target.questionId);
  const finishing = phase === "delivering" || phase === "settled";
  const label = !capture
    ? gt`Answer with Superwhisper`
    : finishing
      ? gt`Adding the Superwhisper recording`
      : phase === "cancelling"
        ? gt`Cancelling Superwhisper capture`
        : current
          ? capture.marks.length > 1
            ? gt`Superwhisper is answering this question. Click to take it back out.`
            : phase === "stabilizing"
              ? gt`Waiting for the full transcript. Click to not send it.`
              : gt`Superwhisper is answering this question. Click to cancel.`
          : phase === "stabilizing"
            ? covered
              ? gt`The recording covers this question`
              : gt`The recording has ended`
            : covered
              ? gt`The recording covers this question. Click to answer more of it from here.`
              : gt`Answer this one from here`;
  const unavailable =
    disabled || finishing || phase === "cancelling" || (phase === "stabilizing" && !current);
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <span className="inline-flex shrink-0">
          <Button
            type="button"
            size="icon-sm"
            variant={capture && current ? "destructive" : "ghost"}
            aria-label={label}
            aria-pressed={covered === true}
            disabled={unavailable}
            data-question-capture={
              capture ? (current ? "current" : covered ? "covered" : "available") : "idle"
            }
            ref={(button) => {
              if (!button) return;
              questionCaptureTargets.set(button, target);
              return () => {
                questionCaptureTargets.delete(button);
              };
            }}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => pressQuestionCapture(target, router)}
          >
            {capture && current ? (
              <span aria-hidden className="size-2 rounded-xs bg-current" />
            ) : (
              <span className="relative inline-flex">
                <AudioLinesIcon className={covered ? "text-destructive" : undefined} />
                {covered ? (
                  <span
                    aria-hidden
                    className="absolute -end-1 -bottom-0.5 size-1.5 rounded-full bg-destructive"
                  />
                ) : null}
              </span>
            )}
          </Button>
        </span>
      }
    />
  );
}
