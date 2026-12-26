import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RoutingLaunchSelection } from "@t3tools/contracts/jones/accountRouting";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Project from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import type { AccountBinding, AutoLaunchWorkspace } from "../accountRouting/accountBinding.ts";
import { checkAutoAccountRuntimeCeiling, makeMcpAutoAccountSelector } from "./accountRouting.ts";
import {
  agentModePickProblem,
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveRuntimeMode,
} from "../../mcp/delegatedTaskModes.ts";
import {
  modelCatalogSwitchedByOptions,
  requireAdvertisedModel,
  savedModelOptions,
  validateModelOptions,
  withWorkspaceModels,
} from "../../mcp/OrchestratorMcpService.ts";
import type { Caller } from "../../mcp/threadAccess.ts";

const optionAuthority = (
  caller: Caller,
  provider: ServerProvider | undefined,
  selection: ModelSelection,
) => ({
  callerRuntimeMode: caller.limits.runtimeMode,
  picked: selection.options,
  descriptors: providerOptionDescriptors(provider),
  held:
    caller.caller?.modelSelection.instanceId === selection.instanceId
      ? caller.caller.modelSelection.options
      : undefined,
});

const validateProviderSelection = Effect.fn("mcp.validateProviderSelection")(function* (
  caller: Caller,
  provider: ServerProvider | undefined,
  selection: ModelSelection,
  savedOptionsSettings?: Parameters<typeof savedModelOptions>[0],
) {
  yield* refuseAgentModePick(optionAuthority(caller, provider, selection));
  if (provider === undefined) return selection;
  // On the generic ACP driver an unlisted model can belong to the catalog another option picks.
  const optionCatalogModel = modelCatalogSwitchedByOptions(
    provider,
    selection.model,
    selection.options,
  );
  if (optionCatalogModel === undefined) {
    yield* requireAdvertisedModel(provider, selection.model);
  }
  // A task delegated over a link takes this environment's saved options, as a local one does.
  const savedOptions =
    selection.options === undefined && savedOptionsSettings !== undefined
      ? savedModelOptions(savedOptionsSettings, provider, selection.model)
      : undefined;
  if (savedOptions !== undefined) return { ...selection, options: savedOptions };
  const options = yield* validateModelOptions(
    provider,
    selection.model,
    selection.options,
    optionCatalogModel,
  );
  return options === undefined || options === selection.options
    ? selection
    : { ...selection, options };
});

export const validateLaunchModel = Effect.fn("mcp.validateLaunchModel")(function* (
  caller: Caller,
  requestedSelection: ModelSelection,
  cwd: string | undefined,
  savedOptionsSettings?: Parameters<typeof savedModelOptions>[0],
) {
  const { instanceId } = requestedSelection;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const validateSelection = (providers: ReadonlyArray<ServerProvider>) =>
    validateProviderSelection(
      caller,
      withWorkspaceModels(providers, cwd).find((candidate) => candidate.instanceId === instanceId),
      requestedSelection,
      savedOptionsSettings,
    );
  const checked = validateSelection(yield* registry.getProviders);
  return yield* cwd === undefined
    ? checked
    : checked.pipe(
        Effect.catchIf(
          (error) => error.code === "model_unavailable" || error.code === "invalid_request",
          () =>
            Project.ProjectService.pipe(
              Effect.flatMap((projects) => projects.workspaceScanDirectory(cwd)),
              Effect.flatMap((scanCwd) =>
                registry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd }),
              ),
              Effect.flatMap(validateSelection),
            ),
        ),
      );
});

export const resolveAutoLaunchModel = Effect.fn("mcp.resolveAutoLaunchModel")(function* (input: {
  readonly caller: Caller;
  readonly projectId: ProjectId;
  readonly modelSelection: RoutingLaunchSelection;
  readonly agentPinHint?: ModelSelection["instanceId"];
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly cwd: string;
  readonly expectedWorkspace?: AutoLaunchWorkspace;
}) {
  yield* checkAutoAccountRuntimeCeiling(input.runtimeMode, input.caller.scope.runtimeModeCeiling);
  const router = yield* makeMcpAutoAccountSelector;
  const { modelSelection, provider, binding, workspace } = yield* router.select({
    projectId: input.projectId,
    modelSelection: input.modelSelection,
    ...(input.agentPinHint === undefined ? {} : { agentPinHint: input.agentPinHint }),
    runtimeMode: input.runtimeMode,
    interactionMode: input.interactionMode,
    cwd: input.cwd,
    ...(input.expectedWorkspace === undefined
      ? {}
      : { expectedWorkspace: input.expectedWorkspace }),
    candidateAllowed: (candidate, selection) =>
      agentModePickProblem(optionAuthority(input.caller, candidate, selection)) === undefined,
  });
  yield* resolveRuntimeMode(input.runtimeMode, input.runtimeMode, {
    modelSelection,
    supportedRuntimeModes: provider.supportedRuntimeModes,
  });
  const selection = yield* validateProviderSelection(input.caller, provider, modelSelection);
  const launchBinding: AccountBinding = binding;
  return { modelSelection: selection, binding: launchBinding, workspace };
});
