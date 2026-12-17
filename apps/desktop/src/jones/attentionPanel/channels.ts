/** IPC between the main window, the pop-out panel window and the desktop main process. */
export const ATTENTION_PANEL_CHANNELS = {
  open: "jones:attention-panel:open",
  close: "jones:attention-panel:close",
  focusMainThread: "jones:attention-panel:focus-main-thread",
  /** Sent to the main window's renderer when the panel asks it to open a thread. */
  focusThread: "jones:attention-panel:focus-thread",
} as const;

/**
 * The route the panel window's renderer shows, behind the desktop app's hash history. It must
 * match `ATTENTION_PANEL_PATH` in the web app's attention notifications; neither side imports
 * the other, and the preload global is typed on the web side instead of in the shared contracts.
 */
export const ATTENTION_PANEL_ROUTE = "/jones-attention-panel";
