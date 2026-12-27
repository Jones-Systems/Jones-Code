// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Owns native Chrome and its startup timer outside Effect.
import { managedWatchdog, spawnChrome } from "./ChromeProcess.ts";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  PreviewProfileError,
  type ServerBrowserProfile,
} from "@t3tools/contracts/jones/browserProfiles";
import type { BrowserContext, Page } from "playwright-core";
import { ServerBrowserContexts } from "../../preview/ServerBrowserContexts.ts";
import { prepareManagedDirectory } from "../browserProfiles/profileDirectories.ts";
import { findManagedChrome, installedChromeType, managedChromeLaunch } from "./installedChrome.ts";

type Options = ConstructorParameters<typeof ServerBrowserContexts>[0];
type Pool = Pick<ServerBrowserContexts, "contextFor" | "close">;
const setupBusy = () =>
  new PreviewProfileError({
    message: "Quit Chrome (⌘Q) in the setup window on the Mac before opening this profile.",
  });
const closeFailed = () =>
  new PreviewProfileError({
    message: "Could not close Managed Chrome. Retry setup or archive before opening this profile.",
  });
const notInstalled = () =>
  new PreviewProfileError({
    message:
      "Managed Chrome requires Google Chrome in Applications and an active Mac desktop session.",
  });

async function openWindow(executable: string, directory: string, exited: () => void) {
  return new Promise<void>((resolve, reject) => {
    const child = spawnChrome(
      executable,
      ["--user-data-dir=" + directory, "--no-first-run", "--no-default-browser-check"],
      directory,
      true,
    );
    // A successful spawn can still hand off to another process or fail before showing a window.
    const failed = () => {
      clearTimeout(startup);
      reject(
        new PreviewProfileError({
          message:
            "Chrome could not keep the setup window open. Check the Mac desktop and try again.",
        }),
      );
    };
    const startup = setTimeout(() => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return failed();
      child.off("exit", failed);
      child.unref();
      resolve();
    }, 1000);
    child.once("error", failed);
    child.once("exit", failed);
    child.once("exit", exited);
  });
}

