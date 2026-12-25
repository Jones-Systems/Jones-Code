/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones fixture from main #1859, written with service mocks before this rule reached main */
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ManagedFolders from "../../project/ManagedProjectFolders.ts";
import * as Instances from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import clientLaunchMigration from "../persistence/Migrations/112_JonesClientLaunchRequests.ts";
import bindingMigration from "../persistence/Migrations/176_JonesAutoAccountBindings.ts";
import * as RoutingControl from "./AccountRoutingControlService.ts";
import { accountIdentityDigest } from "./accountBinding.ts";
import { makeAccountBindingStore } from "./accountBindingStore.ts";
import { registerFamilyAdapter } from "./accountObservation.ts";
import type { AccountAllowance, ObservedPaidSafety } from "./policy.ts";
import { layer as policyLayer, RoutingPolicyStore } from "./routingPolicyStore.ts";
import { selectAutoAccount } from "./selectAutoAccount.ts";

export const claudeLaunchFixture = (
  workspaceRoot: string,
  model: string,
  allowance: () => AccountAllowance = () => ({ status: "eligible", weekly: [] }),
  identities: readonly string[] = ["fixture"],
  billingSafety: (index: number) => ObservedPaidSafety | "probeError" = () => ({
    status: "verified_off",
  }),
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
        Effect.sync(() => {
          const safety = billingSafety(index);
          if (safety === "probeError") return safety;
          return {
            accountIdentity,
            models: provider.models,
            allowance,
            billingSafety: () => safety,
          };
        }),
    });
    return instance;
  });
  const layer = claudeRegistry(workspaceRoot, instances);
  const providerInstances = Object.fromEntries(
    instances.map(({ instanceId, enabled }) => [instanceId, { driver, enabled }]),
  );
  return { provider, layer, instanceId, driver, providerInstances };
};

function claudeRegistry(workspaceRoot: string, instances: readonly ProviderInstance[]) {
  const find = (id: ProviderInstanceId) => instances.find((instance) => instance.instanceId === id);
  return Layer.mergeAll(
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
}

/** Run the driver's registered observer through all three Auto lookup paths. */
export const probeClaudeDriverRouting = (
  home: string,
  instance: ProviderInstance,
  model: string,
) => {
  const { instanceId, driverKind } = instance;
  const projectId = ProjectId.make("synthetic");
  const modelSelection = { instanceId, model };
  const thread = {
    id: ThreadId.make("bound"),
    projectId,
    modelSelection,
    runtimeMode: "approval-required" as const,
    worktreePath: null,
  };
  const layer = RoutingControl.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        claudeRegistry(home, [instance]),
        ServerSettings.layerTest({
          providerInstances: { [instanceId]: { driver: driverKind, enabled: true } },
        }),
        policyLayer,
      ),
    ),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );
  return Effect.gen(function* () {
    yield* clientLaunchMigration;
    yield* bindingMigration;
    const sql = yield* SqlClient.SqlClient;
    const digest = accountIdentityDigest(driverKind, "synthetic");
    yield* makeAccountBindingStore(sql, makeJonesTablePresence(sql)).commit(
      { instanceId, digest },
      [{ threadId: thread.id, payload: thread }],
    );
    const control = yield* RoutingControl.AccountRoutingControlService;
    const selection = yield* selectAutoAccount({
      projectId,
      modelSelection,
      runtimeMode: thread.runtimeMode,
    }).pipe(Effect.result);
    const preview = yield* control.preview({ projectId, family: "claudeAgent", model });
    const advisory = yield* control.advisory(thread);
    return { selection, preview, advisory, digest };
  }).pipe(Effect.provide(layer));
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
