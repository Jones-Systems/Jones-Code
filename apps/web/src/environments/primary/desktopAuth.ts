import {
  readDesktopBearer,
  refreshDesktopBearer,
  resetDesktopBearer,
} from "../../jones/localSession/desktopBearer";

export function readDesktopPrimaryBearerToken(rejectedToken?: string): Promise<string | null> {
  if (typeof window === "undefined") {
    return Promise.resolve(null);
  }
  const bridge = window.desktopBridge;
  if (!bridge) {
    return Promise.resolve(null);
  }

  return rejectedToken !== undefined
    ? refreshDesktopBearer(bridge, rejectedToken)
    : readDesktopBearer(bridge);
}

/** Jones: each connection attempt asks again so a replaced desktop session reaches the page. */
export function refreshDesktopPrimaryBearerToken(rejectedToken?: string): Promise<string | null> {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  return bridge ? refreshDesktopBearer(bridge, rejectedToken) : Promise.resolve(null);
}

export function __resetDesktopPrimaryAuthForTests(): void {
  resetDesktopBearer();
}
