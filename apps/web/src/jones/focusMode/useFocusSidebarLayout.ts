import * as Schema from "effect/Schema";

import { useLocalStorage, writeLocalStorageValue } from "../../hooks/useLocalStorage";
import { useFocusModeLayout } from "./FocusModeLayoutContext";
import { MIN_FOCUS_CHAT_WIDTH, resolveFocusSidebarWidth } from "./resolveFocusLayout";

/**
 * A width the user chose by dragging the sidebar while in Focus Mode. Kept apart from the windowed
 * sidebar width, which Focus Mode must never change: it only ever caps a copy of that width.
 */
export const FOCUS_SIDEBAR_WIDTH_STORAGE_KEY = "jones:focus-mode:sidebar-width:v1";

export interface FocusSidebarLayout {
  /** The workspace's left edge, for anchoring controls that are fixed to the viewport. */
  readonly coreLeft: number;
  /** The width to render the sidebar at inside the workspace. */
  readonly width: number;
  /** Dragging cannot take more than this, so the chat column keeps its minimum. */
  readonly maximumWidth: number;
  /** The windowed rule compares against the viewport-wide wrapper; the workspace is narrower. */
  readonly shouldAcceptWidth: () => boolean;
  /** Receives the width a drag settled on. Saved apart from the windowed width. */
  readonly onResize: (width: number) => void;
}

/**
 * The sidebar's size inside the Focus Mode workspace, or `null` when Focus Mode is off and the
 * windowed rules apply. `savedWidth` is the windowed width and `minimumWidth` the sidebar's own
 * floor, both read by the caller from its own state.
 */
export function useFocusSidebarLayout(input: {
  readonly savedWidth: number;
  readonly minimumWidth: number;
}): FocusSidebarLayout | null {
  const { isFocusModeActive, layout, coreLeft } = useFocusModeLayout();
  const [focusWidth] = useLocalStorage(FOCUS_SIDEBAR_WIDTH_STORAGE_KEY, null, Schema.Finite);
  if (!isFocusModeActive) return null;
  const width = resolveFocusSidebarWidth({
    coreWidth: layout.coreWidth,
    savedSidebarWidth: focusWidth ?? input.savedWidth,
    minSidebarWidth: input.minimumWidth,
  });
  return {
    coreLeft,
    width,
    maximumWidth: Math.max(input.minimumWidth, layout.coreWidth - MIN_FOCUS_CHAT_WIDTH),
    shouldAcceptWidth: () => true,
    onResize: (next) => {
      // A press on the rail with no movement reports the current width back; that is no choice.
      if (next === width) return;
      writeLocalStorageValue<number, number>(
        FOCUS_SIDEBAR_WIDTH_STORAGE_KEY,
        next,
        next,
        Schema.Finite,
      );
    },
  };
}
