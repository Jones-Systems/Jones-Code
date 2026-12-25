/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- constructs the synthetic fleet identity hash.
import * as NodeCrypto from "node:crypto";

import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";

import { BUNDLED_CLAUDE_MODEL_CATALOG } from "../../provider/ClaudeModelCatalog.ts";
import { claudeRateLimitEventToUpdate } from "../../provider/claudeUsageLimits.ts";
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
  claudeAutoAccountIdentity,
  claudeAutoAllowanceRefusal,
  claudeAutoOfferRefusal,
  claudeCompanionVeto,
  claudeObservedPaidSafety,
  observeClaudeNativeAccount,
  verifyClaudeAutoIdentity,
} from "./claudeEvidence.ts";
import { claudeLaunchFixture } from "./claudeLaunch.testkit.ts";
import type { ReportedBilling } from "./policy.ts";
import { layer as policyLayer, RoutingPolicyStore } from "./routingPolicyStore.ts";
import { selectAutoAccount } from "./selectAutoAccount.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});

const account = {
  email: "synthetic@example.invalid",
  organization: "Synthetic Organization",
  subscriptionType: "pro",
  tokenSource: "oauth",
  apiProvider: "firstParty",
} as const;

function accountMetadata(organizationUuid: string) {
  return JSON.stringify({
    oauthAccount: {
      organizationUuid,
      organizationName: account.organization,
      emailAddress: account.email,
    },
  });
}

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "queries each configured Claude executable and home without prompting and retains full windows",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const model = "claude-sonnet-4-6";
      const reset = DateTime.formatIso(
        DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 3_600_000),
      );
      const usage = {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 23, resets_at: reset },
          seven_day: { utilization: 40, resets_at: reset },
          extra_usage: { is_enabled: false },
        },
      };
      let revokeDuringInit = false;
      let allowed = true;
      let usageReads = 0;
      const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ prompt, options }) => {
        assert.isNotString(prompt);
        assert.equal(options?.persistSession, false);
        assert.deepEqual(options?.tools, []);
        assert.deepEqual(options?.mcpServers, {});
        assert.equal(options?.env?.HOME, root);
        assert.equal(
          options?.env?.CLAUDE_CONFIG_DIR,
          path.dirname(options!.pathToClaudeCodeExecutable!),
        );
        return {
          initializationResult: async () => {
            if (revokeDuringInit) allowed = false;
            return {
              account,
              commands: [],
              models: [{ value: model, displayName: "Sonnet", description: "" }],
            };
          },
          getSettings: async () => ({ effective: {}, sources: [] }),
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (input: unknown) => {
            usageReads++;
            assert.deepEqual(input, { skipBehaviors: true });
            return usage;
          },
        } as unknown as ReturnType<typeof ClaudeSdk.query>;
      });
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

      const identities = [];
      for (const id of ["first", "second", "newly-configured-third"]) {
        const configDir = path.join(root, id);
        const binaryPath = path.join(configDir, "claude-synthetic");
        yield* fs.makeDirectory(configDir);
        yield* fs.writeFileString(binaryPath, "#!/bin/sh\nprintf '2.1.500 (Claude Code)\\n'\n");
        yield* fs.chmod(binaryPath, 0o700);
        yield* fs.writeFileString(path.join(configDir, ".claude.json"), accountMetadata(id));
        const settings = yield* decodeClaudeSettings({
          binaryPath,
          homePath: configDir,
        });
        const probe = observeClaudeNativeAccount({
          usageAccess: Effect.sync(() => allowed),
          cwd: root,
          configDir,
          customHome: true,
          settings,
          environment: { HOME: root, PATH: "/usr/bin:/bin" },
          catalog: BUNDLED_CLAUDE_MODEL_CATALOG,
        });
        const started = yield* Clock.currentTimeMillis;
        const evidence = yield* probe;
        if (typeof evidence === "string") assert.fail(evidence);
        const now = yield* Clock.currentTimeMillis;
        const billing = evidence.billingSafety(now);
        assert.equal(billing.status, "verified_off");
        assert.isTrue(billing.offAt! >= started && billing.offAt! <= now);
        assert.deepEqual(evidence.allowance(model, now), {
          status: "eligible",
          session: { usedPercent: 23, resetsAt: Date.parse(reset), durationMs: 5 * 3_600_000 },
          weekly: [
            { usedPercent: 40, resetsAt: Date.parse(reset), durationMs: 7 * 24 * 3_600_000 },
          ],
        });
        assert.include(
          evidence.models.map(({ slug }) => slug),
          model,
        );
        identities.push(evidence.accountIdentity);
        if (id === "newly-configured-third") {
          assert.equal(query.mock.calls.length, 3);
          revokeDuringInit = true;
          assert.equal(yield* probe, "identityUnverified");
        }
      }
      assert.equal(new Set(identities).size, 3);
      assert.equal(query.mock.calls.length, 4);
      assert.equal(usageReads, 3);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "binds the configured fleet launcher to current local identity and rejects conflicts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const hostname = "synthetic-fleet-host";
      const tooling = path.join(home, ".local", "share", "host-tooling");
      const bin = path.join(tooling, "auth-fleet", "bin");
      const runtime = path.join(tooling, "runtime");
      const binaryPath = path.join(bin, "claude-fleet-default");
      const receiver = path.join(bin, "auth-fleet-node");
      const nativeBinary = path.join(home, "claude-native");
      const accountConfigPath = path.join(home, ".claude.json");
      yield* fs.makeDirectory(bin, { recursive: true });
      yield* fs.makeDirectory(runtime);
      for (const executable of [binaryPath, nativeBinary]) {
        yield* fs.writeFileString(executable, "#!/bin/sh\nprintf '2.1.500 (Claude Code)\n'\n");
        yield* fs.chmod(executable, 0o700);
      }
      const binding = path.join(runtime, "auth-fleet-binding.json");
      const writeBinding = (role: string) =>
        fs.writeFileString(
          binding,
          JSON.stringify({
            schema: "host-tooling.auth-fleet-binding/v1",
            role,
            home,
            host_id: hostname,
            accounts: [
              {
                provider: "claude",
                alias: "default",
                metadata_path: accountConfigPath,
                native_cli: nativeBinary,
              },
            ],
          }),
        );
      yield* writeBinding("controller");
      yield* fs.chmod(binding, 0o600);
      yield* fs.writeFileString(accountConfigPath, accountMetadata("fleet-org"));
      const writeReceipt = (identity: string) =>
        fs.writeFileString(
          receiver,
          [
            "#!/bin/sh",
            "request=$(/bin/cat)",
            'case "$request" in *\'"action":"inspect"\'*\'"alias":"default"\'*\'"credential_mode":"long_lived_token"\'*) ;; *) exit 3;; esac',
            `printf '%s\\n' '${JSON.stringify({
              state: "inspected",
              access_current: true,
              verified: true,
              identity_evidence: "owner_attested",
              credential_mode: "long_lived_token",
              unresolved_operation: null,
              identity,
            })}'`,
          ].join("\n"),
        );
      yield* writeReceipt(NodeCrypto.createHash("sha256").update(account.email).digest("hex"));
      yield* fs.chmod(receiver, 0o700);
      const launch = {
        usageAccess: Effect.succeed(true),
        binaryPath,
        configDir: path.join(home, ".claude"),
        accountConfigPath,
        environment: { HOME: home },
        account: { tokenSource: "oauth_token", apiProvider: "firstParty" },
      };
      const verify = (input: typeof launch) =>
        verifyClaudeAutoIdentity(input).pipe(
          Effect.provideService(HostProcess.Environment, { HOME: home }),
          Effect.provideService(HostProcess.Hostname, hostname),
        );
      const verified = yield* verify(launch);
      assert.equal(
        verified,
        claudeAutoAccountIdentity("fleet-org", account.email, account.organization),
      );
      assert.isUndefined(yield* verify({ ...launch, configDir: path.join(home, "wrong") }));
      assert.isUndefined(
        yield* verify({ ...launch, binaryPath: path.join(home, "claude-fleet-default") }),
      );
      assert.isUndefined(
        yield* verifyClaudeAutoIdentity({
          ...launch,
          binaryPath: path.join(home, "ordinary-claude"),
          account: { ...account, email: "other@example.invalid" },
        }),
      );
      const model = "claude-sonnet-4-6";
      let nativeEmail: string = account.email;
      let paid = false;
      const reset = DateTime.formatIso(
        DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 3_600_000),
      );
      const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
        const native = options?.pathToClaudeCodeExecutable === nativeBinary;
        assert.oneOf(options?.pathToClaudeCodeExecutable, [binaryPath, nativeBinary]);
        return {
          initializationResult: async () => ({
            account: native ? { ...account, email: nativeEmail } : launch.account,
            commands: [],
            models: [{ value: model, displayName: "Sonnet", description: "" }],
          }),
          getSettings: async () => ({ effective: {}, sources: [] }),
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () =>
            native
              ? {
                  rate_limits_available: true,
                  rate_limits: {
                    five_hour: { utilization: 10, resets_at: reset },
                    seven_day: { utilization: 20, resets_at: reset },
                    extra_usage: { is_enabled: paid },
                  },
                }
              : { rate_limits_available: false, rate_limits: null },
        } as unknown as ReturnType<typeof ClaudeSdk.query>;
      });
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
      const settings = yield* decodeClaudeSettings({ binaryPath });
      const observe = Effect.gen(function* () {
        const observed = yield* observeClaudeNativeAccount({
          ...launch,
          cwd: home,
          customHome: false,
          settings,
          catalog: BUNDLED_CLAUDE_MODEL_CATALOG,
        });
        if (typeof observed === "string") assert.fail(observed);
        const now = yield* Clock.currentTimeMillis;
        return { billing: observed.billingSafety(now), allowance: observed.allowance(model, now) };
      }).pipe(
        Effect.provideService(HostProcess.Environment, { HOME: home }),
        Effect.provideService(HostProcess.Hostname, hostname),
      );
      const started = yield* Clock.currentTimeMillis;
      const matched = yield* observe;
      assert.equal(matched.allowance?.status, "eligible");
      assert.include(matched.billing, { status: "unknown", attestationAllowed: true });
      // The launcher cannot read billing, but its companion just found extra usage off.
      assert.isAtLeast(matched.billing.offAt ?? 0, started);
      const veto = claudeCompanionVeto(
        { ...launch, settings, cwd: home },
        accountIdentityDigest("claudeAgent", verified!),
        model,
        Effect.succeed(true),
      ).pipe(
        Effect.provideService(HostProcess.Environment, { HOME: home }),
        Effect.provideService(HostProcess.Hostname, hostname),
      );
      assert.isUndefined((yield* veto)?.refusal);
      yield* Effect.gen(function* () {
        yield* billingMigration;
        const store = yield* RoutingPolicyStore;
        const accountKey = accountIdentityDigest("claudeAgent", verified!);
        const check = claudeAutoAllowanceRefusal({
          digest: accountKey,
          model,
          usageAccess: Effect.succeed(true),
          store,
          launch: { ...launch, settings, cwd: home },
          readUsage: Effect.succeed({ rate_limits_available: false, rate_limits: null }),
        }).pipe(
          Effect.provideService(HostProcess.Environment, { HOME: home }),
          Effect.provideService(HostProcess.Hostname, hostname),
        );
        yield* store.billing.record({ accountKey, state: "on", observedAt: started - 1 });
        assert.isUndefined(yield* check);
        const later = (yield* Clock.currentTimeMillis) + 60_000;
        yield* store.billing.record({ accountKey, state: "on", observedAt: later });
        assert.equal(yield* check, "paid_on");
      }).pipe(
        Effect.provide(
          policyLayer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
        ),
      );
      paid = true;
      assert.equal((yield* veto)?.refusal, "paid_on");
      assert.deepEqual((yield* observe).billing, { status: "on" });
      nativeEmail = "different@example.invalid";
      assert.isUndefined(yield* veto);
      assert.equal((yield* observe).allowance?.status, "unknown");
      yield* writeBinding("node");
      query.mockClear();
      assert.equal((yield* observe).allowance?.status, "unknown");
      assert.equal(query.mock.calls.length, 1);

      yield* writeReceipt("wrong-identity");
      assert.isUndefined(yield* verify(launch));
      // Full SDK account metadata can establish identity for a profile-scoped launcher.
      assert.equal(yield* verifyClaudeAutoIdentity({ ...launch, account }), verified);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Rejection evidence for learnRejection: a named bucket reports its own exhausted window.
