import { assert, describe, it } from "@effect/vitest";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import type { ServerProvider } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import routingMigration from "../persistence/Migrations/185_JonesAccountRoutingPolicies.ts";
import * as RoutingControl from "./AccountRoutingControlService.ts";
import clientLaunchMigration from "../persistence/Migrations/112_JonesClientLaunchRequests.ts";
import bindingMigration from "../persistence/Migrations/176_JonesAutoAccountBindings.ts";
import provenanceMigration from "../persistence/Migrations/186_JonesAccountRoutingProvenance.ts";
import { makeAccountBindingStore } from "./accountBindingStore.ts";
import { makeAccountRoutingRpcHandlers } from "./rpcHandlers.ts";
import { launchRoutingIntent } from "../mcp/accountRouting.ts";
import { accountIdentityDigest } from "./accountBinding.ts";
import { registerAccountObserver, type AccountObservation } from "./accountObservation.ts";
import { withRoutingEvidence, type AccountAllowance } from "./policy.ts";
import { RoutingPolicyStore, makeRoutingPolicyStore } from "./routingPolicyStore.ts";
import {
  AccountAutoRoutingError,
  selectAutoAccount,
  type SelectAutoAccountInput,
} from "./selectAutoAccount.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const projectId = ProjectId.make("auto-project");
const projectRoot = "/checkouts/root";
const model = "synthetic-model";
const driver = ProviderDriverKind.make("codex");

const eligible: AccountAllowance = {
  status: "eligible",
  weekly: [{ usedPercent: 10, resetsAt: 3 * DAY_MS, durationMs: 7 * DAY_MS }],
};

interface Candidate {
  readonly id: string;
  readonly observe: Effect.Effect<AccountObservation | undefined>;
}

const observation = (
  identity: string,
  allowance: AccountAllowance | undefined,
): AccountObservation => ({
  accountIdentity: identity,
  models: [
    {
      slug: model,
      name: "Synthetic",
      isCustom: false,
      capabilities: createModelCapabilities({ optionDescriptors: [] }),
    },
  ],
  allowance: () => allowance,
});

/** A candidate that answers at once. */
const fast = (id: string, allowance: AccountAllowance | undefined): Candidate => ({
  id,
  observe: Effect.succeed(observation(`${id}-identity`, allowance)),
});

/** A candidate whose native probe never answers within the test. */
const lagging = (id: string): Candidate => ({ id, observe: Effect.never });

const providerFor = (instanceId: ProviderInstanceId): ServerProvider => ({
  instanceId,
  driver,
  status: "ready",
  enabled: true,
  installed: true,
  auth: { status: "authenticated" },
  checkedAt: "2026-06-10T00:00:00.000Z",
  version: "1.0.0",
  models: [],
  slashCommands: [],
  skills: [],
});

const makeInstance = (candidate: Candidate): ProviderInstance => {
  const instanceId = ProviderInstanceId.make(candidate.id);
  const instance: ProviderInstance = {
    instanceId,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: `codex:${candidate.id}` },
    displayName: undefined,
    enabled: true,
    snapshot: {
      getSnapshot: Effect.succeed(providerFor(instanceId)),
      refresh: Effect.succeed(providerFor(instanceId)),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    } as unknown as ProviderInstance["snapshot"],
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: {} as ProviderInstance["textGeneration"],
  };
  registerAccountObserver(instance.orchestrationAdapter, () => candidate.observe);
  return instance;
};

const routingFixture = (candidates: ReadonlyArray<Candidate>) => {
  const instances = candidates.map(makeInstance);
  return Layer.mergeAll(
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (id) => Effect.succeed(instances.find((instance) => instance.instanceId === id)),
      getCatalogSource: (id) => instances.find((instance) => instance.instanceId === id),
      listInstances: Effect.succeed(instances),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
    }),
    ServerSettings.layerTest({
      providerInstances: Object.fromEntries(
        candidates.map(({ id }) => [id, { driver: "codex", enabled: true }]),
      ),
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      get: () => Effect.succeedSome({ workspaceRoot: projectRoot } as ProjectStore.ProjectRow),
    }),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/unused-named-projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    FileSystem.layerNoop({
      realPath: (path) => Effect.succeed(path),
      stat: () => Effect.succeed({ type: "Directory" } as FileSystem.File.Info),
    }),
    NodePath.layer,
  );
};

