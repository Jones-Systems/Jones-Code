import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

const REASON_LIMIT = 2_000;

/**
 * What a requester is told when the run that received its request failed. The text names whether
 * the receiving agent ever started, because that decides what the requester can assume: a run
 * that failed before starting never saw the request, while one that failed later may have acted
 * on it.
 */
export function failedRunResult(
  run: Pick<OrchestrationV2Run, "startedAt" | "workStartedAt">,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): string {
  const error = turnItems.findLast((item) => item.type === "error");
  const reason =
    error?.type === "error"
      ? [error.title?.trim(), error.failure.message.trim()]
          .filter((part) => part !== undefined && part !== "")
          .join(": ")
          .slice(0, REASON_LIMIT)
      : "";
  const started = run.startedAt !== null || run.workStartedAt !== undefined;
  return [
    started
      ? "The receiving run failed before answering this request. The receiver may have acted on it before failing."
      : "The receiving run failed before it started, so the receiver never saw this request.",
    reason === "" ? "No failure reason was recorded." : `Reason: ${reason}`,
    "The request was dropped and was not retried. Check the receiving thread before sending it again.",
  ].join(" ");
}
