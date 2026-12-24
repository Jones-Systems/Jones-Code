import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";

/** The fields of a pending input request that decide which one a client shows first. */
export interface PendingUserInputPriorityInput {
  readonly requestId: string;
  readonly questions: ReadonlyArray<{ readonly id: string }>;
  readonly responseCapability: OrchestrationV2RuntimeRequest["responseCapability"]["type"];
}

/** A checkout recovery request holds a new turn before its thread can start. */
function isCheckoutRecoveryUserInput(
  request: Pick<PendingUserInputPriorityInput, "requestId" | "questions">,
): boolean {
  return (
    request.requestId.startsWith("checkout-recovery:") ||
    request.questions.some((question) => question.id === "checkout-recovery")
  );
}

/**
 * Lower shows first: checkout recovery blocks the thread from starting, a live request pauses a
 * running turn, a message request waits without blocking, and a request that can no longer resume
 * comes last.
 */
export function pendingUserInputPriority(request: PendingUserInputPriorityInput): number {
  if (isCheckoutRecoveryUserInput(request)) return 0;
  switch (request.responseCapability) {
    case "live":
      return 1;
    case "message":
      return 2;
    default:
      return 3;
  }
}

/** Orders requests by priority, then oldest first within the same priority. */
export function sortPendingUserInputs<
  Request extends PendingUserInputPriorityInput & { readonly createdAt: string },
>(requests: ReadonlyArray<Request>): Request[] {
  return [...requests].sort(
    (left, right) =>
      pendingUserInputPriority(left) - pendingUserInputPriority(right) ||
      left.createdAt.localeCompare(right.createdAt),
  );
}
