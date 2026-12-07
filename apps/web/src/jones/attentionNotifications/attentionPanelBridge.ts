/**
 * The desktop shell's pop-out panel, exposed on its own global so the shared desktop bridge type
 * in the contracts package stays untouched. Absent in a plain browser, where the pop-out is a
 * floating panel inside the page instead.
 */
export interface AttentionPanelBridge {
  /** Shows the floating panel without taking focus. Resolves false when it could not open. */
  readonly openAttentionPanel: () => Promise<boolean>;
  readonly closeAttentionPanel: () => Promise<void>;
  /** Brings the main window forward and opens the thread there. */
  readonly focusMainThread: (target: {
    readonly environmentId: string;
    readonly threadId: string;
  }) => Promise<boolean>;
  /** Called in the main window when the panel asks to open a thread. Returns its unsubscribe. */
  readonly onFocusThread: (
    listener: (target: { readonly environmentId: string; readonly threadId: string }) => void,
  ) => () => void;
}

const ATTENTION_PANEL_BRIDGE_KEY = "jonesAttentionPanel";

export function getAttentionPanelBridge(): AttentionPanelBridge | null {
  const bridge = (globalThis as unknown as Record<string, unknown>)[ATTENTION_PANEL_BRIDGE_KEY];
  return typeof bridge === "object" && bridge !== null ? (bridge as AttentionPanelBridge) : null;
}

/** The pop-out panel window loads the app at this path, so the root route can render only the panel. */
export const ATTENTION_PANEL_PATH = "/jones-attention-panel";
