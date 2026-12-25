/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- constructs the synthetic fleet identity hash.
import * as NodeCrypto from "node:crypto";

import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
import * as Queue from "effect/Queue";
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
import policyMigration from "../persistence/Migrations/187_JonesAccountRoutingPolicies.ts";
import limitMigration from "../persistence/Migrations/201_JonesReactiveAccountLimits.ts";
import billingMigration from "../persistence/Migrations/212_JonesClaudeBillingReadings.ts";
import * as RoutingControl from "./AccountRoutingControlService.ts";
import { accountIdentityDigest } from "./accountBinding.ts";
import { makeAccountBindingStore } from "./accountBindingStore.ts";
import { linkAccounts } from "./accountLinks.ts";
import {
  claudeReportedBilling,
  makeClaudeBillingLearner,
  makeClaudeBillingStore,
} from "./claudeBilling.ts";
import {
  checkClaudeAutoAccount,
  claudeAutoAccountIdentity,
  claudeAutoAllowanceRefusal,
  claudeAutoOfferRefusal,
  claudeCompanionVeto,
  claudeObservedPaidSafety,
  observeClaudeNativeAccount,
  verifyClaudeAutoIdentity,
} from "./claudeEvidence.ts";
import {
  claudeEmailDigest,
  claudeFleetSignInMessage,
  claudeReceiptIdentity,
} from "./claudeFleetIdentity.ts";
import {
  claudeFleetHost,
  claudeLaunchFixture,
  claudeRoutingLayer,
  fleetOwner,
} from "./claudeLaunch.testkit.ts";
import type { ReportedBilling } from "./policy.ts";
import { rejection } from "./reactiveAccountLimits.ts";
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
        const evidence = yield* probe;
        if (typeof evidence === "string") assert.fail(evidence);
        const now = yield* Clock.currentTimeMillis;
        assert.deepEqual(evidence.billingSafety(now), { status: "verified_off" });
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
          assert.equal(yield* probe, "usageAccessOff");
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
      const matched = yield* observe;
      assert.equal(matched.allowance?.status, "eligible");
      assert.deepEqual(matched.billing, { status: "unknown", attestationAllowed: true });
      const veto = claudeCompanionVeto(
        { ...launch, settings, cwd: home },
        accountIdentityDigest("claudeAgent", verified!),
        model,
        Effect.succeed(true),
      ).pipe(
        Effect.provideService(HostProcess.Environment, { HOME: home }),
        Effect.provideService(HostProcess.Hostname, hostname),
      );
      assert.isUndefined(yield* veto);
      paid = true;
      assert.equal(yield* veto, "paid_on");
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

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "fleet accounts without a full local record",
  () => {
    const key = (identity: string) => accountIdentityDigest("claudeAgent", identity);
    const receiptIdentity = claudeReceiptIdentity(claudeEmailDigest(fleetOwner.email));
    const receiptKey = key(receiptIdentity);
    const recordIdentity = claudeAutoAccountIdentity(
      fleetOwner.workspaceId,
      fleetOwner.email,
      fleetOwner.organization,
    )!;
    const recordKey = key(recordIdentity);
    const setupToken = {
      rate_limits_available: false,
      rate_limits: null,
    } as unknown as Parameters<typeof claudeObservedPaidSafety>[0];
    type Host = Effect.Success<ReturnType<typeof claudeFleetHost>>;

    const onFleet = <A, E>(
      options: Parameters<typeof claudeFleetHost>[0],
      body: (
        host: Host,
      ) => Effect.Effect<A, E, Layer.Success<Host["layer"]> | NodeServices.NodeServices>,
    ) =>
      Effect.gen(function* () {
        const host = yield* claudeFleetHost(options);
        return yield* Effect.gen(function* () {
          yield* clientLaunchMigration;
          yield* bindingMigration;
          yield* policyMigration;
          yield* limitMigration;
          yield* billingMigration;
          return yield* body(host);
        }).pipe(Effect.provide(host.layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

    const selectFleet = (excludedAccountDigest?: string) =>
      Effect.gen(function* () {
        return yield* selectAutoAccount({
          projectId: ProjectId.make("synthetic"),
          modelSelection: { family: "claudeAgent", model: fleetOwner.model },
          runtimeMode: "full-access",
          routingPolicyStore: yield* RoutingPolicyStore,
          ...(excludedAccountDigest === undefined ? {} : { excludedAccountDigest }),
        });
      });

    const previewFleet = Effect.gen(function* () {
      const control = yield* RoutingControl.AccountRoutingControlService;
      return yield* control.preview({
        family: "claudeAgent",
        projectId: ProjectId.make("synthetic"),
        model: fleetOwner.model,
      });
    });

    /** The check a bound thread makes against its running Claude. */
    const check = (host: Host, digest: string, account = host.state.launcher) =>
      checkClaudeAutoAccount({
        ...host.launch,
        binaryPath: host.launch.settings.binaryPath,
        usageAccess: Effect.succeed(true),
        account,
        digest,
      }).pipe(host.onHost);

    /** Both checks before a prompt is offered. */
    const refusals = (host: Host, digest: string) =>
      Effect.gen(function* () {
        const guard = {
          launch: host.launch,
          digest,
          model: fleetOwner.model,
          usageAccess: Effect.succeed(true),
          store: yield* RoutingPolicyStore,
        };
        return [
          yield* claudeAutoAllowanceRefusal({ ...guard, readUsage: Effect.succeed(setupToken) }),
          yield* claudeAutoOfferRefusal(guard),
        ];
      }).pipe(host.onHost);

    it.live("Auto selects an account that was only ever given a setup token", () =>
      onFleet({}, (host) =>
        Effect.gen(function* () {
          const { binding } = yield* selectFleet();
          assert.equal(binding.instanceId, "claudeAgent");
          assert.equal(binding.digest, receiptKey);
          assert.isTrue(yield* check(host, binding.digest));
          assert.deepEqual(yield* refusals(host, binding.digest), [undefined, undefined]);
        }),
      ),
    );

    it("pins both kinds of key, because threads, policies and billing readings are saved by them", () => {
      assert.equal(recordKey, "6cb8ac0e8840b145cd9e5d8bcb7b20249639b5c8a7313e64597c3169380cafcd");
      assert.equal(receiptKey, "5296791ed914b32a5775acfb6e1a74fa37fbb425183983b3d3b6dcb09a6d56e0");
      assert.equal(
        claudeEmailDigest(" Synthetic@Example.INVALID "),
        claudeEmailDigest(fleetOwner.email),
      );
    });

    it.live("names an account the same under every alias, home and host", () =>
      Effect.gen(function* () {
        const seen = [];
        for (const options of [{}, { alias: "other", hostname: "synthetic-second-host" }]) {
          const observed = yield* onFleet(options, (host) => host.observe());
          seen.push(typeof observed === "string" ? observed : observed.accountIdentity);
        }
        assert.deepEqual(seen, [receiptIdentity, receiptIdentity]);
        const other = yield* onFleet({}, (host) =>
          host
            .writeReceipt(claudeEmailDigest("other@example.invalid"))
            .pipe(Effect.andThen(host.observe())),
        );
        assert.notPropertyVal(other, "accountIdentity", receiptIdentity);
      }),
    );

    const record = (oauthAccount: unknown) => JSON.stringify({ oauthAccount });
    const owner = {
      organizationUuid: fleetOwner.workspaceId,
      organizationName: fleetOwner.organization,
      emailAddress: fleetOwner.email,
    };
    const { organizationName: _name, ...withoutOrganization } = owner;
    const other = "other@example.invalid";
    const accepts = (name: string, saved: string, expected: string) => ({
      name,
      saved,
      expected,
      launcher: {},
      receiver: undefined as string | undefined,
    });
    const refuses = (
      name: string,
      given: { readonly saved?: string; readonly launcher?: object; readonly receiver?: string },
    ) => ({ ...accepts(name, "{}", "identityUnverified"), ...given });
    it.live.each([
      accepts("a complete record", record(owner), recordIdentity),
      accepts("no organization name", record(withoutOrganization), receiptIdentity),
      accepts("a blank email", record({ ...owner, emailAddress: " " }), receiptIdentity),
      accepts("a null record", record(null), receiptIdentity),
      accepts("a file with no record", "{}", receiptIdentity),
      refuses("a partial record for someone else", {
        saved: record({ ...withoutOrganization, emailAddress: other }),
      }),
      refuses("a complete record for someone else", {
        saved: record({ ...owner, emailAddress: other }),
      }),
      refuses("a launcher signed in as someone else", { launcher: { email: other } }),
      refuses("a launcher in another organization than its partial record", {
        saved: record({ organizationName: fleetOwner.organization }),
        launcher: { organization: "Another Organization" },
      }),
      refuses("a launcher on an API key", { launcher: { apiKeySource: "user" } }),
      refuses("another API provider", { launcher: { apiProvider: "bedrock" } }),
      refuses("a failing receiver", { receiver: "exit 1" }),
      accepts("a corrupt file", "{", "identityMissing"),
      accepts("a field of the wrong type", record({ emailAddress: 7 }), "identityMissing"),
    ])("reads $name", ({ saved, launcher, receiver, expected }) =>
      onFleet({}, (host) =>
        Effect.gen(function* () {
          yield* host.writeRecord(saved);
          if (receiver !== undefined) yield* host.writeReceiver(receiver);
          Object.assign(host.state.launcher, launcher);
          const observed = yield* host.observe();
          assert.equal(
            typeof observed === "string" ? observed : observed.accountIdentity,
            expected,
          );
          for (const [identity, digest] of [
            [receiptIdentity, receiptKey],
            [recordIdentity, recordKey],
          ] as const) {
            // A complete record still answers to the key its account had without one.
            const answers =
              expected === identity || (expected === recordIdentity && digest === receiptKey);
            assert.equal(yield* check(host, digest), answers);
          }
        }),
      ),
    );

    it.live("still needs a full record from an account outside the fleet, and asks nothing", () =>
      onFleet({}, (host) =>
        Effect.gen(function* () {
          const settings = { ...host.launch.settings, binaryPath: host.nativeBinary };
          for (const saved of ["{}", record(withoutOrganization)]) {
            yield* host.writeRecord(saved);
            assert.equal(yield* host.observe({ settings }), "identityMissing");
          }
          assert.equal(host.query.mock.calls.length, 0);
        }),
      ),
    );

    it.live("keeps threads, paid readings and limits when the full record appears later", () =>
      onFleet({}, (host) =>
        Effect.gen(function* () {
          const store = yield* RoutingPolicyStore;
          const sql = yield* SqlClient.SqlClient;
          const family = ProviderDriverKind.make("claudeAgent");
          const start = yield* Clock.currentTimeMillis;
          const { binding } = yield* selectFleet();
          const thread = {
            id: ThreadId.make("bound"),
            projectId: ProjectId.make("synthetic"),
            modelSelection: { instanceId: binding.instanceId, model: fleetOwner.model },
            runtimeMode: "full-access" as const,
            worktreePath: null,
          };
          yield* makeAccountBindingStore(sql, makeJonesTablePresence(sql)).commit(binding, [
            { threadId: thread.id, payload: thread },
          ]);
          yield* store.billing.record({ accountKey: receiptKey, state: "on", observedAt: start });

          yield* host.writeFullRecord;
          assert.isTrue(yield* check(host, receiptKey), "the bound thread keeps working");
          assert.isTrue(yield* check(host, recordKey));
          for (const digest of [receiptKey, recordKey])
            assert.deepEqual(yield* refusals(host, digest), ["paid_on", "paid_on"]);
          const vetoed = yield* previewFleet;
          assert.propertyVal(vetoed.billingSafety?.[0], "accountKey", recordKey);
          assert.propertyVal(vetoed.billingSafety?.[0], "paidOnVeto", true);
          assert.equal((yield* Effect.flip(selectFleet())).reason, "paid_usage_enabled");
          const control = yield* RoutingControl.AccountRoutingControlService;
          assert.propertyVal(yield* control.advisory(thread), "routingStale", true);

          // A newer reading under the new key replaces the one saved under the old key.
          const now = yield* Clock.currentTimeMillis;
          yield* store.billing.record({ accountKey: recordKey, state: "off", observedAt: now });
          for (const digest of [receiptKey, recordKey])
            assert.deepEqual(yield* refusals(host, digest), [undefined, undefined]);
          assert.equal((yield* selectFleet()).binding.digest, recordKey);
          assert.notPropertyVal(yield* control.advisory(thread), "routingStale", true);
          assert.equal((yield* Effect.flip(selectFleet(receiptKey))).code, "no_verified_account");

          yield* store.limits.record(
            rejection(family, receiptKey, now + 3_600_000, now, "five_hour")!,
          );
          for (const digest of [receiptKey, recordKey])
            assert.deepEqual(yield* refusals(host, digest), ["exhausted", "exhausted"]);
          assert.equal((yield* Effect.flip(selectFleet())).code, "no_available_allowance");
          for (const limit of yield* store.limits.read(family, now))
            yield* store.limits.clear(limit);

          yield* store.save(
            { schemaVersion: 1, family, agentPins: "honor", exclude: [receiptKey], rules: [] },
            0,
            now,
          );
          assert.equal((yield* previewFleet).candidates?.[0]?.reason, "excluded");
          assert.equal((yield* Effect.flip(selectFleet())).code, "no_verified_account");
        }),
      ),
    );

    it.effect("keeps a policy phase's progress under the key the policy names", () =>
      onFleet({}, () =>
        Effect.gen(function* () {
          const store = yield* RoutingPolicyStore;
          const family = ProviderDriverKind.make("claudeAgent");
          yield* store.save(
            {
              schemaVersion: 1,
              family,
              agentPins: "honor",
              exclude: [],
              rules: [
                {
                  id: "burn",
                  label: "Burn",
                  enabled: true,
                  onComplete: "hold",
                  phases: [
                    {
                      id: "one",
                      strategy: "ordered",
                      drainTo: "zero",
                      until: "allHitWeeklyZero",
                      whenStalled: "wait",
                      accounts: [receiptKey],
                    },
                  ],
                },
              ],
            },
            0,
            0,
          );
          yield* TestClock.adjust("1 minute");
          const reset = 86_400_000;
          const blocked = { status: "blocked", resetsAt: reset } as const;
          const window = {
            scope: "weekly" as const,
            usedPercent: 100,
            resetsAt: reset,
            durationMs: reset,
          };
          const spent = {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            accountIdentityDigest: recordKey,
            allowanceKey: fleetOwner.model,
            allowance: blocked,
            evidence: {
              observedAt: 60_000,
              windows: [window],
            },
          };
          const links = linkAccounts([{ key: recordKey, earlierKey: receiptKey }]);
          const complete = { reason: "ruleComplete" as const, nextReset: reset };
          for (const input of [
            { candidates: [spent], links },
            { candidates: [], links },
            // The account did not answer this time, so nothing leads to its current key.
            { candidates: [] },
          ])
            assert.deepEqual((yield* store.evaluate({ family, ...input })).decision, complete);
        }),
      ),
    );

    it.effect("treats a sibling that lacks the record as the same account", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        type Identities = NonNullable<Parameters<typeof claudeLaunchFixture>[3]>;
        const accounts = (...identities: Identities[number][]) => {
          const fixture = claudeLaunchFixture(
            root,
            fleetOwner.model,
            undefined,
            identities,
            () => ({
              status: "unknown",
              attestationAllowed: true,
            }),
          );
          return Effect.provide(claudeRoutingLayer(fixture.layer, fixture.providerInstances));
        };
        const full = { accountIdentity: recordIdentity, earlierIdentity: receiptIdentity };
        const bare = { accountIdentity: receiptIdentity, earlierIdentity: receiptIdentity };
        const vetoes = (accountKey: string) =>
          Effect.gen(function* () {
            yield* billingMigration;
            const { billing } = yield* RoutingPolicyStore;
            yield* billing.record({ accountKey, state: "on", observedAt: 0 });
            return (yield* previewFleet).billingSafety?.map((row) => row.paidOnVeto);
          });
        assert.deepEqual(yield* vetoes(recordKey).pipe(accounts(full, bare)), [true, true]);
        assert.deepEqual(yield* vetoes(receiptKey).pipe(accounts(full, bare)), [true, true]);

        // The sibling is preferred here. Its launcher can prove nothing but the receipt's key.
        const bound = yield* selectAutoAccount({
          projectId: ProjectId.make("synthetic"),
          modelSelection: { family: "claudeAgent", model: fleetOwner.model },
          runtimeMode: "full-access",
          preferredInstanceId: ProviderInstanceId.make("claudeAgent_1"),
        }).pipe(accounts(full, bare));
        assert.equal(bound.binding.instanceId, "claudeAgent_1");
        assert.equal(bound.binding.digest, receiptKey);

        // One email in two organizations: only a reading that names one of them singles it out.
        const second = { ...full, accountIdentity: "second organization" };
        assert.deepEqual(yield* vetoes(recordKey).pipe(accounts(full, second, bare)), [
          true,
          false,
          false,
        ]);
        assert.deepEqual(yield* vetoes(receiptKey).pipe(accounts(full, second, bare)), [
          true,
          true,
          true,
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect.each([true, false])(
      "reports a receiver that runs out of time as retryable, with a full record: %s",
      (complete) =>
        onFleet({}, (host) =>
          Effect.gen(function* () {
            if (complete) yield* host.writeFullRecord;
            host.state.receiverStalls = true;
            const late = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              Effect.gen(function* () {
                const running = yield* effect.pipe(Effect.forkChild({ startImmediately: true }));
                yield* Queue.take(host.stalls);
                yield* TestClock.adjust("10 seconds");
                return yield* Fiber.join(running);
              });
            assert.equal(yield* late(host.observe()), "probeTimeout");
            assert.equal(yield* late(check(host, complete ? recordKey : receiptKey)), "timeout");
            const refused = yield* late(Effect.flip(selectFleet()));
            // The launch saves every other refusal as final.
            assert.equal(refused.code, "verification_unavailable");
            assert.match(refused.message, /claudeAgent.*Nobody needs to sign in\. Retry the same/);
            assert.deepEqual((yield* late(previewFleet)).candidateDrops, [
              { instanceId: ProviderInstanceId.make("claudeAgent"), reason: "probeTimeout" },
            ]);

            host.state.receiverStalls = false;
            assert.equal((yield* selectFleet()).binding.instanceId, "claudeAgent");
          }),
        ),
    );

    it.live("reads a controller's usage companion for an account with a partial record", () =>
      onFleet({ role: "controller" }, (host) =>
        Effect.gen(function* () {
          yield* host.writeRecord(record(withoutOrganization));
          const veto = claudeCompanionVeto(
            host.launch,
            receiptKey,
            fleetOwner.model,
            Effect.succeed(true),
          ).pipe(host.onHost);
          assert.isUndefined(yield* veto);
          host.state.companionPaid = true;
          assert.equal(yield* veto, "paid_on");
          assert.equal((yield* Effect.flip(selectFleet())).reason, "paid_usage_enabled");
          host.state.companionEmail = other;
          assert.isUndefined(yield* veto, "someone else's usage says nothing about this account");
          assert.equal((yield* selectFleet()).binding.digest, receiptKey);
        }),
      ),
    );

    it("sends only a fleet account to the fleet's own sign-in", () => {
      assert.match(
        claudeFleetSignInMessage("/home/synthetic/bin/claude-fleet-umich") ?? "",
        /controller laptop with `auth-fleet login claude umich`/,
      );
      assert.isUndefined(claudeFleetSignInMessage("/usr/local/bin/claude"));
    });
  },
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
        digest: fixtureKey,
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
        assert.deepEqual([...(yield* store.read(400 * day))], [[fixtureKey, "off"]]);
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
        store.read(now).pipe(Effect.map((saved) => saved.get(fixtureKey)));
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
      state.signedIn = fixtureKey;
      yield* report(unverified, off);
      assert.deepEqual(yield* saved, [], "a later sign-in says nothing about this process");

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

  it.effect("uses the account a fleet launcher or Auto opened with", () =>
    Effect.gen(function* () {
      const { learner, report, saved, state } = yield* learning({ settings: fleetSettings });
      const pinned = { name: "pinned" };
      yield* learner.bind(pinned);
      yield* report(pinned, rejected("org_level_disabled"));
      // The alias moved to another account, but this process still holds its first token.
      state.signedIn = otherKey;
      yield* report(pinned, { status: "allowed", overageStatus: "allowed" });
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
      const early = yield* learner.learn(slow, { status: "allowed", overageStatus: "allowed" });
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
          { instanceId, digest: fixtureKey },
          [{ threadId: thread.id, payload: thread }],
        );
        if (scenario.reported !== "nothing")
          yield* store.billing.record({
            accountKey: fixtureKey,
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
      const layer = yield* gates(() => USAGE["setup token"]);
      yield* Effect.gen(function* () {
        yield* billingMigration;
        const store = yield* RoutingPolicyStore;
        const offer = claudeAutoOfferRefusal({
          digest: fixtureKey,
          model,
          usageAccess: Effect.succeed(true),
          store,
          launch: undefined,
        });
        assert.isUndefined(yield* offer);
        yield* store.billing.record({ accountKey: fixtureKey, state: "on", observedAt: 0 });
        assert.equal(yield* offer, "paid_on");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
