/**
 * Logical width ceiling (in DIPs) for built-in laptop displays. Covers 13"-16" MacBooks
 * (1280px through 16" "More Space" at 2056px) and Windows/Linux laptops, while excluding
 * 24"/27" all-in-one desktop panels such as iMacs (2240px/2560px).
 */
export const LAPTOP_INTERNAL_DISPLAY_MAX_WIDTH = 2100;

export interface FocusDisplayInfo {
  /** True when the window sits on a built-in laptop display rather than an external or desktop monitor. */
  readonly isLaptopDisplay: boolean;
  /** Logical width (in DIPs) of the display currently holding the window. */
  readonly displayWidth: number;
}

export interface DisplayLike {
  readonly internal?: boolean;
  readonly bounds: { readonly width: number };
}

export function classifyFocusDisplay(display: DisplayLike | null | undefined): FocusDisplayInfo {
  if (display == null || !Number.isFinite(display.bounds.width)) {
    return { isLaptopDisplay: false, displayWidth: 0 };
  }
  const displayWidth = Math.max(0, Math.round(display.bounds.width));
  const isLaptopDisplay =
    display.internal === true &&
    displayWidth > 0 &&
    displayWidth <= LAPTOP_INTERNAL_DISPLAY_MAX_WIDTH;
  return { isLaptopDisplay, displayWidth };
}

export function isSameFocusDisplayInfo(a: FocusDisplayInfo, b: FocusDisplayInfo): boolean {
  return a.isLaptopDisplay === b.isLaptopDisplay && a.displayWidth === b.displayWidth;
}

export function parseFocusDisplayInfo(value: unknown): FocusDisplayInfo | null {
  if (typeof value !== "object" || value === null) return null;
  const { isLaptopDisplay, displayWidth } = value as Record<string, unknown>;
  if (
    typeof isLaptopDisplay !== "boolean" ||
    typeof displayWidth !== "number" ||
    !Number.isFinite(displayWidth)
  ) {
    return null;
  }
  return { isLaptopDisplay, displayWidth };
}
