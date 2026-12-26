import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";

type Catalog = ReadonlyArray<ServerProvider>;

export const providerReady = (catalog: Catalog, instanceId: ProviderInstanceId): boolean =>
  catalog.some(
    (provider) =>
      provider.instanceId === instanceId &&
      provider.enabled &&
      provider.installed &&
      (provider.status === "ready" || provider.status === "warning") &&
      provider.auth?.status !== "unauthenticated",
  );

export interface DispatcherModelChoice {
  readonly selection: ModelSelection | undefined;
  /** The Dispatcher default was set, but its provider cannot run in this project now. */
  readonly defaultUnavailable: boolean;
}

/**
 * The model for a new Dispatcher when the caller named none: the Dispatcher default, then
 * `fallbacks` in order. With no default set, the first fallback wins unchecked.
 * An unavailable default instead prefers a fallback that is ready, because the previous Dispatcher
 * usually runs on the same provider.
 */
export function chooseDispatcherModel(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId;
  readonly catalog: Catalog;
  readonly fallbacks: ReadonlyArray<ModelSelection | null | undefined>;
}): DispatcherModelChoice {
  const fallbacks = input.fallbacks.filter((selection) => selection != null);
  const preferred = input.settings.dispatcherDefaultModelSelection;
  if (preferred === null) return { selection: fallbacks[0], defaultUnavailable: false };
  const usable = ({ instanceId }: ModelSelection) =>
    providerReady(input.catalog, instanceId) &&
    resolveProjectProviderInstanceEnabled(input.settings, input.projectId, instanceId);
  if (usable(preferred)) return { selection: preferred, defaultUnavailable: false };
  return { selection: fallbacks.find(usable) ?? fallbacks[0], defaultUnavailable: true };
}

/** One candidate per provider that lists a model, in catalog order. */
export const catalogModels = (catalog: Catalog): ReadonlyArray<ModelSelection> =>
  catalog.flatMap(({ enabled, instanceId, models }) =>
    enabled && models[0] ? [{ instanceId, model: models[0].slug }] : [],
  );
