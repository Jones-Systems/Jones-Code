import { createPageSaveConnection } from "@t3tools/client-runtime/jones/idlePageSaves";
import type { NetworkPath } from "app-t3platform";

import { currentNetworkPath, onNetworkPathChange } from "../../platform/deviceSignals.ts";

// This app reads an interface name but no cost, so a path it cannot name may be cellular.
const isUnmetered = ({ kind }: NetworkPath) => kind === "wifi" || kind === "wired";

/** This phone's connection, for background page saves. */
export const pageSaveConnection = createPageSaveConnection({
  allowsBackgroundSaves: async () => isUnmetered(currentNetworkPath()),
  onChange: (listener) => onNetworkPathChange((path) => listener(isUnmetered(path))),
});
