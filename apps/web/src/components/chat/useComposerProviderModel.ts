import {
  type DraftId,
  deriveEffectiveComposerModelState,
  useComposerDraftModelState,
} from "../../composerDraftStore";
import { draftModelSelectionApplies } from "../../lib/chatThreadActions";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { type ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import {
  NO_PROVIDER_MODEL_SELECTION,
  providerInstanceEntriesFor,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { getComposerPromptInjectionState, getComposerProviderState } from "./composerProviderState";
import { resolveComposerProviderSelection } from "../../jones/composer/providerSelection";

const NO_PROVIDER_MODELS: ServerProvider["models"] = [];

type ComposerProviderModelInput = Omit<
  Parameters<typeof resolveComposerProviderSelection>[0],
  "entries"
> & {
  readonly requiredInstanceId?: ProviderInstanceId | null | undefined;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly activeProjectId: ProjectId | null;
  readonly threadModelSelection: ModelSelection | null | undefined;
  readonly projectModelSelection: ModelSelection | null | undefined;
  readonly promptInjectionState: ReturnType<typeof getComposerPromptInjectionState>;
  readonly threadStarted: boolean;
  readonly ignoreDraftModelSelection?: boolean;
};

/** Keeps the provider and model derivations together after reading the current draft model. */
export function useComposerProviderModel(
  input: ComposerProviderModelInput & { readonly threadRef: ScopedThreadRef | DraftId },
) {
  return resolveComposerProviderModel(input, useComposerDraftModelState(input.threadRef));
}

/** Derives the same selection for mounted composers and sends that finish off route. */
export function resolveComposerProviderModel(
  input: ComposerProviderModelInput,
  draft: Parameters<typeof deriveEffectiveComposerModelState>[0]["draft"],
) {
  const {
    providerStatuses,
    settings,
    activeProjectId,
    threadModelSelection,
    projectModelSelection,
    promptInjectionState,
    candidateInstanceIds,
    lockedProvider,
    lockedInstanceId,
    threadStarted,
    requiredInstanceId,
  } = input;
  const draftModelState = input.ignoreDraftModelSelection ? null : draft;
  const providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry> = providerInstanceEntriesFor(
    providerStatuses,
    settings,
    activeProjectId,
  );
  const selection = resolveComposerProviderSelection({
    entries: providerInstanceEntries,
    candidateInstanceIds: [
      draftModelSelectionApplies(draftModelState, threadStarted)
        ? draftModelState?.activeProvider
        : null,
      ...candidateInstanceIds,
    ],
    lockedProvider,
    lockedInstanceId,
    requiredInstanceId,
  });
  const selectedInstanceId =
    selection.selectedProviderEntry?.instanceId ??
    selection.unavailableProviderInstanceId ??
    NO_PROVIDER_MODEL_SELECTION.instanceId;
  const selectedProvider: ProviderDriverKind =
    selection.selectedProviderEntry?.driverKind ?? selection.requestedDriverKind;
  const modelState = deriveEffectiveComposerModelState({
    draft: draftModelState,
    threadStarted,
    providers: providerStatuses,
    selectedProvider,
    selectedInstanceId,
    requestedInstanceId: selection.requestedInstanceId,
    threadModelSelection,
    projectModelSelection,
    settings,
  });
  const selectedProviderModels = selection.selectedProviderEntry?.models ?? NO_PROVIDER_MODELS;
  const composerProviderState = getComposerProviderState({
    provider: selectedProvider,
    instanceId: selectedInstanceId,
    defaultModelSelection: projectModelSelection,
    defaultDriverKind: providerInstanceEntries.find(
      (entry) => entry.instanceId === projectModelSelection?.instanceId,
    )?.driverKind,
    model: modelState.selectedModel,
    models: selectedProviderModels,
    promptInjectionState,
    modelOptions: modelState.modelOptions?.[selectedInstanceId],
  });
  return {
    providerInstanceEntries,
    ...selection,
    selectedInstanceId,
    selectedProvider,
    selectedProviderModels,
    composerModelOptions: modelState.modelOptions,
    selectedModel: modelState.selectedModel,
    composerProviderState,
  };
}
