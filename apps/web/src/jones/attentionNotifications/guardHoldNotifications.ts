import { createNotificationHandleRegistry } from "@t3tools/client-runtime/jones/attention-notifications";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { getClientSettings } from "../../hooks/useSettings";
import { hasDesktopNotifications, notificationTag } from "../../threadNotifications";
import type { AttentionEntry } from "./attentionStack";

function canShowDesktopNotification(): boolean {
  return (
    hasDesktopNotifications(getClientSettings().notificationMode) &&
    !(document.visibilityState === "visible" && document.hasFocus()) &&
    typeof Notification !== "undefined" &&
    Notification.permission === "granted"
  );
}

/**
 * Remembers which holds were already announced and the notification shown for each, so a hold is
 * announced once and its notification closes when the hold leaves.
 */
function createGuardHoldNotifier() {
  let seen = new Set<string>();
  const handles = createNotificationHandleRegistry<Notification>();
  return {
    observe(
      holds: ReadonlyArray<AttentionEntry>,
      show: (entry: AttentionEntry) => Notification | null,
    ): void {
      const keys = new Set(holds.map((entry) => entry.key));
      handles.closeWhere((key) => !keys.has(key));
      for (const entry of holds) {
        if (seen.has(entry.key)) continue;
        const notification = show(entry);
        if (notification !== null) handles.retain(entry.key, notification, undefined);
      }
      seen = keys;
    },
    closeAll(): void {
      handles.closeWhere(() => true);
    },
  };
}

/**
 * A desktop notification for each guard hold that arrives while the app is in the background,
 * closed as soon as the hold leaves the stack (answered here or elsewhere, expired, or
 * cancelled). Questions are announced by the thread notifications; holds have no thread status
 * of their own, so they are announced here. Mount once per main window.
 */
export function useGuardHoldDesktopNotifications(entries: ReadonlyArray<AttentionEntry>): void {
  const gt = useGT();
  const navigate = useNavigate();
  const [notifier] = useState(createGuardHoldNotifier);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- shows a desktop notification for each newly arrived hold and closes those whose hold left
  useEffect(() => {
    notifier.observe(
      entries.filter((entry) => entry.kind === "destructive"),
      (entry) => {
        if (!canShowDesktopNotification()) return null;
        try {
          const notification = new Notification(gt`Approve destructive work?`, {
            body: entry.title,
            tag: notificationTag(entry.key),
            silent: true,
          });
          const { environmentId, threadId } = entry;
          notification.addEventListener("click", () => {
            notification.close();
            window.focus();
            void window.desktopBridge?.revealWindow().catch(() => undefined);
            if (threadId === null) return;
            void navigate({
              to: "/$environmentId/$threadId",
              params: { environmentId, threadId },
            });
          });
          return notification;
        } catch {
          // Some browsers expose Notification but reject desktop presentation.
          return null;
        }
      },
    );
  }, [entries, gt, navigate, notifier]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes this window's hold notifications when it unmounts
  useEffect(() => () => notifier.closeAll(), [notifier]);
}
