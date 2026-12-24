/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- constructs the synthetic fleet identity hash.
import * as NodeCrypto from "node:crypto";

import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { accountIdentityDigest } from "./accountBinding.ts";
import { assert, it } from "@effect/vitest";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { expect, vi } from "vite-plus/test";

import { BUNDLED_CLAUDE_MODEL_CATALOG } from "../../provider/ClaudeModelCatalog.ts";
import { claudeRateLimitEventToUpdate } from "../../provider/claudeUsageLimits.ts";
import {
  claudeAutoAccountIdentity,
  claudeCompanionVeto,
  observeClaudeNativeAccount,
  verifyClaudeAutoIdentity,
} from "./claudeEvidence.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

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
