// oxlint-disable effecttsgo/node-builtin-import -- Runs the real launch script against real processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { BrowserContext, CDPSession } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { EngineContexts } from "./EngineContexts.ts";
import {
  chromeMetadata,
  findInstalledChrome,
  installedChromeLaunch,
  watchdogScript,
} from "./installedChrome.ts";

const IDLE_MS = 1_000;

const makeContext = () => {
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

const setup = () => {
  const state = { on: false, installed: true };
  const contexts: Array<ReturnType<typeof makeContext>> = [];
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
            const context = makeContext();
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
    const { engines, state, opened, cleared } = setup();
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

    await engines.clearProfile("work");
    expect(cleared).toEqual(opened);
  });

  it("falls back to the built-in browser and says so when Chrome is missing", async () => {
    const { engines, state, opened, onMissing } = setup();
    state.on = true;
    state.installed = false;
    const context = await engines.contextFor("work");
    expect(opened).toEqual(["/state/server-browser/profiles/work"]);
    expect(engines.engineLabel(context)).toBe("Built-in browser 159 (Google Chrome not found)");
    expect(onMissing).toHaveBeenCalledOnce();
  });

  it("quits an unused Chrome profile, never one with a tab open", async () => {
    const { engines, state, contexts } = setup();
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
    const { engines, state, contexts } = setup();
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
    const { engines, state } = setup();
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
