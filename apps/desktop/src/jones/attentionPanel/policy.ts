import { ATTENTION_PANEL_ROUTE } from "./channels.ts";

export interface PanelRectangle {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface FocusTarget {
  readonly environmentId: string;
  readonly threadId: string;
}

const PREFERRED_SIZE = { width: 440, height: 600 } as const;
const MINIMUM_SIZE = { width: 360, height: 220 } as const;
const MARGIN = 16;

export const ATTENTION_PANEL_MINIMUM_SIZE = MINIMUM_SIZE;

/** Top right of the display's work area, clear of the menu bar and the main window's dock. */
export function attentionPanelBounds(workArea: PanelRectangle): PanelRectangle {
  const width = Math.max(
    MINIMUM_SIZE.width,
    Math.min(PREFERRED_SIZE.width, workArea.width - 2 * MARGIN),
  );
  const height = Math.max(
    MINIMUM_SIZE.height,
    Math.min(PREFERRED_SIZE.height, workArea.height - 2 * MARGIN),
  );
  return {
    x: Math.round(workArea.x + Math.max(0, workArea.width - width - MARGIN)),
    y: Math.round(workArea.y + MARGIN),
    width: Math.round(width),
    height: Math.round(height),
  };
}

/** The app's own address with the panel route in its hash, or null for an address that cannot carry one. */
export function attentionPanelUrl(applicationUrl: string): string | null {
  try {
    const url = new URL(applicationUrl);
    if (url.username || url.password) return null;
    url.hash = `#${ATTENTION_PANEL_ROUTE}`;
    return url.href;
  } catch {
    return null;
  }
}

/** A thread to open in the main window: two plain, bounded identifiers and nothing else. */
export function parseFocusTarget(raw: unknown): FocusTarget | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { environmentId, threadId } = raw as Record<string, unknown>;
  const valid = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\0\r\n]/.test(value);
  return valid(environmentId) && valid(threadId) ? { environmentId, threadId } : null;
}

export interface PanelSenderEvidence {
  readonly destroyed: boolean;
  readonly senderId: number;
  /** The invoking frame is its page's top-level frame. */
  readonly isMainFrame: boolean;
  readonly mainWindowContentsId: number;
  readonly panelContentsId: number | null;
}

export type PanelRole = "main" | "panel";

/** Only the main window's document and the panel's own document may drive the panel. */
export function authorizePanelSender(evidence: PanelSenderEvidence): PanelRole | null {
  if (evidence.destroyed || !evidence.isMainFrame) return null;
  if (evidence.senderId === evidence.mainWindowContentsId) return "main";
  if (evidence.panelContentsId !== null && evidence.senderId === evidence.panelContentsId) {
    return "panel";
  }
  return null;
}

/** Which roles may invoke which channel. The panel may only ask to open a thread. */
export function roleMayInvoke(
  role: PanelRole,
  action: "open" | "close" | "focusMainThread",
): boolean {
  if (action === "focusMainThread") return true;
  return role === "main";
}
