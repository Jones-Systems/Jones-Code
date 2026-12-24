import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AutoRoutingFamily } from "@t3tools/contracts/jones/accountRouting";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { SettingsSection } from "../../components/settings/settingsLayout";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
import { useProjects } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { AccountRoutingSettingsCard } from "./AccountRoutingSettingsCard";
import {
  discoverRoutingAccounts,
  routingContext,
  routingModels,
  type RoutingContext,
} from "./settingsModel";

export function AccountRoutingSettings({
  environmentId,
  providers,
  settings,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly providers: readonly ServerProvider[];
  readonly settings: UnifiedSettings;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const projects = useProjects().filter((project) => !project.isScratch && !project.archivedAt);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const manageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const current = environments.find((environment) => environment.environmentId === environmentId);
  if (!canRead || current?.serverConfig?.environment.capabilities.accountAutoRouting !== true)
    return null;

  const families = AutoRoutingFamily.literals.flatMap((family) => {
    const accounts = discoverRoutingAccounts(family, providers, settings.providerInstances);
    return accounts.length === 0 && family !== "claudeAgent" ? [] : [{ family, accounts }];
  });
  if (families.length === 0) return null;

  return (
    <SettingsSection title={gt`Automatic account routing`} variant="plain">
      <div className="grid gap-3">
        {families.map(({ family, accounts }) => (
          <AccountRoutingSettingsCard
            key={environmentId + ":" + family}
            family={family}
            label={PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make(family)] ?? family}
            accounts={accounts}
            settings={settings}
            projects={projects.filter((project) => project.environmentId === environmentId)}
            environment={{ id: environmentId, label: current.displayLabel }}
            targets={environments.map((environment) => {
              const id = environment.environmentId;
              const connected = environment.connection.phase === "connected";
              const targetSettings = environment.serverConfig?.settings;
              const targetProjects = projects.filter((project) => project.environmentId === id);
              const targetAccounts = discoverRoutingAccounts(
                family,
                providersByEnvironment.get(id) ?? [],
                targetSettings?.providerInstances,
              );
              let contexts: RoutingContext[] = [];
              if (targetSettings && id !== environmentId && connected) {
                for (const project of targetProjects) {
                  const models = routingModels(targetAccounts, targetSettings, project);
                  if (models.length === 0) continue;
                  contexts = models.map((model) =>
                    routingContext(targetSettings, project, model.id),
                  );
                  break;
                }
              }
              return {
                id,
                connected,
                label: environment.displayLabel,
                contexts,
              };
            })}
            manageProviders={manageProviders}
            readOnly={readOnly || !canWrite}
          />
        ))}
      </div>
    </SettingsSection>
  );
}
