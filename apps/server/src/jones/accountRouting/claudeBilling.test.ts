import * as NodeServices from "@effect/platform-node/NodeServices";
import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSettings from "../../serverSettings.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import clientLaunchMigration from "../persistence/Migrations/112_JonesClientLaunchRequests.ts";
import bindingMigration from "../persistence/Migrations/176_JonesAutoAccountBindings.ts";
import billingMigration from "../persistence/Migrations/212_JonesClaudeBillingReadings.ts";
import * as RoutingControl from "./AccountRoutingControlService.ts";
import { accountIdentityDigest } from "./accountBinding.ts";
import { makeAccountBindingStore } from "./accountBindingStore.ts";
import {
  claudeReportedBilling,
  makeClaudeBillingLearner,
  makeClaudeBillingStore,
} from "./claudeBilling.ts";
import {
  claudeAutoAllowanceRefusal,
  claudeAutoOfferRefusal,
  claudeObservedPaidSafety,
} from "./claudeEvidence.ts";
import { claudeLaunchFixture } from "./claudeLaunch.testkit.ts";
import type { ReportedBilling } from "./policy.ts";
import { layer as policyLayer, RoutingPolicyStore } from "./routingPolicyStore.ts";
import { selectAutoAccount } from "./selectAutoAccount.ts";

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const model = "synthetic-model";
const projectId = ProjectId.make("synthetic");
const account = accountIdentityDigest("claudeAgent", "fixture");
const other = accountIdentityDigest("claudeAgent", "other");

const USAGE = {
  "verified off": {
    rate_limits_available: true,
    rate_limits: { extra_usage: { is_enabled: false } },
  },
  "verified on": {
    rate_limits_available: true,
    rate_limits: { extra_usage: { is_enabled: true } },
  },
  /** What a setup-token launcher answers: signed in, but plan usage cannot be read. */
  "setup token": { rate_limits_available: false, rate_limits: null },
  /** Says both that limits are available and that there are none. */
  contradictory: { rate_limits_available: true, rate_limits: null },
  "failed probe": undefined,
} as unknown as Record<string, Parameters<typeof claudeObservedPaidSafety>[0]>;

const memory = NodeSqliteClient.layer({ filename: ":memory:" });

const openStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return makeClaudeBillingStore(sql, makeJonesTablePresence(sql));
});
const migratedStore = billingMigration.pipe(Effect.andThen(openStore));

/** Every gate that decides whether Claude Auto may use an account. */
const gates = (usage: () => (typeof USAGE)[string], identities?: readonly string[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const fixture = claudeLaunchFixture(root, model, undefined, identities, () =>
      claudeObservedPaidSafety(usage()),
    );
    return RoutingControl.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          fixture.layer,
          ServerSettings.layerTest({ providerInstances: fixture.providerInstances }),
          policyLayer,
        ),
      ),
      Layer.provideMerge(memory),
    );
  });

const select = Effect.gen(function* () {
  const routingPolicyStore = yield* RoutingPolicyStore;
  return yield* selectAutoAccount({
    projectId,
    modelSelection: { family: "claudeAgent", model },
    runtimeMode: "full-access",
    routingPolicyStore,
  });
});

const preview = Effect.gen(function* () {
  const control = yield* RoutingControl.AccountRoutingControlService;
  return yield* control.preview({ family: "claudeAgent", projectId, model });
});

const promptCheck = (usage: (typeof USAGE)[string]) =>
  Effect.gen(function* () {
    return yield* claudeAutoAllowanceRefusal({
      digest: account,
      model,
      usageAccess: Effect.succeed(true),
      store: yield* RoutingPolicyStore,
      launch: undefined,
      readUsage: Effect.succeed(usage),
    });
  });

