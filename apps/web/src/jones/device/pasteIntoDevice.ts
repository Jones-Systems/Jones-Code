import type { DeviceStreamClient } from "@t3tools/client-runtime/device/stream";
import type { DevicePasteFailure } from "@t3tools/client-runtime/jones/device/simulator-paste";
import { msg } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { m } from "~/jones/i18n/messages";

const FAILURES: Record<DevicePasteFailure | "empty", string> = {
  empty: msg("Only text can be pasted into this device."),
  "too-long": msg("This text is too long to paste into this device."),
  unsupported: msg("This device does not support pasting."),
  disconnected: msg("Could not paste because the device is not connected. Try again."),
  rejected: msg("The simulator could not paste this text. Try again."),
  unanswered: msg("The simulator did not confirm the paste."),
};

/** Pastes into the device's focused field, and says so when the text did not get there. */
export async function pasteIntoDevice(client: DeviceStreamClient | null, text: string) {
  const failure = text ? await (client?.sendText(text) ?? "disconnected") : "empty";
  if (failure) toastManager.add({ type: "error", title: m(FAILURES[failure]) });
}
