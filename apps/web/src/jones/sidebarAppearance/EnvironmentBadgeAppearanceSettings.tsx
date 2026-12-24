import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { useState } from "react";
import { T, useGT } from "gt-react";
import { EnvironmentMachineIcon } from "../../components/EnvironmentMachineIcon";
import { SettingsSection } from "../../components/settings/settingsLayout";
import { settingsScopeEnvironmentLabel } from "../../components/settings/settingsScopeAxis";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import {
  useEnvironmentMachines,
  useEnvironments,
  type EnvironmentPresentation,
} from "../../state/environments";
import { SidebarAppearanceOverride } from "./SidebarAppearanceContext";
import { useEnvironmentBadgeAppearance } from "./environmentBadgeAppearance";
import { useSidebarAppearanceStore } from "./useSidebarAppearanceStore";

function BadgeControl<Value extends string>({
  label,
  name,
  options,
  value,
  onChange,
}: {
  label: string;
  name: string;
  options: ReadonlyArray<{ value: Value; label: string }>;
  value: Value;
  onChange: (value: Value) => void;
}) {
  const gt = useGT();
  return (
    <div className="min-w-0 space-y-1">
      <span className="block text-xs text-muted-foreground">{label}</span>
      <Select items={options} value={value} onValueChange={(next) => next && onChange(next)}>
        <SelectTrigger
          size="sm"
          className="w-full min-w-0"
          aria-label={gt`${{ label }} for ${{ name }}`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

function EnvironmentBadgeSettingsRow({
  environment,
  name,
  kind,
}: {
  environment: EnvironmentPresentation;
  name: string;
  kind: EnvironmentMachineKind;
}) {
  const { appearance, update } = useEnvironmentBadgeAppearance(environment.environmentId);
  const [saveFailed, setSaveFailed] = useState(false);
  const gt = useGT();
  const displayOptions = [
    { value: "default", label: gt`Use default` },
    { value: "icon-and-name", label: gt`Icon and name` },
    { value: "icon-only", label: gt`Icon only` },
    { value: "name-only", label: gt`Name only` },
  ] as const;
  const fillOptions = [
    { value: "default", label: gt`Use default` },
    { value: "filled", label: gt`Filled` },
    { value: "outline", label: gt`Outline` },
  ] as const;

  return (
    <div className="@container/badges px-3 py-3 sm:px-4">
      <div className="grid items-center gap-3 @min-[34rem]/badges:grid-cols-[minmax(0,1fr)_21rem]">
        <div className="flex min-w-0 items-center gap-2">
          <EnvironmentMachineIcon
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
            kind={kind}
            label={environment.label}
            override={environment.serverConfig?.settings.environmentIcon != null}
            symbolFill={appearance?.symbolFill}
          />
          <span className="min-w-0 wrap-anywhere text-sm font-medium">{name}</span>
        </div>
        <div className="grid gap-3 @min-[20rem]/badges:grid-cols-2">
          <BadgeControl
            label={gt`Badge display`}
            name={name}
            options={displayOptions}
            value={appearance?.display ?? "default"}
            onChange={(value) =>
              setSaveFailed(!update("display", value === "default" ? undefined : value))
            }
          />
          <BadgeControl
            label={gt`Icon style`}
            name={name}
            options={fillOptions}
            value={appearance?.symbolFill ?? "default"}
            onChange={(value) =>
              setSaveFailed(!update("symbolFill", value === "default" ? undefined : value))
            }
          />
        </div>
      </div>
      {saveFailed ? (
        <p role="status" className="text-xs text-muted-foreground">
          <T>Couldn’t save badge appearance.</T>
        </p>
      ) : null}
    </div>
  );
}

export function EnvironmentBadgeAppearanceSettings() {
  const { environments } = useEnvironments();
  const machineById = useEnvironmentMachines();
  const { stored: sidebar } = useSidebarAppearanceStore();
  const names = environments.map((environment) => ({
    ...environment,
    label: environment.displayLabel,
  }));

  return (
    <SidebarAppearanceOverride value={sidebar}>
      <SettingsSection
        title={<T>Thread environment badges</T>}
        id="thread-board-environment-badges"
      >
        {environments.length > 0 ? (
          environments.map((environment) => (
            <EnvironmentBadgeSettingsRow
              key={environment.environmentId}
              environment={environment}
              name={settingsScopeEnvironmentLabel(
                { ...environment, label: environment.displayLabel },
                names,
              )}
              kind={machineById.get(environment.environmentId) ?? "server"}
            />
          ))
        ) : (
          <p className="px-3 py-2.5 text-sm text-muted-foreground sm:px-4">
            <T>No environments available.</T>
          </p>
        )}
      </SettingsSection>
    </SidebarAppearanceOverride>
  );
}
