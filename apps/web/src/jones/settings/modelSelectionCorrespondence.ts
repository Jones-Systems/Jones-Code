import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type ServerSettings,
  type ServerSettingsPatch,
  textGeneratorForSelection,
  type UnifiedSettings,
  type ClientSettings,
} from "@t3tools/contracts/settings";
import { resolveModelPreferences } from "@t3tools/shared/serverSettings";
import * as Equal from "effect/Equal";

import {
  getCustomModelOptionsByInstance,
  resolveEffectiveDefaultModelSelection,
} from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  providerInstanceEntriesFor,
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
  type ProviderInstanceEntry,
} from "../../providerInstances";

export const MODEL_SELECTION_KEYS = [
  "defaultModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "textGenerationModelSelection",
] as const;

type ModelSelectionKey = (typeof MODEL_SELECTION_KEYS)[number];

/** Whether a save maps this model setting to each environment's own provider instance. */
export const isCorrespondingModelKey = (key: string): key is ModelSelectionKey =>
  (MODEL_SELECTION_KEYS as readonly string[]).includes(key);

type CorrespondenceFailure =
  | "not-loaded"
  | "unknown-source"
  | "id-conflict"
  | "no-match"
  | "ambiguous"
  | "account-mismatch"
  | "unavailable";
type AccountComparison = "matched" | "not-comparable" | "account-mismatch";

export type ProviderCorrespondence =
  | {
      readonly entry: ProviderInstanceEntry;
      readonly basis: "exact-id" | "explicit-name";
      readonly account: Exclude<AccountComparison, "account-mismatch">;
    }
  | { readonly failure: CorrespondenceFailure };

function explicitName(entry: ProviderInstanceEntry): string | undefined {
  const name = entry.snapshot.displayName?.trim();
  return name && name !== PROVIDER_DISPLAY_NAMES[entry.driverKind] ? name : undefined;
}

function compareAccounts(
  source: ProviderInstanceEntry,
  destination: ProviderInstanceEntry,
): AccountComparison {
  const a = source.snapshot.auth;
  const b = destination.snapshot.auth;
  if (
    a.status !== "authenticated" ||
    b.status !== "authenticated" ||
    (a.type && b.type && a.type !== b.type)
  ) {
    return "not-comparable";
  }
  const emails = [a.email?.trim().toLowerCase(), b.email?.trim().toLowerCase()];
  const hasEmails = Boolean(emails[0] && emails[1]);
  const hasWorkspaces = Boolean(a.workspaceId && b.workspaceId);
  if (
    (hasEmails && emails[0] !== emails[1]) ||
    (hasWorkspaces && a.workspaceId !== b.workspaceId)
  ) {
    return "account-mismatch";
  }
  return hasEmails || hasWorkspaces ? "matched" : "not-comparable";
}

function resolveOneWay(
  source: readonly ProviderInstanceEntry[],
  destination: readonly ProviderInstanceEntry[],
  instanceId: ProviderInstanceId,
): ProviderCorrespondence {
  const selected = source.find((entry) => entry.instanceId === instanceId);
  if (!selected) return { failure: "unknown-source" };
  const name = explicitName(selected);
  const exact = destination.find((entry) => entry.instanceId === instanceId);
  if (exact) {
    const account = compareAccounts(selected, exact);
    if (
      exact.driverKind !== selected.driverKind ||
      (name && explicitName(exact) && name !== explicitName(exact)) ||
      account === "account-mismatch" ||
      (name &&
        destination.some(
          (entry) =>
            entry.instanceId !== exact.instanceId &&
            entry.driverKind === selected.driverKind &&
            explicitName(entry) === name,
        )) ||
      (selected.driverKind === "acpRegistry" &&
        selected.acpRegistryAgentId &&
        exact.acpRegistryAgentId &&
        selected.acpRegistryAgentId !== exact.acpRegistryAgentId)
    ) {
      // A colliding routing key must never fall through to a label match.
      return { failure: "id-conflict" };
    }
    return { entry: exact, basis: "exact-id", account };
  }
  if (!name || selected.driverKind === "acpRegistry") return { failure: "no-match" };
  const matches = (entries: readonly ProviderInstanceEntry[]) =>
    entries.filter(
      (entry) => entry.driverKind === selected.driverKind && explicitName(entry) === name,
    );
  const candidates = matches(destination);
  if (matches(source).length > 1 || candidates.length > 1) return { failure: "ambiguous" };
  const match = candidates[0];
  if (!match) return { failure: "no-match" };
  const account = compareAccounts(selected, match);
  return account === "account-mismatch"
    ? { failure: account }
    : { entry: match, basis: "explicit-name", account };
}

