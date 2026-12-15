/**
 * Pure geometry for Focus Mode: either three tracks (left gutter, centered core, right gutter) or
 * two tracks (left-aligned core and single right gutter) on laptop displays and narrower viewports.
 */

export type FocusLayoutArrangement = "centered" | "left-aligned";
export type FocusModeLayoutPreference = "auto" | FocusLayoutArrangement;

/** The chat column never gets narrower than this inside Focus Mode. */
export const MIN_FOCUS_CHAT_WIDTH = 360;
/** Below this a gutter cannot hold the right panel, so the core is capped to keep gutters at least this wide. */
export const MIN_FOCUS_GUTTER_WIDTH = 320;
/**
 * Narrower viewports cannot hold a usable core plus a gutter; Focus Mode falls back to the
 * ordinary full-width layout and keeps the saved preferences. Must stay above the 980px width at
 * which `ChatView` turns the right panel into a sheet, so an inline gutter panel is never a sheet.
 */
export const MIN_FOCUS_VIEWPORT_WIDTH = 1200;
/**
 * In automatic layout mode, viewports narrower than this (such as 13"-16" laptops at 1280-1800px
 * or tiled windows) use the left-aligned single-gutter layout instead of squeezing three columns.
 * Standard 1080p (1920px) and wider external monitors use the centered three-column layout.
 */
export const CENTERED_FOCUS_MIN_VIEWPORT_WIDTH = 1920;

export const FOCUS_MODE_WIDTH_PERCENT_MIN = 35;
export const FOCUS_MODE_WIDTH_PERCENT_MAX = 70;
export const FOCUS_MODE_WIDTH_PERCENT_DEFAULT = 40;
/** Default workspace share in left-aligned single-gutter mode (55% workspace / 45% right gutter). */
export const FOCUS_MODE_SINGLE_GUTTER_WIDTH_PERCENT_DEFAULT = 55;

export interface FocusArrangementInput {
  readonly preference: FocusModeLayoutPreference;
  readonly viewportWidth: number;
  /** True when the desktop shell reports the window sits on a built-in laptop display. */
  readonly isLaptopDisplay?: boolean;
}

/**
 * Chooses between the centered two-gutter layout and the left-aligned right-gutter-only layout.
 * Explicit user choices always win; `auto` picks left-aligned on built-in laptop displays and
 * on viewports below `CENTERED_FOCUS_MIN_VIEWPORT_WIDTH`.
 */
export function resolveFocusArrangement(input: FocusArrangementInput): FocusLayoutArrangement {
  if (input.preference === "centered" || input.preference === "left-aligned") {
    return input.preference;
  }
  if (input.isLaptopDisplay === true) return "left-aligned";
  if (!Number.isFinite(input.viewportWidth)) return "centered";
  return Math.floor(input.viewportWidth) < CENTERED_FOCUS_MIN_VIEWPORT_WIDTH
    ? "left-aligned"
    : "centered";
}

export interface FocusLayoutInput {
  readonly viewportWidth: number;
  /** Requested share of the viewport for the core, as a percentage. Clamped to 35-70. */
  readonly widthPercent: number;
  /** Layout arrangement: centered between two gutters, or left-aligned with one right gutter. */
  readonly arrangement?: FocusLayoutArrangement;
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
  readonly arrangement: FocusLayoutArrangement;
  readonly viewportWidth: number;
  readonly leftGutterWidth: number;
  readonly coreWidth: number;
  readonly rightGutterWidth: number;
  /** The width the sidebar takes inside the core; 0 when it is closed. */
  readonly effectiveSidebarWidth: number;
}

export function clampFocusWidthPercent(
  widthPercent: number,
  fallback = FOCUS_MODE_WIDTH_PERCENT_DEFAULT,
): number {
  if (!Number.isFinite(widthPercent)) return fallback;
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
export function fullWidthLayout(
  viewportWidth: number,
  effectiveSidebarWidth = 0,
  arrangement: FocusLayoutArrangement = "centered",
): FocusLayout {
  return {
    active: false,
    arrangement,
    viewportWidth,
    leftGutterWidth: 0,
    coreWidth: viewportWidth,
    rightGutterWidth: 0,
    effectiveSidebarWidth,
  };
}

function inactiveLayout(
  input: FocusLayoutInput,
  viewportWidth: number,
  arrangement: FocusLayoutArrangement,
): FocusLayout {
  return fullWidthLayout(
    viewportWidth,
    input.sidebarOpen ? Math.max(input.minSidebarWidth, input.savedSidebarWidth) : 0,
    arrangement,
  );
}

/**
 * Splits the viewport into left gutter (0 in left-aligned mode), core and right gutter, in whole
 * pixels that always sum to the viewport. In centered mode the right gutter takes the odd pixel
 * so the right panel is never the narrower side.
 */
export function resolveFocusLayout(input: FocusLayoutInput): FocusLayout {
  const arrangement: FocusLayoutArrangement = input.arrangement ?? "centered";
  if (!Number.isFinite(input.viewportWidth)) return inactiveLayout(input, 0, arrangement);
  const viewportWidth = Math.floor(input.viewportWidth);
  if (viewportWidth < MIN_FOCUS_VIEWPORT_WIDTH) {
    return inactiveLayout(input, viewportWidth, arrangement);
  }

  const requiredCoreWidth = (input.sidebarOpen ? input.minSidebarWidth : 0) + MIN_FOCUS_CHAT_WIDTH;
  const gutterCount = arrangement === "left-aligned" ? 1 : 2;
  const maximumCoreWidth = viewportWidth - gutterCount * MIN_FOCUS_GUTTER_WIDTH;
  if (requiredCoreWidth > maximumCoreWidth) {
    return inactiveLayout(input, viewportWidth, arrangement);
  }

  const defaultPercent =
    arrangement === "left-aligned"
      ? FOCUS_MODE_SINGLE_GUTTER_WIDTH_PERCENT_DEFAULT
      : FOCUS_MODE_WIDTH_PERCENT_DEFAULT;
  const targetCoreWidth = Math.round(
    viewportWidth * (clampFocusWidthPercent(input.widthPercent, defaultPercent) / 100),
  );
  const coreWidth = Math.min(maximumCoreWidth, Math.max(requiredCoreWidth, targetCoreWidth));
  const gutterTotal = viewportWidth - coreWidth;
  const leftGutterWidth = arrangement === "left-aligned" ? 0 : Math.floor(gutterTotal / 2);

  return {
    active: true,
    arrangement,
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
