import { createContext, use, useLayoutEffect } from "react";

import type { PreviewPanelInlineSize } from "../../hooks/usePreviewPanelInlineSize";
import type { ResizableWidthHandlers } from "../../hooks/useResizableWidth";
import { fullWidthLayout, type FocusLayout } from "./resolveFocusLayout";

export interface FocusModeLayoutContextValue {
  /** True when Focus Mode is wanted and the viewport can hold it. */
  readonly isFocusModeActive: boolean;
  /** The tracks. Inactive layouts describe the unmodified full width. */
  readonly layout: FocusLayout;
  /** The x of the workspace's left edge: the left gutter, or 0 while the right panel is maximized. */
  readonly coreLeft: number;
  /**
   * The inline right panel is open beside the chat and sits in the right gutter. Reported by the
   * mounted thread view, so the shell never guesses from stored state.
   */
  readonly rightPanelOccupied: boolean;
  /** The right panel is maximized and takes the whole width, gutters included. */
  readonly rightPanelMaximized: boolean;
  readonly setRightPanelOccupied: (occupied: boolean) => void;
  readonly setRightPanelMaximized: (maximized: boolean) => void;
}

const NOOP = () => {};

/** What every reader sees outside a `FocusShell`: Focus Mode off, setters inert. */
const INACTIVE_FOCUS_MODE_LAYOUT: FocusModeLayoutContextValue = {
  isFocusModeActive: false,
  layout: fullWidthLayout(0),
  coreLeft: 0,
  rightPanelOccupied: false,
  rightPanelMaximized: false,
  setRightPanelOccupied: NOOP,
  setRightPanelMaximized: NOOP,
};

export const FocusModeLayoutContext = createContext<FocusModeLayoutContextValue>(
  INACTIVE_FOCUS_MODE_LAYOUT,
);

export function useFocusModeLayout(): FocusModeLayoutContextValue {
  return use(FocusModeLayoutContext);
}

/**
 * Called by the mounted, visible thread view to say where its inline right panel is. `occupied`
 * means open beside the chat; `maximized` means it fills the workspace. Cleared on unmount, so a
 * thread view that goes away cannot leave the shell reserving the gutter.
 */
export function useReportFocusRightPanel(input: {
  readonly enabled: boolean;
  readonly occupied: boolean;
  readonly maximized: boolean;
}): void {
  const { setRightPanelOccupied, setRightPanelMaximized } = useFocusModeLayout();
  const occupied = input.enabled && input.occupied;
  const maximized = input.enabled && input.maximized;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the rendered right panel placement to the Focus Mode shell before paint, so the shell's grid and the panel change in one frame; cleared on unmount
  useLayoutEffect(() => {
    setRightPanelOccupied(occupied);
    return () => setRightPanelOccupied(false);
  }, [occupied, setRightPanelOccupied]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the maximized right panel state to the Focus Mode shell before paint; cleared on unmount
  useLayoutEffect(() => {
    setRightPanelMaximized(maximized);
    return () => setRightPanelMaximized(false);
  }, [maximized, setRightPanelMaximized]);
}

/** The gutter width is fixed by the layout, so the panel has no drag to offer. */
const PINNED_HANDLERS: ResizableWidthHandlers = {
  ref: () => undefined,
  onPointerDown: NOOP,
  onPointerMove: NOOP,
  onPointerUp: NOOP,
  onPointerCancel: NOOP,
  onLostPointerCapture: NOOP,
};

/**
 * The right panel's inline size, with its width pinned to the right gutter while the panel sits
 * in it. The stored per-thread width is read and written by `inlineSize` alone, so it is neither
 * used nor changed here and returns when Focus Mode ends or the panel is maximized.
 */
export function useFocusGutterInlineSize(
  inlineSize: PreviewPanelInlineSize,
): PreviewPanelInlineSize {
  const { isFocusModeActive, layout, rightPanelOccupied } = useFocusModeLayout();
  if (!isFocusModeActive || !rightPanelOccupied) return inlineSize;
  return { ...inlineSize, width: layout.rightGutterWidth, handlers: PINNED_HANDLERS };
}
