import * as Network from "expo-network";

import { createUnmeteredGate } from "./unmeteredConnection";

/** Runs a task only on Wi-Fi or Ethernet without a data limit. Loads the native module. */
export const whenUnmetered = createUnmeteredGate(() => Network.getNetworkStateAsync());
