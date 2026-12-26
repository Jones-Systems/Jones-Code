import * as Notifications from "expo-notifications";

import { extractAgentNotificationDeepLink } from "../../features/agent-awareness/notificationPayload";

let threadOnScreen: string | null = null;
let watchingForeground = false;

async function dismissDeliveredAlerts(): Promise<void> {
  try {
    // Loaded on use, so notificationNavigation's own tests still run without react-native.
    const { isAppActive, subscribeAppActive } = await import("../../lib/appState");
    if (!watchingForeground) {
      watchingForeground = true;
      subscribeAppActive(() => void dismissDeliveredAlerts());
    }
    // iOS can start the app in the background, where nobody has seen the thread yet.
    const deepLink = threadOnScreen;
    if (deepLink === null || !isAppActive()) return;
    const delivered = await Notifications.getPresentedNotificationsAsync();
    await Promise.all(
      delivered
        .filter((notification) => extractAgentNotificationDeepLink({ notification }) === deepLink)
        .map(({ request }) => Notifications.dismissNotificationAsync(request.identifier)),
    );
  } catch (error) {
    console.warn("[notifications] could not remove a read thread's alerts", error);
  }
}

/** Takes the alerts of the thread on screen off the lock screen, now and on each return to the app. */
export function dismissReadThreadAlerts(deepLinkOnScreen: string | null): void {
  threadOnScreen = deepLinkOnScreen;
  void dismissDeliveredAlerts();
}
