import * as NodeEvents from "node:events";
import type { BrowserContext, CDPSession } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { EngineContexts } from "./EngineContexts.ts";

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

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("EngineContexts", () => {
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
