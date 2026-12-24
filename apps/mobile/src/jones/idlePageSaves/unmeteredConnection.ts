import type { NetworkState } from "expo-network";

/** The patched native module adds these; an app built before the patch reports neither. */
type NetworkStateWithCost = NetworkState & {
  /** Cellular, a personal hotspot or another metered network. */
  readonly isExpensive?: boolean;
  /** Low Data Mode on iOS, Data Saver on Android. */
  readonly isConstrained?: boolean;
};

/**
 * True only on Wi-Fi or Ethernet with no data limit in force. An unknown type counts as metered:
 * iOS reports one behind a VPN, where the traffic may still be cellular.
 */
export function isUnmetered(state: NetworkStateWithCost): boolean {
  if (state.isConnected !== true || state.isExpensive || state.isConstrained) return false;
  // As text: importing the enum would load the native module.
  const type = String(state.type);
  return type === "WIFI" || type === "ETHERNET";
}

/** Runs each task once the connection reads as unmetered, else drops it. One read serves a burst. */
export function createUnmeteredGate(readNetworkState: () => Promise<NetworkState>) {
  let reading: Promise<boolean> | null = null;
  return (task: () => void): Promise<void> => {
    reading ??= readNetworkState()
      .then(isUnmetered, () => false)
      .finally(() => {
        reading = null;
      });
    return reading.then((unmetered) => {
      if (unmetered) task();
    });
  };
}
