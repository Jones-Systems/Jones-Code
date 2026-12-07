import { useSyncExternalStore } from "react";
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

/** The width of the open dock, published by the dock itself so the thread view can read it. */
const useWindowedDockWidthStore = create<{ readonly width: number }>(() => ({ width: 0 }));

export function setWindowedDockWidth(width: number): void {
  if (useWindowedDockWidthStore.getState().width !== width) {
    useWindowedDockWidthStore.setState({ width });
  }
}

function subscribeToViewportWidth(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

function readViewportWidth(): number {
  return window.innerWidth;
}

/** The viewport width at which the right panel turns from an inline column into a sheet. */
const RIGHT_PANEL_SHEET_MAX_WIDTH = Number(
  /max-width:\s*(\d+)px/.exec(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY)?.[1] ?? 980,
);

/**
 * Whether the right panel should be a sheet. `prefersSheet` is the window-wide answer; this adds
 * the dock, which takes its width from the workspace, so an inline panel never crushes the chat
 * column beside it. Outside a windowed dock the answer is unchanged.
 */
export function usePopoutAwareSheetPreference(prefersSheet: boolean): boolean {
  const dockWidth = useWindowedDockWidthStore((state) => state.width);
  const viewportWidth = useSyncExternalStore(subscribeToViewportWidth, readViewportWidth);
  return (
    prefersSheet || (dockWidth > 0 && viewportWidth - dockWidth <= RIGHT_PANEL_SHEET_MAX_WIDTH)
  );
}
