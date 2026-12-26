import type { DesktopBridge } from "@t3tools/contracts/ipc";

let cachedBridge: DesktopBridge | null = null;
let token: Promise<string> | null = null;
let pending = false;

function request(bridge: DesktopBridge, rejectedToken?: string): Promise<string> {
  cachedBridge = bridge;
  const current: Promise<string> = (
    rejectedToken !== undefined
      ? bridge.getLocalEnvironmentBearerToken(rejectedToken)
      : bridge.getLocalEnvironmentBearerToken()
  ).then(
    (value) => {
      if (token === current) pending = false;
      return value;
    },
    (error: unknown) => {
      if (token === current) {
        token = null;
        pending = false;
      }
      throw error;
    },
  );
  token = current;
  pending = true;
  return current;
}

/** The token from the latest request, for HTTP requests between connection attempts. */
export function readDesktopBearer(bridge: DesktopBridge): Promise<string> {
  if (cachedBridge !== bridge) {
    token = null;
    pending = false;
  }
  return token ?? request(bridge);
}

/**
 * Asks the desktop again, joining a request already in flight. The desktop replaces a session
 * the server revoked or expired, so each connection attempt uses this rather than the cache.
 */
export function refreshDesktopBearer(
  bridge: DesktopBridge,
  rejectedToken?: string,
): Promise<string> {
  if (cachedBridge !== bridge) {
    token = null;
    pending = false;
  }
  if (rejectedToken !== undefined) {
    return request(bridge, rejectedToken);
  }
  return pending && token !== null ? token : request(bridge);
}

export function resetDesktopBearer(): void {
  cachedBridge = null;
  token = null;
  pending = false;
}
