import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { selectAutoAccount } from "../accountRouting/selectAutoAccount.ts";
import { chooseDispatcherModel, providerReady } from "./dispatcherModel.ts";

const ACCOUNT_FAILURE_CODES = new Set(["unauthorized", "authentication_failed"]);
// Providers report some sign-in failures only in their own words.
const SIGN_IN_FAILURE =
  /\b(?:access|refresh) token\b|\b(?:log|sign)(?:ged|ed)?[ -]?(?:in|out)\b|\bnot authenticated\b|\bunauthori[sz]ed\b|\b401\b/iu;

/** The provider refused the account itself, so another run on it would probably fail the same way. */
export const isAccountFailure = (failure: OrchestrationV2ProviderFailure | null): boolean =>
  failure !== null &&
  (failure.class === "usage_limit" ||
    failure.class === "permission_error" ||
    (failure.code !== null && ACCOUNT_FAILURE_CODES.has(failure.code)) ||
    (failure.class !== "validation_error" && SIGN_IN_FAILURE.test(failure.message)));

export interface RecoveryAccountInput {
  readonly projectId: ProjectId;
  readonly runtimeMode: RuntimeMode;
  /** The failed Dispatcher's own selection, used when no Dispatcher default is set. */
  readonly previous: ModelSelection;
  /** Accounts that refused this chain of runs. A catalog that calls them ready is not believed. */
  readonly refused: ReadonlyArray<ProviderInstanceId>;
}

/** Picks an account for a replacement Dispatcher. The model and its options never change. */
export class RecoveryAccounts extends Context.Service<
  RecoveryAccounts,
  {
    /** The selection to use, or null while no enabled account can run it. */
    readonly select: (input: RecoveryAccountInput) => Effect.Effect<ModelSelection | null>;
  }
>()("t3/jones/dispatcher/RecoveryAccounts") {}

const make = Effect.gen(function* () {
  const providers = yield* ProviderRegistry;
  const settings = yield* ServerSettingsService;
  const context = yield* Effect.context<
    | ServerSettingsService
    | ProjectStoreV2
    | ManagedProjectFolders
    | FileSystem.FileSystem
    | Path.Path
  >();
  const registry = yield* Effect.serviceOption(ProviderInstanceRegistry);

  /** Account routing's own fresh check. It covers registered projects and families it can probe. */
  const route = Effect.fn("RecoveryAccounts.route")(function* (
    input: RecoveryAccountInput,
    modelSelection: ModelSelection,
    allowed: (instanceId: ProviderInstanceId) => boolean,
  ) {
    if (Option.isNone(registry)) return { kind: "unsupported" } as const;
    return yield* selectAutoAccount({
      projectId: input.projectId,
      modelSelection,
      runtimeMode: input.runtimeMode,
      candidateAllowed: ({ instanceId }) => allowed(instanceId),
    }).pipe(
      Effect.provideService(ProviderInstanceRegistry, registry.value),
      Effect.map(({ modelSelection: selection }) => ({ kind: "selected", selection }) as const),
      Effect.catchTags({
        AccountAutoRoutingError: ({ code }) =>
          Effect.succeed({
            kind:
              code === "unsupported_workspace" ||
              code === "unsupported_provider" ||
              code === "fast_mode_disallowed"
                ? "unsupported"
                : "none",
          } as const),
      }),
    );
  }, Effect.provideContext(context));

  /** For a Dispatcher account routing cannot check: refresh this one provider and read its state. */
  const refreshed = Effect.fn("RecoveryAccounts.refreshed")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const catalog = yield* providers.refreshInstance(instanceId);
    const now = yield* Clock.currentTimeMillis;
    return (
      providerReady(catalog, instanceId) &&
      !catalog
        .find((provider) => provider.instanceId === instanceId)
        ?.usageLimits?.windows.some(
          ({ usedPercent, resetsAt }) =>
            usedPercent >= 100 && resetsAt !== undefined && Date.parse(resetsAt) > now,
        )
    );
  });

  const select = Effect.fn("RecoveryAccounts.select")(
    function* (input: RecoveryAccountInput) {
      const serverSettings = yield* settings.getSettings;
      const catalog = yield* providers.getProviders;
      const { selection } = chooseDispatcherModel({
        settings: serverSettings,
        projectId: input.projectId,
        catalog,
        fallbacks: [input.previous],
      });
      if (!selection) return null;
      const { instanceId } = selection;
      const refused = new Set(input.refused);
      const enabled =
        resolveProjectProviderInstanceEnabled(serverSettings, input.projectId, instanceId) &&
        catalog.some((provider) => provider.instanceId === instanceId && provider.enabled);
      if (!refused.has(instanceId))
        return enabled && providerReady(catalog, instanceId) ? selection : null;

      const other = yield* route(input, selection, (candidate) => !refused.has(candidate));
      if (other.kind === "selected") return other.selection;
      if (!enabled) return null;
      const same = yield* route(input, selection, (candidate) => candidate === instanceId);
      if (same.kind === "selected") return same.selection;
      return same.kind === "unsupported" && (yield* refreshed(instanceId)) ? selection : null;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not check accounts for a failed Dispatcher", { cause }).pipe(
        Effect.as(null),
      ),
    ),
  );

  return RecoveryAccounts.of({ select });
});

export const layer = Layer.effect(RecoveryAccounts, make);
