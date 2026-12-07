/**
 * Focus Mode lays the app out as three horizontal tracks: a black left gutter, the centered
 * workspace ("core"), and a black right gutter that the inline right panel can expand into.
 * This module owns the geometry only; it is pure so every viewport can be tested exactly.
 */

/** The chat column never gets narrower than this inside Focus Mode. */
export const MIN_FOCUS_CHAT_WIDTH = 360;
/** Below this a gutter cannot hold the right panel, so the core is capped to keep gutters at least this wide. */
export const MIN_FOCUS_GUTTER_WIDTH = 320;
/**
 * Narrower viewports cannot hold a usable core plus two gutters; Focus Mode falls back to the
 * ordinary full-width layout and keeps the saved preferences. Must stay above the 980px width at
 * which `ChatView` turns the right panel into a sheet, so an inline gutter panel is never a sheet.
 */
export const MIN_FOCUS_VIEWPORT_WIDTH = 1200;

export const FOCUS_MODE_WIDTH_PERCENT_MIN = 35;
export const FOCUS_MODE_WIDTH_PERCENT_MAX = 70;
export const FOCUS_MODE_WIDTH_PERCENT_DEFAULT = 40;

export interface FocusLayoutInput {
  readonly viewportWidth: number;
  /** Requested share of the viewport for the core, as a percentage. Clamped to 35-70. */
  readonly widthPercent: number;
  /**
   * Whether the sidebar takes part of the core. Callers that must keep the gutters still while the
   * sidebar toggles pass `true`; the core is then sized as though the sidebar were open.
   */
  readonly sidebarOpen: boolean;
  /** The user's saved windowed sidebar width. Never modified; the cap is applied to a copy. */
  readonly savedSidebarWidth: number;
  readonly minSidebarWidth: number;
}

export interface FocusLayout {
  /** False when the viewport is too narrow; the tracks then describe the unmodified full width. */
  readonly active: boolean;
  readonly viewportWidth: number;
  readonly leftGutterWidth: number;
  readonly coreWidth: number;
  readonly rightGutterWidth: number;
  /** The width the sidebar takes inside the core; 0 when it is closed. */
  readonly effectiveSidebarWidth: number;
}

export function clampFocusWidthPercent(widthPercent: number): number {
  if (!Number.isFinite(widthPercent)) return FOCUS_MODE_WIDTH_PERCENT_DEFAULT;
  return Math.min(
    FOCUS_MODE_WIDTH_PERCENT_MAX,
    Math.max(FOCUS_MODE_WIDTH_PERCENT_MIN, Math.round(widthPercent)),
  );
}

/**
 * The sidebar width inside a core of `coreWidth`: the saved width, reduced just enough to leave the
 * chat column its minimum, but never below the sidebar's own minimum.
 */
export function resolveFocusSidebarWidth(input: {
  readonly coreWidth: number;
  readonly savedSidebarWidth: number;
  readonly minSidebarWidth: number;
}): number {
  return Math.max(
    input.minSidebarWidth,
    Math.min(input.savedSidebarWidth, input.coreWidth - MIN_FOCUS_CHAT_WIDTH),
  );
}

/** The ordinary layout: no gutters, the whole viewport is the workspace. */
export function fullWidthLayout(viewportWidth: number, effectiveSidebarWidth = 0): FocusLayout {
  return {
    active: false,
    viewportWidth,
    leftGutterWidth: 0,
    coreWidth: viewportWidth,
    rightGutterWidth: 0,
    effectiveSidebarWidth,
  };
}

function inactiveLayout(input: FocusLayoutInput, viewportWidth: number): FocusLayout {
  return fullWidthLayout(
    viewportWidth,
    input.sidebarOpen ? Math.max(input.minSidebarWidth, input.savedSidebarWidth) : 0,
  );
}

/**
 * Splits the viewport into left gutter, core and right gutter, in whole pixels that always sum to
 * the viewport. The right gutter takes the odd pixel so the right panel is never the narrower side.
 */
export function resolveFocusLayout(input: FocusLayoutInput): FocusLayout {
  if (!Number.isFinite(input.viewportWidth)) return inactiveLayout(input, 0);
  const viewportWidth = Math.floor(input.viewportWidth);
  if (viewportWidth < MIN_FOCUS_VIEWPORT_WIDTH) return inactiveLayout(input, viewportWidth);

  const requiredCoreWidth = (input.sidebarOpen ? input.minSidebarWidth : 0) + MIN_FOCUS_CHAT_WIDTH;
  const maximumCoreWidth = viewportWidth - 2 * MIN_FOCUS_GUTTER_WIDTH;
  if (requiredCoreWidth > maximumCoreWidth) return inactiveLayout(input, viewportWidth);

  const targetCoreWidth = Math.round(
    viewportWidth * (clampFocusWidthPercent(input.widthPercent) / 100),
  );
  const coreWidth = Math.min(maximumCoreWidth, Math.max(requiredCoreWidth, targetCoreWidth));
  const gutterTotal = viewportWidth - coreWidth;
  const leftGutterWidth = Math.floor(gutterTotal / 2);

  return {
    active: true,
    viewportWidth,
    leftGutterWidth,
    coreWidth,
    rightGutterWidth: gutterTotal - leftGutterWidth,
    effectiveSidebarWidth: input.sidebarOpen
      ? resolveFocusSidebarWidth({
          coreWidth,
          savedSidebarWidth: input.savedSidebarWidth,
          minSidebarWidth: input.minSidebarWidth,
        })
      : 0,
  };
}
