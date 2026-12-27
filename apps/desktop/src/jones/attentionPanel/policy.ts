export interface PanelRectangle {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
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
