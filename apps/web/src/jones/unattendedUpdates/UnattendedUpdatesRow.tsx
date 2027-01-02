import { DEFAULT_UNATTENDED_UPDATES } from "@t3tools/contracts/jones/unattendedUpdates";
import { T, useGT, Var } from "gt-react";
import { useId, useState } from "react";

import { ScopedSwitch } from "~/components/settings/ScopedSwitch";
import { SettingResetButton, SettingsRow } from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { useSettingsScope } from "~/components/settings/SettingsScopeContext";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "~/components/settings/useScopedSettings";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { unattendedUpdatesChanged } from "./model";

const SETTING_KEYS = ["unattendedUpdates"] as const;
/** An IANA name, which reads the same in every language. */
const ZONE_EXAMPLE = "America/Detroit";
const WINDOW_TIME = /^\d{2}:\d{2}$/u;

const isTimeZone = (value: string) => {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
};

/**
 * Overnight installs with nobody confirming, off until someone turns them on. Each selected
 * computer keeps its own switch, window and time zone.
 */
export function UnattendedUpdatesRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const id = useId();
  const saved = useScopedSettings((settings) => settings.unattendedUpdates);
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments } = useSettingsScope();
  const [zoneRefused, setZoneRefused] = useState(false);
  const supported =
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every(
      (target) => target.serverConfig?.environment.capabilities.unattendedUpdates === true,
    );
  const saveTime = (key: "windowStart" | "windowEnd", value: string) => {
    if (WINDOW_TIME.test(value) && value !== saved[key])
      updateSettings({ unattendedUpdates: { [key]: value } });
  };
  const saveZone = (value: string) => {
    const zone = value.trim();
    const valid = isTimeZone(zone);
    setZoneRefused(!valid);
    if (valid && zone !== saved.timeZone) updateSettings({ unattendedUpdates: { timeZone: zone } });
  };

  return (
    <SettingsRow
      {...setting("unattended-overnight-installs")}
      serverScoped
      settingKeys={SETTING_KEYS}
      description={gt`Install new Jones Code builds overnight without asking. Waits for 10 minutes without input when nothing is running. With up to three agents running, waits for 30 minutes without a message from you, and they resume afterwards.`}
      status={
        supported
          ? undefined
          : gt`All selected connected environments must support overnight installs.`
      }
      resetAction={
        supported && unattendedUpdatesChanged(saved) ? (
          <SettingResetButton
            ariaLabel={gt`Reset overnight installs to default`}
            onClick={() => updateSettings({ unattendedUpdates: DEFAULT_UNATTENDED_UPDATES })}
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={SETTING_KEYS}
          checked={saved.enabled}
          disabled={!supported}
          onCheckedChange={(checked) =>
            updateSettings({
              unattendedUpdates: {
                enabled: Boolean(checked),
                // A window needs a zone, and the person turning it on usually means their own.
                ...(checked && saved.timeZone === null
                  ? { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" }
                  : {}),
              },
            })
          }
          aria-label={gt`Install updates overnight`}
        />
      }
    >
      {supported && saved.enabled ? (
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-start`}>
              <T>From</T>
            </Label>
            <Input
              key={`start-${saved.windowStart}`}
              id={`${id}-start`}
              type="time"
              nativeInput
              className="w-32"
              defaultValue={saved.windowStart}
              onBlur={(event) => saveTime("windowStart", event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-end`}>
              <T>Until</T>
            </Label>
            <Input
              key={`end-${saved.windowEnd}`}
              id={`${id}-end`}
              type="time"
              nativeInput
              className="w-32"
              defaultValue={saved.windowEnd}
              onBlur={(event) => saveTime("windowEnd", event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-zone`}>
              <T>Time zone</T>
            </Label>
            <Input
              key={`zone-${saved.timeZone ?? ""}`}
              id={`${id}-zone`}
              nativeInput
              className="w-56"
              placeholder={ZONE_EXAMPLE}
              defaultValue={saved.timeZone ?? ""}
              aria-invalid={zoneRefused}
              onBlur={(event) => saveZone(event.target.value)}
            />
          </div>
          {zoneRefused ? (
            <p role="alert" className="w-full text-destructive text-xs">
              <T>
                Enter a time zone name such as <Var>{ZONE_EXAMPLE}</Var>.
              </T>
            </p>
          ) : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}