const run = (
  candidates: ReadonlyArray<Candidate>,
  options?: Pick<SelectAutoAccountInput, "routingPolicyStore" | "preferredInstanceId">,
) => {
  return selectAutoAccount({
    projectId,
    modelSelection: { instanceId: ProviderInstanceId.make(candidates[0]!.id), model },
    runtimeMode: "full-access",
    ...options,
  }).pipe(Effect.provide(routingFixture(candidates)));
};

it.effect("launches a deterministic representative of a single verified account", () =>
  Effect.gen(function* () {
    const alias = ProviderInstanceId.make("codex_malcolm_codex");
    const members = [alias, ProviderInstanceId.make("codex")].map((id) => ({
      id,
      observe: Effect.succeed(observation("synthetic-logical-account", eligible)),
    }));
    const standard = yield* run(members);
    assert.equal(standard.binding.instanceId, "codex");
    const preferred = yield* run(members, { preferredInstanceId: alias });
    assert.deepEqual(preferred.binding, { ...standard.binding, instanceId: alias });
  }),
);

it.effect("reads the policy clock after an in-flight probe crosses expiry", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* routingMigration;
    const store = makeRoutingPolicyStore(sql, makeJonesTablePresence(sql));
    const ruleAccount = accountIdentityDigest("codex", "codex_z-identity");
    yield* store.save(
      {
        schemaVersion: 1,
        family: driver,
        agentPins: "honor",
        exclude: [],
        rules: [
          {
            id: "short-rule",
            label: "Synthetic short rule",
            enabled: true,
            expiresAt: DateTime.formatIso(DateTime.makeUnsafe(5_000)),
            phases: [
              {
                id: "prefer-z",
                accounts: [ruleAccount],
                strategy: "ordered",
                drainTo: "normal",
                until: "allHitWeeklyZero",
                whenStalled: "wait",
              },
            ],
            onComplete: "hold",
          },
        ],
      },
      0,
      0,
    );
    const a = fast("codex_a", eligible);
    const z = fast("codex_z", eligible);
    const active = yield* run([a, z], { routingPolicyStore: store });
    assert.equal(active.binding.instanceId, "codex_z");

    const pending = yield* Deferred.make<void>();
    const launch = yield* run(
      [a, { ...z, observe: Deferred.await(pending).pipe(Effect.andThen(z.observe)) }],
      { routingPolicyStore: store },
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("5 seconds");
    yield* Deferred.succeed(pending, undefined);
    assert.equal((yield* Fiber.join(launch)).binding.instanceId, "codex_a");
    assert.equal((yield* store.read(driver, 5_000))?.policy.epoch, 2);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

const isRoutingError = Schema.is(AccountAutoRoutingError);

/** The routing error an effect fails with; any other failure fails the test. */
const fail = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.flip(effect).pipe(
    Effect.map((error) =>
      isRoutingError(error)
        ? error
        : assert.fail(`expected an AccountAutoRoutingError, got ${String(error)}`),
    ),
  );

describe("selectAutoAccount deadline", () => {
  it.effect("selects a completed verified account without waiting when none lags", () =>
    Effect.gen(function* () {
      const selected = yield* run([fast("codex_a", eligible), fast("codex_b", undefined)]);
      assert.strictEqual(selected.binding.instanceId, "codex_a");
    }),
  );

  it.effect("still selects the verified eligible account when another lags past the deadline", () =>
    Effect.gen(function* () {
      // Four laggards fill every traversal slot and one more never starts.
      const selection = yield* run([
        fast("codex_a", eligible),
        lagging("codex_b"),
        lagging("codex_c"),
        lagging("codex_d"),
        lagging("codex_e"),
        lagging("codex_f"),
      ]).pipe(Effect.forkChild({ startImmediately: true }));

      yield* TestClock.adjust("44 seconds");
      assert.isUndefined(selection.pollUnsafe(), "must wait for laggards until the deadline");
      yield* TestClock.adjust("1 second");

      const selected = yield* Fiber.join(selection);
      assert.strictEqual(selected.binding.instanceId, "codex_a");
      assert.strictEqual(selected.modelSelection.instanceId, "codex_a");
      assert.strictEqual(
        selected.binding.digest,
        accountIdentityDigest("codex", "codex_a-identity"),
      );
    }),
  );

  it.effect("evaluates completed observations in candidate order whatever order they finish", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const slowButDone: Candidate = {
        id: "codex_a",
        observe: Deferred.await(release).pipe(Effect.as(observation("codex_a-identity", eligible))),
      };
      const selection = yield* run([
        slowButDone,
        fast("codex_b", eligible),
        lagging("codex_c"),
      ]).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      yield* TestClock.adjust("45 seconds");
      // Equal scores tie-break on instance id, independent of completion order.
      assert.strictEqual((yield* Fiber.join(selection)).binding.instanceId, "codex_a");
    }),
  );

  it.effect.each([
    {
      name: "every candidate lags",
      candidates: [lagging("codex_a"), lagging("codex_b")],
    },
    {
      name: "the completed account's allowance is only unknown",
      candidates: [fast("codex_a", { status: "unknown" }), lagging("codex_b")],
    },
    {
      name: "the completed account is blocked",
      candidates: [
        fast("codex_a", { status: "blocked", resetsAt: 2 * DAY_MS }),
        lagging("codex_b"),
      ],
    },
    {
      name: "the completed account's evidence is stale or unreadable",
      candidates: [fast("codex_a", undefined), lagging("codex_b")],
    },
  ])("fails closed at the deadline when $name", ({ candidates }) =>
    Effect.gen(function* () {
      const selection = yield* run(candidates).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("45 seconds");
      const error = yield* fail(Fiber.join(selection));
      assert.strictEqual(error.code, "verification_unavailable");
    }),
  );

  it.effect("keeps reporting an exhausted pool when every account answered", () =>
    Effect.gen(function* () {
      const error = yield* fail(
        run([
          fast("codex_a", { status: "blocked", resetsAt: 2 * DAY_MS }),
          fast("codex_b", { status: "blocked", resetsAt: 3 * DAY_MS }),
        ]),
      );
      assert.strictEqual(error.code, "no_available_allowance");
    }),
  );
});

