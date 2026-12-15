import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { AttentionNotificationDock } from "./AttentionNotificationDock";
import { getAttentionPanelBridge } from "./attentionPanelBridge";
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
  const bridge = getAttentionPanelBridge();
  const [panelFailed, setPanelFailed] = useState(false);
  const popoutCount = popout.entries.length;
  const wantsPanel = popoutCount > 0;

  const openThread = (target: { readonly environmentId: string; readonly threadId: string }) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: target.environmentId, threadId: target.threadId },
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens and closes the desktop pop-out window as requests are popped out and docked back
  useEffect(() => {
    if (bridge === null) return;
    if (!wantsPanel) {
      // Also covers a window left open by an earlier session of this one.
      void bridge.closeAttentionPanel().catch(() => {});
      return;
    }
    let cancelled = false;
    void bridge
      .openAttentionPanel()
      .then((opened) => {
        if (!cancelled) setPanelFailed(!opened);
      })
      .catch(() => {
        if (!cancelled) setPanelFailed(true);
      });
    return () => {
      cancelled = true;
      // The next pop-out starts from a fresh attempt rather than the last one's failure.
      setPanelFailed(false);
    };
  }, [bridge, wantsPanel]);

  // The pop-out window asks this one to open a thread.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to thread-open requests from the pop-out window for the mounted lifetime
  useEffect(() => bridge?.onFocusThread(openThread), [bridge, openThread]);

  const onOpenThread = (entry: AttentionEntry) => {
    if (entry.threadId !== null) openThread({ ...entry, threadId: entry.threadId });
  };
  const popoutFloatsHere = bridge === null || panelFailed;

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
      {popoutFloatsHere ? (
        <AttentionNotificationDock
          entries={popout.entries}
          surface="popout"
          layout="floating-top"
          tombstones={popout.tombstones}
          onOpenThread={onOpenThread}
          onTogglePopout={popout.dockBack}
          onHide={popout.hide}
          onDismissTombstone={popout.dismissTombstone}
          destructive={guardHolds}
        />
      ) : null}
    </>
  );
}
