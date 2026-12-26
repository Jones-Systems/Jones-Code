// oxlint-disable effecttsgo/node-builtin-import -- Runs the real Chrome launch script against real processes.
// oxlint-disable effecttsgo/global-timers -- Hands a real file on disk to a real desktop browser; a fake timer holds a profile removal open.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserType,
  type CDPSession,
} from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { EngineContexts } from "../jones/browserEngine/EngineContexts.ts";
import {
  chromeMetadata,
  findInstalledChrome,
  installedChromeLaunch,
  watchdogScript,
} from "../jones/browserEngine/installedChrome.ts";
import { ServerBrowserContexts } from "./ServerBrowserContexts.ts";

const launches = {
  launch: vi.fn<BrowserType["launch"]>(),
  persistent: vi.fn<BrowserType["launchPersistentContext"]>(),
  mkdir: vi.fn().mockResolvedValue(undefined),
  rm: vi.fn().mockResolvedValue(undefined),
};

const makeContext = () => {
  const events = new NodeEvents.EventEmitter();
  let closed = false;
  return {
    on: vi.fn((event: string, listener: () => void) => events.on(event, listener)),
    pages: vi.fn(() => []),
    addInitScript: vi.fn(async () => {}),
    newPage: vi.fn(async () => ({ once: vi.fn() })),
    isClosed: () => closed,
    close: vi.fn(async () => {
      if (!closed) {
        closed = true;
        events.emit("close");
      }
    }),
  };
};

const makeBrowser = () => {
  const events = new NodeEvents.EventEmitter();
  const contexts: ReturnType<typeof makeContext>[] = [];
  return {
    created: contexts,
    contexts: () => contexts.filter((context) => !context.isClosed()),
    on: vi.fn((event: string, listener: () => void) => events.on(event, listener)),
    newContext: vi.fn(async () => {
      const context = makeContext();
      contexts.push(context);
      return context as unknown as BrowserContext;
    }),
    close: vi.fn(async () => {
      for (const context of contexts) await context.close();
      events.emit("disconnected");
    }),
  };
};

const options = () => ({
  profilesDir: "/test/profiles",
  executable: vi.fn(async () => "/test/chromium"),
  env: {},
  chrome: { version: "157.0.8103.78", platform: "linux" as NodeJS.Platform },
  browserType: {
    launch: launches.launch,
    launchPersistentContext: launches.persistent,
  },
  fs: {
    mkdir: launches.mkdir,
    rm: launches.rm,
  },
});

const withLauncher = () => {
  const release = vi.fn(async () => {});
  return {
    release,
    configuration: {
      ...options(),
      launcher: vi.fn(async (executable: string) => ({ path: `${executable}-launcher`, release })),
    },
  };
};

beforeEach(() => {
  launches.launch.mockReset();
  launches.persistent.mockReset();
  launches.mkdir.mockClear();
  launches.rm.mockClear();
});

