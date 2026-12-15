import * as Electron from "electron";

import {
  FocusDisplayHost,
  type FocusDisplayScreenEvent,
  type FocusDisplayWindowEvent,
} from "./host.ts";

function bindWindowEvent(
  window: Electron.BrowserWindow,
  action: "on" | "removeListener",
  event: FocusDisplayWindowEvent,
  listener: () => void,
): void {
  switch (event) {
    case "move":
      window[action]("move", listener);
      break;
    case "resize":
      window[action]("resize", listener);
      break;
    case "enter-full-screen":
      window[action]("enter-full-screen", listener);
      break;
    case "leave-full-screen":
      window[action]("leave-full-screen", listener);
      break;
    case "closed":
      window[action]("closed", listener);
      break;
  }
}

function bindScreenEvent(
  action: "on" | "removeListener",
  event: FocusDisplayScreenEvent,
  listener: () => void,
): void {
  switch (event) {
    case "display-metrics-changed":
      Electron.screen[action]("display-metrics-changed", listener);
      break;
    case "display-added":
      Electron.screen[action]("display-added", listener);
      break;
    case "display-removed":
      Electron.screen[action]("display-removed", listener);
      break;
  }
}

/** Attaches display detection to the main desktop window for Focus Mode layout selection. */
export function attachFocusDisplay(main: Electron.BrowserWindow): FocusDisplayHost {
  return new FocusDisplayHost({
    main: {
      isDestroyed: () => main.isDestroyed(),
      getBounds: () => main.getBounds(),
      webContents: main.webContents,
      on: (event, listener) => bindWindowEvent(main, "on", event, listener),
      removeListener: (event, listener) => bindWindowEvent(main, "removeListener", event, listener),
    },
    screen: {
      getDisplayMatching: (rect) => Electron.screen.getDisplayMatching(rect),
      getPrimaryDisplay: () => Electron.screen.getPrimaryDisplay(),
      on: (event, listener) => bindScreenEvent("on", event, listener),
      removeListener: (event, listener) => bindScreenEvent("removeListener", event, listener),
    },
    ipc: Electron.ipcMain,
  });
}
