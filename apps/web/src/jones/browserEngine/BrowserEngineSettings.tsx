import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { Switch } from "~/components/ui/switch";
import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "~/components/settings/useScopedSettings";

const SETTING_KEYS = ["serverBrowserUseInstalledChrome"] as const;

/** Environment switch for drawing server browser tabs with the computer's own Google Chrome. */
export function BrowserEngineSettings() {
  const gt = useGT();
  const title = gt`Use installed Google Chrome for browser tabs`;
  const enabled = useScopedSettings((settings) => settings.serverBrowserUseInstalledChrome);
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(SETTING_KEYS);
  return (
    <SettingsSection id="browser-engine" title={gt`Browser engine`}>
      <SettingsRow
        serverScoped
        settingKeys={SETTING_KEYS}
        mixed={mixed}
        title={title}
        description={gt`For new tabs streamed from a Mac. More sites accept Chrome. It runs hidden, apart from your own Chrome, and starts signed out. Point at a tab to see its browser and computer.`}
        resetAction={
          enabled !== DEFAULT_SERVER_SETTINGS.serverBrowserUseInstalledChrome ? (
            <SettingResetButton
              ariaLabel={gt`Reset browser engine to default`}
              onClick={() =>
                updateSettings({
                  serverBrowserUseInstalledChrome:
                    DEFAULT_SERVER_SETTINGS.serverBrowserUseInstalledChrome,
                })
              }
            />
          ) : null
        }
        control={
          <Switch
            aria-label={title}
            mixed={mixed}
            checked={mixed ? false : enabled}
            onCheckedChange={(checked) =>
              updateSettings({ serverBrowserUseInstalledChrome: Boolean(checked) })
            }
          />
        }
      />
    </SettingsSection>
  );
}
