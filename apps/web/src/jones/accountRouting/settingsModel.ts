import type {
  AccountRoutingPhase,
  AccountRoutingUpdateInput,
  AutoRoutingFamily,
} from "@t3tools/contracts/jones/accountRouting";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  textGeneratorForSelection,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import type { RoutingAction, RoutingPreview } from "./settingsApi";

export type RoutingContext = NonNullable<AccountRoutingUpdateInput["context"]>;

export function routingContext(
  settings: ServerSettings,
  project: EnvironmentProject,
  model: string,
): RoutingContext {
  return {
    projectId: project.id,
    model,
    runtimeMode: resolveProjectSettings(settings, project.id, project).settings.defaultRuntimeMode,
  };
}

export function discoverRoutingAccounts(
  family: AutoRoutingFamily,
  providers: readonly ServerProvider[],
  instances: ServerSettings["providerInstances"] | undefined,
) {
  const live = new Map(
    providers
      .filter((provider) => provider.driver === family)
      .map((provider) => [provider.instanceId, provider]),
  );
  const configured = Object.entries(instances ?? {}).filter(
    ([, instance]) => instance.driver === family,
  );
  const ids = new Set([...live.keys(), ...configured.map(([id]) => ProviderInstanceId.make(id))]);
  return [...ids].map((id) => {
    const provider = live.get(id);
    const config = instances?.[id];
    const enabled =
      provider?.enabled !== false &&
      (config === undefined || resolveProviderInstanceEnabled(config));
    const ready =
      provider?.installed === true &&
      provider.status !== "error" &&
      provider.status !== "disabled" &&
      provider.auth.status !== "unauthenticated" &&
      provider.availability !== "unavailable";
    return {
      id,
      label: provider?.displayName ?? config?.displayName ?? id,
      state: !enabled ? "disabled" : ready ? "enabled" : "offline",
      models: (ready && enabled ? provider.models : []).filter((model) => !model.isCustom),
    } as const;
  });
}

export type RoutingAccount = ReturnType<typeof discoverRoutingAccounts>[number];

export function routingModels(
  accounts: readonly RoutingAccount[],
  settings: Pick<
    ServerSettings,
    "providerInstances" | "projectSettingsOverrides" | "textGenerators"
  >,
  project: EnvironmentProject | undefined,
) {
  if (!project) return [];
  const models = new Map<string, string>();
  for (const account of accounts) {
    if (
      !resolveProjectProviderInstanceEnabled(settings, project.id, account.id) ||
      textGeneratorForSelection(settings, account.id) !== undefined
    )
      continue;
    for (const model of account.models) models.set(model.slug, model.name);
  }
  return [...models].map(([id, label]) => ({ id, label }));
}

export function newRoutingPhase(
  accounts: readonly string[] = [],
  phases: readonly AccountRoutingPhase[] = [],
): AccountRoutingPhase {
  const ids = new Set(phases.map((phase) => phase.id));
  let number = phases.length + 1;
  while (ids.has(`phase-${number}`)) number += 1;
  return {
    id: `phase-${number}`,
    accounts,
    strategy: "ordered",
    drainTo: "zero",
    until: "allHitWeeklyZero",
    whenStalled: "wait",
  };
}

export type RoutingExpiry = "none" | "six-hours" | "tonight" | "custom";

export function routingExpiry(expiry: RoutingExpiry, custom: string, now = Date.now()) {
  if (expiry === "none") return { valid: true };
  const date = new Date(now);
  if (expiry === "six-hours") date.setTime(now + 6 * 60 * 60 * 1000);
  if (expiry === "tonight") date.setHours(24, 0, 0, 0);
  if (expiry === "custom") {
    const match =
      /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(
        custom.trim(),
      );
    if (!match || !Number.isFinite(Date.parse(custom))) return { valid: false };
    const midnight = new Date(match[1] + "T00:00:00Z");
    if (!Number.isFinite(+midnight) || !midnight.toISOString().startsWith(match[1] + "T"))
      return { valid: false };
    date.setTime(Date.parse(custom));
  }
  return +date > now ? { valid: true, expiresAt: date.toISOString() } : { valid: false };
}

export function isBurnAction(
  action: RoutingAction,
): action is Extract<RoutingAction, { type: "burn" | "phases" }> {
  return action.type === "burn" || action.type === "phases";
}

export function mapBurnAccounts(
  action: Extract<RoutingAction, { type: "burn" | "phases" }>,
  resolve: (id: string) => string,
) {
  return action.type === "burn"
    ? { ...action, account: resolve(action.account) }
    : {
        ...action,
        phases: action.phases.map((phase) => ({
          ...phase,
          accounts: [...new Set(phase.accounts.map(resolve))],
        })),
      };
}

export function routingAccountKey(preview: RoutingPreview | undefined, id: string) {
  return preview?.candidates?.find(
    (candidate) => candidate.instanceId === id || candidate.accountKey === id,
  )?.accountKey;
}
