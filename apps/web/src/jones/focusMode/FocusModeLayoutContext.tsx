import {
  createContext,
  use,
  useLayoutEffect,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";

import type { PreviewPanelInlineSize } from "../../hooks/usePreviewPanelInlineSize";
import type { ResizableWidthHandlers } from "../../hooks/useResizableWidth";
import { fullWidthLayout, type FocusLayout } from "./resolveFocusLayout";

export interface FocusRightPanelPlacement {
  readonly owner: symbol;
  readonly occupied: boolean;
  readonly maximized: boolean;
}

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
  readonly setRightPanelPlacement: Dispatch<SetStateAction<FocusRightPanelPlacement | null>>;
}

const NOOP = () => {};

/** What every reader sees outside a `FocusShell`: Focus Mode off, setters inert. */
const INACTIVE_FOCUS_MODE_LAYOUT: FocusModeLayoutContextValue = {
  isFocusModeActive: false,
  layout: fullWidthLayout(0),
  coreLeft: 0,
  rightPanelOccupied: false,
  rightPanelMaximized: false,
  setRightPanelPlacement: NOOP,
};

export const FocusModeLayoutContext = createContext<FocusModeLayoutContextValue>(
  INACTIVE_FOCUS_MODE_LAYOUT,
);

export function useFocusModeLayout(): FocusModeLayoutContextValue {
  return use(FocusModeLayoutContext);
}

/**
 * Called by the mounted, visible thread view to say where its inline right panel is. `occupied`
 * means open beside the chat; `maximized` means it fills the workspace. The active reporter owns
 * both values until it unmounts or another enabled reporter replaces it.
 */
export function useReportFocusRightPanel({
  enabled,
  occupied,
  maximized,
}: {
  readonly enabled: boolean;
  readonly occupied: boolean;
  readonly maximized: boolean;
}): void {
  const { setRightPanelPlacement } = useFocusModeLayout();
  const [owner] = useState(() => Symbol("Focus right panel reporter"));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the rendered right panel placement before paint so the grid and panel change together
  useLayoutEffect(() => {
    if (!enabled) return;
    setRightPanelPlacement({ owner, occupied, maximized });
    return () => setRightPanelPlacement((current) => (current?.owner === owner ? null : current));
  }, [enabled, occupied, maximized, owner, setRightPanelPlacement]);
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
