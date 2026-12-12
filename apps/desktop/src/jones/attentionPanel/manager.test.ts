// @effect-diagnostics nodeBuiltinImport:off - In-memory Electron doubles; no windows are created.
import * as NodeEvents from "node:events";
import type { BrowserWindow, BrowserWindowConstructorOptions, IpcMainInvokeEvent } from "electron";
import { describe, expect, it, vi } from "vite-plus/test";

import { ATTENTION_PANEL_CHANNELS as channels } from "./channels.ts";
import { AttentionPanelManager, attentionPanelWindowOptions } from "./manager.ts";
import { isThreadMonitorWindow } from "../threadMonitor/roles.ts";

class FakeContents extends NodeEvents.EventEmitter {
  readonly id: number;
  destroyed = false;
  readonly mainFrame = {};
  readonly send = vi.fn();
  windowOpenHandler: ((details: { url: string }) => { action: string }) | null = null;
  constructor(id: number) {
    super();
    this.id = id;
  }
  isDestroyed() {
    return this.destroyed;
  }
  setWindowOpenHandler(handler: (details: { url: string }) => { action: string }) {
    this.windowOpenHandler = handler;
  }
}

class FakeWindow extends NodeEvents.EventEmitter {
  readonly webContents: FakeContents;
  destroyed = false;
  visible = false;
  readonly showInactive = vi.fn(() => {
    this.visible = true;
  });
  readonly setMenu = vi.fn();
  readonly setVisibleOnAllWorkspaces = vi.fn();
  readonly loadURL = vi.fn(async (_url: string) => undefined);
  readonly close = vi.fn(() => {
    this.destroyed = true;
    this.emit("closed");
  });
  readonly destroy = vi.fn(() => {
    this.destroyed = true;
    this.emit("closed");
  });
  readonly options: BrowserWindowConstructorOptions;
  constructor(id: number, options: BrowserWindowConstructorOptions = {}) {
    super();
    this.options = options;
    this.webContents = new FakeContents(id);
  }
  isDestroyed() {
    return this.destroyed;
  }
  isVisible() {
    return this.visible;
  }
}

type Handler = (event: IpcMainInvokeEvent, raw: unknown) => unknown;

