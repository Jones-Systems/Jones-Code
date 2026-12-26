import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DeviceForegroundApp, DeviceSummary } from "@t3tools/contracts/device";
import { T, useGT } from "gt-react";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useRef, useState } from "react";

import { deviceScreenKey } from "~/components/device/deviceStreamScreen";
import type { DeviceControls } from "~/components/device/useDeviceControls";
import { Button } from "~/components/ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
  useComboboxFilter,
} from "~/components/ui/combobox";
import { MiddleTruncate } from "~/components/ui/middle-truncate";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { deviceEnvironment } from "~/state/device";
import { useAtomCommand } from "~/state/use-atom-command";

interface PickerProps {
  readonly environmentId: EnvironmentId;
  readonly device: DeviceSummary;
  readonly controls: DeviceControls;
}

function appName(app: (DeviceForegroundApp & { readonly label?: string }) | null | undefined) {
  const name = app?.name || app?.label;
  return name === app?.id ? undefined : name;
}

export function SimulatorAppPicker(props: PickerProps) {
  const { environmentId, device } = props;
  if (device.platform !== "ios" || device.physical) return null;
  return <AppPicker key={deviceScreenKey(environmentId, device.hostId, device.id)} {...props} />;
}

function AppPicker({ environmentId, device, controls }: PickerProps) {
  const gt = useGT();
  const { contains } = useComboboxFilter();
  const read = useAtomCommand(deviceEnvironment.detail, { reportFailure: false });
  const [apps, setApps] = useState<readonly DeviceForegroundApp[]>([]);
  const [status, setStatus] = useState<
    "loading" | "ready" | "unsupported" | "unavailable" | "failed"
  >("loading");
  const request = useRef(0);
  const refresh = async () => {
    const current = ++request.current;
    setStatus("loading");
    const result = await read({
      environmentId,
      input: { hostId: device.hostId, deviceId: device.id, includeInstalledApps: true },
    });
    if (current !== request.current) return;
    if (
      result._tag === "Failure" ||
      result.value.hostId !== device.hostId ||
      result.value.deviceId !== device.id
    ) {
      setApps([]);
      setStatus("failed");
      return;
    }
    const installed = result.value.installedApps;
    setApps(installed ?? []);
    setStatus(
      installed === undefined ? "unsupported" : installed === null ? "unavailable" : "ready",
    );
  };

  const foreground = controls.foregroundApp;
  const name = appName(foreground) || appName(apps.find((app) => app.id === foreground?.id));
  const trigger = (
    <Button
      variant="outline"
      size="xs"
      aria-label={name ? gt`Choose app. Currently ${{ name }}` : gt`Choose app`}
      aria-disabled={controls.disabled || undefined}
    >
      <span className="min-w-0 flex-1 truncate text-left">{name || gt`Choose app`}</span>
      <ChevronDownIcon />
    </Button>
  );
  if (controls.disabled) {
    return (
      <SharedTooltipTrigger
        render={trigger}
        label={
          controls.pending
            ? gt`Wait for the current action to finish.`
            : !controls.detail && !controls.error
              ? gt`Reading device settings…`
              : gt`Device controls are unavailable.`
        }
      />
    );
  }

  return (
    <Combobox<DeviceForegroundApp>
      items={status === "ready" ? apps : []}
      autoHighlight
      itemToStringLabel={(app) => app.name || app.id}
      filter={(app, query) =>
        contains(app.name ?? "", query.trim()) || contains(app.id, query.trim())
      }
      value={null}
      onOpenChange={(open) => {
        if (open) void refresh();
        else request.current++;
      }}
      onValueChange={(app) => {
        if (app && status === "ready") void controls.act({ type: "launchApp", appId: app.id });
      }}
    >
      <ComboboxTrigger render={trigger} />
      <ComboboxPopup align="end" className="w-80" maxHeight="available">
        <ComboboxSearchInput
          placeholder={gt`Search by name or bundle ID`}
          pending={status === "loading"}
        />
        <ComboboxEmpty>
          {status === "loading" ? (
            <T>Loading apps…</T>
          ) : status === "unsupported" ? (
            <T>This server doesn’t list installed apps. Enter a bundle ID below.</T>
          ) : status === "unavailable" ? (
            <T>Installed apps are unavailable.</T>
          ) : status === "failed" ? (
            <T>Couldn’t load installed apps.</T>
          ) : apps.length === 0 ? (
            <T>No user apps installed.</T>
          ) : (
            <T>No matching apps.</T>
          )}
        </ComboboxEmpty>
        {status === "unavailable" || status === "failed" ? (
          <div className="flex justify-center pb-2">
            <Button size="xs" variant="outline" onClick={() => void refresh()}>
              <T>Retry</T>
            </Button>
          </div>
        ) : null}
        <ComboboxList>
          {(app: DeviceForegroundApp) => (
            <ComboboxItem
              key={app.id}
              value={app}
              aria-label={appName(app) ? `${app.name} ${app.id}` : app.id}
              aria-selected={app.id === foreground?.id}
            >
              <span className="flex min-w-0 flex-1 flex-col">
                {appName(app) ? <span className="wrap-anywhere">{app.name}</span> : null}
                <span className="flex font-mono text-xs text-muted-foreground">
                  <MiddleTruncate value={app.id} />
                </span>
              </span>
              {app.id === foreground?.id ? <CheckIcon /> : null}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}
