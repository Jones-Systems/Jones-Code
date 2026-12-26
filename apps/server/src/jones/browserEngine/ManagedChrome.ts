// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Owns native Chrome and its startup timer outside Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  PreviewProfileError,
  type ServerBrowserProfile,
} from "@t3tools/contracts/jones/browserProfiles";
import type { BrowserContext } from "playwright-core";
import { ServerBrowserContexts } from "../../preview/ServerBrowserContexts.ts";
import { prepareManagedDirectory, setupMarker } from "../browserProfiles/profileDirectories.ts";
import { findManagedChrome, installedChromeType, watchdogScript } from "./installedChrome.ts";

type Options = ConstructorParameters<typeof ServerBrowserContexts>[0];
type Pool = Pick<ServerBrowserContexts, "contextFor" | "close">;
const setupBusy = () =>
  new PreviewProfileError({
    message: "Quit Chrome (⌘Q) in the setup window on the Mac before opening this profile.",
  });
const notInstalled = () =>
  new PreviewProfileError({
    message:
      "Managed Chrome requires Google Chrome in Applications and an active Mac desktop session.",
  });

async function openWindow(executable: string, directory: string, exited: () => void) {
  // Reserve before spawning so even a restart during launch cannot admit a stream.
  const marker = NodePath.join(directory, setupMarker);
  await NodeFSP.mkdir(marker, { mode: 0o700 });
  return new Promise<void>((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      // The foreground Chrome process owns this directory until it exits. Its detached
      // parent outlives a server restart and clears only the marker it acquired. A lost
      // supervisor leaves the profile locked rather than guessing ownership from a PID.
      "/bin/sh",
      [
        "-c",
        '"$@"; result=$?; /bin/rmdir "$0"; exit "$result"',
        setupMarker,
        executable,
        "--user-data-dir=" + directory,
        "--no-first-run",
        "--no-default-browser-check",
      ],
      {
        stdio: "ignore",
        cwd: directory,
        detached: true,
        env: { ...process.env, BREAKPAD_DUMP_LOCATION: NodePath.join(directory, "Crash Reports") },
      },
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
    child.once("error", () => {
      // A failed spawn has no supervisor. Never reclaim a marker after a successful spawn.
      if (!child.pid) void NodeFSP.rmdir(marker).then(failed, failed);
      else failed();
    });
    child.once("exit", failed);
    child.once("exit", exited);
  });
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
  private readonly windows = new Map<string, Promise<void>>();
  private closing = false;
  private readonly spawn: typeof openWindow;

  constructor(
    options: Options,
    createPool: (options: Options) => Pool,
    find = findManagedChrome,
    spawn = openWindow,
  ) {
    this.spawn = spawn;
    this.stateDir = NodePath.dirname(NodePath.dirname(options.profilesDir));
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
        await NodeFSP.writeFile(file, watchdogScript(executable, process.pid), {
          mode: 0o700,
          flag: "wx",
        });
        return { path: file, release: () => NodeFSP.rm(file, { force: true }) };
      },
      diagnose: async () =>
        new PreviewProfileError({
          message:
            "Chrome could not start within 15 seconds. Unlock the Mac login Keychain and quit Chrome (⌘Q) in any setup window, then retry.",
        }),
      browserType: installedChromeType(this.requireChrome, NodePath.join(root, "crashes"), true),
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
    return this.warm.has(id) || this.pending.has(id) || this.retiring.has(id);
  }

  inUse(id: string) {
    return this.openingTabs.has(id) || this.pending.has(id) || !!this.warm.get(id)?.pages().length;
  }

  async setup(profile: ServerBrowserProfile) {
    const id = profile.id;
    const existing = this.windows.get(id);
    if (existing) {
      await existing;
      return "already-open" as const;
    }
    const assertIdle = () => {
      if (this.inUse(id))
        throw new PreviewProfileError({
          message: "Close all tabs using this profile before opening setup.",
        });
    };
    assertIdle();
    const opened = (async () => {
      const chrome = await this.requireChrome();
      await this.retiring.get(id);
      assertIdle();
      await this.warm.get(id)?.close();
      const directory = await prepareManagedDirectory(this.stateDir, profile);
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
    let context = this.warm.get(id);
    if (!context) {
      await prepareManagedDirectory(this.stateDir, profile);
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
      this.warm.delete(id);
      const closed = context
        .close()
        .catch(() => {
          this.warm.set(id, context);
        })
        .finally(() => this.retiring.delete(id));
      this.retiring.set(id, closed);
    }
  }

  async close() {
    this.closing = true;
    await Promise.allSettled([
      ...this.pending.values(),
      ...this.retiring.values(),
      ...this.windows.values(),
    ]);
    await this.pool.close();
  }
}
