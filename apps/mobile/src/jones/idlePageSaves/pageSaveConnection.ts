import { createPageSaveConnection } from "@t3tools/client-runtime/jones/idlePageSaves";
import * as Network from "expo-network";

import { isUnmetered } from "./unmeteredConnection";

/** This phone's connection, for background page saves. Loads the native module. */
export const pageSaveConnection = createPageSaveConnection({
  allowsBackgroundSaves: () => Network.getNetworkStateAsync().then(isUnmetered),
  onChange: (listener) => {
    const subscription = Network.addNetworkStateListener((state) => listener(isUnmetered(state)));
    return () => subscription.remove();
  },
});
