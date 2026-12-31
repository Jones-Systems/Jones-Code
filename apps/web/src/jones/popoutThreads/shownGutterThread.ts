import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useLayoutEffect } from "react";
import { create } from "zustand";

import type { PopoutSlotName } from "./popoutSlots";

/** Undefined until the mounted left workspace reports its pick, null when it has no thread. */
const useLeftWorkspaceThread = create<{ readonly key: string | null | undefined }>(() => ({
  key: undefined,
}));

/**
 * A Workstream and its profile can pick the same thread. The left workspace publishes its
 * pick before mounting the chat so the right can park in the same commit as the left mounts.
 * Otherwise both composers can mount even though only one makes it to the next paint.
 */
export function useWorkspaceChatParked(
  slot: PopoutSlotName,
  threadRef: ScopedThreadRef | null,
  otherWorkspaceMounted: boolean,
): boolean {
  const key = threadRef && scopedThreadKey(threadRef);
  const leftKey = useLeftWorkspaceThread((state) => state.key);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publishes the mounted left workspace's thread before paint, and withdraws it when that pane leaves.
  useLayoutEffect(() => {
    if (slot !== "left") return undefined;
    useLeftWorkspaceThread.setState({ key });
    return () => useLeftWorkspaceThread.setState({ key: undefined });
  }, [slot, key]);
  if (!otherWorkspaceMounted || key === null) return false;
  return slot === "left" ? leftKey !== key : leftKey === undefined || leftKey === key;
}
