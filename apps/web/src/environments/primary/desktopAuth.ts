import type { DesktopBridge } from "@t3tools/contracts";

let desktopBearerTokenPromise: Promise<string> | null = null;
let desktopBearerTokenPending = false;

function requestDesktopBearerToken(bridge: DesktopBridge): Promise<string> {
  const request: Promise<string> = bridge.getLocalEnvironmentBearerToken().then(
    (token) => {
      if (desktopBearerTokenPromise === request) desktopBearerTokenPending = false;
      return token;
    },
    (error: unknown) => {
      if (desktopBearerTokenPromise === request) {
        desktopBearerTokenPromise = null;
        desktopBearerTokenPending = false;
      }
      throw error;
    },
  );
  desktopBearerTokenPromise = request;
  desktopBearerTokenPending = true;
  return request;
}

function desktopBridge(): DesktopBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge;
}

/** The token from the latest request, for HTTP requests between connection attempts. */
export function readDesktopPrimaryBearerToken(): Promise<string | null> {
  const bridge = desktopBridge();
  if (!bridge) {
    return Promise.resolve(null);
  }
  return desktopBearerTokenPromise ?? requestDesktopBearerToken(bridge);
}

/**
 * Jones: asks the desktop again, joining a request already in flight. The desktop replaces a
 * session the server revoked or expired, so each connection attempt uses this instead of the
 * page-lifetime cache; HTTP requests then read the refreshed token.
 */
export function refreshDesktopPrimaryBearerToken(): Promise<string | null> {
  const bridge = desktopBridge();
  if (!bridge) {
    return Promise.resolve(null);
  }
  return desktopBearerTokenPending && desktopBearerTokenPromise !== null
    ? desktopBearerTokenPromise
    : requestDesktopBearerToken(bridge);
}

export function __resetDesktopPrimaryAuthForTests(): void {
  desktopBearerTokenPromise = null;
  desktopBearerTokenPending = false;
}
