import { T, useGT } from "gt-react";
import { useId } from "react";

import {
  SettingsRow,
  SettingsSection,
  useSettingsSearchTarget,
} from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { useFocusModePreferences } from "./focusModePreferences";
import { updateFocusModePreferences } from "./focusModeSession";
import {
  FOCUS_MODE_WIDTH_PERCENT_MAX,
  FOCUS_MODE_WIDTH_PERCENT_MIN,
  MIN_FOCUS_GUTTER_WIDTH,
  MIN_FOCUS_VIEWPORT_WIDTH,
  type FocusModeLayoutPreference,
} from "./resolveFocusLayout";

const FOCUS_MODE_SETTINGS_ANCHOR = "focus-mode";

export function FocusModeSettings() {
  const gt = useGT();
  const preferences = useFocusModePreferences();
  const target = useSettingsSearchTarget<HTMLDivElement>(FOCUS_MODE_SETTINGS_ANCHOR);
  const centerWidthId = useId();
  const singleGutterWidthId = useId();
  const percent = preferences.focusModeWidthPercent;
  const singleGutterPercent = preferences.focusModeSingleGutterWidthPercent;
  const rightGutterPercent = 100 - singleGutterPercent;
  const layoutOptions: ReadonlyArray<readonly [FocusModeLayoutPreference, string]> = [
    ["auto", gt`Auto`],
    ["left-aligned", gt`Left-aligned`],
    ["centered", gt`Centered`],
  ];

  return (
    <div id={FOCUS_MODE_SETTINGS_ANCHOR} ref={target} tabIndex={-1}>
      <SettingsSection title={gt`Focus Mode`}>
        <SettingsRow
          devicePreference
          title={gt`Focus Mode in fullscreen`}
          description={gt`When the window enters macOS fullscreen, enable Focus Mode automatically. An open right panel expands into the right gutter.`}
          control={
            <Switch
              aria-label={gt`Focus Mode in fullscreen`}
              checked={preferences.fullscreenFocusModeEnabled}
              onCheckedChange={(checked) =>
                updateFocusModePreferences({ fullscreenFocusModeEnabled: Boolean(checked) })
              }
            />
          }
        />
        <SettingsRow
          devicePreference
          title={gt`Focus Mode`}
          description={gt`Enable Focus Mode in a windowed app, a browser, Windows or Linux. It needs a window at least ${{ width: MIN_FOCUS_VIEWPORT_WIDTH }}px wide; narrower windows keep the normal layout.`}
          control={
            <Switch
              aria-label={gt`Focus Mode`}
              checked={preferences.manualFocusModeEnabled}
              onCheckedChange={(checked) =>
                updateFocusModePreferences({ manualFocusModeEnabled: Boolean(checked) })
              }
            />
          }
        />
        <SettingsRow
          devicePreference
          title={gt`Focus Mode layout`}
          description={gt`Auto left-aligns the workspace with one right gutter on built-in laptop displays and narrower windows, and centers it between two gutters on wide displays.`}
          control={
            <div role="group" aria-label={gt`Focus Mode layout`} className="flex flex-wrap gap-1.5">
              {layoutOptions.map(([value, label]) => (
                <Button
                  key={value}
                  size="xs"
                  variant={preferences.focusModeLayout === value ? "secondary" : "outline"}
                  aria-pressed={preferences.focusModeLayout === value}
                  onClick={() => updateFocusModePreferences({ focusModeLayout: value })}
                >
                  {label}
                </Button>
              ))}
            </div>
          }
        />
        {preferences.focusModeLayout !== "centered" ? (
          <SettingsRow
            devicePreference
            title={gt`Focus Mode single-gutter width`}
            description={gt`Workspace share when left-aligned with one right gutter. Wide values are limited so the right gutter stays at least ${{ width: MIN_FOCUS_GUTTER_WIDTH }}px.`}
          >
            <div className="w-full min-w-0">
              <label htmlFor={singleGutterWidthId} className="flex justify-between gap-2 text-xs">
                <span>
                  <T>Workspace / right gutter</T>
                </span>
                <output>
                  {gt`${{ workspace: singleGutterPercent }}% / ${{ gutter: rightGutterPercent }}%`}
                </output>
              </label>
              <input
                id={singleGutterWidthId}
                className="w-full cursor-pointer"
                type="range"
                min={FOCUS_MODE_WIDTH_PERCENT_MIN}
                max={FOCUS_MODE_WIDTH_PERCENT_MAX}
                step={1}
                aria-label={gt`Focus Mode single-gutter width`}
                aria-valuetext={gt`${{ workspace: singleGutterPercent }}% workspace, ${{ gutter: rightGutterPercent }}% right gutter`}
                value={singleGutterPercent}
                onChange={(event) =>
                  updateFocusModePreferences({
                    focusModeSingleGutterWidthPercent: Number(event.target.value),
                  })
                }
              />
              <div className="flex justify-between text-xs text-muted-foreground">
                <span>{gt`${{ percent: FOCUS_MODE_WIDTH_PERCENT_MIN }}%`}</span>
                <span>{gt`${{ percent: FOCUS_MODE_WIDTH_PERCENT_MAX }}%`}</span>
              </div>
            </div>
          </SettingsRow>
        ) : null}
        {preferences.focusModeLayout !== "left-aligned" ? (
          <SettingsRow
            devicePreference
            title={gt`Focus Mode center width`}
            description={gt`How much of the window the workspace takes when centered. Wide values are limited so each gutter stays at least ${{ width: MIN_FOCUS_GUTTER_WIDTH }}px.`}
          >
            <div className="w-full min-w-0">
              <label htmlFor={centerWidthId} className="flex justify-between gap-2 text-xs">
                <span>
                  <T>Center width</T>
                </span>
                <output>{gt`${{ percent }}%`}</output>
              </label>
              <input
                id={centerWidthId}
                className="w-full cursor-pointer"
                type="range"
                min={FOCUS_MODE_WIDTH_PERCENT_MIN}
                max={FOCUS_MODE_WIDTH_PERCENT_MAX}
                step={1}
                aria-label={gt`Focus Mode center width`}
                aria-valuetext={gt`${{ percent }}% of the window`}
                value={percent}
                onChange={(event) =>
                  updateFocusModePreferences({ focusModeWidthPercent: Number(event.target.value) })
                }
              />
              <div className="flex justify-between text-xs text-muted-foreground">
                <span>{gt`${{ percent: FOCUS_MODE_WIDTH_PERCENT_MIN }}%`}</span>
                <span>{gt`${{ percent: FOCUS_MODE_WIDTH_PERCENT_MAX }}%`}</span>
              </div>
            </div>
          </SettingsRow>
        ) : null}
      </SettingsSection>
    </div>
  );
}
