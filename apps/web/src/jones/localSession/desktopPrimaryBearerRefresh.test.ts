import type { DesktopBridge } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetDesktopPrimaryAuthForTests,
  readDesktopPrimaryBearerToken,
  refreshDesktopPrimaryBearerToken,
} from "../../environments/primary/desktopAuth";

function installBridge(getLocalEnvironmentBearerToken: () => Promise<string>) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { desktopBridge: { getLocalEnvironmentBearerToken } as unknown as DesktopBridge },
  });
}

describe("desktop primary bearer refresh", { concurrent: false }, () => {
  afterEach(() => {
    __resetDesktopPrimaryAuthForTests();
    Reflect.deleteProperty(globalThis, "window");
  });

  it("re-asks the desktop for a connection attempt and hands HTTP requests the new token", async () => {
    let issued = 0;
    const ask = vi.fn(async () => `desktop-session-${++issued}`);
    installBridge(ask);

    expect(await readDesktopPrimaryBearerToken()).toBe("desktop-session-1");
    expect(await readDesktopPrimaryBearerToken()).toBe("desktop-session-1");
    expect(ask).toHaveBeenCalledTimes(1);

    // The desktop replaced a session the server revoked; the page must not keep the old one.
    expect(await refreshDesktopPrimaryBearerToken()).toBe("desktop-session-2");
    expect(await readDesktopPrimaryBearerToken()).toBe("desktop-session-2");
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("joins a request already in flight", async () => {
    let resolve!: (token: string) => void;
    const ask = vi.fn(
      () =>
        new Promise<string>((complete) => {
          resolve = complete;
        }),
    );
    installBridge(ask);

    const pending = [
      refreshDesktopPrimaryBearerToken(),
      refreshDesktopPrimaryBearerToken(),
      readDesktopPrimaryBearerToken(),
    ];
    resolve("desktop-session-1");
    expect(await Promise.all(pending)).toEqual([
      "desktop-session-1",
      "desktop-session-1",
      "desktop-session-1",
    ]);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("asks again after a failed request", async () => {
    const ask = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("backend not ready"))
      .mockResolvedValueOnce("desktop-session-1");
    installBridge(ask);

    await expect(refreshDesktopPrimaryBearerToken()).rejects.toThrow("backend not ready");
    expect(await readDesktopPrimaryBearerToken()).toBe("desktop-session-1");
    expect(ask).toHaveBeenCalledTimes(2);
  });
});