export function resolveProviderCorrespondence(
  source: readonly ProviderInstanceEntry[] | undefined,
  destination: readonly ProviderInstanceEntry[] | undefined,
  instanceId: ProviderInstanceId,
): ProviderCorrespondence {
  if (!source || !destination) return { failure: "not-loaded" };
  const result = resolveOneWay(source, destination, instanceId);
  if ("failure" in result || result.basis === "exact-id") return result;
  const reverse = resolveOneWay(destination, source, result.entry.instanceId);
  return "failure" in reverse || reverse.entry.instanceId !== instanceId
    ? { failure: "id-conflict" }
    : result;
}

function defaultSelectionsMatch(
  a: ModelSelection | null,
  b: ModelSelection | null,
  aEntries: readonly ProviderInstanceEntry[],
  bEntries: readonly ProviderInstanceEntry[],
): boolean {
  if (a === null || b === null) return a === b;
  const match = resolveProviderCorrespondence(aEntries, bEntries, a.instanceId);
  return (
    !("failure" in match) &&
    Equal.equals({ ...a, instanceId: match.entry.instanceId }, b) &&
    !("failure" in resolveProviderCorrespondence(bEntries, aEntries, b.instanceId))
  );
}

export function defaultModelSelectionsAreMixed(
  clientSettings: ClientSettings,
  targets: ReadonlyArray<{
    projectId: ProjectId | null;
    settings: ServerSettings;
    providers: readonly ServerProvider[];
  }>,
): boolean {
  if (targets.length < 2) return false;
  const selections = targets.map(({ projectId, settings, providers }) => {
    const stored = settings.defaultModelSelection;
    const selection =
      stored === null
        ? resolveProjectDefaultProviderModelSelection(providers, settings, projectId)
        : resolveDefaultProviderModelSelection(providers, stored);
    return {
      entries: providerInstanceEntriesFor(providers, settings, projectId),
      stored,
      effective: selection
        ? resolveEffectiveDefaultModelSelection(
            {
              ...clientSettings,
              ...settings,
              ...resolveModelPreferences(settings, clientSettings),
            },
            providers,
            selection,
          )
        : null,
    };
  });
  // Missing account metadata can match either side of a known conflict.
  return selections.some((a, index) =>
    selections
      .slice(index + 1)
      .some(
        (b) =>
          !defaultSelectionsMatch(a.stored, b.stored, a.entries, b.entries) ||
          !defaultSelectionsMatch(a.effective, b.effective, a.entries, b.entries),
      ),
  );
}

export interface ModelSelectionDestination {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
}

interface ModelSelectionContext {
  readonly representative: ModelSelectionDestination | null;
  readonly providersByEnvironment: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>;
}

function catalog(context: ModelSelectionContext, destination: ModelSelectionDestination) {
  const providers = context.providersByEnvironment.get(destination.environmentId);
  return providers
    ? applyProviderInstanceSettings(
        deriveProviderInstanceEntries(providers),
        destination.settings,
        destination.projectId,
      )
    : undefined;
}

export function modelSelectionFailureMessage(
  failure: CorrespondenceFailure,
  destination: Pick<ModelSelectionDestination, "label">,
): string {
  return failure === "not-loaded"
    ? `Provider models are still loading on ${destination.label}.`
    : `This model cannot be selected on ${destination.label} (${failure}). Select that environment to choose its model separately.`;
}

export function modelSelectionReadiness(
  selection: ModelSelection,
  destination: ModelSelectionDestination,
  providers: readonly ServerProvider[] | undefined,
  settings: UnifiedSettings,
  textGeneration = false,
): CorrespondenceFailure | null {
  if (!providers) return "not-loaded";
  const entry = applyProviderInstanceSettings(
    deriveProviderInstanceEntries(providers),
    destination.settings,
    destination.projectId,
  ).find((candidate) => candidate.instanceId === selection.instanceId);
  const models = getCustomModelOptionsByInstance(settings, providers).get(selection.instanceId);
  return entry?.enabled &&
    entry.isAvailable &&
    (!textGeneration || entry.snapshot.supportsTextGeneration !== false) &&
    models?.some((model) => model.slug === selection.model && !model.isUnavailable)
    ? null
    : "unavailable";
}

/** Null when the id names no text generator; those keep one id everywhere and must share an API. */
function sharesTextGenerator(
  source: Pick<ServerSettings, "textGenerators">,
  destination: Pick<ServerSettings, "textGenerators">,
  instanceId: ProviderInstanceId,
): boolean | null {
  const shown = textGeneratorForSelection(source, instanceId);
  const found = textGeneratorForSelection(destination, instanceId);
  if (shown === undefined && found === undefined) return null;
  return found?.enabled === true && found.kind === shown?.kind && found.baseUrl === shown.baseUrl;
}

