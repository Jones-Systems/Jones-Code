import { beforeEach, describe, expect, it } from "vite-plus/test";

import * as Schema from "effect/Schema";

import { removeLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";
import {
  DEFAULT_FOCUS_MODE_PREFERENCES,
  FOCUS_MODE_PREFERENCES_KEY,
  readFocusModePreferences,
  resolveFocusModePreferences,
  writeFocusModePreferences,
} from "./focusModePreferences";
import {
  resolveFocusModeWanted,
  setWindowFullscreen,
  toggleFocusMode,
  updateFocusModePreferences,
  useFocusModeSessionStore,
} from "./focusModeSession";

function resetFocusModeState() {
  removeLocalStorageItem(FOCUS_MODE_PREFERENCES_KEY);
  useFocusModeSessionStore.setState({ windowFullscreen: false, fullscreenOverride: null });
}

const wanted = (overrides: {
  manual?: boolean;
  fullscreenSetting?: boolean;
  windowFullscreen: boolean;
  override?: boolean | null;
}) =>
  resolveFocusModeWanted({
    preferences: {
      ...DEFAULT_FOCUS_MODE_PREFERENCES,
      manualFocusModeEnabled: overrides.manual ?? false,
      fullscreenFocusModeEnabled: overrides.fullscreenSetting ?? true,
    },
    windowFullscreen: overrides.windowFullscreen,
    fullscreenOverride: overrides.override ?? null,
  });

describe("focus mode preferences", () => {
  beforeEach(resetFocusModeState);

  it("defaults to fullscreen-activated, manual off, 40% wide", () => {
    expect(readFocusModePreferences()).toEqual({
      fullscreenFocusModeEnabled: true,
      manualFocusModeEnabled: false,
      focusModeWidthPercent: 40,
    });
  });

  it("round-trips through device storage and merges patches over stored fields", () => {
    writeFocusModePreferences({ manualFocusModeEnabled: true });
    writeFocusModePreferences({ focusModeWidthPercent: 55 });
    expect(readFocusModePreferences()).toEqual({
      fullscreenFocusModeEnabled: true,
      manualFocusModeEnabled: true,
      focusModeWidthPercent: 55,
    });
  });

  it("clamps the width to 35-70 on write and on read", () => {
    writeFocusModePreferences({ focusModeWidthPercent: 5 });
    expect(readFocusModePreferences().focusModeWidthPercent).toBe(35);
    writeFocusModePreferences({ focusModeWidthPercent: 500 });
    expect(readFocusModePreferences().focusModeWidthPercent).toBe(70);
    expect(resolveFocusModePreferences({ focusModeWidthPercent: 12 }).focusModeWidthPercent).toBe(
      35,
    );
  });

  it("falls back to the defaults when the stored record cannot be decoded", () => {
    setLocalStorageItem(FOCUS_MODE_PREFERENCES_KEY, { manualFocusModeEnabled: "yes" }, Schema.Any);
    expect(readFocusModePreferences()).toEqual(DEFAULT_FOCUS_MODE_PREFERENCES);
  });
});

describe("resolveFocusModeWanted", () => {
  it("follows the manual preference outside fullscreen", () => {
    expect(wanted({ windowFullscreen: false })).toBe(false);
    expect(wanted({ windowFullscreen: false, manual: true })).toBe(true);
    // The fullscreen preference means nothing in a window.
    expect(wanted({ windowFullscreen: false, fullscreenSetting: true })).toBe(false);
  });

  it("activates in fullscreen when the fullscreen preference is on", () => {
    expect(wanted({ windowFullscreen: true })).toBe(true);
    expect(wanted({ windowFullscreen: true, fullscreenSetting: false })).toBe(false);
    expect(wanted({ windowFullscreen: true, fullscreenSetting: false, manual: true })).toBe(true);
  });

  it("lets a fullscreen-session choice override both preferences", () => {
    expect(wanted({ windowFullscreen: true, override: false })).toBe(false);
    expect(wanted({ windowFullscreen: true, fullscreenSetting: false, override: true })).toBe(true);
    expect(wanted({ windowFullscreen: true, manual: true, override: false })).toBe(false);
  });

  it("ignores a leftover override outside fullscreen", () => {
    expect(wanted({ windowFullscreen: false, override: true })).toBe(false);
  });
});

describe("toggleFocusMode", () => {
  beforeEach(resetFocusModeState);

  it("saves the manual preference when toggled in a window", () => {
    expect(toggleFocusMode()).toBe(true);
    expect(readFocusModePreferences().manualFocusModeEnabled).toBe(true);
    expect(toggleFocusMode()).toBe(false);
    expect(readFocusModePreferences().manualFocusModeEnabled).toBe(false);
    expect(useFocusModeSessionStore.getState().fullscreenOverride).toBeNull();
  });

  it("overrides only the fullscreen session, leaving the saved preferences alone", () => {
    setWindowFullscreen(true);
    expect(toggleFocusMode()).toBe(false); // fullscreen had it on, so this turns it off
    expect(useFocusModeSessionStore.getState().fullscreenOverride).toBe(false);
    expect(readFocusModePreferences()).toEqual(DEFAULT_FOCUS_MODE_PREFERENCES);
    expect(toggleFocusMode()).toBe(true);
    expect(useFocusModeSessionStore.getState().fullscreenOverride).toBe(true);
  });

  it("drops the override on leaving fullscreen, so re-entering activates Focus Mode again", () => {
    setWindowFullscreen(true);
    toggleFocusMode();
    expect(useFocusModeSessionStore.getState().fullscreenOverride).toBe(false);
    setWindowFullscreen(false);
    expect(useFocusModeSessionStore.getState().fullscreenOverride).toBeNull();
    setWindowFullscreen(true);
    const { windowFullscreen, fullscreenOverride } = useFocusModeSessionStore.getState();
    expect(
      resolveFocusModeWanted({
        preferences: readFocusModePreferences(),
        windowFullscreen,
        fullscreenOverride,
      }),
    ).toBe(true);
  });

  it("lets a user with the fullscreen preference off turn Focus Mode on for one fullscreen session", () => {
    writeFocusModePreferences({ fullscreenFocusModeEnabled: false });
    setWindowFullscreen(true);
    expect(toggleFocusMode()).toBe(true);
    setWindowFullscreen(false);
    expect(toggleFocusMode()).toBe(true); // a window: this one is the manual preference now
    expect(readFocusModePreferences().manualFocusModeEnabled).toBe(true);
  });

  it("is not disturbed by repeated reports of the same fullscreen state", () => {
    setWindowFullscreen(true);
    toggleFocusMode();
    setWindowFullscreen(true);
    expect(useFocusModeSessionStore.getState().fullscreenOverride).toBe(false);
  });
});

describe("updateFocusModePreferences", () => {
  beforeEach(resetFocusModeState);

  it("replaces a fullscreen session's override so a settings change takes effect at once", () => {
    setWindowFullscreen(true);
    toggleFocusMode();
    updateFocusModePreferences({ fullscreenFocusModeEnabled: false });
    expect(useFocusModeSessionStore.getState().fullscreenOverride).toBeNull();
    expect(readFocusModePreferences().fullscreenFocusModeEnabled).toBe(false);
  });
});
