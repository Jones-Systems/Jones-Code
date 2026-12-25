import { requireNativeModule } from "expo";
import * as Notifications from "expo-notifications";

type TokenLookup = Promise<Notifications.DevicePushToken>;

let lookup: TokenLookup | null = null;
/** Expo hands every caller its running lookup, which iOS never answers once pushes are off. */
let expoWaitsForever = false;

function startLookup(): TokenLookup {
  if (!expoWaitsForever) return Notifications.getDevicePushTokenAsync();
  expoWaitsForever = false;
  // Asking Expo's native module itself starts a new one, and fails the one Expo waits for.
  return requireNativeModule<{ getDevicePushTokenAsync: () => Promise<string> }>(
    "ExpoPushTokenManager",
  )
    .getDevicePushTokenAsync()
    .then((data) => ({ type: "ios", data }));
}

/** Turns pushes on for this phone and gives its token. */
export function lookUpNativePushToken(): TokenLookup {
  if (lookup !== null) return lookup;
  const started = startLookup().finally(() => {
    if (lookup === started) lookup = null;
  });
  lookup = started;
  return started;
}

/**
 * Turns pushes off on an iPhone and removes the alerts already shown. Needs no connection or
 * sign-in: the relay drops the old token once Apple reports it unregistered. Android needs nothing
 * here, because its message service ignores an account that is no longer configured.
 */
export async function turnNativePushesOff(): Promise<void> {
  if (lookup !== null) expoWaitsForever = true;
  lookup = null;
  await Promise.all([
    Notifications.unregisterForNotificationsAsync(),
    Notifications.dismissAllNotificationsAsync(),
  ]);
}
