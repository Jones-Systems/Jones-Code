import type * as Electron from "electron";
import { expect, it, vi } from "vite-plus/test";
import { installMainWindowNetworkDiagnostics } from "./networkDiagnostics.ts";

function observe() {
  const report = vi.fn();
  const onErrorOccurred = vi.fn();
  const detach = installMainWindowNetworkDiagnostics(
    { webRequest: { onErrorOccurred } },
    7,
    report,
  );
  const listener: (details: Electron.OnErrorOccurredListenerDetails) => void =
    onErrorOccurred.mock.calls[0]![1];
  const fail = (overrides: Partial<Electron.OnErrorOccurredListenerDetails>) =>
    listener({
      id: 1,
      webContentsId: 7,
      resourceType: "xhr",
      fromCache: false,
      timestamp: 1,
      url: "https://user:password@host.test:8443/api/attachments/upload/secret.sig?key=private#fragment",
      referrer: "https://other.test/?private",
      method: "POST",
      error: "net::ERR_INSUFFICIENT_RESOURCES",
      ...overrides,
    });
  return { report, onErrorOccurred, fail, detach };
}

it("reports only safe request fields and detaches from all four transports", () => {
  const { report, fail, detach, onErrorOccurred } = observe();
  expect(onErrorOccurred).toHaveBeenCalledWith(
    { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
    expect.any(Function),
  );
  fail({});
  expect(report.mock.calls).toEqual([
    [
      {
        origin: "https://host.test:8443",
        pathname: "/api/attachments/upload/:token",
        error: "net::ERR_INSUFFICIENT_RESOURCES",
        resourceType: "xhr",
        fromCache: false,
      },
    ],
  ]);
  detach();
  expect(onErrorOccurred).toHaveBeenLastCalledWith(null);
});

it("ignores cancellations, other windows and malformed requests", () => {
  const { report, fail } = observe();
  fail({ webContentsId: 8 });
  fail({ error: "net::ERR_ABORTED" });
  fail({ url: "not a URL" });
  fail({ url: "file:///private" });
  expect(report).not.toHaveBeenCalled();
});

it("keeps known socket paths without their query or fragment", () => {
  const { report, fail } = observe();
  fail({
    url: "wss://host.test/ws?ticket=secret#private",
    resourceType: "webSocket",
    fromCache: true,
  });
  expect(report).toHaveBeenCalledWith({
    origin: "wss://host.test",
    pathname: "/ws",
    error: "net::ERR_INSUFFICIENT_RESOURCES",
    resourceType: "webSocket",
    fromCache: true,
  });
});

it("hides signed asset paths, unknown routes and non-code errors", () => {
  const { report, fail } = observe();
  fail({ url: "http://host.test/api/assets/token.sig/file.png" });
  fail({ url: "https://third.test/another/token", error: "private message" });
  expect(report.mock.calls[0]![0].pathname).toBe("/api/assets/:token");
  expect(report.mock.calls[1]![0]).toMatchObject({ pathname: "/:redacted", error: "unknown" });
});
