import { assert, describe, it } from "@effect/vitest";
import * as NodePath from "@effect/platform-node/NodePath";
import { ProjectId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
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
import { accountIdentityDigest } from "./accountBinding.ts";
import { observeAntigravityAccount } from "./antigravityEvidence.ts";
import { recordReactiveAccountLimit } from "./reactiveAccountLimits.ts";
import { registerFamilyAdapter, type AccountObservation } from "./accountObservation.ts";
import type { AccountAllowance, FamilyRoutingTraits, ObservedPaidSafety } from "./policy.ts";
import { makeRoutingPolicyStore } from "./routingPolicyStore.ts";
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
    observe: () => candidate.observe,
  });
  return instance;
};

const run = (
  candidates: ReadonlyArray<Candidate>,
  options?: Pick<SelectAutoAccountInput, "preferredInstanceId"> & {
    readonly routingPolicyStore?: ReturnType<typeof makeRoutingPolicyStore>;
  },
  family = driver,
  traits?: FamilyRoutingTraits,
) => {
  const instances = candidates.map((candidate) => makeInstance(candidate, family, traits));
  const [representative] = instances;
  const layer = Layer.mergeAll(
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      ...(options?.routingPolicyStore === undefined
        ? {}
        : {
            accountRoutingPolicyStore: options.routingPolicyStore,
          }),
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
  return selectAutoAccount({
    projectId,
    modelSelection: { instanceId: representative!.instanceId, model },
    runtimeMode: "full-access",
    ...(options?.preferredInstanceId === undefined
      ? {}
      : { preferredInstanceId: options.preferredInstanceId }),
  }).pipe(Effect.provide(layer));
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
  "routes fleet Claude by attested identity, skips reactive blocks, and expires the attestation",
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
      assert.isTrue(yield* store.hasClaudeBillingAttestation(fleetKey));
      assert.isFalse(yield* store.hasClaudeBillingAttestation(standardKey));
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
      assert.equal((yield* select([standard, fleet])).binding.instanceId, fleet.id);
      recordReactiveAccountLimit(family, fleetKey, 5_000, 0);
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
        candidate("claude_other", "different-identity", eligible, {
          status: "unknown",
          attestationAllowed: true,
        }),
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

      yield* TestClock.adjust("7 seconds");
      assert.isFalse(yield* store.hasClaudeBillingAttestation(fleetKey));
      const expired = yield* fail(select([fleet]));
      assert.equal(expired.code, "no_verified_account");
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
        instanceId: primary.id,
        digest: sharedKey,
      });
      const unavailable = yield* fail(select([excluded, signedOut, apiKey]));
      assert.equal(unavailable.code, "no_verified_account");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
