import type { BrowserWindow, BrowserWindowConstructorOptions, IpcMainInvokeEvent } from "electron";

import { ATTENTION_PANEL_CHANNELS as channels } from "./channels.ts";
import {
  ATTENTION_PANEL_MINIMUM_SIZE,
  attentionPanelBounds,
  attentionPanelUrl,
  authorizePanelSender,
  parseFocusTarget,
  roleMayInvoke,
  type PanelRectangle,
} from "./policy.ts";
import { markAttentionPanelWindow } from "./roles.ts";

export interface AttentionPanelOptions {
  readonly main: BrowserWindow;
  /** The app's own address, which the panel's route is added to. */
  readonly applicationUrl: string;
  readonly preloadPath: string;
  readonly platform: NodeJS.Platform;
  readonly backgroundColor: string;
  readonly iconPath?: string | undefined;
  readonly workArea: () => PanelRectangle;
  readonly createWindow: (options: BrowserWindowConstructorOptions) => BrowserWindow;
  readonly ipc: {
    readonly handle: (
      channel: string,
      listener: (event: IpcMainInvokeEvent, raw: unknown) => unknown,
    ) => void;
    readonly removeHandler: (channel: string) => void;
  };
  /** Opens a link in the user's browser; called only for URLs `isWebUrl` accepts. */
  readonly openExternal: (url: string) => void;
  readonly isWebUrl: (url: string) => boolean;
  /** Brings the main window forward. */
  readonly revealMain: () => void;
}

/**
 * Window options for the pop-out panel: a small always-on-top window that stays out of the task
 * bar and, on macOS, is a non-activating panel on every workspace. It runs the same sandboxed
 * app preload as the main window and nothing else.
 */
export function attentionPanelWindowOptions(input: {
  readonly platform: NodeJS.Platform;
  readonly bounds: PanelRectangle;
  readonly preloadPath: string;
  readonly backgroundColor: string;
  readonly iconPath?: string | undefined;
}): BrowserWindowConstructorOptions {
  return {
    ...input.bounds,
    minWidth: ATTENTION_PANEL_MINIMUM_SIZE.width,
    minHeight: ATTENTION_PANEL_MINIMUM_SIZE.height,
    show: false,
    title: "Waiting on you",
    backgroundColor: input.backgroundColor,
    alwaysOnTop: true,
    skipTaskbar: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    autoHideMenuBar: true,
    ...(input.iconPath === undefined ? {} : { icon: input.iconPath }),
    ...(input.platform === "darwin" ? { type: "panel" as const } : {}),
    webPreferences: {
      preload: input.preloadPath,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      // Answers are typed here while the window is behind other apps; timers must keep running.
      backgroundThrottling: false,
      spellcheck: false,
      safeDialogs: true,
      disableDialogs: true,
    },
  };
}

/**
 * Owns the pop-out panel for one main window. The main window's renderer opens and closes it as
 * requests are popped out and docked back; the panel asks the main window to open a thread.
 * Both ask over IPC, and only those two documents are answered.
 */
export class AttentionPanelManager {
  private panel: BrowserWindow | null = null;
  private disposed = false;
  private readonly cleanups: Array<() => void> = [];
  private readonly options: AttentionPanelOptions;

  constructor(options: AttentionPanelOptions) {
    this.options = options;
    this.handle(channels.open, "open", () => this.open());
    this.handle(channels.close, "close", () => {
      this.close();
      return true;
    });
    this.handle(channels.focusMainThread, "focusMainThread", (_role, raw) =>
      this.focusMainThread(raw),
    );
    const onMainClosed = () => this.dispose();
    options.main.on("closed", onMainClosed);
    this.cleanups.push(() => options.main.removeListener("closed", onMainClosed));
  }

  private handle(
    channel: string,
    action: "open" | "close" | "focusMainThread",
    run: (role: "main" | "panel", raw: unknown) => unknown,
  ): void {
    this.options.ipc.handle(channel, (event, raw) => {
      const sender = event.sender;
      const panel = this.livePanel();
      const role = authorizePanelSender({
        destroyed: this.disposed || sender.isDestroyed(),
        senderId: sender.id,
        isMainFrame: event.senderFrame === sender.mainFrame,
        mainWindowContentsId: this.options.main.webContents.id,
        panelContentsId: panel === null ? null : panel.webContents.id,
      });
      // Errors name neither the payload nor the reason.
      if (role === null || !roleMayInvoke(role, action)) {
        throw new Error("Unauthorized attention panel request");
      }
      return run(role, raw);
    });
    this.cleanups.push(() => this.options.ipc.removeHandler(channel));
  }

  private livePanel(): BrowserWindow | null {
    if (this.panel !== null && this.panel.isDestroyed()) this.panel = null;
    return this.panel;
  }

  /** Shows the panel without taking focus. Resolves false when it cannot be opened. */
  open(): boolean {
    if (this.disposed || this.options.main.isDestroyed()) return false;
    const existing = this.livePanel();
    if (existing !== null) {
      if (!existing.isVisible()) existing.showInactive();
      return true;
    }
    const url = attentionPanelUrl(this.options.applicationUrl);
    if (url === null) return false;
    const panel = this.options.createWindow(
      attentionPanelWindowOptions({
        platform: this.options.platform,
        bounds: attentionPanelBounds(this.options.workArea()),
        preloadPath: this.options.preloadPath,
        backgroundColor: this.options.backgroundColor,
        iconPath: this.options.iconPath,
      }),
    );
    this.panel = panel;
    markAttentionPanelWindow(panel);
    panel.setMenu(null);
    if (this.options.platform === "darwin") {
      panel.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        // Electron's workspace transform can hide the whole app's Dock icon and menu bar.
        skipTransformProcessType: true,
      });
    }
    // Popups reach here without a caller, so only web links pass, and only to the user's browser.
    panel.webContents.setWindowOpenHandler(({ url: target }) => {
      if (this.options.isWebUrl(target)) this.options.openExternal(target);
      return { action: "deny" };
    });
    // The panel never navigates away from its route; a hash change is not a navigation event.
    panel.webContents.on("will-navigate", (event) => event.preventDefault());
    panel.webContents.on("will-attach-webview", (event) => event.preventDefault());
    panel.once("ready-to-show", () => {
      if (this.panel === panel && !panel.isDestroyed()) panel.showInactive();
    });
    panel.on("closed", () => {
      if (this.panel === panel) this.panel = null;
    });
    void panel.loadURL(url).catch(() => {
      if (this.panel === panel && !panel.isDestroyed()) panel.destroy();
    });
    return true;
  }

  close(): void {
    const panel = this.livePanel();
    this.panel = null;
    if (panel !== null) panel.close();
  }

  /** Brings the main window forward and tells its renderer to open the thread. */
  focusMainThread(raw: unknown): boolean {
    const target = parseFocusTarget(raw);
    const { main } = this.options;
    if (target === null || this.disposed || main.isDestroyed() || main.webContents.isDestroyed()) {
      return false;
    }
    this.options.revealMain();
    main.webContents.send(channels.focusThread, target);
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    const panel = this.livePanel();
    this.panel = null;
    if (panel !== null) panel.destroy();
  }
}
