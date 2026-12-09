import { SettingsRow } from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import { Switch } from "../../components/ui/switch";
import { persistClientSettingsPatch, useClientSettings } from "../../hooks/useSettings";

export function HistoryNavigationButtonsSettingRow() {
  const searchableSetting = useSearchableSetting();
  const visible = useClientSettings((settings) => settings.showHistoryNavigationButtons);
  return (
    <SettingsRow
      {...searchableSetting("show-history-navigation-buttons")}
      description="Show the back and forward navigation buttons at the top of the sidebar in the desktop app. Keyboard shortcuts and trackpad gestures still work when hidden."
      control={
        <Switch
          aria-label="Show back and forward buttons"
          checked={visible}
          onCheckedChange={(checked) =>
            void persistClientSettingsPatch({ showHistoryNavigationButtons: Boolean(checked) })
          }
        />
      }
    />
  );
}
