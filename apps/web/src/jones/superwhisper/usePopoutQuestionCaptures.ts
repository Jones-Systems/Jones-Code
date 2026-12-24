import { useEffect, useEffectEvent } from "react";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { finishQuestionFill, trackTyping, type QuestionFill } from "./finishQuestionFill";
import { startQuestionCaptureFollower } from "./questionCaptureRelay";

/** Gives the pop-out window's question cards the recorder that lives in the main window. */
export function usePopoutQuestionCaptures() {
  const respondToUserInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  // No router: a toast link would navigate this window away from its questions.
  const finish = useEffectEvent((fill: QuestionFill, maySend: boolean) =>
    finishQuestionFill(fill, { respondToUserInput, maySend }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the main window's recorder for as long as the pop-out is open
  useEffect(() => {
    const stopFollowing = startQuestionCaptureFollower((fill, maySend) => finish(fill, maySend));
    const stopTyping = trackTyping();
    return () => {
      stopFollowing();
      stopTyping();
    };
  }, []);
}
