import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { newestUserActionMark } from "@t3tools/shared/agentAwareness";
import * as DateTime from "effect/DateTime";

type Waits = Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest" | "pendingBackgroundTasks">;

/** The card or background task a thread itself waits on the user for. */
export function ownWaitId(thread: Waits): string | null {
  const request = thread.pendingRuntimeRequest;
  if (request !== null && request.kind !== "auth_refresh") return request.id;
  return newestUserActionMark(thread.pendingBackgroundTasks)?.id ?? null;
}

/**
 * When a wait began. Phones key alerts by this time, and the thread's own time moves with later
 * events, so using that rang again for the same wait after a restart. Undated marks have none.
 */
export function waitStartedAt(thread: Waits, waitId: string | null): string | null {
  const request = thread.pendingRuntimeRequest;
  if (request !== null && request.id === waitId) return DateTime.formatIso(request.createdAt);
  const mark = newestUserActionMark(thread.pendingBackgroundTasks);
  return mark !== null && mark.id === waitId ? mark.at : null;
}
