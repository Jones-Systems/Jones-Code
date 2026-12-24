import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";

export function pendingDecisionRequestIds(
  projection: Pick<OrchestrationV2ThreadProjection, "runtimeRequests">,
): ReadonlySet<RuntimeRequestId> {
  return new Set(
    projection.runtimeRequests
      .filter((request) => request.status === "pending")
      .map((request) => request.id),
  );
}
