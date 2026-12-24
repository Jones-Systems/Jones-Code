import type {
  ActiveThreadExpectedPosition,
} from "@t3tools/contracts/jones/activeThreadExpectedPosition";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

export function matchesExpectedActivePosition(
  thread: Pick<OrchestrationV2AppThread, "activeOrderKey" | "createdAt" | "unsettledAt">,
  expected: ActiveThreadExpectedPosition,
): boolean {
  if ((thread.activeOrderKey ?? null) !== expected.orderKey) return false;
  return (
    expected.orderKey !== null ||
    expected.anchorEpochMs ===
      Math.max(
        0,
        DateTime.toEpochMillis(thread.createdAt),
        thread.unsettledAt == null ? 0 : DateTime.toEpochMillis(thread.unsettledAt),
      )
  );
}