it.effect(
  "previews without writing latches, records policy provenance and reports binding staleness",
  () => {
    const exhausted = withRoutingEvidence(
      { status: "blocked", resetsAt: 3 * DAY_MS },
      {
        observedAt: 0,
        windows: [
          { scope: "weekly", usedPercent: 100, resetsAt: 3 * DAY_MS, durationMs: 7 * DAY_MS },
        ],
      },
    );
    const candidates = [fast("codex_burn", exhausted), fast("codex_next", eligible)];
    const layer = RoutingControl.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          routingFixture(candidates),
          Layer.effect(
            RoutingPolicyStore,
            Effect.gen(function* () {
              yield* routingMigration;
              yield* clientLaunchMigration;
              yield* bindingMigration;
              yield* provenanceMigration;
              const sql = yield* SqlClient.SqlClient;
              return makeRoutingPolicyStore(sql, makeJonesTablePresence(sql));
            }),
          ),
        ),
      ),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );
    return Effect.gen(function* () {
      const control = yield* RoutingControl.AccountRoutingControlService;
      const rpc = yield* makeAccountRoutingRpcHandlers;
      const context = { projectId, model };
      const account = accountIdentityDigest("codex", "codex_burn-identity");
      const nextAccount = accountIdentityDigest("codex", "codex_next-identity");
      const status = yield* rpc[WS_METHODS.serverUpdateAccountRoutingPolicy]({
        family: "codex",
        expectedRevision: 0,
        context,
        action: {
          type: "phases",
          label: "Two phases",
          phases: candidates.map(({ id }, index) => ({
            id: `phase-${index}`,
            accounts: [id],
            strategy: "ordered",
            drainTo: "zero",
            until: "allHitWeeklyZero",
            whenStalled: "wait",
          })),
        },
      });
      assert.equal(status.revision, 1);
      assert.equal(status.epoch, 1);
      assert.equal(status.policy?.rules[0]?.phases[0]?.accounts[0], account);
      const preview = yield* rpc[WS_METHODS.serverPreviewAccountRouting]({
        family: "codex",
        ...context,
      });
      assert.equal(preview.phaseIndex, 1);
      assert.equal(preview.selectedInstanceId, "codex_next");
      assert.deepEqual(preview.preferredAccounts, [nextAccount]);
      assert.deepEqual(preview.candidates, [
        { instanceId: "codex_burn", accountKey: account, reason: "outsidePhase" },
        { instanceId: "codex_next", accountKey: nextAccount, reason: "selected" },
      ]);
      const unchanged = yield* rpc[WS_METHODS.serverGetAccountRoutingPolicy]({ family: "codex" });
      assert.equal(unchanged.epoch, 1);
      assert.isEmpty(unchanged.latches);

      // The production selector reads its provided store and records the committed epoch.
      const winner = yield* selectAutoAccount({
        projectId,
        modelSelection: { family: "codex", model },
        runtimeMode: "full-access",
      });
      assert.equal(winner.modelSelection.instanceId, "codex_next");
      assert.deepEqual(winner.binding.provenance, {
        policyRevision: 1,
        familyEpoch: 2,
        ruleId: status.activeRule?.id ?? null,
        phaseIndex: 1,
      });
      assert.lengthOf((yield* control.status("codex")).latches, 1);

      const sql = yield* SqlClient.SqlClient;
      const bindings = makeAccountBindingStore(sql, makeJonesTablePresence(sql));
      const thread = {
        id: ThreadId.make("synthetic-auto"),
        projectId,
        modelSelection: winner.modelSelection,
        runtimeMode: "full-access" as const,
        worktreePath: null,
      };
      yield* bindings.commit(winner.binding, [{ threadId: thread.id, payload: thread }]);
      assert.deepEqual(yield* control.advisory(thread), {
        routingStale: false,
        accountRoutingProvenance: winner.binding.provenance,
      });
      const rejected = yield* control
        .update({
          family: "codex",
          expectedRevision: 0,
          action: { type: "off" },
        })
        .pipe(Effect.flip);
      assert.equal(rejected.actualRevision, 1);
      const pinned = yield* control.update({
        family: "codex",
        expectedRevision: 1,
        action: {
          type: "replace",
          rules: [],
          exclude: ["codex_next"],
          agentPins: "always_reroute",
        },
      });
      assert.equal(pinned.epoch, 3);
      assert.deepEqual(yield* launchRoutingIntent(thread.modelSelection, false, true), {
        modelSelection: thread.modelSelection,
        agentPinHint: thread.modelSelection.instanceId,
      });
      assert.isUndefined(yield* launchRoutingIntent(thread.modelSelection, false, false));
      assert.equal((yield* control.advisory(thread)).routingStale, true);

      const burned = yield* control.update({
        family: "codex",
        expectedRevision: 2,
        context,
        action: { type: "burn", label: "Drain", account: "codex_burn" },
      });
      assert.equal(burned.activeRule?.label, "Drain");
      const rearmed = yield* rpc[WS_METHODS.serverRearmAccountRouting]({
        family: "codex",
        expectedRevision: 3,
        ruleId: burned.activeRule!.id,
      });
      assert.equal(rearmed.revision, 4);
      const off = yield* control.update({
        family: "codex",
        expectedRevision: 4,
        action: { type: "off" },
      });
      assert.isNull(off.activeRule);
      const excluded = yield* control.update({
        family: "codex",
        expectedRevision: off.revision,
        context,
        action: { type: "exclude", accounts: [account, nextAccount] },
      });
      assert.deepEqual(excluded.policy?.exclude, [account, nextAccount]);
      const excludedPreview = yield* control.preview({ family: "codex", ...context });
      assert.equal(excludedPreview.reason, "noAllowance");
      assert.deepEqual(
        excludedPreview.candidates?.map(({ reason }) => reason),
        ["excluded", "excluded"],
      );
    }).pipe(Effect.provide(layer));
  },
);
