import { chooseSeparateModel } from "@t3tools/client-runtime/provider-instance-settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isProviderCheckoutInvestigationCapable,
  type ServerProvider,
} from "@t3tools/contracts/server";
import {
  type ClientSettings,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
  textGeneratorForSelection,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import { useGT } from "gt-react";

import { getClientSettings, mergeEnvironmentSettings } from "../../hooks/useSettings";
import {
  createModelSelectionResolver,
  isCorrespondingModelKey,
  scopedModelDisabledReason,
} from "../../jones/settings/modelSelectionCorrespondence";
import {
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
} from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  isProviderInstancePickerReady,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import {
  readEnvironmentProviders,
  useEnvironmentProvidersIgnoringCheckedAt,
} from "../../state/environments";
import type { ScopedSettingsTarget } from "./scopedSettings";
import { useSettingsScope } from "./SettingsScopeContext";

type ModelSettingKey = Extract<keyof ServerSettings, `${string}ModelSelection`>;

const isModelSettingKey = (key: string): key is ModelSettingKey => key.endsWith("ModelSelection");

function lacksModel(
  { settings, projectId }: ScopedSettingsTarget,
  providers: readonly ServerProvider[] | undefined,
  key: ModelSettingKey,
  { instanceId, model }: Pick<ModelSelection, "instanceId" | "model">,
  source: {
    readonly settings: Pick<ServerSettings, "textGenerators">;
    readonly driver: ProviderDriverKind | undefined;
  },
  clientSettings: ClientSettings,
): boolean {
  const textGeneration =
    key !== "defaultModelSelection" &&
    key !== "fallbackModelSelection" &&
    key !== "dispatcherDefaultModelSelection";
  if (textGeneration) {
    const shownGenerator = textGeneratorForSelection(source.settings, instanceId);
    const generator = textGeneratorForSelection(settings, instanceId);
    if (shownGenerator !== undefined || generator !== undefined) {
      // Only the shown environment's model list is loaded; elsewhere it must reach the same API.
      return (
        !generator?.enabled ||
        generator.kind !== shownGenerator?.kind ||
        generator.baseUrl !== shownGenerator.baseUrl
      );
    }
  }
  if (!providers) return false;
  const eligibleProviders =
    key === "reviewGuideModelSelection"
      ? providers.filter(isProviderCheckoutInvestigationCapable)
      : providers;
  const entry = applyProviderInstanceSettings(
    deriveProviderInstanceEntries(eligibleProviders),
    settings,
    projectId,
  ).find((option) => option.instanceId === instanceId);
  const optionsForInstance = textGeneration
    ? getTextGenerationModelOptionsByInstance
    : getCustomModelOptionsByInstance;
  const options = optionsForInstance(
    mergeEnvironmentSettings(settings, clientSettings),
    eligibleProviders,
  ).get(instanceId);
  return (
    !entry?.enabled ||
    !entry.isAvailable ||
    (source.driver !== undefined && entry.driverKind !== source.driver) ||
    !options?.some((option) => option.slug === model && !option.isUnavailable)
  );
}

/**
 * The targets that cannot run a model `patch` sets, read when it is saved. `resolve` names the
 * same account's provider on each target, whose instance id can differ from the source's.
 */
export function targetsLackingModel(
  targets: readonly ScopedSettingsTarget[],
  source: ScopedSettingsTarget,
  patch: ServerSettingsPatch,
  resolve: ReturnType<typeof createModelSelectionResolver>,
): readonly ScopedSettingsTarget[] {
  const keys = Object.keys(patch).filter(isModelSettingKey);
  if (keys.length === 0) return [];
  const sourceProviders = readEnvironmentProviders(source.environmentId);
  return targets.filter((target) => {
    const providers = readEnvironmentProviders(target.environmentId);
    const resolved = resolve(patch, target);
    // Planning refuses the whole save while a provider list is still loading.
    if ("refused" in resolved) return sourceProviders !== undefined && providers !== undefined;
    return keys.some((key) => {
      const { instanceId, model } = resolved.patch[key] ?? {};
      // A reset goes everywhere: a server without the default model falls back by itself.
      if (
        instanceId === undefined ||
        model === undefined ||
        Equal.equals(patch[key], DEFAULT_SERVER_SETTINGS[key])
      ) {
        return false;
      }
      const driver = sourceProviders?.find(
        (provider) => provider.instanceId === patch[key]?.instanceId,
      )?.driver;
      return lacksModel(
        target,
        providers,
        key,
        { instanceId, model },
        { settings: source.settings, driver },
        getClientSettings(),
      );
    });
  });
}

/** `chooseSeparateModel` over the selected environments: `preferred`, then each ready provider's. */
export function separateModelSeed(input: {
  readonly key: ModelSettingKey;
  readonly targets: readonly ScopedSettingsTarget[];
  readonly source: ScopedSettingsTarget | null;
  readonly settings: UnifiedSettings;
  readonly providers: readonly ServerProvider[];
  readonly entries: readonly ProviderInstanceEntry[];
  readonly preferred: ModelSelection;
}): ModelSelection {
  const { key, targets, source, settings, providers, entries, preferred } = input;
  if (source === null) return preferred;
  const ready = new Set(
    entries.filter(isProviderInstancePickerReady).map((entry) => entry.instanceId),
  );
  const providersByEnvironment = new Map<EnvironmentId, ReadonlyArray<ServerProvider>>();
  for (const target of [source, ...targets]) {
    const list = readEnvironmentProviders(target.environmentId);
    if (list !== undefined) providersByEnvironment.set(target.environmentId, list);
  }
  const resolve = createModelSelectionResolver({
    representative: source,
    targets,
    providersByEnvironment,
    settingsForDestination: (destination) =>
      mergeEnvironmentSettings(destination.settings, settings),
  });
  return chooseSeparateModel({
    candidates: [
      preferred,
      ...providers
        .filter((provider) => ready.has(provider.instanceId))
        .map((provider) => resolveAppModelSelectionState(settings, [provider])),
    ],
    shownTarget: source,
    targetsLacking: (selection) =>
      targetsLackingModel(targets, source, { [key]: selection }, resolve),
  });
}

/** Why no selected environment can run a model. Saving skips the ones that lack it. */
export function useScopedModelDisabledReason(
  key: ModelSettingKey,
  settings: UnifiedSettings,
  entries: readonly ProviderInstanceEntry[],
) {
  const gt = useGT();
  const { target, targets } = useSettingsScope();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  return (instanceId: ProviderInstanceId, model: string): string | null => {
    const driver = entries.find((entry) => entry.instanceId === instanceId)?.driverKind;
    const reasons = targets.map((candidate) =>
      target && candidate.environmentId !== target.environmentId && isCorrespondingModelKey(key)
        ? scopedModelDisabledReason(
            { representative: target, providersByEnvironment },
            candidate,
            { instanceId, model },
            mergeEnvironmentSettings(candidate.settings, settings),
            key !== "defaultModelSelection",
          )
        : lacksModel(
              candidate,
              providersByEnvironment.get(candidate.environmentId),
              key,
              { instanceId, model },
              { settings, driver },
              settings,
            )
          ? gt`This model is unavailable on ${{ environment: candidate.label }}. Select that environment to choose its model separately.`
          : null,
    );
    return reasons.includes(null) ? null : (reasons[0] ?? null);
  };
}
