import { useNavigate } from "@tanstack/react-router";

import { AttentionNotificationDock } from "./AttentionNotificationDock";
import { AttentionPanelWindow } from "./AttentionPanelWindow";
import type { AttentionEntry } from "./attentionStack";
import { useGuardHoldHandlers } from "./guardHoldActions";
import { useGuardHoldDesktopNotifications } from "./guardHoldNotifications";
import { useAttentionStack, useAttentionSurface } from "./useAttentionStack";

/**
 * Mounts the notification stack in the main window: the floating dock for questions waiting
 * elsewhere than the open thread, and the pop-out for requests the user popped out. On desktop
 * the pop-out is a small always-on-top window of its own; in a browser, or when that window
 * cannot open, it floats at the top of this page and stays put across navigation.
 */
export function AttentionNotificationCoordinator() {
  const navigate = useNavigate();
  const stack = useAttentionStack();
  const dock = useAttentionSurface(stack, "dock");
  const popout = useAttentionSurface(stack, "popout");
  const guardHolds = useGuardHoldHandlers();
  useGuardHoldDesktopNotifications(stack.entries);
  const onOpenThread = (entry: AttentionEntry) => {
    if (entry.threadId === null) return;
    void window.desktopBridge?.revealWindow();
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: entry.environmentId, threadId: entry.threadId },
    });
  };

  return (
    <>
      <AttentionNotificationDock
        entries={dock.entries}
        surface="dock"
        tombstones={dock.tombstones}
        onOpenThread={onOpenThread}
        onTogglePopout={dock.popOut}
        onHide={dock.hide}
        onDismissTombstone={dock.dismissTombstone}
        destructive={guardHolds}
      />
      <AttentionPanelWindow active={popout.entries.length > 0}>
        {(layout) => (
          <AttentionNotificationDock
            entries={popout.entries}
            surface="popout"
            layout={layout}
            tombstones={popout.tombstones}
            onOpenThread={onOpenThread}
            onTogglePopout={popout.dockBack}
            onHide={popout.hide}
            onDismissTombstone={popout.dismissTombstone}
            destructive={guardHolds}
          />
        )}
      </AttentionPanelWindow>
    </>
  );
}
