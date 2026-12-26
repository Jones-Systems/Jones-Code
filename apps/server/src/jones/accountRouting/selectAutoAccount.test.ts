/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { AccountRoutingDropReason } from "@t3tools/contracts/jones/accountRouting";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "../../provider/ClaudeModelCatalog.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { launchRoutingIntent } from "../mcp/accountRouting.ts";
import clientLaunchMigration from "../persistence/Migrations/112_JonesClientLaunchRequests.ts";
import bindingMigration from "../persistence/Migrations/176_JonesAutoAccountBindings.ts";
import reactiveMigration from "../persistence/Migrations/201_JonesReactiveAccountLimits.ts";
import routingMigration from "../persistence/Migrations/187_JonesAccountRoutingPolicies.ts";
import provenanceMigration from "../persistence/Migrations/188_JonesAccountRoutingProvenance.ts";
import * as RoutingControl from "./AccountRoutingControlService.ts";
import { accountIdentityDigest } from "./accountBinding.ts";
import { makeAccountBindingStore } from "./accountBindingStore.ts";
import {
  familyAdapterFor,
  registerFamilyAdapter,
  type AccountObservation,
  type FamilyAdapter,
  noAccountMessage,
  type AccountDropReason,
} from "./accountObservation.ts";
import { observeAntigravityAccount } from "./antigravityEvidence.ts";
import {
  withRoutingEvidence,
  type AccountAllowance,
  type FamilyRoutingTraits,
  type ObservedPaidSafety,
} from "./policy.ts";
import { recordCodexExhaustion } from "./codexEvidence.ts";
import {
  claudeAutoAccountIdentity,
  claudeObservedPaidSafety,
  claudeProbeAllowance,
  observeClaudeNativeAccount,
} from "./claudeEvidence.ts";
import { rejection } from "./reactiveAccountLimits.ts";
import { RoutingPolicyStore, makeRoutingPolicyStore } from "./routingPolicyStore.ts";
import { makeAccountRoutingRpcHandlers } from "./rpcHandlers.ts";
import {
  AccountAutoRoutingError,
  selectAutoAccount,
  type SelectAutoAccountInput,
} from "./selectAutoAccount.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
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
  readonly approvalOnly?: boolean;
  readonly id: string;
  readonly observe:
    | Effect.Effect<AccountObservation | AccountRoutingDropReason | undefined>
    | FamilyAdapter["observe"];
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
const fast = (id: string, allowance: AccountAllowance | undefined) => ({
  id,
  observe: Effect.succeed(observation(`${id}-identity`, allowance)),
});

/** A candidate whose native probe never answers within the test. */
const lagging = (id: string): Candidate => ({ id, observe: Effect.never });

const providerFor = (instanceId: ProviderInstanceId, family = driver): ServerProvider => ({
  instanceId,
  driver: family,
  status: "ready",
  enabled: true,
  installed: true,
  auth: {
    status: "authenticated",
    ...(family === "antigravity" ? { type: "oauth-personal" } : {}),
  },
  checkedAt: "2026-06-10T00:00:00.000Z",
  version: "1.0.0",
  models: observation("synthetic", eligible).models,
  slashCommands: [],
  skills: [],
});

const makeInstance = (
  candidate: Candidate,
  family: ProviderDriverKind,
  traits?: FamilyRoutingTraits,
): ProviderInstance => {
  const instanceId = ProviderInstanceId.make(candidate.id);
  const instance: ProviderInstance = {
    instanceId,
    driverKind: family,
    continuationIdentity: { driverKind: family, continuationKey: `${family}:${candidate.id}` },
    displayName: undefined,
    enabled: true,
    snapshot: {
      getSnapshot: Effect.succeed(providerFor(instanceId, family)),
      refresh: Effect.succeed(providerFor(instanceId, family)),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    } as unknown as ProviderInstance["snapshot"],
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: {} as ProviderInstance["textGeneration"],
  };
  registerFamilyAdapter(instance.orchestrationAdapter, {
    driverKind: family,
    ...traits,
    observe: (cwd, mode, snapshot, recordPaid) =>
      candidate.approvalOnly && mode !== "approval-required"
        ? Effect.succeed("modeUnsupported" as const)
        : typeof candidate.observe === "function"
          ? candidate.observe(cwd, mode, snapshot, recordPaid)
          : candidate.observe,
  });
  return instance;
};

const wrapInstance = (instance: ProviderInstance): ProviderInstance => ({
  ...instance,
  orchestrationAdapter: { ...instance.orchestrationAdapter, retired: Effect.never },
});

