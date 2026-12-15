import { useGT } from "gt-react";

import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Switch } from "../../components/ui/switch";
import { SettingsSegmented, SettingsSlider } from "../settings/settingsKit";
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
  const percent = preferences.focusModeWidthPercent;
  const singleGutterPercent = preferences.focusModeSingleGutterWidthPercent;
  const rightGutterPercent = 100 - singleGutterPercent;
  const layoutOptions: ReadonlyArray<readonly [FocusModeLayoutPreference, string]> = [
    ["auto", gt`Auto`],
    ["left-aligned", gt`Left-aligned`],
    ["centered", gt`Centered`],
  ];

  return (
    <SettingsSection id={FOCUS_MODE_SETTINGS_ANCHOR} title={gt`Focus Mode`}>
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
          <SettingsSegmented
            label={gt`Focus Mode layout`}
            value={preferences.focusModeLayout}
            options={layoutOptions}
            onChange={(value) => updateFocusModePreferences({ focusModeLayout: value })}
          />
        }
      />
      {preferences.focusModeLayout !== "centered" ? (
        <SettingsRow
          devicePreference
          title={gt`Focus Mode single-gutter width`}
          description={gt`Workspace share when left-aligned with one right gutter. Wide values are limited so the right gutter stays at least ${{ width: MIN_FOCUS_GUTTER_WIDTH }}px.`}
          control={
            <SettingsSlider
              label={gt`Focus Mode single-gutter width`}
              value={singleGutterPercent}
              min={FOCUS_MODE_WIDTH_PERCENT_MIN}
              max={FOCUS_MODE_WIDTH_PERCENT_MAX}
              display={gt`${{ workspace: singleGutterPercent }}% / ${{ gutter: rightGutterPercent }}%`}
              valueText={gt`${{ workspace: singleGutterPercent }}% workspace, ${{ gutter: rightGutterPercent }}% right gutter`}
              onChange={(value) =>
                updateFocusModePreferences({ focusModeSingleGutterWidthPercent: value })
              }
            />
          }
        />
      ) : null}
      {preferences.focusModeLayout !== "left-aligned" ? (
        <SettingsRow
          devicePreference
          title={gt`Focus Mode center width`}
          description={gt`How much of the window the workspace takes when centered. Wide values are limited so each gutter stays at least ${{ width: MIN_FOCUS_GUTTER_WIDTH }}px.`}
          control={
            <SettingsSlider
              label={gt`Focus Mode center width`}
              value={percent}
              min={FOCUS_MODE_WIDTH_PERCENT_MIN}
              max={FOCUS_MODE_WIDTH_PERCENT_MAX}
              display={gt`${{ percent }}%`}
              valueText={gt`${{ percent }}% of the window`}
              onChange={(value) => updateFocusModePreferences({ focusModeWidthPercent: value })}
            />
          }
        />
      ) : null}
    </SettingsSection>
  );
}
