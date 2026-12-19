import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ManagedFolders from "../../project/ManagedProjectFolders.ts";
import * as Instances from "../../provider/ProviderInstanceRegistry.ts";
import { registerFamilyAdapter } from "./accountObservation.ts";
import { accountIdentityDigest } from "./accountBinding.ts";
import { layer as policyLayer, RoutingPolicyStore } from "./routingPolicyStore.ts";
import type { AccountAllowance } from "./policy.ts";

export const claudeLaunchFixture = (
  workspaceRoot: string,
  model: string,
  allowance: () => AccountAllowance = () => ({ status: "eligible", weekly: [] }),
  identities: readonly string[] = ["fixture"],
) => {
  const instanceId = ProviderInstanceId.make("claudeAgent");
  const driver = ProviderDriverKind.make("claudeAgent");
  const provider: ServerProvider = {
    instanceId,
    driver,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-20T14:50:00Z",
    version: "test",
    slashCommands: [],
    skills: [],
    models: [
      {
        slug: model,
        name: model,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              options: [{ id: "xhigh", label: "Extra high" }],
            },
            { id: "ultracode", label: "Ultracode", type: "boolean" },
            { id: "fastMode", label: "Fast", type: "boolean" },
          ],
        },
      },
    ],
  };
  const instances = identities.map((accountIdentity, index) => {
    const id = index === 0 ? instanceId : ProviderInstanceId.make(`claudeAgent_${index}`);
    const snapshot = Effect.succeed({ ...provider, instanceId: id });
    const instance: ProviderInstance = {
      instanceId: id,
      driverKind: driver,
      enabled: true,
      displayName: undefined,
      continuationIdentity: { driverKind: driver, continuationKey: "test" },
      snapshot: {
        getSnapshot: snapshot,
        refresh: snapshot,
        streamChanges: Stream.empty,
        applyUsageLimits: () => Effect.void,
      } as unknown as ProviderInstance["snapshot"],
      orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
      textGeneration: {} as ProviderInstance["textGeneration"],
    };
    registerFamilyAdapter(instance.orchestrationAdapter, {
      driverKind: driver,
      requiresPaidSafety: true,
      observe: () =>
        Effect.succeed({
          accountIdentity,
          models: provider.models,
          allowance,
          billingSafety: () => ({ status: "verified_off" as const }),
        }),
    });
    return instance;
  });
  const find = (id: ProviderInstanceId) => instances.find((instance) => instance.instanceId === id);
  const layer = Layer.mergeAll(
    Layer.succeed(Instances.ProviderInstanceRegistry, {
      getInstance: (id) => Effect.succeed(find(id)),
      getCatalogSource: find,
      listInstances: Effect.succeed(instances),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      get: () => Effect.succeedSome({ workspaceRoot } as ProjectStore.ProjectRow),
    }),
    Layer.mock(ManagedFolders.ManagedProjectFolders)({
      namedProjectsRoot: workspaceRoot,
      isScratchProject: () => Effect.succeed(false),
    }),
  );
  const providerInstances = Object.fromEntries(
    instances.map(({ instanceId, enabled }) => [instanceId, { driver, enabled }]),
  );
  return { provider, layer, instanceId, driver, providerInstances };
};

/** Exercise the production decision and error mapping with a single blocking phase. */
export const stalledClaudeRouting = (root: string, model: string, now: number) => {
  const { driver, layer } = claudeLaunchFixture(root, model, () => ({
    status: "blocked",
    resetsAt: now + 3_600_000,
  }));
  return Layer.merge(
    layer,
    Layer.effect(
      RoutingPolicyStore,
      Effect.gen(function* () {
        const store = yield* RoutingPolicyStore;
        yield* store.save(
          {
            family: driver,
            schemaVersion: 1,
            agentPins: "honor",
            exclude: [],
            rules: [
              {
                id: "hold",
                label: "Hold",
                enabled: true,
                onComplete: "hold",
                phases: [
                  {
                    id: "one",
                    strategy: "ordered",
                    drainTo: "normal",
                    until: "allHitWeeklyZero",
                    whenStalled: "wait",
                    accounts: [accountIdentityDigest(driver, "fixture")],
                  },
                ],
              },
            ],
          },
          0,
          now,
        );
        return store;
      }),
    ).pipe(Layer.provide(policyLayer)),
  );
};