const routingFixture = (
  candidates: ReadonlyArray<Candidate>,
  family = driver,
  traits?: FamilyRoutingTraits,
) => {
  const instances = candidates.map((candidate) =>
    wrapInstance(makeInstance(candidate, family, traits)),
  );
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
        candidates.map(({ id }) => [id, { driver: family, enabled: true }]),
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

it("keeps the registered family adapter across registry wrapping and checks the driver", () => {
  const instance = makeInstance(fast("codex_wrapped", eligible), driver);
  const wrapped = wrapInstance(instance);
  const family = familyAdapterFor(instance);
  assert.isDefined(family);
  assert.notStrictEqual(wrapped.orchestrationAdapter, instance.orchestrationAdapter);
  assert.strictEqual(familyAdapterFor(wrapped), family);
  assert.isUndefined(
    familyAdapterFor({ ...wrapped, driverKind: ProviderDriverKind.make("claudeAgent") }),
  );
});

const run = (
  candidates: ReadonlyArray<Candidate>,
  options?: Pick<
    SelectAutoAccountInput,
    "routingPolicyStore" | "preferredInstanceId" | "excludedAccountDigest"
  >,
  family = driver,
  traits?: FamilyRoutingTraits,
) => {
  return selectAutoAccount({
    projectId,
    modelSelection: { instanceId: ProviderInstanceId.make(candidates[0]!.id), model },
    runtimeMode: "full-access",
    ...options,
  }).pipe(Effect.provide(routingFixture(candidates, family, traits)));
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

it.effect(
  "excludes failed Codex aliases for one selection and learns only verified limits until reset",
  () =>
    Effect.gen(function* () {
      const identity = "synthetic-codex-exhausted";
      const digest = accountIdentityDigest("codex", identity);
      const aliases = ["codex", "codex_malcolm_codex"].map((id) => ({
        id,
        observe: Effect.succeed(observation(identity, eligible)),
      }));
      const members = [
        ...aliases,
        fast("codex_other", {
          status: "eligible",
          weekly: [{ usedPercent: 84, resetsAt: 3 * DAY_MS, durationMs: 7 * DAY_MS }],
        }),
      ];
      assert.equal((yield* run(members)).binding.digest, digest);
      assert.equal(
        (yield* run(members, { excludedAccountDigest: digest })).binding.instanceId,
        "codex_other",
      );
      assert.equal((yield* run(members)).binding.digest, digest);
      yield* recordCodexExhaustion(digest, "1970-01-01T00:00:10.000Z", 0);
      assert.equal((yield* run(members)).binding.instanceId, "codex_other");
      yield* TestClock.adjust("10 seconds");
      assert.equal((yield* run(members)).binding.digest, digest);
      yield* recordCodexExhaustion(digest, undefined, 10_000);
      yield* TestClock.adjust("299 seconds");
      assert.equal((yield* run(members)).binding.instanceId, "codex_other");
      yield* TestClock.adjust("1 second");
      assert.equal((yield* run(members)).binding.digest, digest);
    }),
);

it.effect("admits a boolean option sent as text and routes it as a boolean", () =>
  Effect.gen(function* () {
    const candidate: Candidate = {
      id: "codex_fast",
      observe: Effect.succeed({
        ...observation("fast-identity", eligible),
        models: [
          {
            slug: model,
            name: "Synthetic",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean" }],
            }),
          },
        ],
      }),
    };
    const routed = yield* selectAutoAccount({
      projectId,
      modelSelection: {
        instanceId: ProviderInstanceId.make(candidate.id),
        model,
        options: [{ id: "fastMode", value: "true" }],
      },
      runtimeMode: "full-access",
    }).pipe(Effect.provide(routingFixture([candidate])));
    assert.deepEqual(routed.modelSelection.options, [{ id: "fastMode", value: true }]);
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

it.effect("checks Claude Fast Mode before probing and after combining inherited options", () =>
  Effect.gen(function* () {
    const family = ProviderDriverKind.make("claudeAgent");
    let probes = 0;
    const candidate: Candidate = {
      id: "claude",
      observe: Effect.sync(() => {
        probes++;
        return {
          ...observation("verified", eligible),
          billingSafety: () => ({ status: "verified_off" as const }),
          models: [
            {
              slug: model,
              name: model,
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  { id: "fastMode", label: "Fast", type: "boolean" as const },
                  { id: "ultracode", label: "Ultracode", type: "boolean" as const },
                  {
                    id: "effort",
                    label: "Effort",
                    type: "select" as const,
                    options: [{ id: "high", label: "High" }],
                  },
                ],
              },
            },
          ],
        };
      }),
    };
    type Options = NonNullable<SelectAutoAccountInput["modelSelection"]["options"]>;
    const select = (options: Options | undefined, inherited?: Options) =>
      selectAutoAccount({
        projectId,
        runtimeMode: "full-access",
        modelSelection: {
          family: "claudeAgent",
          model,
          ...(options === undefined ? {} : { options }),
        },
        inheritedOptionsForCandidate: () => inherited,
      }).pipe(Effect.provide(routingFixture([candidate], family, { requiresPaidSafety: true })));
    for (const value of [true, "true"]) {
      const before = probes;
      const fast = [{ id: "fastMode", value }];
      assert.equal((yield* fail(select(fast))).code, "fast_mode_disallowed");
      assert.equal(probes, before);
      assert.equal((yield* fail(select(undefined, fast))).code, "fast_mode_disallowed");
      assert.deepEqual((yield* select([], fast)).modelSelection.options, []);
      assert.deepEqual(
        (yield* select([{ id: "fastMode", value: "false" }], fast)).modelSelection.options,
        [{ id: "fastMode", value: false }],
      );
    }
    const legacy = [{ id: "effort", value: "ultracode" }];
    assert.equal((yield* fail(select(legacy))).code, "no_verified_account");
    assert.equal((yield* fail(select(undefined, legacy))).code, "no_verified_account");
    assert.equal(
      (yield* fail(
        select([
          { id: "effort", value: "high" },
          { id: "effort", value: "high" },
        ]),
      )).code,
      "no_verified_account",
    );
  }),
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

const routingControlFixture = (
  candidates: ReadonlyArray<Candidate>,
  family = driver,
  traits?: FamilyRoutingTraits,
) =>
  RoutingControl.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        routingFixture(candidates, family, traits),
        Layer.effect(
          RoutingPolicyStore,
          Effect.gen(function* () {
            yield* routingMigration;
            yield* reactiveMigration;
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

it.effect("reopens a file-backed rejection with no policy row or in-process fallback", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "routing-limit-" });
    const filename = directory + "/limits.sqlite";
    const family = ProviderDriverKind.make("claudeAgent");
    const accountKey = accountIdentityDigest(family, "reopen");
    const row = rejection(family, accountKey, DAY_MS, 0, "seven_day_sonnet")!;
    const open = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return makeRoutingPolicyStore(sql, makeJonesTablePresence(sql));
    });
    yield* Effect.gen(function* () {
      yield* reactiveMigration;
      yield* (yield* open).limits.record(row);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
    yield* Effect.gen(function* () {
      const store = yield* open;
      assert.deepEqual(yield* store.limits.read(family, 1), [row]);
      const candidate = {
        instanceId: ProviderInstanceId.make("another-alias"),
        accountIdentityDigest: accountKey,
        allowance: eligible,
      };
      const evaluate = (allowanceKey: string) =>
        store.evaluate({ family, candidates: [{ ...candidate, allowanceKey }] });
      assert.notProperty((yield* evaluate("claude-sonnet-4-6")).decision, "instanceId");
      assert.propertyVal(
        (yield* evaluate("claude-opus-4-6")).decision,
        "instanceId",
        candidate.instanceId,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
  }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
);

it.effect(
  "persists reactive limits without a policy and reconciles only fresher matching windows",
  () => {
    const family = ProviderDriverKind.make("claudeAgent");
    const digest = accountIdentityDigest(family, "same-login");
    const reset = DateTime.formatIso(DateTime.makeUnsafe(DAY_MS));
    const window = { utilization: 20, resets_at: reset };
    const probe = (requested: string, now: number) =>
      claudeProbeAllowance(
        {
          email: "test@example.invalid",
          organization: "Test",
          subscriptionType: "pro",
          tokenSource: "oauth",
          apiKeySource: "none",
          apiProvider: "firstParty",
          slashCommands: [],
          usageCheckedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
          usage: {
            rate_limits_available: true,
            rate_limits: {
              five_hour: window,
              seven_day: window,
              seven_day_opus: window,
              extra_usage: null,
            },
          },
        },
        requested,
        now,
        now,
      );
    const aliases = ["a", "b"].map((id) => ({
      id,
      observe: Effect.succeed({
        ...observation("same-login", eligible),
        models: ["claude-opus", "claude-sonnet"].map((slug) => ({
          ...observation("same-login", eligible).models[0]!,
          slug,
        })),
        allowance: probe,
        billingSafety: () => ({ status: "verified_off" as const }),
      }),
    }));
    return Effect.gen(function* () {
      const control = yield* RoutingControl.AccountRoutingControlService;
      const sql = yield* SqlClient.SqlClient;
      const store = yield* RoutingPolicyStore;
      const preview = (model: string) =>
        control.preview({ family: "claudeAgent", projectId, model });
      const launch = (model: string) =>
        selectAutoAccount({
          projectId,
          modelSelection: { family: "claudeAgent", model },
          runtimeMode: "approval-required",
        });
      const old = rejection(family, digest, DAY_MS, 0, "seven_day_opus")!;
      yield* store.limits.record(old);
      const reload = makeRoutingPolicyStore(sql, makeJonesTablePresence(sql));
      const rows = () => reload.limits.read(family, 0);
      assert.deepEqual(yield* rows(), [old]);
      assert.isFalse((yield* preview("claude-opus")).eligible);
      assert.equal((yield* Effect.flip(launch("claude-opus"))).code, "no_available_allowance");
      yield* TestClock.adjust("1 second");
      assert.equal((yield* launch("claude-sonnet")).binding.digest, digest);
      assert.deepEqual(yield* rows(), [old]);
      assert.isTrue((yield* preview("claude-opus")).eligible);
      assert.deepEqual(yield* rows(), [old]);
      const newer = { ...old, observedAt: 1000 };
      yield* store.limits.record({ ...newer, retryAt: 3000, resetsAt: 3000 });
      yield* reload.limits.clear(old);
      assert.deepEqual(yield* rows(), [newer]);
      assert.isFalse((yield* preview("claude-opus")).eligible);
      yield* TestClock.adjust("1 second");
      assert.equal((yield* launch("claude-opus")).binding.digest, digest);
      assert.deepEqual(yield* rows(), []);
      assert.equal((yield* control.status("claudeAgent")).revision, 0);
      assert.isUndefined(rejection(family, digest, 1999, 2000, "five_hour"));
      yield* recordCodexExhaustion(
        digest,
        DateTime.formatIso(DateTime.makeUnsafe(1999)),
        2000,
        store.limits,
      );
      assert.deepEqual(yield* store.limits.read(driver, 2000), []);
      yield* store.limits.record(rejection(family, digest, null, 2000, undefined, "claude-opus")!);
      assert.isFalse((yield* preview("claude-opus")).eligible);
      assert.isTrue((yield* preview("claude-sonnet")).eligible);
      yield* TestClock.adjust("5 minutes");
      assert.isTrue((yield* preview("claude-opus")).eligible);
    }).pipe(Effect.provide(routingControlFixture(aliases, family, { requiresPaidSafety: true })));
  },
);

it.effect("omits staleness only while the bound probe is incomplete, then recovers", () => {
  const healthy = observation("bound", eligible);
  let probe: Effect.Effect<AccountObservation | AccountRoutingDropReason> = Effect.succeed(healthy);
  const layer = routingControlFixture([
    { id: "codex_a", observe: Effect.suspend(() => probe) },
    fast("codex_b", eligible),
  ]);
  return Effect.gen(function* () {
    const control = yield* RoutingControl.AccountRoutingControlService;
    const sql = yield* SqlClient.SqlClient;
    const bindings = makeAccountBindingStore(sql, makeJonesTablePresence(sql));
    const winner = yield* selectAutoAccount({
      projectId,
      modelSelection: { family: "codex", model },
      runtimeMode: "full-access",
    });
    assert.equal(winner.binding.instanceId, "codex_a");
    const thread = {
      id: ThreadId.make("synthetic-bound-worker"),
      projectId,
      modelSelection: winner.modelSelection,
      runtimeMode: "full-access" as const,
      worktreePath: null,
    };
    yield* bindings.commit(winner.binding, [{ threadId: thread.id, payload: thread }]);
    const advisory = control.advisory(thread);
    const unknown = { accountRoutingProvenance: winner.binding.provenance };
    assert.deepEqual(yield* advisory, { ...unknown, routingStale: false });
    probe = Effect.succeed("probeError");
    assert.deepEqual(yield* advisory, unknown);
    probe = Effect.succeed(observation("bound", undefined));
    assert.deepEqual(yield* advisory, unknown);
    probe = Effect.succeed(observation("bound", { status: "unknown" }));
    assert.deepEqual(yield* advisory, unknown);
    probe = Effect.never;
    const pending = yield* advisory.pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("45 seconds");
    assert.deepEqual(yield* Fiber.join(pending), unknown);
    probe = Effect.succeed(healthy);
    assert.deepEqual(yield* advisory, { ...unknown, routingStale: false });
    probe = Effect.succeed(observation("bound", { status: "blocked", resetsAt: DAY_MS }));
    assert.deepEqual(yield* advisory, { ...unknown, routingStale: true });

    probe = Effect.succeed("probeError");
    const store = yield* RoutingPolicyStore;
    const limit = rejection(driver, winner.binding.digest, DAY_MS, 45_000)!;
    yield* store.limits.record(limit);
    assert.deepEqual(yield* advisory, { ...unknown, routingStale: true });
    yield* store.limits.clear(limit);
    assert.deepEqual(yield* advisory, unknown);
    yield* control.update({
      family: "codex",
      expectedRevision: 0,
      action: { type: "burn", label: "Prefer sibling", account: "codex_b" },
      context: { projectId, model },
    });
    assert.deepEqual(yield* advisory, { ...unknown, routingStale: true });
    probe = Effect.succeed(healthy);
    assert.deepEqual(yield* advisory, { ...unknown, routingStale: true });
  }).pipe(Effect.provide(layer));
});

it.effect.each(["weekly reset", "ordered policy"] as const)(
  "marks a healthy binding stale when a sibling wins by %s, but not for an equivalent alias",
  (scenario) => {
    let sibling: AccountAllowance = eligible;
    let bound: AccountAllowance = eligible;
    const layer = routingControlFixture(
      [
        { id: "codex_a", observe: Effect.succeed(observation("bound", eligible)) },
        { id: "codex_alias", observe: Effect.sync(() => observation("bound", bound)) },
        { id: "codex_b", observe: Effect.sync(() => observation("other", sibling)) },
      ],
      driver,
      { allowUnknownInRules: true },
    );
    return Effect.gen(function* () {
      const control = yield* RoutingControl.AccountRoutingControlService;
      const sql = yield* SqlClient.SqlClient;
      const order = (expectedRevision: number, accounts: string[]) =>
        control.update({
          family: "codex",
          expectedRevision,
          context: { projectId, model },
          action: {
            type: "phases",
            label: "Ordered",
            phases: [
              {
                id: "one",
                accounts,
                strategy: "ordered",
                drainTo: "normal",
                until: "allHitWeeklyZero",
                whenStalled: "wait",
              },
            ],
          },
        });
      if (scenario === "ordered policy") yield* order(0, ["codex_a", "codex_b"]);
      const winner = yield* selectAutoAccount({
        projectId,
        modelSelection: { family: "codex", model },
        runtimeMode: "full-access",
        preferredInstanceId: ProviderInstanceId.make("codex_alias"),
      });
      assert.equal(winner.binding.instanceId, "codex_alias");
      const thread = {
        id: ThreadId.make("bound-alias"),
        projectId,
        modelSelection: winner.modelSelection,
        runtimeMode: "full-access" as const,
        worktreePath: null,
      };
      yield* makeAccountBindingStore(sql, makeJonesTablePresence(sql)).commit(winner.binding, [
        { threadId: thread.id, payload: thread },
      ]);
      const preview = control.preview({ family: "codex", projectId, model });
      assert.equal((yield* preview).selectedInstanceId, "codex_a");
      assert.propertyVal(yield* control.advisory(thread), "routingStale", false);
      if (scenario === "ordered policy") {
        const updated = yield* order(1, ["codex_b", "codex_a"]);
        assert.equal(updated.revision, 2);
        assert.equal(updated.epoch, 2);
      } else {
        sibling = {
          status: "eligible",
          weekly: [{ usedPercent: 10, resetsAt: DAY_MS / 2, durationMs: 7 * DAY_MS }],
        };
      }
      const next = yield* preview;
      assert.include(next.preferredAccounts, winner.binding.digest);
      assert.equal(next.selectedInstanceId, "codex_b");
      assert.deepEqual(yield* control.advisory(thread), {
        accountRoutingProvenance: winner.binding.provenance,
        routingStale: true,
      });
      if (scenario === "ordered policy") {
        // An unverified pick cannot establish a new identity. The saved policy
        // has still changed, and the bound allowance is fully known.
        sibling = { status: "unknown" };
        assert.equal(
          (yield* preview).candidates.find((row) => row.instanceId === "codex_b")?.reason,
          "selectedUnverified",
        );
        assert.propertyVal(yield* control.advisory(thread), "routingStale", true);
      }
      bound = { status: "unknown" };
      assert.notProperty(yield* control.advisory(thread), "routingStale");
      if (scenario === "ordered policy") {
        bound = eligible;
        yield* order(2, ["codex_a", "codex_b"]);
        assert.equal((yield* preview).selectedInstanceId, "codex_a");
        assert.propertyVal(yield* control.advisory(thread), "routingStale", false);
      }
    }).pipe(Effect.provide(layer));
  },
);

it.effect("distinguishes missing Claude usage from confirmed exhaustion or a paid veto", () => {
  const family = ProviderDriverKind.make("claudeAgent");
  let paid = false;
  let exhausted = false;
  const reset = DateTime.formatIso(DateTime.makeUnsafe(DAY_MS));
  const layer = routingControlFixture(
    [
      {
        id: "bound",
        observe: Effect.sync(() => {
          const usage = exhausted
            ? ({
                rate_limits_available: true,
                rate_limits: {
                  five_hour: { utilization: 100, resets_at: reset },
                  seven_day: null,
                  seven_day_opus: null,
                  extra_usage: null,
                },
              } as const)
            : undefined;
          return {
            ...observation("same", { status: "unknown" }),
            allowance: (requested, now) =>
              claudeProbeAllowance(
                {
                  email: "synthetic@example.invalid",
                  organization: "Test",
                  subscriptionType: "pro",
                  tokenSource: "oauth",
                  apiKeySource: "none",
                  apiProvider: "firstParty",
                  slashCommands: [],
                  usageCheckedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
                  ...(usage === undefined ? {} : { usage }),
                },
                requested,
                now,
                now,
              ),
            billingSafety: () => claudeObservedPaidSafety(usage),
          };
        }),
      },
      {
        id: "alias",
        observe: Effect.sync(() =>
          paid
            ? {
                ...observation("same", eligible),
                billingSafety: () => ({ status: "on" as const }),
              }
            : ("probeError" as const),
        ),
      },
      {
        id: "sibling",
        observe: Effect.succeed({
          ...observation("different", eligible),
          billingSafety: () => ({ status: "verified_off" as const }),
        }),
      },
    ],
    family,
    { requiresPaidSafety: true },
  );
  return Effect.gen(function* () {
    const control = yield* RoutingControl.AccountRoutingControlService;
    const sql = yield* SqlClient.SqlClient;
    const instanceId = ProviderInstanceId.make("bound");
    const thread = {
      id: ThreadId.make("synthetic-claude-worker"),
      projectId,
      modelSelection: { instanceId, model },
      runtimeMode: "full-access" as const,
      worktreePath: null,
    };
    yield* makeAccountBindingStore(sql, makeJonesTablePresence(sql)).commit(
      { instanceId, digest: accountIdentityDigest(family, "same") },
      [{ threadId: thread.id, payload: thread }],
    );
    assert.notProperty(yield* control.advisory(thread), "routingStale");
    exhausted = true;
    assert.propertyVal(yield* control.advisory(thread), "routingStale", true);
    exhausted = false;
    paid = true;
    assert.propertyVal(yield* control.advisory(thread), "routingStale", true);
  }).pipe(Effect.provide(layer));
});

it.effect("previews and selects the earliest expiring account through wrapped adapters", () => {
  const expiring = (usedPercent: number, resetsAt: number): AccountAllowance => ({
    status: "eligible",
    weekly: [{ usedPercent, resetsAt, durationMs: 7 * DAY_MS }],
  });
  const layer = routingControlFixture([
    fast("codex_early", expiring(90, DAY_MS / 2)),
    fast("codex_late", expiring(16, DAY_MS)),
    fast("codex_normal", eligible),
  ]);
  return Effect.gen(function* () {
    const control = yield* RoutingControl.AccountRoutingControlService;
    const preview = yield* control.preview({ family: "codex", projectId, model });
    const winner = yield* selectAutoAccount({
      projectId,
      modelSelection: { family: "codex", model },
      runtimeMode: "full-access",
    });
    assert.equal(preview.selectedInstanceId, "codex_early");
    assert.equal(winner.modelSelection.instanceId, preview.selectedInstanceId);
    assert.equal(
      preview.candidates?.find(({ instanceId }) => instanceId === preview.selectedInstanceId)
        ?.reason,
      "selected",
    );
  }).pipe(Effect.provide(layer));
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
    const layer = routingControlFixture(candidates);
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

const orderedPhase = (accounts: ReadonlyArray<string>) =>
  ({
    id: "first",
    accounts,
    strategy: "ordered",
    drainTo: "zero",
    until: "allHitWeeklyZero",
    whenStalled: "wait",
  }) as const;
const orderedRule = (accounts: ReadonlyArray<string>) =>
  ({
    id: "ordered",
    label: "Synthetic ordered rule",
    enabled: true,
    phases: [orderedPhase(accounts)],
    onComplete: "hold",
  }) as const;

it.effect(
  "routes fleet Claude without an attestation, skips reactive blocks, and vetoes paid aliases",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* routingMigration;
      const store = makeRoutingPolicyStore(sql, makeJonesTablePresence(sql));
      const family = ProviderDriverKind.make("claudeAgent");
      const traits = { requiresPaidSafety: true, allowUnknownInRules: true };
      const fleetKey = accountIdentityDigest(family, "fleet-identity");
      const standardKey = accountIdentityDigest(family, "standard-identity");
      const attestation = {
        accountKey: fleetKey,
        paidSafety: "owner_attested_off",
        issuedAt: DateTime.formatIso(DateTime.makeUnsafe(0)),
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(12_000)),
      } as const;
      const policy = {
        schemaVersion: 1,
        family,
        agentPins: "honor",
        exclude: [],
        rules: [orderedRule([fleetKey, standardKey])],
        billingSafetyAttestations: [attestation],
      } as const;
      yield* store.save(policy, 0, 0);
      assert.deepEqual((yield* store.read(family, 0))?.policy.billingSafetyAttestations, [
        attestation,
      ]);
      const excessive = {
        ...policy,
        billingSafetyAttestations: [
          { ...attestation, expiresAt: DateTime.formatIso(DateTime.makeUnsafe(31 * DAY_MS)) },
        ],
      };
      assert.equal(
        (yield* store.save(excessive, 1, 0).pipe(Effect.flip))._tag,
        "InvalidRoutingPolicy",
      );

      const candidate = (
        id: string,
        identity: string,
        allowance: AccountAllowance,
        billingSafety: ObservedPaidSafety,
      ): Candidate => ({
        id,
        observe: Effect.succeed({
          ...observation(identity, allowance),
          billingSafety: () => billingSafety,
        }),
      });
      const standard = candidate("claude_standard", "standard-identity", eligible, {
        status: "verified_off",
      });
      const fleet = candidate(
        "claude_fleet",
        "fleet-identity",
        { status: "unknown" },
        {
          status: "unknown",
          attestationAllowed: true,
        },
      );
      const select = (candidates: ReadonlyArray<Candidate>) =>
        run(candidates, { routingPolicyStore: store }, family, traits);
      const paid = candidate("claude_paid", "paid", eligible, { status: "on" });
      const paidError = yield* fail(select([paid]));
      assert.include(paidError.message, "paid extra usage is enabled");
      assert.equal(paidError.reason, "paid_usage_enabled");
      assert.equal((yield* select([standard, fleet])).binding.instanceId, fleet.id);
      yield* store.limits.record(rejection(family, fleetKey, 5_000, 0, "five_hour")!);
      // A duplicate alias sees the same rejection and cannot win a zero-drain phase.
      assert.equal(
        (yield* select([standard, fleet, { ...fleet, id: "claude_alias" }])).binding.instanceId,
        standard.id,
      );
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* select([standard, fleet])).binding.instanceId, fleet.id);
      for (const unsafe of [
        candidate("claude_on", "fleet-identity", eligible, { status: "on" }),
        candidate("claude_unknown", "fleet-identity", eligible, {
          status: "unknown",
          attestationAllowed: false,
        }),
        { id: "claude_unverified", observe: Effect.undefined },
      ]) {
        const error = yield* fail(select([unsafe]));
        assert.equal(error.code, "no_verified_account");
      }
      const onAlias = candidate("claude_paid_alias", "fleet-identity", eligible, { status: "on" });
      assert.equal((yield* select([standard, fleet, onAlias])).binding.instanceId, standard.id);

      // The third provider needs no inventory entry outside its live registry configuration.
      const third = candidate("claude_third", "third-identity", eligible, {
        status: "verified_off",
      });
      yield* store.save(
        {
          ...policy,
          rules: [
            orderedRule([accountIdentityDigest(family, "third-identity"), fleetKey, standardKey]),
          ],
        },
        1,
        5_000,
      );
      assert.equal((yield* select([standard, fleet, third])).binding.instanceId, third.id);

      // The saved attestation expires. It never decided anything, so nothing changes.
      yield* TestClock.adjust("7 seconds");
      assert.equal((yield* select([fleet])).binding.instanceId, fleet.id);
      const unread = yield* fail(
        select([
          candidate("claude_failed", "fleet-identity", eligible, {
            status: "unknown",
            attestationAllowed: false,
          }),
        ]),
      );
      assert.equal(unread.reason, "billing_unverifiable");
      for (const { message } of [unread, paidError]) {
        assert.match(message, /select a specific Claude account/i);
        assert.notMatch(message, /attest|owner/i);
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "discovers Antigravity OAuth profiles, excludes and deduplicates them, and honors phase order",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* routingMigration;
      const store = makeRoutingPolicyStore(sql, makeJonesTablePresence(sql));
      const family = ProviderDriverKind.make("antigravity");
      const fixture = (
        id: string,
        physicalPath: string,
        auth?: ServerProvider["auth"],
      ): Candidate => ({
        id,
        observe: observeAntigravityAccount(`/profiles/${id}`, {
          ...providerFor(ProviderInstanceId.make(id), family),
          ...(auth === undefined ? {} : { auth }),
        }).pipe(
          Effect.provide(
            FileSystem.layerNoop({
              realPath: () => Effect.succeed(physicalPath),
              stat: () => Effect.succeed({ type: "Directory" } as FileSystem.File.Info),
            }),
          ),
        ),
      });
      const primary = fixture("antigravity_a", "/profiles/shared");
      const duplicate = fixture("antigravity_b", "/profiles/shared");
      const ordered = fixture("antigravity_z", "/profiles/ordered");
      const excluded = fixture("antigravity_excluded", "/profiles/excluded");
      const signedOut = fixture("antigravity_signed_out", "/profiles/signed-out", {
        status: "unauthenticated",
      });
      const apiKey = fixture("antigravity_api_key", "/profiles/api", {
        status: "authenticated",
        type: "gemini-api-key",
      });
      const sharedKey = accountIdentityDigest(family, "/profiles/shared");
      const orderedKey = accountIdentityDigest(family, "/profiles/ordered");
      const excludedKey = accountIdentityDigest(family, "/profiles/excluded");
      const edit = {
        schemaVersion: 1,
        family,
        agentPins: "honor",
        exclude: [excludedKey],
        rules: [orderedRule([orderedKey, sharedKey])],
      } as const;
      yield* store.save(edit, 0, 0);
      const select = (candidates: ReadonlyArray<Candidate>) =>
        run(candidates, { routingPolicyStore: store }, family, { allowUnknownInRules: true });
      assert.equal(
        (yield* select([primary, duplicate, ordered, excluded])).binding.instanceId,
        ordered.id,
      );
      assert.deepEqual((yield* select([duplicate, primary, excluded])).binding, {
        instanceId: ProviderInstanceId.make(primary.id),
        digest: sharedKey,
        provenance: { policyRevision: 1, familyEpoch: 1, ruleId: "ordered", phaseIndex: 0 },
      });
      const familyOnly = yield* selectAutoAccount({
        projectId,
        modelSelection: { family: "antigravity", model },
        runtimeMode: "full-access",
        routingPolicyStore: store,
      }).pipe(
        Effect.provide(
          routingFixture([primary, ordered], family, {
            allowUnknownInRules: true,
          }),
        ),
      );
      assert.equal(familyOnly.binding.instanceId, ordered.id);
      const unavailable = yield* fail(select([excluded, signedOut, apiKey]));
      assert.equal(unavailable.code, "no_verified_account");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "keeps a verified paid veto across preview, Auto and attestation when --version exits nonzero",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const binaryPath = path.join(root, "claude-synthetic");
      yield* fs.writeFileString(binaryPath, '#!/bin/sh\nprintf "%s" "$1" > version-arg\nexit 23\n');
      yield* fs.chmod(binaryPath, 0o700);
      const settings = yield* decodeClaudeSettings({ binaryPath, homePath: root });
      const account = {
        email: "paid@example.invalid",
        organization: "Synthetic",
        subscriptionType: "pro",
        tokenSource: "oauth",
        apiProvider: "firstParty",
      };
      const identity = claudeAutoAccountIdentity("shared", account.email, account.organization)!;
      yield* fs.writeFileString(
        path.join(root, ".claude.json"),
        JSON.stringify({
          oauthAccount: {
            organizationUuid: "shared",
            organizationName: account.organization,
            emailAddress: account.email,
          },
        }),
      );
      let paid = true;
      const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
        () =>
          ({
            initializationResult: async () => ({ account, commands: [], models: [] }),
            getSettings: async () => ({ effective: {}, sources: [] }),
            usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
              rate_limits_available: true,
              rate_limits: { extra_usage: { is_enabled: paid } },
            }),
          }) as unknown as ReturnType<typeof ClaudeSdk.query>,
      );
      const resolveSettings = vi.spyOn(ClaudeSdk, "resolveSettings").mockResolvedValue({
        effective: {},
        sources: [],
        provenance: {},
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          query.mockRestore();
          resolveSettings.mockRestore();
        }),
      );
      const family = ProviderDriverKind.make("claudeAgent");
      const traits = { requiresPaidSafety: true };
      let sibling: ObservedPaidSafety = { status: "verified_off" };
      const candidates: Candidate[] = [
        {
          id: "a",
          observe: (_cwd, _mode, _snapshot, recordPaid) =>
            observeClaudeNativeAccount({
              usageAccess: Effect.succeed(true),
              cwd: root,
              configDir: root,
              customHome: true,
              settings,
              environment: { HOME: root, PATH: "/usr/bin:/bin" },
              catalog: BUNDLED_CLAUDE_MODEL_CATALOG,
              recordPaid,
            }).pipe(Effect.provide(NodeServices.layer)),
        },
        {
          id: "b",
          observe: Effect.succeed({
            ...observation(identity, eligible),
            billingSafety: () => sibling,
          }),
        },
        {
          id: "c",
          observe: Effect.succeed({
            ...observation("distinct", eligible),
            billingSafety: () => ({ status: "verified_off" as const }),
          }),
        },
      ];
      yield* Effect.gen(function* () {
        const control = yield* RoutingControl.AccountRoutingControlService;
        const context = { projectId, model };
        const preview = yield* control.preview({ family: "claudeAgent", ...context });
        assert.equal(yield* fs.readFileString(path.join(root, "version-arg")), "--version");
        assert.includeDeepMembers(preview.candidateDrops ?? [], [
          { instanceId: ProviderInstanceId.make("a"), reason: "identityUnverified" },
          { instanceId: ProviderInstanceId.make("b"), reason: "paidUsageEnabled" },
        ]);
        assert.deepEqual(
          preview.billingSafety?.map((row) => [row.instanceId, row.status, row.paidOnVeto]),
          [
            ["a", "on", true],
            ["b", "verified_off", true],
            ["c", "verified_off", false],
          ],
        );
        assert.equal(preview.selectedInstanceId, "c");
        const launch = () =>
          run(candidates, { preferredInstanceId: ProviderInstanceId.make("b") }, family, traits);
        assert.equal((yield* launch()).binding.instanceId, "c");
        sibling = { status: "unknown", attestationAllowed: true };
        const request = {
          family: "claudeAgent",
          context,
          expectedRevision: 0,
          action: {
            type: "attest",
            accountKey: accountIdentityDigest(family, identity),
            expiresAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { days: 1 })),
          },
        } as const;
        assert.equal((yield* Effect.flip(control.update(request))).code, "invalid_request");
        paid = false;
        assert.equal((yield* control.update(request)).revision, 1);
        assert.equal((yield* launch()).binding.instanceId, "b");
      }).pipe(Effect.provide(routingControlFixture(candidates, family, traits)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["modeUnsupported", "modelUnsupported"] as const)(
  "vetoes a paid alias dropped for %s in preview, launch and issuance",
  (drop) => {
    const family = ProviderDriverKind.make("claudeAgent");
    const traits = { requiresPaidSafety: true };
    const candidates: Candidate[] = [
      {
        id: "safe",
        observe: Effect.succeed({
          ...observation("same", eligible),
          billingSafety: () => ({ status: "verified_off" as const }),
        }),
      },
      {
        id: "unknown",
        observe: Effect.succeed({
          ...observation("same", eligible),
          billingSafety: () => ({ status: "unknown" as const, attestationAllowed: true }),
        }),
      },
      {
        id: "paid",
        approvalOnly: drop === "modeUnsupported",
        observe: Effect.succeed({
          ...observation("same", eligible),
          ...(drop === "modelUnsupported" ? { models: [] } : {}),
          billingSafety: () => ({ status: "on" as const }),
        }),
      },
      {
        id: "other",
        observe: Effect.succeed({
          ...observation("other", eligible),
          billingSafety: () => ({ status: "verified_off" as const }),
        }),
      },
    ];
    const context = { projectId, model, runtimeMode: "auto" as const };
    return Effect.gen(function* () {
      const control = yield* RoutingControl.AccountRoutingControlService;
      const preview = yield* control.preview({ family: "claudeAgent", ...context });
      assert.equal(preview.selectedInstanceId, "other");
      assert.includeDeepMembers(preview.candidateDrops ?? [], [
        { instanceId: ProviderInstanceId.make("paid"), reason: drop },
      ]);
      const accountKey = accountIdentityDigest(family, "same");
      assert.deepEqual(
        preview.billingSafety?.map((row) => [row.instanceId, row.status, row.paidOnVeto]),
        [
          ["safe", "verified_off", true],
          ["unknown", "unknown", true],
          ["paid", "on", true],
          ["other", "verified_off", false],
        ],
      );
      assert.equal((yield* run(candidates, {}, family, traits)).binding.instanceId, "other");
      const denied = yield* control
        .update({
          family: "claudeAgent",
          context,
          expectedRevision: 0,
          action: {
            type: "attest",
            accountKey,
            expiresAt: DateTime.formatIso(DateTime.makeUnsafe(DAY_MS)),
          },
        })
        .pipe(Effect.flip);
      assert.equal(denied.code, "invalid_request");
    }).pipe(Effect.provide(routingControlFixture(candidates, family, traits)));
  },
);

it.effect(
  "diagnoses dropped Claude candidates and still accepts account-bound attestations",
  () => {
    const family = "claudeAgent";
    const candidate = (
      id: string,
      billing: ObservedPaidSafety,
      unsupported = false,
    ): Candidate => ({
      id,
      observe: Effect.succeed({
        ...observation(id, { status: "unknown" }),
        ...(unsupported ? { models: [] } : {}),
        billingSafety: () => billing,
      }),
    });
    const layer = routingControlFixture(
      [
        { id: "claude_missing", observe: Effect.succeed("identityMissing") },
        { id: "claude_settings", observe: Effect.succeed("settingsOverride") },
        { id: "claude_probe", observe: Effect.succeed("probeError") },
        candidate("claude_model", { status: "verified_off" }, true),
        candidate("claude_fleet", { status: "unknown", attestationAllowed: true }),
        candidate("claude_paid", { status: "on" }),
      ],
      ProviderDriverKind.make(family),
      { requiresPaidSafety: true },
    );
    return Effect.gen(function* () {
      const rpc = yield* makeAccountRoutingRpcHandlers;
      const preview = () =>
        rpc[WS_METHODS.serverPreviewAccountRouting]({ family, projectId, model });
      const update = rpc[WS_METHODS.serverUpdateAccountRoutingPolicy];
      const initial = yield* preview();
      assert.equal(initial.selectedInstanceId, "claude_fleet");
      // Older clients offer to attest any row that allows it, so no row does.
      assert.isFalse(initial.billingSafety?.some((row) => row.attestationAllowed));
      assert.sameDeepMembers(initial.candidateDrops ?? [], [
        { instanceId: ProviderInstanceId.make("claude_missing"), reason: "identityMissing" },
        { instanceId: ProviderInstanceId.make("claude_settings"), reason: "settingsOverride" },
        { instanceId: ProviderInstanceId.make("claude_probe"), reason: "probeError" },
        { instanceId: ProviderInstanceId.make("claude_model"), reason: "modelUnsupported" },
        { instanceId: ProviderInstanceId.make("claude_paid"), reason: "paidUsageEnabled" },
      ]);
      const accountKey = accountIdentityDigest(family, "claude_fleet");
      const change = {
        family,
        expectedRevision: 0,
        context: { projectId, model },
        action: {
          type: "attest",
          accountKey,
          expiresAt: DateTime.formatIso(DateTime.makeUnsafe(DAY_MS)),
        },
      } as const;
      for (const action of [
        { ...change.action, accountKey: accountIdentityDigest(family, "claude_paid") },
        { ...change.action, accountKey: "unverified" },
        { ...change.action, expiresAt: DateTime.formatIso(DateTime.makeUnsafe(31 * DAY_MS)) },
      ]) {
        assert.equal((yield* Effect.flip(update({ ...change, action }))).code, "invalid_request");
      }
      const saved = yield* update(change);
      assert.equal(saved.revision, 1);
      assert.deepEqual(saved.policy?.billingSafetyAttestations, [
        {
          accountKey,
          paidSafety: "owner_attested_off",
          issuedAt: DateTime.formatIso(DateTime.makeUnsafe(0)),
          expiresAt: change.action.expiresAt,
        },
      ]);
      assert.equal((yield* preview()).selectedInstanceId, "claude_fleet");
      assert.equal((yield* Effect.flip(update(change))).code, "revision_conflict");
      const revoked = yield* update({
        family,
        expectedRevision: 1,
        action: { type: "revokeAttestation", accountKey },
      });
      assert.deepEqual(revoked.policy?.billingSafetyAttestations, []);
      assert.equal((yield* preview()).selectedInstanceId, "claude_fleet");
    }).pipe(Effect.provide(layer));
  },
);

it("says why each account was dropped and what to try before anyone signs in", () => {
  const drop = (id: string, reason: AccountDropReason) => ({
    instanceId: ProviderInstanceId.make(id),
    reason,
  });
  const intro = "Auto account routing could not use any account for this model and launch mode.";
  assert.equal(
    noAccountMessage([
      drop("claude_a", "probeError"),
      drop("claude_b", "modelUnsupported"),
      drop("claude_c", "identityMissing"),
    ]),
    `${intro} claude_a: its provider did not answer the check; claude_b: it cannot run this model with these options; claude_c: no saved sign-in was found. Retry the launch, or choose a model and options an account supports, or select a specific account. Sign in only if that also fails.`,
  );
  assert.equal(
    noAccountMessage([drop("claude_a", "usageAccessOff")]),
    `${intro} claude_a: Usage access is off. Select a specific account. Auto needs Usage access, which the owner turns on in Settings → Providers.`,
  );
  assert.equal(
    noAccountMessage([]),
    `${intro} No enabled account remains after project settings and exclusions. Select a specific account.`,
  );
});

it.effect("reports a timed-out candidate without previewing an unverified launch", () =>
  Effect.gen(function* () {
    const control = yield* RoutingControl.AccountRoutingControlService;
    const checking = yield* control
      .preview({ family: "codex", projectId, model })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("45 seconds");
    const preview = yield* Fiber.join(checking);
    assert.isFalse(preview.eligible);
    assert.deepEqual(preview.candidateDrops, [
      { instanceId: ProviderInstanceId.make("codex_late"), reason: "probeTimeout" },
    ]);
  }).pipe(
    Effect.provide(
      routingControlFixture([
        fast("codex_unverified", { status: "unknown" }),
        lagging("codex_late"),
      ]),
    ),
  ),
);
