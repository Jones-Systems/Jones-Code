import { T } from "gt-react";
import { useId, useState } from "react";
import * as Schema from "effect/Schema";
import { AuthSettingsWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { DeviceDisplayName, deviceDisplayLabel } from "@t3tools/contracts/jones/devicePresentation";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { MenuSub, MenuSubTrigger, MenuSubPopup } from "../../components/ui/menu";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";

const isDeviceDisplayName = Schema.is(DeviceDisplayName);

export function DeviceDisplayNameEditor({ environmentId }: { environmentId: EnvironmentId }) {
  const environment = useEnvironment(environmentId);
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const update = useUpdateEnvironmentSettings(environmentId);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const headingId = useId();
  const config = environment?.serverConfig;
  const current = config?.settings.deviceDisplayName ?? "";
  const value = draft ?? current;
  const lock =
    environment?.connection.phase !== "connected" || !config
      ? "Connect to this environment to edit its device display name."
      : config.environment.capabilities?.deviceDisplayName !== true
        ? "This server does not support device display names."
        : !writable
          ? "Your session cannot change this environment's settings."
          : null;
  const save = (name: string | null) => {
    if (lock || saving) return;
    setSaving(true);
    setError(null);
    update(
      { deviceDisplayName: name },
      {
        onSaved: () => {
          setSaving(false);
          setDraft(null);
        },
        onFailed: () => {
          setSaving(false);
          setError("Device name was not saved. Reconnect and try again.");
        },
      },
    );
  };
  return (
    <MenuSub>
      <MenuSubTrigger>Device display name</MenuSubTrigger>
      <MenuSubPopup>
        <form
          className="flex w-76 flex-col gap-3 p-3"
          aria-labelledby={headingId}
          onKeyDown={(event) => event.stopPropagation()}
          onSubmit={(event) => {
            event.preventDefault();
            const name = value.trim();
            if (name && !isDeviceDisplayName(name)) {
              setError("Use 1–64 characters without control or formatting characters.");
              return;
            }
            save(name || null);
          }}
        >
          <div className="space-y-0.5">
            <p id={headingId} className="text-sm font-medium text-foreground">
              <T>Device display name</T>
            </p>
            <p className="text-xs text-muted-foreground">
              <T>Shown to all clients connected to this device.</T>
            </p>
          </div>
          <Input
            aria-label="Device display name"
            size="sm"
            maxLength={64}
            value={value}
            placeholder={deviceDisplayLabel(
              environment?.label ?? "Unknown environment",
              config?.environment.platform.machine,
            )}
            disabled={lock !== null || saving}
            onChange={(event) => setDraft(event.target.value)}
          />
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
            <dt className="text-muted-foreground">
              <T>Current</T>
            </dt>
            <dd className="min-w-0 truncate text-foreground">
              {environment?.displayLabel ?? "Unavailable"}
            </dd>
            <dt className="text-muted-foreground">
              <T>Server</T>
            </dt>
            <dd className="min-w-0 truncate text-foreground">
              {config?.environment.label ?? "Unavailable"}
            </dd>
            <dt className="text-muted-foreground">
              <T>Connection</T>
            </dt>
            <dd className="min-w-0 truncate text-foreground">
              {environment?.label ?? "Unavailable"}
            </dd>
            <dt className="text-muted-foreground">ID</dt>
            <dd className="min-w-0 font-mono text-2xs leading-4 break-all text-muted-foreground">
              {environmentId}
            </dd>
          </dl>
          {lock ? (
            <p role="status" className="text-xs text-muted-foreground">
              {lock}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}
          <div className="flex items-center justify-end gap-2 border-t border-border/50 pt-3">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={lock !== null || saving || !current}
              onClick={() => save(null)}
            >
              Reset to automatic
            </Button>
            <Button type="submit" size="xs" disabled={lock !== null || saving}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </form>
      </MenuSubPopup>
    </MenuSub>
  );
}
