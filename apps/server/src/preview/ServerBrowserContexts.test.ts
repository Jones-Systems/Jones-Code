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

import { managedWatchdog, reserveChrome } from "../jones/browserEngine/ChromeProcess.ts";
import { ManagedChrome } from "../jones/browserEngine/ManagedChrome.ts";
import {
  prepareManagedDirectory,
  profilePresence,
  publishChromeDirectory,
} from "../jones/browserProfiles/profileDirectories.ts";
import { EngineContexts } from "../jones/browserEngine/EngineContexts.ts";
import {
  chromeMetadata,
  managedChromeLaunch,
  findInstalledChrome,
  findManagedChrome,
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
  it("closes a persistent launch if installing the init script fails and permits retry", async () => {
    const failed = makeContext();
    failed.addInitScript.mockRejectedValueOnce(new Error("init failed"));
    const retry = makeContext();
    launches.persistent
      .mockResolvedValueOnce(failed as unknown as BrowserContext)
      .mockResolvedValueOnce(retry as unknown as BrowserContext);
    const pool = new ServerBrowserContexts(options());
    await expect(pool.contextFor("work")).rejects.toThrow("init failed");
    expect(failed.close).toHaveBeenCalledOnce();
    expect(await pool.contextFor("work")).toBe(retry);
    await pool.close();
  });

  it("retries a failed init cleanup at shutdown without returning the broken context", async () => {
    const failed = makeContext();
    failed.addInitScript.mockRejectedValueOnce(new Error("init failed"));
    failed.close.mockRejectedValueOnce(new Error("close failed"));
    launches.persistent.mockResolvedValueOnce(failed as unknown as BrowserContext);
    const pool = new ServerBrowserContexts(options());
    await expect(pool.contextFor("work")).rejects.toThrow("init failed");
    expect(failed.isClosed()).toBe(false);
    await pool.close();
    expect(failed.close).toHaveBeenCalledTimes(2);
    expect(failed.isClosed()).toBe(true);
  });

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

  const managedProfile = (index: number) => ({
    id: "managed-00000000-0000-4000-a000-00000000000" + index,
    name: "Profile " + index,
    storeClass: "managed-chrome" as const,
    createdAt: "2026-01-02T00:00:00.000Z",
  });

  it("hides the host path when managed folder preparation fails before publication", async () => {
    const obstacle = NodePath.join(directory, "private-host-name");
    await NodeFSP.writeFile(obstacle, "not a directory");
    const logged = vi.fn();
    const failure = await prepareManagedDirectory(obstacle, managedProfile(1), logged).catch(
      (cause: unknown) => cause,
    );
    expect(String(failure)).not.toContain(obstacle);
    expect(String(logged.mock.calls[0]?.[0])).toContain(obstacle);
    expect(failure).toMatchObject({
      _tag: "PreviewProfileError",
      message: expect.stringContaining("folder"),
    });
  });

  it("publishes only complete managed folders and never adopts an unknown directory", async () => {
    const root = NodePath.join(directory, "server-browser", "managed-chrome", "profiles");
    await NodeFSP.mkdir(NodePath.join(root, ".jones-new-interrupted"), { recursive: true });
    const profile = managedProfile(1);
    const paths = await Promise.all([
      prepareManagedDirectory(directory, profile),
      prepareManagedDirectory(directory, profile),
    ]);
    expect(paths).toEqual([NodePath.join(root, profile.id), NodePath.join(root, profile.id)]);
    expect(await NodeFSP.readdir(paths[0])).toEqual([".jones-managed-profile"]);
    const unknown = managedProfile(2);
    // Another creator wins after staging but before the directory is published.
    const staging = await NodeFSP.mkdtemp(NodePath.join(root, ".jones-new-"));
    await NodeFSP.writeFile(NodePath.join(staging, ".jones-managed-profile"), "staged");
    const destination = NodePath.join(root, unknown.id);
    await NodeFSP.mkdir(destination);
    await expect(publishChromeDirectory(staging, destination)).rejects.toThrow();
    expect(await NodeFSP.readdir(staging)).toEqual([".jones-managed-profile"]);
    await expect(prepareManagedDirectory(directory, unknown)).rejects.toMatchObject({
      _tag: "PreviewProfileError",
      message: "The profile folder could not be verified. Create another profile.",
    });
    expect(await NodeFSP.readdir(NodePath.join(root, unknown.id))).toEqual([]);
  });

  it("keeps extensions and the login Keychain available only in managed headless Chrome", () => {
    const launch = managedChromeLaunch(
      { args: ["--disable-blink-features=AutomationControlled"] },
      { executable: "/chrome", version: "161.0.3.4" },
      "/crashes",
    );
    expect(launch).toMatchObject({
      headless: false,
      timeout: 15000,
      env: { BREAKPAD_DUMP_LOCATION: "/crashes" },
    });
    expect(launch.args).toEqual(
      expect.arrayContaining([
        "--disable-updater-scheduler",
        "--headless=new",
        "--disable-blink-features=AutomationControlled",
      ]),
    );
    expect(launch.ignoreDefaultArgs).toEqual(
      expect.arrayContaining([
        "--enable-automation",
        "--disable-extensions",
        "--use-mock-keychain",
        "--password-store=basic",
        "--enable-unsafe-swiftshader",
      ]),
    );
  });

  it("redacts a failed eviction for a waiting reopen and keeps the cause on the server", async () => {
    const first = Object.assign(makeEngineContext(), { browser: () => null });
    const logged = vi.fn();
    const profile = managedProfile(1);
    const pool = new ManagedChrome(
      {
        profilesDir: NodePath.join(directory, "server-browser", "profiles"),
        executable: async () => "/shell",
        chrome: { version: "159", platform: "darwin" },
        onManagedError: logged,
      },
      () => ({
        contextFor: async (id) =>
          (id === profile.id ? first : makeEngineContext()) as unknown as BrowserContext,
        close: async () => {},
      }),
      async () => ({ executable: "/chrome", version: "159" }),
    );
    const closing = Promise.withResolvers<void>();
    first.close.mockReturnValueOnce(closing.promise);
    await pool.contextFor(profile);
    await pool.contextFor(managedProfile(2));
    await pool.contextFor(managedProfile(3));
    expect(first.close).toHaveBeenCalledOnce();
    const waiting = pool.contextFor(profile);
    const cause = new Error("/private/profile failed");
    closing.reject(cause);
    await expect(waiting).rejects.toMatchObject({
      _tag: "PreviewProfileError",
      message: expect.not.stringContaining("/private"),
    });
    expect(logged).toHaveBeenCalledWith(cause);
    await expect(pool.closeIdle(profile.id)).rejects.toThrow("Could not close");
    expect(first.close).toHaveBeenCalledOnce();
    await expect(pool.contextFor(profile)).rejects.toMatchObject({ _tag: "PreviewProfileError" });
    await pool.close();
  });

  it("keeps recent profiles warm, evicts only idle Chrome and locks the directory during visible setup", async () => {
    const opened: Array<ReturnType<typeof makeEngineContext>> = [];
    const spawn = vi.fn(async (_executable: string, _folder: string, _exit: () => void) => {});
    const pool = new ManagedChrome(
      {
        profilesDir: NodePath.join(directory, "server-browser", "profiles"),
        executable: async () => "/shell",
        chrome: { version: "159", platform: "darwin" },
      },
      () => ({
        contextFor: async () => {
          const context = makeEngineContext();
          context.close.mockImplementation(async () => context.finishClosing());
          opened.push(context);
          return context as unknown as BrowserContext;
        },
        close: async () => {},
      }),
      async () => ({ executable: "/chrome", version: "159" }),
      spawn,
    );
    const first = managedProfile(1);
    await pool.contextFor(first);
    const release = opened[0]!.openPage();
    await pool.contextFor(managedProfile(2));
    await pool.contextFor(managedProfile(3));
    expect(opened[0]!.close).not.toHaveBeenCalled();
    expect(opened[1]!.close).toHaveBeenCalledOnce();
    await expect(pool.setup(first)).rejects.toThrow("Close");
    expect(opened[0]!.close).not.toHaveBeenCalled();
    release();
    const releaseReservation = pool.reserve(first.id);
    await expect(pool.setup(first)).rejects.toThrow("Close");
    releaseReservation();
    expect(await pool.contextFor(first)).toBe(opened[0]);
    const opening = pool.setup(first);
    await expect(pool.contextFor(first)).rejects.toThrow("setup window");
    expect(await opening).toBe("opened");
    expect(await pool.setup(first)).toBe("already-open");
    expect(opened[0]!.close).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce();
    const [exe, folder, exited] = spawn.mock.calls[0]!;
    expect(exe).toBe("/chrome");
    expect(folder).toBe(
      NodePath.join(directory, "server-browser", "managed-chrome", "profiles", first.id),
    );
    if (!windows) expect((await NodeFSP.stat(folder)).mode & 0o777).toBe(0o700);
    expect(
      JSON.parse(await NodeFSP.readFile(NodePath.join(folder, ".jones-managed-profile"), "utf8")),
    ).toEqual({ version: 1, profileId: first.id, createdAt: first.createdAt });
    expect((await profilePresence(directory, first)).detected1PasswordExtension).toBe(false);
    await NodeFSP.mkdir(
      NodePath.join(folder, "Default", "Extensions", "aeblfdkhhhdcdjpifhhbdiojplfjncoa"),
      { recursive: true },
    );
    expect((await profilePresence(directory, first)).detected1PasswordExtension).toBe(true);
    exited();
    expect(pool.setupOpen(first.id)).toBe(false);
    await pool.contextFor(first);
    expect(opened).toHaveLength(4);
    await pool.close();
  });

  it.skipIf(windows)(
    "reconciles a setup window left by a previous server before admitting the profile",
    async () => {
      const profile = managedProfile(1);
      const executable = NodePath.join(directory, "setup fixture");
      // Bounded even if the test fails before signalling the foreground process.
      await NodeFSP.writeFile(
        executable,
        `#!/bin/sh
echo "$$" > foreground-pid
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  [ -e release ] && exit 0
  sleep 1
done
`,
        { mode: 0o700 },
      );
      const create = () =>
        new ManagedChrome(
          {
            profilesDir: NodePath.join(directory, "server-browser", "profiles"),
            executable: async () => "/shell",
            chrome: { version: "159", platform: "darwin" },
          },
          () => ({
            contextFor: async () => makeEngineContext() as unknown as BrowserContext,
            close: async () => {},
          }),
          async () => ({ executable, version: "159" }),
        );
      const first = create();
      await first.setup(profile);
      await first.close();
      const next = create();
      try {
        const active = NodePath.join(
          directory,
          "server-browser",
          "managed-chrome",
          "profiles",
          profile.id,
        );
        const pid = (
          await NodeFSP.readFile(NodePath.join(active, "foreground-pid"), "utf8")
        ).trim();
        const owners = await NodeFSP.readdir(NodePath.join(active, ".jones-chrome-owner"));
        expect(owners).toHaveLength(1);
        expect(owners[0]).toContain("-" + pid + "-");
        expect(await profilePresence(directory, profile)).toMatchObject({ setupOpen: true });
        await expect(next.contextFor(profile)).rejects.toThrow("setup window");
        await expect(next.setup(profile)).rejects.toThrow("setup window");
      } finally {
        const folder = NodePath.join(
          directory,
          "server-browser",
          "managed-chrome",
          "profiles",
          profile.id,
        );
        await NodeFSP.writeFile(NodePath.join(folder, "release"), "");
        await vi.waitFor(
          async () => {
            expect((await profilePresence(directory, profile)).setupOpen).toBe(false);
          },
          { timeout: 3000 },
        );
      }
      const lock = NodePath.join(
        directory,
        "server-browser",
        "managed-chrome",
        "profiles",
        profile.id,
        "SingletonLock",
      );
      await NodeFSP.symlink("unknown-owner", lock);
      await expect(next.setup(profile)).rejects.toThrow("setup window");
      await NodeFSP.unlink(lock);
      await NodeFSP.symlink(NodeOS.hostname() + "-" + process.pid, lock);
      expect((await profilePresence(directory, profile)).setupOpen).toBe(true);
      expect((await profilePresence(directory, profile, true)).setupOpen).toBe(false);
      await expect(next.contextFor(profile)).rejects.toThrow("setup window");
      await NodeFSP.unlink(lock);
      // No local process can have this PID on macOS or Linux, so a crash can recover.
      await NodeFSP.symlink(NodeOS.hostname() + "-2147483647", lock);
      expect((await profilePresence(directory, profile)).setupOpen).toBe(false);
      await next.contextFor(profile);
      await next.close();
    },
  );

  it("requires Aqua for managed availability and rejects a setup process that immediately exits", async () => {
    const profile = managedProfile(1);
    let manager = "Background";
    // Node rejects Chrome flags at startup, exercising the real spawn/exit path on Linux too.
    const find = vi.fn(async () => ({
      executable: HostProcess.ExecutablePath.defaultValue(),
      version: "159",
    }));
    const pool = new ManagedChrome(
      {
        profilesDir: NodePath.join(directory, "server-browser", "profiles"),
        executable: async () => "/shell",
        chrome: { version: "159", platform: "darwin" },
      },
      (options) => new ServerBrowserContexts(options),
      (platform) => findManagedChrome(platform, async () => manager, find),
    );
    expect(await pool.available()).toBe(false);
    await expect(pool.setup(profile)).rejects.toThrow("desktop session");
    expect(find).not.toHaveBeenCalled();
    expect(pool.setupOpen(profile.id)).toBe(false);
    manager = "Aqua";
    expect(await pool.available()).toBe(true);
    expect(find).toHaveBeenCalledWith("darwin", ["/Applications/Google Chrome.app"]);
    await expect(pool.setup(profile)).rejects.toThrow("could not keep the setup window open");
    expect(pool.setupOpen(profile.id)).toBe(false);
    await pool.close();
  });

  it("opens and clears ordinary profiles with managed-looking IDs in both ordinary stores", async () => {
    const { engines, state, opened, cleared } = setupEngines();
    const { id } = managedProfile(1);
    await engines.contextFor(id);
    state.on = true;
    await engines.contextFor(id);
    await engines.clearProfile(id);
    expect(cleared).toEqual([
      `/state/server-browser/profiles/${id}`,
      `/state/server-browser/installed-chrome/profiles/${id}`,
    ]);
    expect(opened).toEqual(cleared);
    await engines.close();
  });

  it("enables the reconnect picture repair for Managed Chrome even with installed Chrome off", async () => {
    const profile = managedProfile(1);
    const engines = new EngineContexts(
      {
        profilesDir: NodePath.join(directory, "server-browser", "profiles"),
        executable: async () => "/shell",
        chrome: { version: "159", platform: "darwin" },
      },
      { profile: () => profile, useInstalledChrome: async () => false, find: async () => null },
    );
    const chrome = makeEngineContext() as unknown as BrowserContext;
    using _launch = vi.spyOn(engines.managed, "contextFor").mockResolvedValue(chrome);
    const context = await engines.contextFor(profile.id);
    expect(context).toBe(chrome);
    expect(engines.drawsWindowAfterResize(context)).toBe(true);
    await engines.close();
  });

  it("refuses managed launches on Linux and never clears a managed ID", async () => {
    const profile = managedProfile(1);
    const executable = vi.fn(async () => "/shell");
    const engines = new EngineContexts(
      {
        profilesDir: NodePath.join(directory, "server-browser", "profiles"),
        executable,
        chrome: { version: "159", platform: "linux" },
      },
      { profile: () => profile, useInstalledChrome: async () => false, find: async () => null },
    );
    await expect(engines.contextFor(profile.id)).rejects.toMatchObject({
      _tag: "PreviewProfileError",
    });
    await expect(engines.managed.setup(profile)).rejects.toMatchObject({
      _tag: "PreviewProfileError",
    });
    await expect(engines.clearProfile(profile.id)).rejects.toThrow("cannot be cleared");
    expect(executable).not.toHaveBeenCalled();
    await engines.close();
  });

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

  it.skipIf(windows)("a delayed release cannot remove a replacement Chrome reservation", () => {
    const staleRelease = reserveChrome(directory, 2147483647);
    const release = reserveChrome(directory, process.pid);
    staleRelease();
    expect(() => reserveChrome(directory, process.pid)).toThrow("already in use");
    release();
    reserveChrome(directory, process.pid)();
  });

  it.skipIf(windows)("refuses a live PID that is not the launcher's parent", async () => {
    const script = NodePath.join(directory, "launch");
    await NodeFSP.writeFile(script, managedWatchdog("/bin/echo", process.ppid), { mode: 0o700 });
    const result = NodeChildProcess.spawnSync(script, ["unowned"], {
      encoding: "utf8",
      timeout: 3000,
    });
    expect(result.stdout).toBe("");
    expect(result.status).toBe(1);
  });

  it.skipIf(windows)("passes both Playwright pipes through the Chrome supervisor", async () => {
    const script = NodePath.join(directory, "launch");
    const executable = NodePath.join(directory, "chrome with pipes");
    await NodeFSP.writeFile(executable, '#!/bin/sh\nread request <&3 && echo "$request" >&4\n', {
      mode: 0o700,
    });
    await NodeFSP.writeFile(script, managedWatchdog(executable, process.pid), { mode: 0o700 });
    const chrome = NodeChildProcess.spawn(script, ["--remote-debugging-pipe"], {
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
      timeout: 3000,
    });
    const closed = once(chrome, "close");
    const response = once(chrome.stdio[4]!, "data");
    const request = chrome.stdio[3];
    if (!request || !("end" in request)) throw new Error("Missing writable Chrome pipe.");
    request.end("request\n");
    expect(String((await response)[0])).toBe("request\n");
    expect(await closed).toEqual([0, null]);
  });

  it.skipIf(windows).each([false, true])(
    "ends Chrome on server death even if it ignores SIGTERM (%s)",
    async (ignoreTerm) => {
      const script = NodePath.join(directory, "launch");
      const executable = NodePath.join(directory, "it's chrome");
      await NodeFSP.writeFile(
        executable,
        `#!/usr/bin/env node
process.on("SIGTERM", () => {console.log("terminated"); if (!${ignoreTerm}) process.exit(0)});
console.log(process.argv[2]);
setTimeout(() => { console.log("expired"); process.exit(1) }, 10000);
`,
        { mode: 0o755 },
      );
      // Wait for the script to be written with the actual parent's PID.
      const server = NodeChildProcess.spawn(
        "/bin/sh",
        ["-c", 'read ready || exit 1; "$@" & wait', "server", script, "--flag with space"],
        {
          stdio: ["pipe", "pipe", "ignore"],
        },
      );
      await NodeFSP.writeFile(script, managedWatchdog(executable, server.pid!, "", script), {
        mode: 0o755,
      });
      server.stdin.end("start\n");
      const [output] = await once(server.stdout, "data");
      expect(String(output)).toBe("--flag with space\n");
      let result = "";
      server.stdout.on("data", (chunk) => {
        result += String(chunk);
      });
      const closed = once(server.stdout, "end");
      server.kill("SIGKILL");
      await closed;
      // A leaked process would reach the fixture's own expiry and print "expired".
      expect(result).toBe("terminated\n");
      // The killed server never got to release its launcher.
      await expect(NodeFSP.stat(script)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
});
