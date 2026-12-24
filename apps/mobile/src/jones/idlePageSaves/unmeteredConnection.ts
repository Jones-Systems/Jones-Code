import type { NetworkState } from "expo-network";

/** The patched native module adds these; an app built before the patch reports neither. */
type NetworkStateWithCost = NetworkState & {
  /** Cellular, a personal hotspot or another metered network. */
  readonly isExpensive?: boolean;
  /** Low Data Mode on iOS, Data Saver on Android. */
  readonly isConstrained?: boolean;
};

/**
 * Whether the connection has no known cost. Wi-Fi and Ethernet qualify unless the system calls them
 * expensive or limited. iOS names no type behind a VPN, so an unnamed one qualifies only when the
 * system says it is neither; an older app cannot say, and the traffic may be cellular.
 */
export function isUnmetered(state: NetworkStateWithCost): boolean {
  if (state.isConnected !== true || state.isExpensive || state.isConstrained) return false;
  // As text: importing the enum would load the native module.
  const type = String(state.type);
  if (type === "WIFI" || type === "ETHERNET") return true;
  return type !== "CELLULAR" && state.isExpensive === false && state.isConstrained === false;
}
