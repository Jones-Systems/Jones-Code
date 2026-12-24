import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";

type DispatchRequest = Pick<
  OrchestrationV2RuntimeRequest,
  "kind" | "status" | "responseCapability"
>;

export function approvalRedirectTarget<Approval>(
  approvals: readonly Approval[],
  hasPendingInput: boolean,
): Approval | null {
  return hasPendingInput ? null : (approvals[0] ?? null);
}

export function liveInputForcesQueue(busy: boolean, requests: readonly DispatchRequest[]): boolean {
  return (
    busy &&
    requests.some(
      (request) =>
        request.kind === "user_input" &&
        request.status === "pending" &&
        request.responseCapability.type === "live",
    )
  );
}

export function resolveQuestionAwareDispatchMode(input: {
  readonly busy: boolean;
  readonly setupRunning: boolean;
  readonly followUpAction: ComposerDispatchMode;
  readonly requests: readonly DispatchRequest[];
}): "queue" | "auto" | null {
  // Steering can cancel the provider call that owns a live question. Queue the
  // ordinary message without answering or dismissing that request.
  if (liveInputForcesQueue(input.busy, input.requests)) return "queue";
  return input.setupRunning
    ? "queue"
    : input.followUpAction === "auto"
      ? null
      : input.followUpAction === "queue"
        ? "queue"
        : "auto";
}
