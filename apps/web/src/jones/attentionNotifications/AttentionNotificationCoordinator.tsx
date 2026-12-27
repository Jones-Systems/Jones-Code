import { useNavigate } from "@tanstack/react-router";
import { AttentionNotificationDock } from "./AttentionNotificationDock";
import type { AttentionEntry } from "./attentionStack";
import { useGuardHoldHandlers } from "./guardHoldActions";
import { useGuardHoldDesktopNotifications } from "./guardHoldNotifications";
import { useAttentionStack, useAttentionSurface } from "./useAttentionStack";

export function AttentionNotificationCoordinator() {
  const navigate = useNavigate();
  const stack = useAttentionStack();
  const dock = useAttentionSurface(stack);
  const guardHolds = useGuardHoldHandlers();
  useGuardHoldDesktopNotifications(stack.entries);
  const openThread = (target: { readonly environmentId: string; readonly threadId: string }) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: target.environmentId, threadId: target.threadId },
    });
  };

  const onOpenThread = (entry: AttentionEntry) => {
    if (entry.threadId !== null) openThread({ ...entry, threadId: entry.threadId });
  };
  return (
    <AttentionNotificationDock
      entries={dock.entries}
      tombstones={dock.tombstones}
      onOpenThread={onOpenThread}
      onHide={dock.hide}
      onDismissTombstone={dock.dismissTombstone}
      destructive={guardHolds}
    />
  );
}