it("reports named rejections without inventing a percentage for ambiguous buckets", () => {
  const noNames = { overageIncluded: undefined } as const;
  for (const rateLimitType of [
    "five_hour",
    "seven_day",
    "seven_day_opus",
    "seven_day_sonnet",
  ] as const) {
    const update = claudeRateLimitEventToUpdate(
      { status: "rejected", rateLimitType, resetsAt: 1_784_000_000 },
      noNames,
    );
    expect(update?.windows).toMatchObject([
      { id: rateLimitType, usedPercent: 100, resetsAt: "2026-07-14T03:33:20.000Z" },
    ]);
    expect(update).not.toHaveProperty("complete");
  }
  for (const rateLimitType of ["overage", "seven_day_overage_included"] as const)
    expect(
      claudeRateLimitEventToUpdate({ status: "rejected", rateLimitType }, noNames),
    ).toBeUndefined();
  expect(
    claudeRateLimitEventToUpdate(
      { status: "rejected", rateLimitType: "five_hour", isUsingOverage: true },
      noNames,
    ),
  ).toBeUndefined();
});

describe("extra usage Claude reports on its turns", () => {
  const model = "synthetic-model";
  const projectId = ProjectId.make("synthetic");
  const fixtureKey = accountIdentityDigest("claudeAgent", "fixture");
  const otherKey = accountIdentityDigest("claudeAgent", "other");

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

  /** One launcher's native check of its account, started at `checkedAt`. */
  const live = (observed: keyof typeof USAGE, checkedAt?: number) =>
    claudeObservedPaidSafety(USAGE[observed], checkedAt);

  const memory = NodeSqliteClient.layer({ filename: ":memory:" });

  const openStore = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return makeClaudeBillingStore(sql, makeJonesTablePresence(sql));
  });
  const migratedStore = billingMigration.pipe(Effect.andThen(openStore));

  /** Every gate that decides whether Claude Auto may use an account. */
  const gates = (
    observe: Parameters<typeof claudeLaunchFixture>[4],
    identities?: readonly string[],
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const fixture = claudeLaunchFixture(root, model, undefined, identities, observe);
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

  const promptCheck = (usage: (typeof USAGE)[string], during: Effect.Effect<void> = Effect.void) =>
    Effect.gen(function* () {
      return yield* claudeAutoAllowanceRefusal({
        digest: fixtureKey,
        model,
        usageAccess: Effect.succeed(true),
        store: yield* RoutingPolicyStore,
        launch: undefined,
        readUsage: during.pipe(Effect.as(usage)),
      });
    });

  /** Starts a worker on the first launcher. The result is what the running-worker check says. */
  const startWorker = Effect.gen(function* () {
    yield* clientLaunchMigration;
    yield* bindingMigration;
    const sql = yield* SqlClient.SqlClient;
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const thread = {
      id: ThreadId.make("bound"),
      projectId,
      modelSelection: { instanceId, model },
      runtimeMode: "full-access" as const,
      worktreePath: null,
    };
    yield* makeAccountBindingStore(sql, makeJonesTablePresence(sql)).commit(
      { instanceId, digest: fixtureKey },
      [{ threadId: thread.id, payload: thread }],
    );
    const control = yield* RoutingControl.AccountRoutingControlService;
    return control.advisory(thread).pipe(Effect.map(({ routingStale }) => routingStale));
  });
  const workerStale = Effect.flatten(startWorker);

  /** Saves what a turn reported, and reads back what the server still holds. */
  const report = (state: ReportedBilling, observedAt: number) =>
    Effect.gen(function* () {
      const { billing } = yield* RoutingPolicyStore;
      yield* billing.record({ accountKey: fixtureKey, state, observedAt });
    });
  const held = Effect.gen(function* () {
    const { billing } = yield* RoutingPolicyStore;
    return (yield* billing.read(yield* Clock.currentTimeMillis)).get(fixtureKey)?.state;
  });

  it.effect("starts a setup-token account that nobody attested", () =>
    Effect.gen(function* () {
      const layer = yield* gates(() => live("setup token"));
      yield* Effect.gen(function* () {
        assert.equal((yield* select).binding.digest, fixtureKey);
        assert.isUndefined(yield* promptCheck(USAGE["setup token"]));
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const rejected = (
    overageDisabledReason?: string,
    rest: Partial<ClaudeSdk.SDKRateLimitInfo> = {},
  ) =>
    ({
      status: "allowed",
      overageStatus: "rejected",
      isUsingOverage: false,
      ...(overageDisabledReason === undefined ? {} : { overageDisabledReason }),
      ...rest,
    }) as ClaudeSdk.SDKRateLimitInfo;

  it.each<[string, ClaudeSdk.SDKRateLimitInfo, ReportedBilling | undefined]>([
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
        yield* store.record({ accountKey: fixtureKey, state: "off", observedAt: 0 });
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
      yield* TestClock.adjust("400 days");
      yield* Effect.gen(function* () {
        const store = yield* openStore;
        const day = 86_400_000;
        assert.equal((yield* store.read(400 * day)).get(fixtureKey)?.state, "off");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("orders readings by when Claude reported them, and lapses all but off", () =>
    Effect.gen(function* () {
      const store = yield* migratedStore;
      const hour = 3_600_000;
      const at = (state: ReportedBilling, observedAt: number) =>
        store.record({ accountKey: fixtureKey, state, observedAt });
      const read = (now: number) =>
        store.read(now).pipe(Effect.map((saved) => saved.get(fixtureKey)?.state));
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
      const layer = yield* gates(() => live("setup token"));
      yield* Effect.gen(function* () {
        const { billing } = yield* RoutingPolicyStore;
        yield* billing.record({ accountKey: fixtureKey, state: "on", observedAt: 0 });
        assert.equal((yield* billing.read(0)).size, 0);
        assert.equal((yield* preview).selectedInstanceId, "claudeAgent");
        assert.equal((yield* select).binding.digest, fixtureKey);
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
    const state = { signedIn: fixtureKey as string | undefined, verified: 0, access: true };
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
    const report = (process: Process, info: ClaudeSdk.SDKRateLimitInfo) =>
      learner.learn(process, info).pipe(Effect.flatMap(Fiber.join));
    const saved = store
      .read(0)
      .pipe(Effect.map((readings) => [...readings].map(([key, { state }]) => [key, state])));
    return { learner, report, saved, state };
  });

  it.effect("saves a pinned process's report only under the account it was verified to use", () =>
    Effect.gen(function* () {
      const { learner, report, saved, state } = yield* learning();
      const off = rejected("org_level_disabled");

      yield* report({ name: "never bound" }, off);
      assert.deepEqual(yield* saved, []);

      const pinned = { name: "pinned" };
      yield* learner.bind(pinned);
      yield* Effect.yieldNow;
      state.signedIn = otherKey;
      yield* report(pinned, off);
      assert.deepEqual(yield* saved, [], "the login changed under a running process");
      state.signedIn = fixtureKey;
      state.access = false;
      yield* report(pinned, off);
      assert.deepEqual(yield* saved, [], "Usage access was withdrawn");
      state.access = true;
      yield* report(pinned, rejected("fetch_error"));
      assert.deepEqual(yield* saved, []);
      yield* report(pinned, off);
      assert.deepEqual(yield* saved, [[fixtureKey, "off"]]);
    }).pipe(Effect.provide(memory)),
  );

  const on = { status: "allowed", overageStatus: "allowed" } as const;

  it.effect("checks a process's account again after a failure, and never once verified", () =>
    Effect.gen(function* () {
      const { learner, report, saved, state } = yield* learning({ settings: fleetSettings });
      state.signedIn = undefined;
      const pinned = { name: "pinned" };
      yield* learner.bind(pinned);
      yield* Effect.yieldNow;
      assert.equal(state.verified, 1);

      yield* report(pinned, on);
      assert.equal(state.verified, 1, "an event right after the failure does not check again");
      // The wait grows with each failure, but an event 15 minutes later always checks again.
      for (let hour = 0; hour < 3; hour++) {
        const before = state.verified;
        for (let event = 0; event < 60; event++) {
          yield* TestClock.adjust("1 minute");
          yield* report(pinned, on);
        }
        assert.isAtMost(state.verified - before, hour === 0 ? 8 : 4);
        assert.isAtLeast(state.verified - before, 4);
      }
      assert.deepEqual(yield* saved, []);

      state.signedIn = fixtureKey;
      yield* TestClock.adjust("15 minutes");
      const verified = state.verified + 1;
      yield* Effect.all([report(pinned, on), report(pinned, on)], { concurrency: "unbounded" });
      assert.deepEqual(yield* saved, [[fixtureKey, "on"]]);
      yield* TestClock.adjust("1 hour");
      yield* report(pinned, rejected("org_level_disabled"));
      assert.deepEqual(yield* saved, [[fixtureKey, "off"]]);
      assert.equal(state.verified, verified, "one check for both events, and none afterwards");
    }).pipe(Effect.provide(memory)),
  );

  it.effect("checks again after the first check timed out", () =>
    Effect.gen(function* () {
      let checks = 0;
      const { learner, report, saved } = yield* learning({
        settings: fleetSettings,
        verify: () => Effect.suspend(() => (checks++ ? Effect.succeed(fixtureKey) : Effect.never)),
      });
      const pinned = { name: "pinned" };
      yield* learner.bind(pinned);
      yield* TestClock.adjust("7 minutes");
      yield* report(pinned, on);
      assert.deepEqual(yield* saved, [[fixtureKey, "on"]]);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("uses the account a fleet launcher or Auto opened with", () =>
    Effect.gen(function* () {
      const { learner, report, saved, state } = yield* learning({ settings: fleetSettings });
      const pinned = { name: "pinned" };
      yield* learner.bind(pinned);
      yield* report(pinned, rejected("org_level_disabled"));
      // The alias moved to another account, but this process still holds its first token.
      state.signedIn = otherKey;
      yield* report(pinned, on);
      assert.deepEqual(yield* saved, [[fixtureKey, "on"]]);
      assert.equal(state.verified, 1);

      const auto = { name: "auto", auto: otherKey };
      yield* learner.bind(auto);
      yield* report(auto, rejected("org_level_disabled"));
      assert.sameDeepMembers(yield* saved, [
        [fixtureKey, "on"],
        [otherKey, "off"],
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
      const early = yield* learner.learn(slow, on);
      yield* TestClock.adjust("1 minute");
      yield* store.record({ accountKey: fixtureKey, state: "off", observedAt: 30_000 });
      yield* Deferred.succeed(verified, fixtureKey);
      yield* Fiber.join(early);
      assert.deepEqual(yield* saved, [[fixtureKey, "off"]]);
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
      const layer = yield* gates(() => claudeObservedPaidSafety(usage, 0));
      yield* Effect.gen(function* () {
        yield* billingMigration;
        if (scenario.reported !== "nothing") yield* report(scenario.reported as ReportedBilling, 0);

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

        // A failed read says nothing about a worker that already runs.
        assert.equal(yield* workerStale, scenario.outcome === "billing" ? undefined : !admitted);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const GATES = {
    selection: Effect.result(select).pipe(Effect.map(({ _tag }) => _tag === "Success")),
    preview: preview.pipe(Effect.map(({ eligible }) => eligible)),
    "the check before a prompt": promptCheck(USAGE["verified off"]).pipe(
      Effect.map((refusal) => refusal === undefined),
    ),
    "the running-worker check": workerStale.pipe(Effect.map((stale) => stale === false)),
  };
  const minute = 60_000;

  // Each gate starts from the saved report, so none passes because another cleared it first.
  it.effect.each(
    (Object.keys(GATES) as (keyof typeof GATES)[]).flatMap((gate) => [
      { gate, order: "newer than", reported: 9, checked: 10, admitted: true },
      { gate, order: "as old as", reported: 10, checked: 10, admitted: false },
      { gate, order: "older than", reported: 10, checked: 9, admitted: false },
    ]),
  )("$gate: a live check that finds extra usage off, $order a report that it is on", (scenario) =>
    Effect.gen(function* () {
      const layer = yield* gates(() => live("verified off", scenario.checked * minute));
      yield* Effect.gen(function* () {
        yield* billingMigration;
        yield* TestClock.adjust("10 minutes");
        yield* report("on", scenario.reported * minute);
        assert.equal(yield* GATES[scenario.gate], scenario.admitted);
        // Only a launch may change what is saved.
        const launches =
          scenario.gate === "selection" || scenario.gate === "the check before a prompt";
        assert.equal(yield* held, scenario.admitted && launches ? undefined : "on");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("starts a launcher that cannot read billing once a sibling finds it off", () =>
    Effect.gen(function* () {
      const siblings = ["setup token", "verified off"];
      const layer = yield* gates((index) => live(siblings[index]!, minute), ["fixture", "fixture"]);
      yield* Effect.gen(function* () {
        yield* billingMigration;
        yield* TestClock.adjust("1 minute");
        yield* report("on", 0);
        assert.deepEqual(
          (yield* preview).billingSafety?.map((row) => [row.decision, row.paidOnVeto]),
          [
            ["unreported", false],
            ["verified_off", false],
          ],
        );
        yield* select;
        assert.isUndefined(yield* promptCheck(USAGE["setup token"]));

        yield* report("on", minute + 1);
        assert.equal(yield* promptCheck(USAGE["setup token"]), "paid_on", "a newer report");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a report while any launcher on the account finds extra usage on", () =>
    Effect.gen(function* () {
      const siblings = ["verified off", "verified on"];
      const layer = yield* gates((index) => live(siblings[index]!, minute), ["fixture", "fixture"]);
      yield* Effect.gen(function* () {
        yield* billingMigration;
        yield* TestClock.adjust("1 minute");
        yield* report("on", 0);
        assert.equal((yield* Effect.flip(select)).reason, "paid_usage_enabled");
        assert.equal(yield* held, "on");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses when a report arrives while the check before a prompt runs", () =>
    Effect.gen(function* () {
      const layer = yield* gates(() => live("verified off", 0));
      yield* Effect.gen(function* () {
        yield* billingMigration;
        const { billing } = yield* RoutingPolicyStore;
        const during = TestClock.adjust("1 second").pipe(
          Effect.andThen(
            billing.record({ accountKey: fixtureKey, state: "on", observedAt: 1_000 }),
          ),
          Effect.orDie,
        );
        assert.equal(yield* promptCheck(USAGE["verified off"], during), "paid_on");
        assert.equal(yield* held, "on");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { saved: "on", stale: true },
    { saved: "limited", stale: true },
    { saved: "off", stale: undefined },
    { saved: "nothing", stale: undefined },
  ])("reports $stale for a running worker whose own check failed with $saved saved", (scenario) =>
    Effect.gen(function* () {
      const layer = yield* gates(() => "probeError");
      yield* Effect.gen(function* () {
        yield* billingMigration;
        if (scenario.saved !== "nothing") yield* report(scenario.saved as ReportedBilling, 0);
        assert.equal(yield* workerStale, scenario.stale);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("gives no answer for that worker once a sibling finds extra usage off", () =>
    Effect.gen(function* () {
      const layer = yield* gates(
        (index) => (index === 0 ? "probeError" : live("verified off", minute)),
        ["fixture", "fixture"],
      );
      yield* Effect.gen(function* () {
        yield* billingMigration;
        yield* TestClock.adjust("1 minute");
        yield* report("on", 0);
        const stale = yield* startWorker;
        assert.isUndefined(yield* stale);
        yield* report("on", minute);
        assert.isTrue(yield* stale);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("vetoes every alias of an account Claude reported on, for a day", () =>
    Effect.gen(function* () {
      const layer = yield* gates(() => live("setup token"), ["fixture", "fixture", "other"]);
      yield* Effect.gen(function* () {
        yield* billingMigration;
        const store = yield* RoutingPolicyStore;
        yield* store.billing.record({ accountKey: fixtureKey, state: "on", observedAt: 0 });
        const vetoed = yield* preview;
        assert.deepEqual(
          vetoed.billingSafety?.map((row) => [row.instanceId, row.decision, row.paidOnVeto]),
          [
            ["claudeAgent", "on", true],
            ["claudeAgent_1", "on", true],
            ["claudeAgent_2", "unreported", false],
          ],
        );
        assert.equal((yield* select).binding.digest, otherKey);
        yield* store.billing.record({ accountKey: otherKey, state: "on", observedAt: 0 });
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
      const layer = yield* gates(() => live("setup token"));
      yield* Effect.gen(function* () {
        yield* billingMigration;
        const store = yield* RoutingPolicyStore;
        const offer = claudeAutoOfferRefusal({
          digest: fixtureKey,
          model,
          usageAccess: Effect.succeed(true),
          store,
        });
        assert.isUndefined(yield* offer);
        yield* store.billing.record({ accountKey: fixtureKey, state: "on", observedAt: 0 });
        assert.equal(yield* offer, "paid_on");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