it.effect("starts a setup-token account that nobody attested", () =>
  Effect.gen(function* () {
    const layer = yield* gates(() => USAGE["setup token"]);
    yield* Effect.gen(function* () {
      assert.equal((yield* select).binding.digest, account);
      assert.isUndefined(yield* promptCheck(USAGE["setup token"]));
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const rejected = (overageDisabledReason?: string, rest: Partial<SDKRateLimitInfo> = {}) =>
  ({
    status: "allowed",
    overageStatus: "rejected",
    isUsingOverage: false,
    ...(overageDisabledReason === undefined ? {} : { overageDisabledReason }),
    ...rest,
  }) as SDKRateLimitInfo;

it.each<[string, SDKRateLimitInfo, ReportedBilling | undefined]>([
  ["not provisioned", rejected("overage_not_provisioned"), "off"],
  ["organization off", rejected("org_level_disabled"), "off"],
  ["organization service off", rejected("org_service_level_disabled"), "off"],
  ["seat tier off", rejected("seat_tier_level_disabled"), "off"],
  ["member off", rejected("member_level_disabled"), "off"],
  ["out of credits", rejected("out_of_credits"), "limited"],
  ["organization at its cap", rejected("org_level_disabled_until"), "limited"],
  ["seat tier with no credit", rejected("seat_tier_zero_credit_limit"), "limited"],
  ["group with no credit", rejected("group_zero_credit_limit"), "limited"],
  ["member with no credit", rejected("member_zero_credit_limit"), "limited"],
  ["no limits configured", rejected("no_limits_configured"), undefined],
  ["fetch error", rejected("fetch_error"), undefined],
  ["unknown", rejected("unknown"), undefined],
  ["a reason added later", rejected("toString"), undefined],
  ["no reason", rejected(), undefined],
  ["off, yet enabled", rejected("org_level_disabled", { overageEnabled: true }), undefined],
  ["off, yet in use", rejected("org_level_disabled", { isUsingOverage: true }), "on"],
  ["off, yet spending", rejected("org_level_disabled", { overageInUse: true }), "on"],
  ["allowed", { status: "allowed", overageStatus: "allowed" }, "on"],
  ["allowed with a warning", { status: "allowed", overageStatus: "allowed_warning" }, "on"],
  ["no overage fields", { status: "allowed" }, undefined],
  [
    "a reason without a status",
    { status: "allowed", overageDisabledReason: "org_level_disabled" },
    undefined,
  ],
])("reads %s", (_name, info, expected) => {
  assert.equal(claudeReportedBilling(info), expected);
});

it.effect("keeps an off reading across a restart and for as long as nothing newer arrives", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filename = `${yield* fs.makeTempDirectoryScoped()}/billing.sqlite`;
    yield* Effect.gen(function* () {
      const store = yield* migratedStore;
      yield* store.record({ accountKey: account, state: "off", observedAt: 0 });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
    yield* TestClock.adjust("400 days");
    yield* Effect.gen(function* () {
      const store = yield* openStore;
      const day = 86_400_000;
      assert.deepEqual([...(yield* store.read(400 * day))], [[account, "off"]]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("orders readings by when Claude reported them, and lapses all but off", () =>
  Effect.gen(function* () {
    const store = yield* migratedStore;
    const hour = 3_600_000;
    const at = (state: ReportedBilling, observedAt: number) =>
      store.record({ accountKey: account, state, observedAt });
    const read = (now: number) => store.read(now).pipe(Effect.map((saved) => saved.get(account)));
    yield* TestClock.adjust("10 hours");

    yield* at("on", 2 * hour);
    yield* at("off", hour);
    assert.equal(yield* read(3 * hour), "on");
    yield* at("off", 2 * hour);
    assert.equal(yield* read(3 * hour), "on", "a tie keeps the veto");
    yield* at("off", 3 * hour);
    assert.equal(yield* read(3 * hour), "off");
    yield* at("on", 2 * hour);
    assert.equal(yield* read(3 * hour), "off");

    for (const state of ["limited", "on"] as const) {
      const seen = state === "limited" ? 4 * hour : 5 * hour;
      yield* at(state, seen);
      assert.equal(yield* read(seen + 24 * hour - 1), state);
      assert.isUndefined(yield* read(seen + 24 * hour));
    }

    // The clock ran ahead, then was corrected. Its row must not outrank every later report.
    yield* at("on", 500 * hour);
    assert.isUndefined(yield* read(10 * hour));
    yield* at("off", 10 * hour);
    assert.equal(yield* read(10 * hour), "off");
  }).pipe(Effect.provide(memory)),
);

it.effect("saves nothing, and blocks nothing, without its table", () =>
  Effect.gen(function* () {
    const layer = yield* gates(() => USAGE["setup token"]);
    yield* Effect.gen(function* () {
      const { billing } = yield* RoutingPolicyStore;
      yield* billing.record({ accountKey: account, state: "on", observedAt: 0 });
      assert.equal((yield* billing.read(0)).size, 0);
      assert.equal((yield* preview).selectedInstanceId, "claudeAgent");
      assert.equal((yield* select).binding.digest, account);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

type Process = { readonly name: string; readonly auto?: string };
const fleetSettings = {
  ...DEFAULT_CLAUDE_SETTINGS,
  binaryPath: "/home/synthetic/bin/claude-fleet-alias",
};

/** Reports through a learner whose verification answers `signedIn`, and returns what was saved. */
const learning = Effect.fnUntraced(function* (
  options: Partial<Parameters<typeof makeClaudeBillingLearner<Process>>[0]> = {},
) {
  const store = yield* migratedStore;
  const state = { signedIn: account as string | undefined, verified: 0, access: true };
  const learner = makeClaudeBillingLearner<Process>({
    store,
    usageAccess: Effect.sync(() => state.access),
    settings: DEFAULT_CLAUDE_SETTINGS,
    openedAs: (process) => process.auto,
    verify: () =>
      Effect.sync(() => {
        state.verified++;
        return state.signedIn;
      }),
    ...options,
  });
  const report = (process: Process, info: SDKRateLimitInfo) =>
    learner.learn(process, info).pipe(Effect.flatMap(Fiber.join));
  const saved = store.read(0).pipe(Effect.map((readings) => [...readings]));
  return { learner, report, saved, state };
});

it.effect("saves a pinned process's report only under the account it was verified to use", () =>
  Effect.gen(function* () {
    const { learner, report, saved, state } = yield* learning();
    const off = rejected("org_level_disabled");

    yield* report({ name: "never bound" }, off);
    state.signedIn = undefined;
    const unverified = { name: "unverified" };
    yield* learner.bind(unverified);
    yield* report(unverified, off);
    state.signedIn = account;
    yield* report(unverified, off);
    assert.deepEqual(yield* saved, [], "a later sign-in says nothing about this process");

    const pinned = { name: "pinned" };
    yield* learner.bind(pinned);
    yield* Effect.yieldNow;
    state.signedIn = other;
    yield* report(pinned, off);
    assert.deepEqual(yield* saved, [], "the login changed under a running process");
    state.signedIn = account;
    state.access = false;
    yield* report(pinned, off);
    assert.deepEqual(yield* saved, [], "Usage access was withdrawn");
    state.access = true;
    yield* report(pinned, rejected("fetch_error"));
    assert.deepEqual(yield* saved, []);
    yield* report(pinned, off);
    assert.deepEqual(yield* saved, [[account, "off"]]);
  }).pipe(Effect.provide(memory)),
);

it.effect("uses the account a fleet launcher or Auto opened with", () =>
  Effect.gen(function* () {
    const { learner, report, saved, state } = yield* learning({ settings: fleetSettings });
    const pinned = { name: "pinned" };
    yield* learner.bind(pinned);
    yield* report(pinned, rejected("org_level_disabled"));
    // The alias moved to another account, but this process still holds its first token.
    state.signedIn = other;
    yield* report(pinned, { status: "allowed", overageStatus: "allowed" });
    assert.deepEqual(yield* saved, [[account, "on"]]);
    assert.equal(state.verified, 1);

    const auto = { name: "auto", auto: other };
    yield* learner.bind(auto);
    yield* report(auto, rejected("org_level_disabled"));
    assert.sameDeepMembers(yield* saved, [
      [account, "on"],
      [other, "off"],
    ]);
    assert.equal(state.verified, 1);
  }).pipe(Effect.provide(memory)),
);

it.effect("learns nothing from a process whose launch arguments can change its account", () =>
  Effect.gen(function* () {
    const { learner, report, saved, state } = yield* learning({
      settings: { ...fleetSettings, launchArgs: "--settings /synthetic/settings.json" },
    });
    const pinned = { name: "pinned" };
    yield* learner.bind(pinned);
    yield* report(pinned, rejected("org_level_disabled"));
    assert.deepEqual(yield* saved, []);
    assert.equal(state.verified, 0);
  }).pipe(Effect.provide(memory)),
);

it.effect("dates a reading by its event, not by when verification finished", () =>
  Effect.gen(function* () {
    const verified = yield* Deferred.make<string>();
    const { learner, saved } = yield* learning({
      settings: fleetSettings,
      verify: () => Deferred.await(verified),
    });
    const store = yield* openStore;
    const slow = { name: "slow" };
    yield* learner.bind(slow);
    const early = yield* learner.learn(slow, { status: "allowed", overageStatus: "allowed" });
    yield* TestClock.adjust("1 minute");
    yield* store.record({ accountKey: account, state: "off", observedAt: 30_000 });
    yield* Deferred.succeed(verified, account);
    yield* Fiber.join(early);
    assert.deepEqual(yield* saved, [[account, "off"]]);
  }).pipe(Effect.provide(memory)),
);

type Outcome = "admitted" | "billing" | "paid_on";
const DECISIONS: Record<string, Record<ReportedBilling | "nothing", Outcome>> = {
  "verified off": { nothing: "admitted", off: "admitted", limited: "admitted", on: "paid_on" },
  "verified on": { nothing: "paid_on", off: "paid_on", limited: "paid_on", on: "paid_on" },
  "setup token": { nothing: "admitted", off: "admitted", limited: "paid_on", on: "paid_on" },
  contradictory: { nothing: "billing", off: "admitted", limited: "paid_on", on: "paid_on" },
  "failed probe": { nothing: "billing", off: "admitted", limited: "paid_on", on: "paid_on" },
};

it.effect.each(
  Object.entries(DECISIONS).flatMap(([observed, row]) =>
    Object.entries(row).map(([reported, outcome]) => ({ observed, reported, outcome })),
  ),
)("decides $outcome at every gate for $observed with $reported saved", (scenario) =>
  Effect.gen(function* () {
    const usage = USAGE[scenario.observed];
    const layer = yield* gates(() => usage);
    yield* Effect.gen(function* () {
      yield* clientLaunchMigration;
      yield* bindingMigration;
      yield* billingMigration;
      const store = yield* RoutingPolicyStore;
      const sql = yield* SqlClient.SqlClient;
      const instanceId = (yield* preview).billingSafety![0]!.instanceId;
      const thread = {
        id: ThreadId.make("bound"),
        projectId,
        modelSelection: { instanceId, model },
        runtimeMode: "full-access" as const,
        worktreePath: null,
      };
      yield* makeAccountBindingStore(sql, makeJonesTablePresence(sql)).commit(
        { instanceId, digest: account },
        [{ threadId: thread.id, payload: thread }],
      );
      if (scenario.reported !== "nothing")
        yield* store.billing.record({
          accountKey: account,
          state: scenario.reported as ReportedBilling,
          observedAt: 0,
        });

      const admitted = scenario.outcome === "admitted";
      const shown = yield* preview;
      assert.equal(shown.eligible, admitted);
      assert.isFalse(shown.billingSafety!.some((row) => row.attestationAllowed));
      const selection = yield* Effect.result(select);
      assert.equal(selection._tag, admitted ? "Success" : "Failure");
      if (selection._tag === "Failure") {
        assert.propertyVal(
          selection.failure,
          "reason",
          scenario.outcome === "billing" ? "billing_unverifiable" : "paid_usage_enabled",
        );
        assert.match(selection.failure.message, /select a specific Claude account/i);
        assert.notMatch(selection.failure.message, /attest|owner/i);
      }
      assert.equal((yield* promptCheck(usage)) ?? "admitted", scenario.outcome);

      const control = yield* RoutingControl.AccountRoutingControlService;
      const advisory = yield* control.advisory(thread);
      // A failed read says nothing about a worker that already runs.
      if (scenario.outcome === "billing") assert.notProperty(advisory, "routingStale");
      else assert.propertyVal(advisory, "routingStale", !admitted);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("vetoes every alias of an account Claude reported on, for a day", () =>
  Effect.gen(function* () {
    const layer = yield* gates(() => USAGE["setup token"], ["fixture", "fixture", "other"]);
    yield* Effect.gen(function* () {
      yield* billingMigration;
      const store = yield* RoutingPolicyStore;
      yield* store.billing.record({ accountKey: account, state: "on", observedAt: 0 });
      const vetoed = yield* preview;
      assert.deepEqual(
        vetoed.billingSafety?.map((row) => [row.instanceId, row.decision, row.paidOnVeto]),
        [
          ["claudeAgent", "on", true],
          ["claudeAgent_1", "on", true],
          ["claudeAgent_2", "unreported", false],
        ],
      );
      assert.equal((yield* select).binding.digest, other);
      yield* store.billing.record({ accountKey: other, state: "on", observedAt: 0 });
      assert.equal((yield* Effect.flip(select)).reason, "paid_usage_enabled");

      yield* TestClock.adjust("24 hours");
      assert.isTrue((yield* preview).eligible);
      assert.isUndefined(yield* promptCheck(USAGE["setup token"]));
      yield* select;
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses when another session reports paid usage after the native check", () =>
  Effect.gen(function* () {
    const layer = yield* gates(() => USAGE["setup token"]);
    yield* Effect.gen(function* () {
      yield* billingMigration;
      const store = yield* RoutingPolicyStore;
      const offer = claudeAutoOfferRefusal({
        digest: account,
        model,
        usageAccess: Effect.succeed(true),
        store,
      });
      assert.isUndefined(yield* offer);
      yield* store.billing.record({ accountKey: account, state: "on", observedAt: 0 });
      assert.equal(yield* offer, "paid_on");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
