import * as Schema from "effect/Schema";

import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "../../hooks/useLocalStorage";
import {
  clampFocusWidthPercent,
  FOCUS_MODE_SINGLE_GUTTER_WIDTH_PERCENT_DEFAULT,
  FOCUS_MODE_WIDTH_PERCENT_DEFAULT,
  type FocusModeLayoutPreference,
} from "./resolveFocusLayout";

/**
 * Focus Mode preferences are device-local: a fullscreen layout choice belongs to one display, so
 * they live in this browser's storage rather than in server or synced client settings, and need no
 * contract change.
 */
export const FOCUS_MODE_PREFERENCES_KEY = "jones:focus-mode:v1";

const FocusModeLayoutPreferenceSchema = Schema.Literals(["auto", "centered", "left-aligned"]);

export const StoredFocusModePreferences = Schema.Struct({
  fullscreenFocusModeEnabled: Schema.optionalKey(Schema.Boolean),
  manualFocusModeEnabled: Schema.optionalKey(Schema.Boolean),
  focusModeLayout: Schema.optionalKey(FocusModeLayoutPreferenceSchema),
  focusModeWidthPercent: Schema.optionalKey(Schema.Finite),
  focusModeSingleGutterWidthPercent: Schema.optionalKey(Schema.Finite),
});
export type StoredFocusModePreferences = typeof StoredFocusModePreferences.Type;

export interface FocusModePreferences {
  /** Entering macOS desktop fullscreen activates Focus Mode. */
  readonly fullscreenFocusModeEnabled: boolean;
  /** Focus Mode outside fullscreen: windowed desktop, browsers, Windows and Linux. */
  readonly manualFocusModeEnabled: boolean;
  /** Auto picks left-aligned on built-in laptop displays and narrower viewports, centered on wide monitors. */
  readonly focusModeLayout: FocusModeLayoutPreference;
  /** Share of the viewport for the centered workspace, an integer from 35 to 70. */
  readonly focusModeWidthPercent: number;
  /** Share of the viewport for the left-aligned workspace (remainder is the right gutter), 35 to 70. */
  readonly focusModeSingleGutterWidthPercent: number;
}

export const DEFAULT_FOCUS_MODE_PREFERENCES: FocusModePreferences = {
  fullscreenFocusModeEnabled: true,
  manualFocusModeEnabled: false,
  focusModeLayout: "auto",
  focusModeWidthPercent: FOCUS_MODE_WIDTH_PERCENT_DEFAULT,
  focusModeSingleGutterWidthPercent: FOCUS_MODE_SINGLE_GUTTER_WIDTH_PERCENT_DEFAULT,
};

/** Fills defaults and clamps, so a hand-edited or older record never breaks the layout. */
export function resolveFocusModePreferences(
  stored: StoredFocusModePreferences | null,
): FocusModePreferences {
  return {
    fullscreenFocusModeEnabled:
      stored?.fullscreenFocusModeEnabled ??
      DEFAULT_FOCUS_MODE_PREFERENCES.fullscreenFocusModeEnabled,
    manualFocusModeEnabled:
      stored?.manualFocusModeEnabled ?? DEFAULT_FOCUS_MODE_PREFERENCES.manualFocusModeEnabled,
    focusModeLayout: stored?.focusModeLayout ?? DEFAULT_FOCUS_MODE_PREFERENCES.focusModeLayout,
    focusModeWidthPercent: clampFocusWidthPercent(
      stored?.focusModeWidthPercent ?? DEFAULT_FOCUS_MODE_PREFERENCES.focusModeWidthPercent,
      DEFAULT_FOCUS_MODE_PREFERENCES.focusModeWidthPercent,
    ),
    focusModeSingleGutterWidthPercent: clampFocusWidthPercent(
      stored?.focusModeSingleGutterWidthPercent ??
        DEFAULT_FOCUS_MODE_PREFERENCES.focusModeSingleGutterWidthPercent,
      DEFAULT_FOCUS_MODE_PREFERENCES.focusModeSingleGutterWidthPercent,
    ),
  };
}

export function readFocusModePreferences(): FocusModePreferences {
  return resolveFocusModePreferences(
    readLocalStorageValue(FOCUS_MODE_PREFERENCES_KEY, null, StoredFocusModePreferences),
  );
}

/** Merges the patch over what is stored, so fields another tab wrote are kept. */
export function writeFocusModePreferences(patch: Partial<FocusModePreferences>): void {
  writeLocalStorageValue<StoredFocusModePreferences | null, StoredFocusModePreferences>(
    FOCUS_MODE_PREFERENCES_KEY,
    (current) => ({
      ...current,
      ...patch,
      ...(patch.focusModeWidthPercent === undefined
        ? {}
        : {
            focusModeWidthPercent: clampFocusWidthPercent(
              patch.focusModeWidthPercent,
              DEFAULT_FOCUS_MODE_PREFERENCES.focusModeWidthPercent,
            ),
          }),
      ...(patch.focusModeSingleGutterWidthPercent === undefined
        ? {}
        : {
            focusModeSingleGutterWidthPercent: clampFocusWidthPercent(
              patch.focusModeSingleGutterWidthPercent,
              DEFAULT_FOCUS_MODE_PREFERENCES.focusModeSingleGutterWidthPercent,
            ),
          }),
    }),
    null,
    StoredFocusModePreferences,
  );
}

export function useFocusModePreferences(): FocusModePreferences {
  const [stored] = useLocalStorage(FOCUS_MODE_PREFERENCES_KEY, null, StoredFocusModePreferences);
  return resolveFocusModePreferences(stored);
}
