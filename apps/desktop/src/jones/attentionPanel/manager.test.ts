import * as NodeEvents from "node:events";
import type { BrowserWindow, BrowserWindowConstructorOptions, WebContents } from "electron";
import { describe, expect, it, vi } from "vite-plus/test";

import { ATTENTION_PANEL_CHANNELS as channels } from "./channels.ts";
import { manageAttentionPanel, attentionPanelWindowOptions } from "./manager.ts";
import { attachAttentionPanel } from "./attach.ts";
import { isThreadMonitorWindow } from "../threadMonitor/roles.ts";

class FakeContents extends NodeEvents.EventEmitter {
  readonly id: number;
  destroyed = false;
  readonly mainFrame = {};
  readonly send = vi.fn();
  constructor(id: number) {
    super();
    this.id = id;
  }
  isDestroyed() {
    return this.destroyed;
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

describe("attentionPanelWindowOptions", () => {
  const input = {
    platform: "darwin" as const,
    workArea: { x: 0, y: 0, width: 1600, height: 900 },

    backgroundColor: "#101010",
  };

  it("is a sandboxed always-on-top window kept out of the task bar", () => {
    const options = attentionPanelWindowOptions(input);
    expect(options).toMatchObject({
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      x: 1144,
      y: 16,
      width: 440,
      height: 600,
    });
    expect(options.webPreferences?.preload).toBeUndefined();
    expect(options.webPreferences).toMatchObject({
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

describe("the main renderer's panel", () => {
  function attach(platform: NodeJS.Platform = "darwin") {
    const main = new FakeWindow(1);
    const child = new FakeWindow(2);
    manageAttentionPanel(
      main as unknown as BrowserWindow,
      child as unknown as BrowserWindow,
      "jones-attention:7",
      platform,
    );
    return { main, child };
  }

  it("keeps the auxiliary child on all macOS workspaces without booting another client", () => {
    const { child } = attach();
    expect(isThreadMonitorWindow(child)).toBe(true);
    expect(child.loadURL).not.toHaveBeenCalled();
    expect(child.setMenu).toHaveBeenCalledWith(null);
    expect(child.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    expect(attach("win32").child.setVisibleOnAllWorkspaces).not.toHaveBeenCalled();
    const preventDefault = vi.fn();
    child.webContents.emit("will-attach-webview", { preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
  });

  it.each(["closed", "did-fail-load", "render-process-gone"])(
    "reports %s even without pagehide",
    (event) => {
      const { main, child } = attach();
      child.webContents.emit("did-fail-load", {}, -2, "failed", "", false);
      expect(child.destroyed).toBe(false);
      if (event === "closed") child.close();
      else child.webContents.emit(event, {}, -2, "failed", "", true);
      expect(child.destroyed).toBe(true);
      expect(main.webContents.send).toHaveBeenCalledExactlyOnceWith(
        channels.closed,
        "jones-attention:7",
      );
    },
  );

  it("retains drafts only for the owning contents and rejects subframes", () => {
    const ipc = new NodeEvents.EventEmitter();
    const mainFrame = {};
    attachAttentionPanel({ ipc, mainFrame } as unknown as WebContents);
    const read = (senderFrame: object) => {
      const event = { senderFrame, returnValue: undefined };
      ipc.emit(channels.readDrafts, event);
      return event.returnValue;
    };
    ipc.emit(channels.saveDrafts, { senderFrame: mainFrame }, "ticks");
    ipc.emit(channels.saveDrafts, { senderFrame: {} }, "overwrite");
    expect(read({})).toBeNull();
    expect(read(mainFrame)).toBe("ticks");
    ipc.emit(channels.saveDrafts, { senderFrame: mainFrame }, null);
    expect(read(mainFrame)).toBeNull();
  });
});
