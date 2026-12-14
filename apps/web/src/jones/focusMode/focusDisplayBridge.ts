import { useSyncExternalStore } from "react";

export interface FocusDisplayInfo {
  /** True when the desktop window sits on a built-in laptop display. */
  readonly isLaptopDisplay: boolean;
  /** Logical width (in DIPs) of the display holding the window. */
  readonly displayWidth: number;
}

export interface FocusDisplayBridge {
  readonly getDisplayInfo?: () => FocusDisplayInfo | null;
  readonly onDisplayInfoChange?: (listener: (info: FocusDisplayInfo) => void) => () => void;
}

const FOCUS_DISPLAY_BRIDGE_KEY = "jonesFocusDisplay";

function parseDisplayInfo(value: unknown): FocusDisplayInfo | null {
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

function isSameDisplayInfo(a: FocusDisplayInfo | null, b: FocusDisplayInfo | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.isLaptopDisplay === b.isLaptopDisplay && a.displayWidth === b.displayWidth;
}

export function readFocusDisplayBridge(): FocusDisplayBridge | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as Record<string, unknown>)[FOCUS_DISPLAY_BRIDGE_KEY];
  return typeof candidate === "object" && candidate !== null
    ? (candidate as FocusDisplayBridge)
    : null;
}

let cachedBridge: FocusDisplayBridge | null | undefined;
let cachedSnapshot: FocusDisplayInfo | null = null;

function readInitialSnapshot(bridge: FocusDisplayBridge | null): FocusDisplayInfo | null {
  if (typeof bridge?.getDisplayInfo !== "function") return null;
  try {
    return parseDisplayInfo(bridge.getDisplayInfo());
  } catch {
    return null;
  }
}

function getSnapshot(): FocusDisplayInfo | null {
  const bridge = readFocusDisplayBridge();
  if (bridge !== cachedBridge) {
    cachedBridge = bridge;
    cachedSnapshot = readInitialSnapshot(bridge);
  }
  return cachedSnapshot;
}

function subscribe(onChange: () => void): () => void {
  const bridge = readFocusDisplayBridge();
  cachedBridge = bridge;
  const initial = readInitialSnapshot(bridge);
  if (!isSameDisplayInfo(cachedSnapshot, initial)) {
    cachedSnapshot = initial;
    onChange();
  }
  if (typeof bridge?.onDisplayInfoChange !== "function") {
    return () => {};
  }
  return bridge.onDisplayInfoChange((raw) => {
    const next = parseDisplayInfo(raw);
    if (isSameDisplayInfo(cachedSnapshot, next)) return;
    cachedSnapshot = next;
    onChange();
  });
}

/**
 * Reads the desktop shell's current display classification, updating live if the window moves
 * between a built-in laptop panel and an external monitor. Returns `null` in browsers or older
 * desktop shells without the bridge.
 */
export function useFocusDisplayInfo(): FocusDisplayInfo | null {
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}

/** Resets cached bridge state between tests. */
export function resetFocusDisplayCacheForTests(): void {
  cachedBridge = undefined;
  cachedSnapshot = null;
}
