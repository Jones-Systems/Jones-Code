import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";

/**
 * The server thread the main chat has mounted, or `null` for a draft or a page without one.
 * It is the shown thread, not the location: Settings and Usage keep the thread they opened over
 * mounted, and a pop-out of that thread must stay parked while it is.
 */
export function useMainThreadRef(): ScopedThreadRef | null {
  const { shownTarget } = useShownThreadRouteTarget();
  return shownTarget?.kind === "server" ? shownTarget.threadRef : null;
}
