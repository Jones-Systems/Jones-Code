import type { WebContents } from "electron";
import { ATTENTION_PANEL_CHANNELS as channels } from "./channels.ts";

/**
 * A reload or renderer crash loses unsent approval notes and ticks. Keep them in memory
 * only for this main window's lifetime. Its private IPC emitter dies with the contents.
 */
export function attachAttentionPanel(main: WebContents) {
  let drafts: string | null = null;
  main.ipc.on(channels.readDrafts, (event) => {
    event.returnValue = event.senderFrame === main.mainFrame ? drafts : null;
  });
  main.ipc.on(channels.saveDrafts, (event, value: unknown) => {
    if (event.senderFrame === main.mainFrame && (typeof value === "string" || value === null)) {
      drafts = value;
    }
  });
}
