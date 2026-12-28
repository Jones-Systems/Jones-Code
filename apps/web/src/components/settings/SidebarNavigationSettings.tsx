import { T, useGT } from "gt-react";
import { SidebarButtonsEditor } from "../../jones/navigation/SidebarButtonsEditor";
import { useSidebarButtons } from "../../jones/navigation/useSidebarButtons";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const SETTING_KEYS = ["sidebarButtons"] as const;

// Jones: the buttons are the ones the Jones sidebar renders (see jones/navigation).
export function SidebarNavigationSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { layout, isDefault, save, reset } = useSidebarButtons();
  return (
    <SettingsRow
      {...setting("navigation-entries")}
      settingKeys={SETTING_KEYS}
      description={
        <T>
          Choose what the bar at the bottom of the sidebar shows, what waits in its More menu, and
          what stays hidden. Settings always stays first and More always stays last.
        </T>
      }
      resetAction={
        isDefault ? null : (
          <SettingResetButton ariaLabel={gt`Reset sidebar buttons`} onClick={reset} />
        )
      }
    >
      <SidebarButtonsEditor layout={layout} onChange={save} />
    </SettingsRow>
  );
}
