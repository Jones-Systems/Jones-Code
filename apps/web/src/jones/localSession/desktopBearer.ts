import type { DesktopBridge } from "@t3tools/contracts/ipc";

let token: Promise<string> | null = null;
let pending = false;

function request(bridge: DesktopBridge): Promise<string> {
  const current: Promise<string> = bridge.getLocalEnvironmentBearerToken().then(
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
  return token ?? request(bridge);
}

/**
 * Asks the desktop again, joining a request already in flight. The desktop replaces a session
 * the server revoked or expired, so each connection attempt uses this rather than the cache.
 */
export function refreshDesktopBearer(bridge: DesktopBridge): Promise<string> {
  return pending && token !== null ? token : request(bridge);
}

export function resetDesktopBearer(): void {
  token = null;
  pending = false;
}