describe("ServerBrowserContexts", () => {
  it("closes the shared browser only after it holds no context for the idle period", async () => {
    vi.useFakeTimers();
    try {
      const first = makeBrowser();
      const second = makeBrowser();
      launches.launch
        .mockResolvedValueOnce(first as unknown as Browser)
        .mockResolvedValueOnce(second as unknown as Browser);
      const pool = new ServerBrowserContexts({ ...options(), idleBrowserMs: 10 });
      const agent = await pool.contextFor("default", "agent");
      await pool.scratchPage();
      await agent.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).not.toHaveBeenCalled();
      await first.created[1]!.close();
      await vi.advanceTimersByTimeAsync(9);
      const next = await pool.contextFor("default", "next");
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).not.toHaveBeenCalled();
      await next.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).toHaveBeenCalledOnce();
      await pool.contextFor("default", "later");
      expect(launches.launch).toHaveBeenCalledTimes(2);
      expect(second.newContext).toHaveBeenCalledOnce();
      await pool.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lazily shares one browser across concurrent isolated sessions and reuses each context", async () => {
    const browser = makeBrowser();
    const launch = Promise.withResolvers<Browser>();
    const started = Promise.withResolvers<void>();
    launches.launch.mockImplementation(() => {
      started.resolve();
      return launch.promise;
    });
    const { configuration, release } = withLauncher();
    const pool = new ServerBrowserContexts(configuration);
    expect(configuration.executable).not.toHaveBeenCalled();
    const first = pool.contextFor("default", "agent-a");
    const again = pool.contextFor("default", "agent-a");
    const second = pool.contextFor("default", "agent-b");
    const incognito = pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    await started.promise;
    // Playwright may retry the same path until the launch settles.
    expect(release).not.toHaveBeenCalled();
    launch.resolve(browser as unknown as Browser);
    const [a, reused, b, privateContext] = await Promise.all([first, again, second, incognito]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(a).toBe(reused);
    expect(new Set([a, b, privateContext]).size).toBe(3);
    expect(launches.launch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ executablePath: "/test/chromium-launcher" }),
    );
    expect(launches.persistent).not.toHaveBeenCalled();
    expect(browser.newContext).toHaveBeenCalledWith({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    });
    await pool.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
    for (const context of browser.created) expect(context.close).toHaveBeenCalled();
  });

  it("adds to the features Playwright disables instead of replacing them", async () => {
    launches.launch.mockResolvedValue(makeBrowser() as unknown as Browser);
    const browserType = Object.assign(Object.create(chromium), { launch: launches.launch });
    const pool = new ServerBrowserContexts({ ...options(), browserType });
    await pool.contextFor("default", "agent");
    const { args, ignoreDefaultArgs } = launches.launch.mock.calls[0]![0]!;
    const isFeatures = (arg: string) => arg.startsWith("--disable-features=");
    const replaced = (ignoreDefaultArgs as string[]).filter(isFeatures);
    expect(replaced).toEqual([expect.stringContaining("Translate")]);
    expect(args!.filter(isFeatures)).toEqual([`${replaced[0]},WebAssemblyTrapHandler`]);
    await pool.close();
  });

  it("keeps human profiles persistent without sharing their storage with agents", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const { configuration, release } = withLauncher();
    const pool = new ServerBrowserContexts(configuration);
    const persistent = await pool.contextFor("work/team");
    expect(await pool.contextFor("work/team")).toBe(persistent);
    expect(await pool.contextFor("work/team", "agent")).not.toBe(persistent);
    expect(launches.persistent).toHaveBeenCalledExactlyOnceWith(
      "/test/profiles/work%2Fteam",
      expect.objectContaining({ chromiumSandbox: true, executablePath: "/test/chromium-launcher" }),
    );
    expect(release).toHaveBeenCalledTimes(2);
    expect(launches.mkdir).toHaveBeenCalledWith("/test/profiles/work%2Fteam", { recursive: true });
    await pool.close();
    expect(human.close).toHaveBeenCalledTimes(1);
  });

  it("clears a profile by closing its open context before deleting its storage", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const onContextClose = vi.fn();
    const pool = new ServerBrowserContexts({ ...options(), onContextClose });
    const persistent = await pool.contextFor("work/team");
    const agent = await pool.contextFor("work/team", "agent");
    launches.rm.mockImplementationOnce(async () => {
      expect(human.close).toHaveBeenCalledTimes(1);
    });
    await pool.clearProfile("work/team");
    expect(onContextClose).toHaveBeenCalledExactlyOnceWith(persistent);
    expect(launches.rm).toHaveBeenCalledExactlyOnceWith("/test/profiles/work%2Fteam", {
      recursive: true,
      force: true,
    });
    expect(await pool.contextFor("work/team", "agent")).toBe(agent);
    expect(browser.created[0]?.close).not.toHaveBeenCalled();
    launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
    expect(await pool.contextFor("work/team")).not.toBe(persistent);
    await pool.clearProfile("never-opened");
    expect(launches.rm).toHaveBeenLastCalledWith("/test/profiles/never-opened", {
      recursive: true,
      force: true,
    });
    await pool.close();
  });

  it("close waits for an in-flight profile clear to finish", async () => {
    vi.useFakeTimers();
    try {
      launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
      const pool = new ServerBrowserContexts(options());
      await pool.contextFor("work-team");
      const order: string[] = [];
      launches.rm.mockImplementationOnce(async () => {
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- fake timer, advanced below; lets close() settle first if it does not wait for the clear
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push("removed");
      });
      const clearing = pool.clearProfile("work-team");
      const closing = pool.close().then(() => order.push("closed"));
      await vi.advanceTimersByTimeAsync(10);
      await Promise.all([clearing, closing]);
      expect(order).toEqual(["removed", "closed"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never launches a profile queued behind a clear once the pool is closing", async () => {
    launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
    const configuration = options();
    const pool = new ServerBrowserContexts(configuration);
    await pool.contextFor("work-team");
    const clearing = pool.clearProfile("work-team");
    const reopening = pool.contextFor("work-team");
    const closing = pool.close();
    await expect(reopening).rejects.toThrow("The preview browser is closed.");
    await Promise.all([clearing, closing]);
    expect(configuration.executable).toHaveBeenCalledOnce();
    expect(launches.mkdir).toHaveBeenCalledOnce();
    expect(launches.persistent).toHaveBeenCalledOnce();
  });

  it.each([undefined, "default"])(
    "never retries a failed %s launch with the sandbox disabled",
    async (profile) => {
      const launch = profile ? launches.persistent : launches.launch;
      launch.mockRejectedValue(new Error("sandbox unavailable"));
      const pool = new ServerBrowserContexts(options());
      await expect(pool.contextFor(profile ?? INCOGNITO_BROWSER_PROFILE_ID)).rejects.toThrow(
        "sandbox unavailable",
      );
      expect(launch).toHaveBeenCalledTimes(1);
      expect(
        profile ? launches.persistent.mock.calls[0]?.[1] : launches.launch.mock.calls[0]?.[0],
      ).toMatchObject({ chromiumSandbox: true });
      await pool.close();
    },
  );

  it("retries a failed startup on a later request with sandboxing still enabled", async () => {
    const browser = makeBrowser();
    launches.launch
      .mockRejectedValueOnce(new Error("executable unavailable"))
      .mockResolvedValue(browser as unknown as Browser);
    const pool = new ServerBrowserContexts(options());
    await expect(pool.contextFor("default", "agent")).rejects.toThrow("executable unavailable");
    await pool.contextFor("default", "agent");
    expect(launches.launch).toHaveBeenCalledTimes(2);
    expect(launches.launch).toHaveBeenLastCalledWith(
      expect.objectContaining({ chromiumSandbox: true }),
    );
    await pool.close();
  });
});

const IDLE_MS = 1_000;

const makeEngineContext = () => {
  const events = new NodeEvents.EventEmitter();
  const pages: Array<NodeEvents.EventEmitter> = [];
  const closed = Promise.withResolvers<void>();
  return Object.assign(events, {
    pages: () => pages,
    /** Chrome takes a moment to quit; the test decides when it has. */
    finishClosing: () => {
      events.emit("close");
      closed.resolve();
    },
    close: vi.fn(() => closed.promise),
    openPage: () => {
      const page = new NodeEvents.EventEmitter();
      pages.push(page);
      events.emit("page", page);
      return () => {
        pages.splice(pages.indexOf(page), 1);
        page.emit("close");
      };
    },
  });
};

const setupEngines = () => {
  const state = { on: false, installed: true };
  const contexts: Array<ReturnType<typeof makeEngineContext>> = [];
  const opened: Array<string> = [];
  const cleared: Array<string> = [];
  const onMissing = vi.fn();
  const engines = new EngineContexts(
    {
      profilesDir: "/state/server-browser/profiles",
      executable: async () => "/shell",
      chrome: { version: "159.0.1.2", platform: "darwin" },
      idleBrowserMs: IDLE_MS,
    },
    {
      useInstalledChrome: async () => state.on,
      find: async () => (state.installed ? { executable: "/chrome", version: "160.0.3.4" } : null),
      onMissing,
      createPool: ({ profilesDir }) => {
        const cache = new Map<string, BrowserContext>();
        return {
          contextFor: async (profileId, isolationKey) => {
            const key = `${profileId}/${isolationKey ?? ""}`;
            const cached = cache.get(key);
            if (cached) return cached;
            opened.push(`${profilesDir}/${profileId}`);
            const context = makeEngineContext();
            contexts.push(context);
            context.once("close", () => cache.delete(key));
            cache.set(key, context as unknown as BrowserContext);
            return context as unknown as BrowserContext;
          },
          clearProfile: async (profileId) => void cleared.push(`${profilesDir}/${profileId}`),
          scratchPage: vi.fn(),
          connectDesktopPage: vi.fn(),
          close: async () => {},
        };
      },
    },
  );
  return { engines, state, contexts, opened, cleared, onMissing };
};

const windows = HostProcess.Platform.defaultValue() === "win32";
const once = (emitter: NodeEvents.EventEmitter, event: string) =>
  new Promise<ReadonlyArray<unknown>>((resolve) => {
    emitter.once(event, (...args: ReadonlyArray<unknown>) => resolve(args));
  });

describe("EngineContexts", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("keeps one profile name apart per engine and says which engine a tab got", async () => {
    const { engines, state, opened, cleared } = setupEngines();
    const before = await engines.contextFor("work");
    state.on = true;
    const after = await engines.contextFor("work");
    state.on = false;
    const back = await engines.contextFor("work");

    expect(opened).toEqual([
      "/state/server-browser/profiles/work",
      "/state/server-browser/installed-chrome/profiles/work",
    ]);
    expect(back).toBe(before);
    expect(engines.engineLabel(before)).toBe("Built-in browser 159");
    expect(engines.engineLabel(after)).toBe("Google Chrome 160");
    expect(engines.engineInfo(after)?.kind).toBe("isolated-chrome");

    await engines.clearProfile("work");
    expect(cleared).toEqual(opened);
  });

  it("falls back to the built-in browser and says so when Chrome is missing", async () => {
    const { engines, state, opened, onMissing } = setupEngines();
    state.on = true;
    state.installed = false;
    const context = await engines.contextFor("work");
    expect(opened).toEqual(["/state/server-browser/profiles/work"]);
    expect(engines.engineLabel(context)).toBe("Built-in browser 159 (Google Chrome not found)");
    expect(onMissing).toHaveBeenCalledOnce();
  });

  it("quits an unused Chrome profile, never one with a tab open", async () => {
    const { engines, state, contexts } = setupEngines();
    state.on = true;
    await engines.contextFor("work");
    const chrome = contexts[0]!;
    // Two threads share the profile.
    const closeFirst = chrome.openPage();
    const closeSecond = chrome.openPage();
    closeFirst();
    await vi.advanceTimersByTimeAsync(IDLE_MS * 3);
    expect(chrome.close).not.toHaveBeenCalled();
    closeSecond();
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(chrome.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(chrome.close).toHaveBeenCalledOnce();
  });

  it("waits for a quitting Chrome before opening its profile again", async () => {
    const { engines, state, contexts } = setupEngines();
    state.on = true;
    await engines.contextFor("work");
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    const reopened = engines.contextFor("work");
    await vi.advanceTimersByTimeAsync(0);
    expect(contexts).toHaveLength(1);
    contexts[0]!.finishClosing();
    expect(await reopened).toBe(contexts[1]);
  });

  it("draws a new page again in Chrome, which leaves its first frame out", async () => {
    const { engines, state } = setupEngines();
    const makeCdp = () => {
      const cdp = Object.assign(new NodeEvents.EventEmitter(), {
        send: vi.fn(async (method: string) =>
          method === "Page.getFrameTree" ? { frameTree: { frame: { id: "main" } } } : {},
        ),
      });
      return { cdp, session: cdp as unknown as CDPSession };
    };
    const refresh = vi.fn();

    const shell = makeCdp();
    await engines.onFirstPaint(await engines.contextFor("work"), shell.session, refresh);
    expect(shell.cdp.send).not.toHaveBeenCalled();

    state.on = true;
    const chrome = makeCdp();
    await engines.onFirstPaint(await engines.contextFor("work"), chrome.session, refresh);
    const paint = (frameId: string) =>
      chrome.cdp.emit("Page.lifecycleEvent", { name: "firstPaint", frameId });
    paint("main");
    expect(refresh).toHaveBeenCalledTimes(1);
    paint("an advert");
    expect(refresh).toHaveBeenCalledTimes(1);
    chrome.cdp.emit("Page.frameNavigated", { frame: { id: "an advert", parentId: "main" } });
    chrome.cdp.emit("Page.frameNavigated", { frame: { id: "swapped" } });
    paint("swapped");
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("sends a resized page's size again only in Chrome", async () => {
    const { engines, state } = setupEngines();
    expect(engines.drawsWindowAfterResize(await engines.contextFor("work"))).toBe(false);
    state.on = true;
    expect(engines.drawsWindowAfterResize(await engines.contextFor("work"))).toBe(true);
  });
});

describe("installed Chrome", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "installed-chrome-"));
  });
  afterEach(() => NodeFSP.rm(directory, { recursive: true, force: true }));

  it("keeps the automation masking and drops only what the headless shell needs", () => {
    const launch = installedChromeLaunch(
      {
        args: [
          "--disable-gpu",
          "--disable-blink-features=AutomationControlled",
          "--user-agent=Mozilla/5.0 (Macintosh) Chrome/159.0.0.0 Safari/537.36",
        ],
        ignoreDefaultArgs: ["--enable-automation"],
        env: { HOME: "/home/me" },
      },
      { executable: "/chrome", version: "161.0.3.4" },
      "/state/crashes",
    );
    expect(launch).toEqual({
      args: [
        "--disable-blink-features=AutomationControlled",
        "--user-agent=Mozilla/5.0 (Macintosh) Chrome/161.0.0.0 Safari/537.36",
        "--disable-updater-scheduler",
      ],
      ignoreDefaultArgs: ["--enable-automation", "--enable-unsafe-swiftshader"],
      env: { HOME: "/home/me", BREAKPAD_DUMP_LOCATION: "/state/crashes" },
    });
  });

  it("restores the detailed hints in Chrome's own order", () => {
    const metadata = chromeMetadata(
      [
        { brand: "Google Chrome", version: "159" },
        { brand: "Not/A)Brand", version: "8" },
      ],
      "159.0.8154.113",
      { arch: "arm64", platformVersion: "27.2.1" },
    );
    expect(metadata.fullVersionList).toEqual([
      { brand: "Google Chrome", version: "159.0.8154.113" },
      { brand: "Not/A)Brand", version: "8.0.0.0" },
    ]);
    expect(metadata).toMatchObject({ architecture: "arm", platformVersion: "27.2.1" });
  });

  it.skipIf(windows)("finds Chrome with the version on disk, and only on macOS", async () => {
    const app = NodePath.join(directory, "Google Chrome.app");
    const executable = NodePath.join(app, "Contents", "MacOS", "Google Chrome");
    await NodeFSP.mkdir(NodePath.dirname(executable), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(app, "Contents", "Info.plist"),
      "<dict><key>CFBundleShortVersionString</key>\n\t<string>159.0.8154.113</string></dict>",
    );
    expect(await findInstalledChrome("darwin", [app])).toBeNull();
    await NodeFSP.writeFile(executable, "", { mode: 0o755 });
    expect(await findInstalledChrome("darwin", [app])).toEqual({
      executable,
      version: "159.0.8154.113",
    });
    expect(await findInstalledChrome("linux", [app])).toBeNull();
  });

  it.skipIf(windows)("ends Chrome when the server dies without closing it", async () => {
    const server = NodeChildProcess.spawn("sleep", ["60"], { stdio: "ignore" });
    const script = NodePath.join(directory, "launch");
    // A stand-in whose path needs quoting, as "Google Chrome" does.
    const executable = NodePath.join(directory, "it's chrome");
    await NodeFSP.writeFile(executable, '#!/bin/sh\necho "$1"\nexec sleep 60\n', { mode: 0o755 });
    await NodeFSP.writeFile(script, watchdogScript(executable, server.pid!), { mode: 0o755 });
    const chrome = NodeChildProcess.spawn(script, ["--flag with space"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const [output] = await once(chrome.stdout, "data");
    expect(String(output)).toBe("--flag with space\n");
    expect(chrome.exitCode).toBeNull();
    // Resolves only if the watcher does not hold Chrome's output open.
    const closed = once(chrome, "close");
    server.kill("SIGKILL");
    expect(await closed).toEqual([null, "SIGTERM"]);
  });
});
