import { ipcRenderer } from "electron";

import { ATTENTION_PANEL_CHANNELS as channels } from "./channels.ts";

interface FocusTarget {
  readonly environmentId: string;
  readonly threadId: string;
}

/**
 * The preload global the web app's notification stack uses to open and close the pop-out panel
 * and to open a thread in the main window. It is not part of the shared desktop bridge contract.
 */
export function createAttentionPanelBridge() {
  return {
    openAttentionPanel: async (): Promise<boolean> =>
      (await ipcRenderer.invoke(channels.open)) === true,
    closeAttentionPanel: async (): Promise<void> => {
      await ipcRenderer.invoke(channels.close);
    },
    focusMainThread: async (target: FocusTarget): Promise<boolean> =>
      (await ipcRenderer.invoke(channels.focusMainThread, {
        environmentId: target.environmentId,
        threadId: target.threadId,
      })) === true,
    onFocusThread: (listener: (target: FocusTarget) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
        if (typeof value !== "object" || value === null) return;
        const { environmentId, threadId } = value as Record<string, unknown>;
        if (typeof environmentId !== "string" || typeof threadId !== "string") return;
        listener({ environmentId, threadId });
      };
      ipcRenderer.on(channels.focusThread, handler);
      return () => ipcRenderer.removeListener(channels.focusThread, handler);
    },
  };
}
