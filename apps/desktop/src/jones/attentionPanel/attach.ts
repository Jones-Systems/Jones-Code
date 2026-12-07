import * as Electron from "electron";

import { AttentionPanelManager, type AttentionPanelOptions } from "./manager.ts";

/** The real Electron surfaces the manager is given; everything else comes from the caller. */
export function attachAttentionPanel(
  options: Omit<AttentionPanelOptions, "createWindow" | "ipc" | "workArea">,
): AttentionPanelManager {
  return new AttentionPanelManager({
    ...options,
    createWindow: (windowOptions) => new Electron.BrowserWindow(windowOptions),
    ipc: Electron.ipcMain,
    workArea: () =>
      (
        Electron.screen.getDisplayMatching(options.main.getBounds()) ??
        Electron.screen.getPrimaryDisplay()
      ).workArea,
  });
}
