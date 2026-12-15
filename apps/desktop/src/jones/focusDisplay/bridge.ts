import { ipcRenderer } from "electron";

import { FOCUS_DISPLAY_CHANNELS as channels } from "./channels.ts";
import { parseFocusDisplayInfo, type FocusDisplayInfo } from "./detect.ts";

/**
 * The preload global Focus Mode uses to read whether the desktop window currently sits on a
 * built-in laptop display. Kept on its own global so the shared desktop bridge contract stays unchanged.
 */
export function createFocusDisplayBridge() {
  return {
    getDisplayInfo: (): FocusDisplayInfo | null => {
      try {
        return parseFocusDisplayInfo(ipcRenderer.sendSync(channels.get));
      } catch {
        return null;
      }
    },
    onDisplayInfoChange: (listener: (info: FocusDisplayInfo) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
        const parsed = parseFocusDisplayInfo(value);
        if (parsed !== null) listener(parsed);
      };
      ipcRenderer.on(channels.change, handler);
      return () => ipcRenderer.removeListener(channels.change, handler);
    },
  };
}
