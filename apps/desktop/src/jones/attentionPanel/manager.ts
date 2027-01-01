import type { BrowserWindow, BrowserWindowConstructorOptions } from "electron";
import { ATTENTION_PANEL_CHANNELS as channels } from "./channels.ts";
import {
  ATTENTION_PANEL_MINIMUM_SIZE,
  attentionPanelBounds,
  type PanelRectangle,
} from "./policy.ts";
import { markAttentionPanelWindow } from "./roles.ts";

// Only consulted after the main frame has authorized this exact about:blank child.
export function isAttentionPanel(name: string) {
  return /^jones-attention:[0-9]+$/.test(name);
}

export function attentionPanelWindowOptions(input: {
  readonly platform: NodeJS.Platform;
  readonly workArea: PanelRectangle;
  readonly backgroundColor: string;
  readonly iconPath?: string | undefined;
}): BrowserWindowConstructorOptions {
  return {
    ...attentionPanelBounds(input.workArea),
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

export function manageAttentionPanel(
  main: BrowserWindow,
  panel: BrowserWindow,
  name: string,
  platform: NodeJS.Platform,
) {
  markAttentionPanelWindow(panel);
  panel.setMenu(null);
  if (platform === "darwin") {
    panel.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      // Changing the app's process type can hide its Dock icon and menu bar.
      skipTransformProcessType: true,
    });
  }
  const destroy = () => {
    if (!panel.isDestroyed()) panel.destroy();
  };
  panel.webContents.on("will-attach-webview", (event) => event.preventDefault());
  panel.webContents.on("did-fail-load", (_event, _code, _description, _url, isMainFrame) => {
    if (isMainFrame) destroy();
  });
  panel.webContents.on("render-process-gone", destroy);
  panel.once("closed", () => {
    if (!main.isDestroyed() && !main.webContents.isDestroyed()) {
      main.webContents.send(channels.closed, name);
    }
  });
}