function harness(platform: NodeJS.Platform = "darwin", loadFails = false) {
  const main = new FakeWindow(10);
  const created: FakeWindow[] = [];
  const handlers = new Map<string, Handler>();
  const openExternal = vi.fn();
  const revealMain = vi.fn();
  const manager = new AttentionPanelManager({
    main: main as unknown as BrowserWindow,
    applicationUrl: "t3code://app/",
    preloadPath: "/app/preload.cjs",
    platform,
    backgroundColor: "#101010",
    workArea: () => ({ x: 0, y: 0, width: 1600, height: 900 }),
    createWindow: (options) => {
      const window = new FakeWindow(20 + created.length, options);
      if (loadFails) window.loadURL.mockRejectedValue(new Error("offline"));
      created.push(window);
      return window as unknown as BrowserWindow;
    },
    ipc: {
      handle: (channel, listener) => handlers.set(channel, listener as Handler),
      removeHandler: (channel) => handlers.delete(channel),
    },
    openExternal,
    isWebUrl: (url) => /^https?:/.test(url),
    revealMain,
  });
  const invoke = (channel: string, from: FakeWindow | { id: number }, raw?: unknown) => {
    const handler = handlers.get(channel);
    if (handler === undefined) throw new Error(`no handler for ${channel}`);
    const contents = "webContents" in from ? from.webContents : null;
    const sender = {
      id: contents?.id ?? (from as { id: number }).id,
      isDestroyed: () => contents?.destroyed ?? false,
      mainFrame: contents?.mainFrame ?? {},
    };
    return handler({ sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent, raw);
  };
  return { main, created, handlers, manager, invoke, openExternal, revealMain };
}

describe("attentionPanelWindowOptions", () => {
  const input = {
    platform: "darwin" as const,
    bounds: { x: 1, y: 2, width: 440, height: 600 },
    preloadPath: "/app/preload.cjs",
    backgroundColor: "#101010",
  };

  it("is a sandboxed always-on-top window kept out of the task bar", () => {
    const options = attentionPanelWindowOptions(input);
    expect(options).toMatchObject({
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      x: 1,
      y: 2,
      width: 440,
      height: 600,
    });
    expect(options.webPreferences).toMatchObject({
      preload: "/app/preload.cjs",
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
    });
  });

  it("is a non-activating panel on macOS only", () => {
    expect(attentionPanelWindowOptions(input).type).toBe("panel");
    expect(attentionPanelWindowOptions({ ...input, platform: "win32" }).type).toBeUndefined();
    expect(attentionPanelWindowOptions({ ...input, platform: "linux" }).type).toBeUndefined();
  });
});

describe("AttentionPanelManager", () => {
  it("opens the panel on the app route without taking focus", () => {
    const { manager, created } = harness();
    expect(manager.open()).toBe(true);
    const [panel] = created;
    expect(panel?.loadURL).toHaveBeenCalledWith("t3code://app/#/jones-attention-panel");
    expect(panel?.showInactive).not.toHaveBeenCalled();
    panel?.emit("ready-to-show");
    expect(panel?.showInactive).toHaveBeenCalledOnce();
  });

  it("shows the panel on every workspace on macOS but not elsewhere", () => {
    const mac = harness("darwin");
    mac.manager.open();
    expect(mac.created[0]?.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    const win = harness("win32");
    win.manager.open();
    expect(win.created[0]?.setVisibleOnAllWorkspaces).not.toHaveBeenCalled();
  });

  it("keeps one panel, and re-shows a hidden one", () => {
    const { manager, created } = harness();
    manager.open();
    created[0]!.visible = false;
    manager.open();
    expect(created).toHaveLength(1);
    expect(created[0]?.showInactive).toHaveBeenCalledOnce();
  });

  it("opens a fresh panel after the user closes it", () => {
    const { manager, created } = harness();
    manager.open();
    created[0]!.destroyed = true;
    created[0]!.emit("closed");
    manager.open();
    expect(created).toHaveLength(2);
  });

  it("is kept out of main-window selection like the thread monitor", () => {
    const { manager, created } = harness();
    manager.open();
    expect(isThreadMonitorWindow(created[0]!)).toBe(true);
  });

  it("sends only web links to the browser and denies every popup", () => {
    const { manager, created, openExternal } = harness();
    manager.open();
    const handler = created[0]!.webContents.windowOpenHandler!;
    expect(handler({ url: "https://github.com/x/y/pull/1" })).toEqual({ action: "deny" });
    expect(handler({ url: "file:///etc/passwd" })).toEqual({ action: "deny" });
    expect(openExternal).toHaveBeenCalledOnce();
    expect(openExternal).toHaveBeenCalledWith("https://github.com/x/y/pull/1");
  });

  it("never navigates away from its route", () => {
    const { manager, created } = harness();
    manager.open();
    const event = { preventDefault: vi.fn() };
    created[0]!.webContents.emit("will-navigate", event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  it("destroys a panel whose page fails to load", async () => {
    const { manager, created } = harness("darwin", true);
    manager.open();
    await Promise.resolve();
    await Promise.resolve();
    expect(created[0]?.destroy).toHaveBeenCalledOnce();
    // A later open starts over rather than reusing the dead window.
    manager.open();
    expect(created).toHaveLength(2);
  });

  it("returns false instead of opening once the main window is gone", () => {
    const { manager, main, created } = harness();
    main.destroyed = true;
    expect(manager.open()).toBe(false);
    expect(created).toHaveLength(0);
  });

  describe("IPC", () => {
    it("lets the main window open and close the panel", () => {
      const { invoke, main, created } = harness();
      expect(invoke(channels.open, main)).toBe(true);
      expect(created).toHaveLength(1);
      expect(invoke(channels.close, main)).toBe(true);
      expect(created[0]?.close).toHaveBeenCalledOnce();
    });

    it("refuses open and close from the panel and from any other window", () => {
      const { invoke, main, created } = harness();
      invoke(channels.open, main);
      const panel = created[0]!;
      expect(() => invoke(channels.open, panel)).toThrow("Unauthorized");
      expect(() => invoke(channels.close, panel)).toThrow("Unauthorized");
      expect(() => invoke(channels.open, { id: 99 })).toThrow("Unauthorized");
      expect(() => invoke(channels.close, { id: 99 })).toThrow("Unauthorized");
    });

    it("lets the panel ask the main window to open a thread", () => {
      const { invoke, main, created, revealMain } = harness();
      invoke(channels.open, main);
      const target = { environmentId: "env-1", threadId: "thread-1" };
      expect(invoke(channels.focusMainThread, created[0]!, target)).toBe(true);
      expect(revealMain).toHaveBeenCalledOnce();
      expect(main.webContents.send).toHaveBeenCalledWith(channels.focusThread, target);
    });

    it("forwards only a validated target, stripped of extra fields", () => {
      const { invoke, main, created } = harness();
      invoke(channels.open, main);
      invoke(channels.focusMainThread, created[0]!, {
        environmentId: "e",
        threadId: "t",
        navigate: "https://evil.example",
      });
      expect(main.webContents.send).toHaveBeenCalledWith(channels.focusThread, {
        environmentId: "e",
        threadId: "t",
      });
    });

    it("answers false and does not raise the main window for a malformed target", () => {
      const { invoke, main, revealMain } = harness();
      expect(invoke(channels.focusMainThread, main, { environmentId: "e" })).toBe(false);
      expect(revealMain).not.toHaveBeenCalled();
      expect(main.webContents.send).not.toHaveBeenCalled();
    });

    it("answers no one from a subframe", () => {
      const { handlers, main } = harness();
      const sender = { id: main.webContents.id, isDestroyed: () => false, mainFrame: {} };
      expect(() =>
        handlers.get(channels.open)!(
          { sender, senderFrame: {} } as unknown as IpcMainInvokeEvent,
          undefined,
        ),
      ).toThrow("Unauthorized");
    });
  });

  it("closes the panel and removes its handlers when the main window closes", () => {
    const { manager, main, created, handlers } = harness();
    manager.open();
    expect(handlers.size).toBe(3);
    main.emit("closed");
    expect(created[0]?.destroy).toHaveBeenCalledOnce();
    expect(handlers.size).toBe(0);
    expect(manager.open()).toBe(false);
  });

  it("disposes once", () => {
    const { manager, created } = harness();
    manager.open();
    manager.dispose();
    manager.dispose();
    expect(created[0]?.destroy).toHaveBeenCalledOnce();
  });
});
