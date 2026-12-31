import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useLayoutEffect } from "react";
import { create } from "zustand";

import type { PopoutSlotName } from "./popoutSlots";

/** Key of the thread the left gutter's workspace shows; the slot store alone does not know it. */
const useLeftWorkspaceThread = create<{ readonly key: string | null }>(() => ({ key: null }));

/**
 * Whether the left gutter's workspace already shows this thread. A Workstream and the profile
 * holding it can stand side by side and pick the same thread, which has one live chat: the left
 * gutter keeps it and the right one parks.
 */
export function useShownInLeftWorkspace(
  slot: PopoutSlotName,
  threadRef: ScopedThreadRef | null,
): boolean {
  const key = threadRef && scopedThreadKey(threadRef);
  const shared = useLeftWorkspaceThread(
    (state) => slot === "right" && key !== null && state.key === key,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publishes the mounted left workspace's thread before paint, and withdraws it when that pane leaves.
  useLayoutEffect(() => {
    if (slot !== "left") return undefined;
    useLeftWorkspaceThread.setState({ key });
    return () => useLeftWorkspaceThread.setState({ key: null });
  }, [slot, key]);
  return shared;
}
