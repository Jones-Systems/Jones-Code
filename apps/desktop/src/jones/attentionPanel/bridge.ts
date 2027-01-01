import { ipcRenderer } from "electron";
import { ATTENTION_PANEL_CHANNELS as channels } from "./channels.ts";

export function createAttentionPanelBridge() {
  return {
    onClosed(listener: (name: string) => void) {
      const closed = (_event: Electron.IpcRendererEvent, name: string) => listener(name);
      ipcRenderer.on(channels.closed, closed);
      return () => ipcRenderer.removeListener(channels.closed, closed);
    },
    readDrafts: (): string | null => ipcRenderer.sendSync(channels.readDrafts),
    saveDrafts: (drafts: string | null) => ipcRenderer.send(channels.saveDrafts, drafts),
  };
}
