import type * as Electron from "electron";

type NetworkFailure = Pick<
  Electron.OnErrorOccurredListenerDetails,
  "resourceType" | "fromCache" | "error"
> & {
  readonly origin: string;
  readonly pathname: string;
};

// Requests can target third parties. Only retain known static routes, never
// signed asset paths, user filenames, or arbitrary URL segments.
const staticPaths = new Set([
  "/",
  "/ws",
  "/.well-known/t3/environment",
  "/api/auth/session",
  "/api/auth/websocket-ticket",
  "/api/orchestration/shell",
  "/api/observability/v1/traces",
]);

function diagnosticPath(path: string) {
  if (path.startsWith("/api/attachments/upload/")) return "/api/attachments/upload/:token";
  if (path.startsWith("/api/assets/")) return "/api/assets/:token";
  return staticPaths.has(path) ? path : "/:redacted";
}

export function installMainWindowNetworkDiagnostics(
  session: { readonly webRequest: Pick<Electron.WebRequest, "onErrorOccurred"> },
  mainWebContentsId: number,
  report: (failure: NetworkFailure) => void,
) {
  session.webRequest.onErrorOccurred(
    { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
    ({ webContentsId, url, error, resourceType, fromCache }) => {
      if (webContentsId !== mainWebContentsId || error === "net::ERR_ABORTED") return;
      const parsed = URL.parse(url);
      if (!parsed || !/^wss?:$|^https?:$/.test(parsed.protocol)) return;
      report({
        origin: parsed.origin,
        pathname: diagnosticPath(parsed.pathname),
        error: /^net::ERR_[A-Z0-9_]+$/.test(error) ? error : "unknown",
        resourceType,
        fromCache,
      });
    },
  );
  return () => session.webRequest.onErrorOccurred(null);
}
