import { create } from "zustand";

import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../../rightPanelLayout";

/** The chat column never gets narrower than this when the dock opens beside it. */
export const MIN_WINDOWED_DOCK_MAIN_WIDTH = 640;
/** Narrower than this a chat has no useful room, so the dock stays closed instead. */
export const MIN_WINDOWED_DOCK_WIDTH = 360;
export const PREFERRED_WINDOWED_DOCK_WIDTH = 420;

/**
 * The width of the docked pop-out column, or 0 when the window cannot hold it. `sidebarWidth` is the
 * space the thread sidebar takes now; the main chat keeps at least its minimum beside both.
 */
export function resolveWindowedDockWidth(input: {
  readonly viewportWidth: number;
  readonly sidebarWidth: number;
}): number {
  if (!Number.isFinite(input.viewportWidth) || !Number.isFinite(input.sidebarWidth)) return 0;
  const room = Math.floor(input.viewportWidth) - input.sidebarWidth - MIN_WINDOWED_DOCK_MAIN_WIDTH;
  return room < MIN_WINDOWED_DOCK_WIDTH ? 0 : Math.min(PREFERRED_WINDOWED_DOCK_WIDTH, room);
}

/** Usable outlet width beside the open dock and sidebar, or null when the dock is absent. */
const useDockedMainOutletStore = create<{ readonly width: number | null }>(() => ({ width: null }));

export function setDockedMainOutletWidth(width: number | null): void {
  if (useDockedMainOutletStore.getState().width !== width) {
    useDockedMainOutletStore.setState({ width });
  }
}

/** The viewport width at which the right panel turns from an inline column into a sheet. */
const RIGHT_PANEL_SHEET_MAX_WIDTH = Number(
  /max-width:\s*(\d+)px/.exec(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY)?.[1] ?? 980,
);

/**
 * Whether the right panel should be a sheet. When the dock is open, the same breakpoint applies
 * to the outlet width left by both the dock and the sidebar.
 */
export function usePopoutAwareSheetPreference(prefersSheet: boolean): boolean {
  const outletWidth = useDockedMainOutletStore((state) => state.width);
  return prefersSheet || (outletWidth !== null && outletWidth <= RIGHT_PANEL_SHEET_MAX_WIDTH);
}
