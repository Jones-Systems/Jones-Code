import { useEffect } from "react";

import { AttentionNotificationDock } from "./AttentionNotificationDock";
import { getAttentionPanelBridge } from "./attentionPanelBridge";
import type { AttentionEntry } from "./attentionStack";
import { useGuardHoldHandlers } from "./guardHoldActions";
import { useAnswerDraftBridge, useAttentionStack } from "./useAttentionStack";

/**
 * The root of the desktop pop-out window: only the requests popped out to it, filling the
 * window. Opening a thread, or docking a request back, is handled here; the main window follows.
 * Closing the window docks everything back, so no question is left answerable nowhere.
 */
export function AttentionPanelWindow() {
  useAnswerDraftBridge();
  const stack = useAttentionStack("popout");
  const { entries, dockBack } = stack;
  const guardHolds = useGuardHoldHandlers();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- returns popped-out requests to the main window when this window goes away
  useEffect(() => {
    const returnAll = () => {
      for (const entry of entries) dockBack(entry);
    };
    window.addEventListener("pagehide", returnAll);
    return () => window.removeEventListener("pagehide", returnAll);
  }, [dockBack, entries]);

  const onOpenThread = (entry: AttentionEntry) => {
    if (entry.threadId === null) return;
    void getAttentionPanelBridge()?.focusMainThread({
      environmentId: entry.environmentId,
      threadId: entry.threadId,
    });
  };

  return (
    <main
      data-slot="attention-panel-window"
      className="flex h-dvh w-dvw min-h-0 flex-col bg-background"
    >
      <AttentionNotificationDock
        entries={entries}
        surface="popout"
        layout="fill"
        tombstones={stack.tombstones}
        onOpenThread={onOpenThread}
        onTogglePopout={stack.dockBack}
        onHide={stack.hide}
        onDismissTombstone={stack.dismissTombstone}
        destructive={guardHolds}
      />
    </main>
  );
}
