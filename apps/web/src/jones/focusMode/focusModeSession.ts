import { create } from "zustand";

import {
  readFocusModePreferences,
  useFocusModePreferences,
  writeFocusModePreferences,
  type FocusModePreferences,
} from "./focusModePreferences";
import type { FocusLayoutArrangement } from "./resolveFocusLayout";

interface FocusModeSessionState {
  /** Native desktop fullscreen, with HTML element fullscreen already filtered out. */
  readonly windowFullscreen: boolean;
  /**
   * A choice made while in fullscreen, kept only until the window leaves fullscreen. `null` means
   * the preferences decide.
   */
  readonly fullscreenOverride: boolean | null;
  /**
   * The active Focus Mode arrangement published by the mounted `FocusShell`, or `null` while
   * Focus Mode is inactive. Lets menus and the command palette outside the shell know whether a
   * left gutter currently exists.
   */
  readonly activeArrangement: FocusLayoutArrangement | null;
}

export const useFocusModeSessionStore = create<FocusModeSessionState>(() => ({
  windowFullscreen: false,
  fullscreenOverride: null,
  activeArrangement: null,
}));

/** Entering or leaving fullscreen starts a fresh session, so re-entering activates Focus Mode again. */
export function setWindowFullscreen(windowFullscreen: boolean): void {
  if (useFocusModeSessionStore.getState().windowFullscreen === windowFullscreen) return;
  useFocusModeSessionStore.setState({ windowFullscreen, fullscreenOverride: null });
}

export function setActiveFocusArrangement(activeArrangement: FocusLayoutArrangement | null): void {
  if (useFocusModeSessionStore.getState().activeArrangement === activeArrangement) return;
  useFocusModeSessionStore.setState({ activeArrangement });
}

/**
 * Whether the user wants Focus Mode, before the viewport decides if it fits. Outside fullscreen the
 * manual preference decides. In fullscreen the fullscreen preference turns it on, and a choice made
 * during that fullscreen session overrides both.
 */
export function resolveFocusModeWanted(input: {
  readonly preferences: FocusModePreferences;
  readonly windowFullscreen: boolean;
  readonly fullscreenOverride: boolean | null;
}): boolean {
  if (!input.windowFullscreen) return input.preferences.manualFocusModeEnabled;
  if (input.fullscreenOverride !== null) return input.fullscreenOverride;
  return input.preferences.fullscreenFocusModeEnabled || input.preferences.manualFocusModeEnabled;
}

export function useFocusModeWanted(): boolean {
  const preferences = useFocusModePreferences();
  const windowFullscreen = useFocusModeSessionStore((state) => state.windowFullscreen);
  const fullscreenOverride = useFocusModeSessionStore((state) => state.fullscreenOverride);
  return resolveFocusModeWanted({ preferences, windowFullscreen, fullscreenOverride });
}

/**
 * Flips Focus Mode. Outside fullscreen that edits the saved manual preference. In fullscreen it
 * overrides only the current fullscreen session, so leaving and re-entering fullscreen is back to
 * the saved preferences. Returns the new wanted state.
 */
export function toggleFocusMode(): boolean {
  const { windowFullscreen, fullscreenOverride } = useFocusModeSessionStore.getState();
  const preferences = readFocusModePreferences();
  const next = !resolveFocusModeWanted({ preferences, windowFullscreen, fullscreenOverride });
  if (windowFullscreen) {
    useFocusModeSessionStore.setState({ fullscreenOverride: next });
  } else {
    writeFocusModePreferences({ manualFocusModeEnabled: next });
  }
  return next;
}

/**
 * Settings edits are explicit, so they replace a fullscreen session's temporary choice instead of
 * being hidden behind it.
 */
export function updateFocusModePreferences(patch: Partial<FocusModePreferences>): void {
  useFocusModeSessionStore.setState({ fullscreenOverride: null });
  writeFocusModePreferences(patch);
}