export function scopedModelDisabledReason(
  context: ModelSelectionContext,
  destination: ModelSelectionDestination,
  selection: ModelSelection,
  settings: UnifiedSettings,
  textGeneration = false,
): string | null {
  const source = context.representative;
  if (!source) return modelSelectionFailureMessage("unknown-source", destination);
  const sharesGenerator = textGeneration
    ? sharesTextGenerator(source.settings, destination.settings, selection.instanceId)
    : null;
  if (sharesGenerator !== null) {
    return sharesGenerator ? null : modelSelectionFailureMessage("unavailable", destination);
  }
  const match = resolveProviderCorrespondence(
    catalog(context, source),
    catalog(context, destination),
    selection.instanceId,
  );
  if ("failure" in match) return modelSelectionFailureMessage(match.failure, destination);
  const failure = modelSelectionReadiness(
    { ...selection, instanceId: match.entry.instanceId },
    destination,
    context.providersByEnvironment.get(destination.environmentId),
    settings,
    textGeneration,
  );
  return failure ? modelSelectionFailureMessage(failure, destination) : null;
}

export function createModelSelectionResolver(
  context: ModelSelectionContext & {
    readonly settingsForDestination: (destination: ModelSelectionDestination) => UnifiedSettings;
    readonly targets?: readonly ModelSelectionDestination[];
  },
  options: { readonly literalModelSelections?: boolean } = {},
) {
  return (patch: ServerSettingsPatch, planned: ModelSelectionDestination) => {
    const destination =
      context.targets?.find(
        (target) =>
          target.environmentId === planned.environmentId && target.projectId === planned.projectId,
      ) ?? planned;
    if (context.representative?.environmentId === destination.environmentId) return { patch };
    const next = { ...patch };
    for (const key of MODEL_SELECTION_KEYS) {
      const value = patch[key];
      if (value === undefined || value === null) continue;
      if (!context.representative && !options.literalModelSelections) {
        return { refused: modelSelectionFailureMessage("unknown-source", destination) };
      }
      const sharesGenerator =
        context.representative && key !== "defaultModelSelection" && value.instanceId !== undefined
          ? sharesTextGenerator(
              context.representative.settings,
              destination.settings,
              value.instanceId,
            )
          : null;
      if (sharesGenerator === true) continue;
      if (sharesGenerator === false) {
        return { refused: modelSelectionFailureMessage("unavailable", destination) };
      }
      const base = destination.settings[key];
      let selection: ModelSelection;
      if (value.instanceId !== undefined) {
        let instanceId = value.instanceId;
        if (!options.literalModelSelections) {
          const match = resolveProviderCorrespondence(
            catalog(context, context.representative!),
            catalog(context, destination),
            instanceId,
          );
          if ("failure" in match) {
            return { refused: modelSelectionFailureMessage(match.failure, destination) };
          }
          instanceId = match.entry.instanceId;
        }
        const model = value.model ?? base?.model;
        if (model === undefined) {
          return { refused: modelSelectionFailureMessage("unavailable", destination) };
        }
        selection = { instanceId, model, ...(value.options ? { options: value.options } : {}) };
      } else {
        if (!base) return { refused: modelSelectionFailureMessage("unavailable", destination) };
        selection =
          value.model !== undefined
            ? {
                instanceId: base.instanceId,
                model: value.model,
                ...("options" in value ? { options: value.options } : {}),
              }
            : { ...base, ...value };
      }
      const failure = modelSelectionReadiness(
        selection,
        destination,
        context.providersByEnvironment.get(destination.environmentId),
        context.settingsForDestination(destination),
        key !== "defaultModelSelection",
      );
      if (failure) return { refused: modelSelectionFailureMessage(failure, destination) };
      next[key] = selection;
    }
    return { patch: next };
  };
}

export function modelSelectionsAreMixed(
  context: ModelSelectionContext,
  targets: readonly ModelSelectionDestination[],
  keys: readonly (keyof ServerSettings)[],
): boolean {
  const source = context.representative ?? targets[0];
  if (!source) return false;
  return targets.some((destination) =>
    keys.some((key) => {
      const value = source.settings[key];
      if (
        !MODEL_SELECTION_KEYS.includes(key as ModelSelectionKey) ||
        source.environmentId === destination.environmentId ||
        value === null
      ) {
        return !Equal.equals(value, destination.settings[key]);
      }
      if (!context.representative) return true;
      const selection = value as ModelSelection;
      const match = resolveProviderCorrespondence(
        catalog(context, source),
        catalog(context, destination),
        selection.instanceId,
      );
      return (
        "failure" in match ||
        !Equal.equals(
          { ...selection, instanceId: match.entry.instanceId },
          destination.settings[key],
        )
      );
    }),
  );
}
