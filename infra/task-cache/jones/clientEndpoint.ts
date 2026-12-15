// Jones-owned: endpoint rules shared by the client (Vite config loads this before installs), the
// Worker's writer policy and the D1 seeder; it imports only constants. Vite+ uses the remote URL
// as its OIDC audience, so the Jones client uses a clean URL and sends the read credential in a
// header (VP_REMOTE_CACHE_HEADER_X_JONES_TASK_CACHE_READ_TOKEN).
import * as Identity from "./identity.ts";

/** Whether this checkout talks to the Jones cache: the environment switch or the checked-in marker. */
export function isJonesClient(env: Readonly<Record<string, string | undefined>>, marker?: unknown) {
  return env.JONES_TASK_CACHE_PROFILE === "jones" || marker === "jones";
}

/** The endpoint without a trailing slash, or `undefined` when it carries credentials or is not https. */
export function cleanClientEndpoint(endpoint: string): string | undefined {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    return undefined;
  return url.href.replace(/\/$/, "");
}

/**
 * The exact value stored in D1 and compared with the OIDC audience: `https://<host>/projects/t3code`
 * with no credentials, query, fragment or trailing slash, written exactly as `URL` would print it.
 */
export function isCleanEndpoint(endpoint: string) {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === "" &&
    url.pathname === Identity.endpointPath &&
    endpoint === `${url.origin}${url.pathname}`
  );
}
