import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";

import { resolveDefaultModelSettingsPresentation } from "../../components/settings/ProjectDefaultsSettings.logic";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import { useSettingsScope } from "../../components/settings/SettingsScopeContext";
import { useScopedModelDisabledReason } from "../../components/settings/useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "../../components/settings/useScopedSettings";
import { toastManager } from "../../components/ui/toast";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { DefaultModelPicker } from "../settings/DefaultModelPicker";

const SETTING_KEYS = ["dispatcherDefaultModelSelection"] as const;

/** Environment-wide model for every new Dispatcher, however it starts. */
export function DispatcherModelSettings() {
  const gt = useGT();
  const m = useMessages();
  const searchable = useSearchableSetting();
  const navigate = useNavigate();
  const { target } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(SETTING_KEYS);
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const environmentId = target?.environmentId ?? null;
  const providers =
    (environmentId ? providersByEnvironment.get(environmentId) : undefined) ??
    EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const saved = settings.dispatcherDefaultModelSelection;
  // Unset, the picker opens on the default for new threads.
  const selection =
    saved ??
    resolveDefaultModelSettingsPresentation({ entries, providers, settings, projectId: null }, m)
      .selection;
  const modelDisabledReason = useScopedModelDisabledReason(SETTING_KEYS[0], settings, entries);

  const save = (value: ModelSelection) => {
    const reason = modelDisabledReason(value.instanceId, value.model);
    if (reason) {
      toastManager.add({
        type: "error",
        title: gt`Dispatcher model not saved`,
        description: reason,
      });
      return;
    }
    updateSettings({ dispatcherDefaultModelSelection: value });
  };

  return (
    <SettingsSection id="dispatcher" title={gt`Dispatcher`}>
      <SettingsRow
        serverScoped
        settingKeys={SETTING_KEYS}
        mixed={mixed}
        {...searchable("dispatcher-default-model")}
        description={gt`Every new Dispatcher starts on this model, effort and speed. When it is not set, a new Dispatcher copies the previous one.`}
        status={saved && !mixed ? modelDisabledReason(saved.instanceId, saved.model) : null}
        resetAction={
          mixed || saved !== null ? (
            <SettingResetButton
              ariaLabel={gt`Reset Dispatcher model to default`}
              onClick={() => updateSettings({ dispatcherDefaultModelSelection: null })}
            />
          ) : null
        }
        control={
          selection && entries.length > 0 ? (
            <DefaultModelPicker
              key={environmentId}
              environmentId={environmentId}
              selection={selection}
              instanceEntries={entries}
              modelOptionsByInstance={getCustomModelOptionsByInstance(
                settings,
                providers,
                selection.instanceId,
                selection.model,
              )}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              {...(mixed
                ? { triggerLabel: gt({ context: "values differ across targets" })`Mixed` }
                : saved === null
                  ? { triggerLabel: gt`Same as previous` }
                  : {})}
              getModelDisabledReason={modelDisabledReason}
              onOpenProviderSetup={(instanceId) => {
                if (environmentId)
                  void navigate({
                    to: "/settings/providers",
                    search: { environmentId, instanceId },
                  });
              }}
              onSave={save}
            />
          ) : (
            <span className="text-sm text-muted-foreground">{gt`No providers available`}</span>
          )
        }
      />
    </SettingsSection>
  );
}
