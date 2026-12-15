import { SettingsPageContainer } from "../../components/settings/settingsLayout";
import { FocusModeSettings } from "../focusMode/FocusModeSettings";
import { ThreadBoardAppearanceSettings } from "../sidebarAppearance/ThreadBoardAppearanceSettings";
import { ThreadTitleBrightnessSettingRow } from "../sidebarAppearance/ThreadTitleBrightnessSettings";
import { HistoryNavigationButtonsSettingRow } from "../sidebarHeader/HistoryNavigationButtonsSettings";
import { WorkButtonSettings } from "../workMode/WorkButtonSettings";
import { UiVariationsSettingsSection } from "../uiVariations/UiVariationsSettingsSection";

export function JonesCodeAppearanceSettings() {
  return (
    <SettingsPageContainer>
      <UiVariationsSettingsSection />
      <ThreadBoardAppearanceSettings />
      {/* One Sidebar section: header buttons first, then title contrast with its preview. */}
      <WorkButtonSettings>
        <HistoryNavigationButtonsSettingRow />
        <ThreadTitleBrightnessSettingRow />
      </WorkButtonSettings>
      <FocusModeSettings />
    </SettingsPageContainer>
  );
}
