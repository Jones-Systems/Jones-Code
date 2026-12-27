import {
  SettingsPageContainer,
  useSettingsSearchTarget,
} from "../../components/settings/settingsLayout";
import { EnvironmentBadgeAppearanceSettings } from "../sidebarAppearance/EnvironmentBadgeAppearanceSettings";
import { FocusModeSettings } from "../focusMode/FocusModeSettings";
import { ThreadBoardAppearanceSettings } from "../sidebarAppearance/ThreadBoardAppearanceSettings";
import { ThreadTitleBrightnessSettings } from "../sidebarAppearance/ThreadTitleBrightnessSettings";
import { HistoryNavigationButtonsSettingRow } from "../sidebarHeader/HistoryNavigationButtonsSettings";
import { SidebarRowSettings } from "../sidebarBottomBar/SidebarRowSettings";
import { WorkButtonSettings } from "../workMode/WorkButtonSettings";
import { UiVariationsSettingsSection } from "../uiVariations/UiVariationsSettingsSection";

const TITLE_BRIGHTNESS_ANCHOR = "sidebar-thread-title-brightness";

function SidebarThreadTitleAppearanceSettings() {
  const titleBrightnessTarget = useSettingsSearchTarget<HTMLDivElement>(TITLE_BRIGHTNESS_ANCHOR);
  return (
    <div id={TITLE_BRIGHTNESS_ANCHOR} ref={titleBrightnessTarget} tabIndex={-1}>
      <ThreadTitleBrightnessSettings />
    </div>
  );
}

export function JonesCodeAppearanceSettings() {
  return (
    <SettingsPageContainer>
      <UiVariationsSettingsSection />
      <ThreadBoardAppearanceSettings />
      <EnvironmentBadgeAppearanceSettings />
      <SidebarThreadTitleAppearanceSettings />
      <WorkButtonSettings>
        <HistoryNavigationButtonsSettingRow />
        <SidebarRowSettings />
      </WorkButtonSettings>
      <FocusModeSettings />
    </SettingsPageContainer>
  );
}