// Chrome can launch but wait for the Keychain before sending even the first request.
// Never stop the page or release its profile. A late response can still succeed.
export function watchFirstDocument(
  page: Page,
  url: string,
  timeoutMs: number,
  currentEpoch: () => symbol | undefined,
  onStall: (error: { url: string; code: number; description: string }) => void,
) {
  if (page.url() !== "about:blank" || !/^https?:\/\//i.test(url)) return;
  const epoch = currentEpoch();
  const timer = setTimeout(() => {
    if (page.url() !== "about:blank" || currentEpoch() !== epoch) return;
    start.stalled = true;
    onStall({ url: url.slice(0, 2048), code: -7, description: "ERR_MANAGED_CHROME_NO_RESPONSE" });
  }, timeoutMs);
  const start = {
    stalled: false,
    cancel: () => clearTimeout(timer),
    // Reload on about:blank loses the target. Never replay a private URL after release.
    retryUrl: () => (currentEpoch() === epoch ? url : undefined),
  };
  return start;
}

/** A visible setup and a streamed browser must never own the same Chrome user data directory. */
export class ManagedChrome {
  private readonly pool: Pool;
  private readonly stateDir: string;
  private readonly requireChrome;
  private readonly openingTabs = new Map<string, number>();
  private readonly warm = new Map<string, BrowserContext>();
  private readonly pending = new Map<string, Promise<BrowserContext>>();
  private readonly retiring = new Map<string, Promise<void>>();
  private readonly failedCloses = new Map<string, BrowserContext>();
  private readonly onManagedError: ((cause: unknown) => void) | undefined;
  private readonly windows = new Map<string, Promise<void>>();
  private closing = false;
  private readonly spawn: typeof openWindow;
  private readonly prepare: (profile: ServerBrowserProfile) => Promise<string>;

  constructor(
    options: Options & { readonly onManagedError?: ((cause: unknown) => void) | undefined },
    createPool: (options: Options) => Pool,
    find = findManagedChrome,
    spawn = openWindow,
  ) {
    this.spawn = spawn;
    this.onManagedError = options.onManagedError;
    this.stateDir = NodePath.dirname(NodePath.dirname(options.profilesDir));
    this.prepare = (profile) =>
      prepareManagedDirectory(this.stateDir, profile, options.onManagedError);
    const root = NodePath.join(this.stateDir, "server-browser", "managed-chrome");
    this.requireChrome = async () => {
      const chrome = options.chrome.platform === "darwin" ? await find("darwin") : null;
      if (!chrome) throw notInstalled();
      return chrome;
    };
    this.pool = createPool({
      ...options,
      profilesDir: NodePath.join(root, "profiles"),
      executable: async () => (await this.requireChrome()).executable,
      launcher: async (executable) => {
        const file = NodePath.join(root, "launch-" + NodeCrypto.randomUUID());
        await NodeFSP.writeFile(
          file,
          managedWatchdog(executable, process.pid, NodePath.join(root, "profiles")),
          {
            mode: 0o700,
            flag: "wx",
          },
        );
        return { path: file, release: () => NodeFSP.rm(file, { force: true }) };
      },
      diagnose: async () =>
        new PreviewProfileError({
          message:
            "Chrome could not start within 15 seconds. Unlock the Mac login Keychain and quit Chrome (⌘Q) in any setup window, then retry.",
        }),
      browserType: installedChromeType(
        this.requireChrome,
        NodePath.join(root, "crashes"),
        undefined,
        managedChromeLaunch,
      ),
    });
  }

  /** contextFor returns before Playwright reports the new page. Do not evict it in that gap. */
  reserve(id: string) {
    this.openingTabs.set(id, (this.openingTabs.get(id) ?? 0) + 1);
    return () => {
      const remaining = (this.openingTabs.get(id) ?? 1) - 1;
      if (remaining) this.openingTabs.set(id, remaining);
      else this.openingTabs.delete(id);
      this.trim();
    };
  }

  async available() {
    return this.requireChrome().then(
      () => true,
      () => false,
    );
  }

  setupOpen(id: string) {
    return this.windows.has(id);
  }

  ownsStream(id: string) {
    return (
      this.warm.has(id) ||
      this.pending.has(id) ||
      this.retiring.has(id) ||
      this.failedCloses.has(id)
    );
  }

  inUse(id: string) {
    return this.openingTabs.has(id) || this.pending.has(id) || !!this.warm.get(id)?.pages().length;
  }

  // Archive and setup wait for Chrome to release this exact profile.
  async closeIdle(id: string) {
    await this.retiring.get(id);
    if (this.inUse(id))
      throw new PreviewProfileError({
        message: "Close all tabs using this profile first.",
      });
    const context = this.failedCloses.get(id) ?? this.warm.get(id);
    if (context) await this.retire(id, context);
  }

  private retire(id: string, context: BrowserContext) {
    this.warm.delete(id);
    const closed = (async () => {
      // Playwright marks a context closing before its first await. A second
      // context.close() can succeed without shutting down the browser.
      if (this.failedCloses.has(id)) {
        const browser = context.browser();
        if (!browser) throw closeFailed();
        await browser.close();
        if (browser.isConnected()) throw closeFailed();
        this.failedCloses.delete(id);
      } else {
        await context.close();
      }
    })()
      .catch((cause: unknown) => {
        this.failedCloses.set(id, context);
        this.onManagedError?.(cause);
        throw closeFailed();
      })
      .finally(() => this.retiring.delete(id));
    this.retiring.set(id, closed);
    return closed;
  }

  async setup(profile: ServerBrowserProfile) {
    const id = profile.id;
    const existing = this.windows.get(id);
    if (existing) {
      await existing;
      return "already-open" as const;
    }
    const opened = (async () => {
      const chrome = await this.requireChrome();
      await this.closeIdle(id);
      const directory = await this.prepare(profile);
      if (this.closing) throw setupBusy();
      await this.spawn(chrome.executable, directory, () => {
        if (this.windows.get(id) === opened) this.windows.delete(id);
      });
    })();
    this.windows.set(id, opened);
    try {
      await opened;
      return "opened" as const;
    } catch (error) {
      if (this.windows.get(id) === opened) this.windows.delete(id);
      throw error;
    }
  }

  async contextFor(profile: ServerBrowserProfile) {
    const id = profile.id;
    if (this.closing || this.setupOpen(id)) throw setupBusy();
    const existing = this.pending.get(id);
    if (existing) return existing;
    const opening = this.acquire(profile);
    this.pending.set(id, opening);
    try {
      return await opening;
    } finally {
      this.pending.delete(id);
    }
  }

  private async acquire(profile: ServerBrowserProfile) {
    const id = profile.id;
    await this.requireChrome();
    await this.retiring.get(id);
    if (this.failedCloses.has(id)) throw closeFailed();
    let context = this.warm.get(id);
    if (!context) {
      await this.prepare(profile);
      if (this.closing || this.setupOpen(id)) throw setupBusy();
      context = await this.pool.contextFor(id);
      context.once("close", () => {
        if (this.warm.get(id) === context) this.warm.delete(id);
      });
      context.on("page", (page) => page.once("close", () => this.trim()));
    }
    this.warm.delete(id);
    this.warm.set(id, context);
    if (this.closing || this.setupOpen(id)) throw setupBusy();
    this.trim();
    return context;
  }

  private trim() {
    for (const [id, context] of this.warm) {
      if (this.warm.size <= 2) break;
      if (
        this.openingTabs.has(id) ||
        this.pending.has(id) ||
        this.setupOpen(id) ||
        context.pages().length
      )
        continue;
      void this.retire(id, context).catch(() => undefined);
    }
  }

  async close() {
    this.closing = true;
    await Promise.allSettled([
      ...this.pending.values(),
      ...this.retiring.values(),
      ...this.windows.values(),
    ]);
    await Promise.allSettled(
      [...this.failedCloses].map(([id, context]) => this.retire(id, context)),
    );
    await this.pool.close();
  }
}
