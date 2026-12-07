import { useGT } from "gt-react";
import { useState } from "react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "../../components/settings/useScopedSettings";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";

export function DispatcherNotificationSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const enabled = useScopedSettings((settings) => settings.dispatcherFailureNotifications);
  const update = useUpdateScopedSettings();
  const [permission, setPermission] = useState(() =>
    typeof Notification === "undefined" ? null : Notification.permission,
  );

  return (
    <SettingsRow
      {...setting("dispatcher-failure-notifications")}
      description={
        permission === "denied" && enabled
          ? gt`Allow system alerts in your browser or system settings. In-app Dispatcher alerts are still on.`
          : gt`Alert when a Dispatcher turn fails or needs recovery. This setting is independent of thread notifications.`
      }
      control={
        <div className="flex items-center gap-2">
          {enabled && permission === "default" && window.isSecureContext && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void Notification.requestPermission().then(setPermission, () =>
                  setPermission(null),
                );
              }}
            >
              {gt`Allow system alerts`}
            </Button>
          )}
          <Switch
            aria-label={gt`Dispatcher failure alerts`}
            checked={enabled}
            onCheckedChange={(checked) => update({ dispatcherFailureNotifications: checked })}
          />
        </div>
      }
    />
  );
}
