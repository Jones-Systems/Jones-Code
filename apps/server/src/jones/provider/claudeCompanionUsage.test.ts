/* oxlint-disable t3code/no-mock-soup-in-tests -- the SDK query is the process boundary; launchers and receiver are real scripts */
// oxlint-disable effecttsgo/node-builtin-import -- constructs the synthetic fleet identity hash.
import * as NodeCrypto from "node:crypto";

import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { limitsNotice } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import {
  checkClaudeProviderStatus,
  type ClaudeCapabilitiesProbe,
} from "../../provider/ClaudeProvider.ts";
import { makeClaudeCompanionUsage } from "./claudeCompanionUsage.ts";
import { makeClaudeFullCapabilitiesProbe } from "./claudeUsageProbe.full.ts";
import { checkClaudeUsageLimits } from "./claudeUsageProbe.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const hostname = "synthetic-fleet-host";
const owner = {
  email: "synthetic@example.invalid",
  organization: "Synthetic Organization",
  subscriptionType: "pro",
  tokenSource: "oauth",
  apiProvider: "firstParty",
} as const;
const setupToken: ClaudeCapabilitiesProbe = {
  email: undefined,
  subscriptionType: undefined,
  tokenSource: "CLAUDE_CODE_OAUTH_TOKEN",
  apiKeySource: undefined,
  apiProvider: "firstParty",
  slashCommands: [],
  usageCheckedAt: "1970-01-01T00:00:00.000Z",
  usage: { rate_limits_available: false, rate_limits: null },
};
const NOT_AVAILABLE = "Usage isn't available from this sign-in.";

/** A synthetic controller: a fleet launcher, its receiver and the companion it names. */
const makeFleet = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const tooling = path.join(home, ".local", "share", "host-tooling");
  const bin = path.join(tooling, "auth-fleet", "bin");
  const launcher = path.join(bin, "claude-fleet-default");
  const receiver = path.join(bin, "auth-fleet-node");
  const companion = path.join(home, "claude-native");
  const binding = path.join(tooling, "runtime", "auth-fleet-binding.json");
  const accountConfigPath = path.join(home, ".claude.json");
  yield* fs.makeDirectory(bin, { recursive: true });
  yield* fs.makeDirectory(path.dirname(binding));
  const receipt = JSON.stringify({
    state: "inspected",
    access_current: true,
    verified: true,
    identity_evidence: "owner_attested",
    credential_mode: "long_lived_token",
    unresolved_operation: null,
    identity: NodeCrypto.createHash("sha256").update(owner.email).digest("hex"),
  });
  for (const [file, script] of [
    [launcher, "printf '2.1.500 (Claude Code)\\n'"],
    [companion, "printf '2.1.500 (Claude Code)\\n'"],
    [receiver, `/bin/cat >/dev/null\nprintf '%s\\n' '${receipt}'`],
  ] as const) {
    yield* fs.writeFileString(file, `#!/bin/sh\n${script}\n`);
    yield* fs.chmod(file, 0o700);
  }
  const writeBinding = (role: "controller" | "node") =>
    fs
      .writeFileString(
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
              native_cli: companion,
            },
          ],
        }),
      )
      .pipe(Effect.andThen(fs.chmod(binding, 0o600)));
  yield* writeBinding("controller");
  yield* fs.writeFileString(
    accountConfigPath,
    JSON.stringify({
      oauthAccount: {
        organizationUuid: "fleet-org",
        organizationName: owner.organization,
        emailAddress: owner.email,
      },
    }),
  );

  const state = {
    allowed: true,
    revokeDuringRead: false,
    fails: false,
    email: owner.email as string,
    used: 20,
    reads: 0,
    credits: 0,
  };
  const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
    // Only the companion may be launched here: the setup token's own probe is supplied.
    assert.equal(options?.pathToClaudeCodeExecutable, companion);
    state.reads++;
    return {
      initializationResult: async () => {
        if (state.fails) throw new Error("synthetic companion failure");
        return { account: { ...owner, email: state.email }, commands: [], models: [] };
      },
      getSettings: async () => ({ effective: {}, sources: [] }),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
        if (state.revokeDuringRead) state.allowed = false;
        return {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 10, resets_at: "2026-12-25T01:00:00.000Z" },
            seven_day: { utilization: state.used, resets_at: "2026-12-30T01:00:00.000Z" },
          },
        };
      },
    } as unknown as ReturnType<typeof ClaudeSdk.query>;
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));

  const environment = { HOME: home };
  const usageAccess = Effect.sync(() => state.allowed);
  const lanes = Effect.fnUntraced(function* (binaryPath: string, probed = setupToken) {
    const services = yield* Effect.context<
      ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
    >();
    const settings = yield* decodeClaudeSettings({ binaryPath });
    const read = yield* makeClaudeCompanionUsage({
      settings,
      environment,
      cwd: home,
      configDir: path.join(home, ".claude"),
      usageAccess,
    });
    const identity = {
      readCompanionUsage: (capabilities: ClaudeCapabilitiesProbe) =>
        read(capabilities).pipe(
          Effect.provideContext(services),
          Effect.provideService(HostProcess.Environment, environment),
          Effect.provideService(HostProcess.Hostname, hostname),
        ),
      oauthTokenOverridesSavedSignIn: false,
      usageAccess,
      readOrganizationId: Effect.succeed("fleet-org"),
      readResetCredits: () =>
        Effect.sync(() => {
          state.credits++;
          return { availableCount: 1 };
        }),
      recordLimitNames: () => Effect.void,
    };
    const current: ServerProvider = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      status: "ready",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      checkedAt: "1970-01-01T00:00:00.000Z",
      version: "2.1.500",
      models: [],
      slashCommands: [],
      skills: [],
    };
    const full = yield* makeClaudeFullCapabilitiesProbe({
      ...identity,
      cacheKey: "fixture",
      probeCapabilities: Effect.succeed(probed),
      prepareModelRoutes: () => Effect.succeed(Effect.void),
    });
    return {
      usage: checkClaudeUsageLimits({
        ...identity,
        enabled: true,
        readCurrentSnapshot: Effect.succeed(current),
        probeCapabilities: Effect.succeed(probed),
        discardAccountCaches: full.discardAccountCaches,
      }),
      check: full
        .check(false, (probe) =>
          checkClaudeProviderStatus(
            settings,
            () => probe.capabilities as Effect.Effect<ClaudeCapabilitiesProbe | undefined>,
            environment,
            home,
            undefined,
            probe.captureLimitNames,
            probe.resetCredits,
          ),
        )
        .pipe(
          Effect.map(
            (result) =>
              result && { usageLimits: result.snapshot.usageLimits, usageScope: result.usageScope },
          ),
        ),
    };
  });
  return { state, launcher, ordinary: companion, writeBinding, lanes };
});

type Lanes = Effect.Success<ReturnType<Effect.Success<typeof makeFleet>["lanes"]>>;
/** Both lanes publish usage, so each case must hold for the refresh and for the full check. */
const publishedBy = Effect.fnUntraced(function* (lanes: Lanes) {
  const published = [yield* lanes.usage, yield* lanes.check];
  return published.map((result) => {
    const limits = result?.usageLimits;
    return (
      limits && {
        used: limits.windows.map(({ id, usedPercent }) => [id, usedPercent]),
        reason: limits.unavailable?.reason,
        notice: limitsNotice(limits),
        scope: result && "usageScope" in result ? result.usageScope : undefined,
      }
    );
  });
});
const both = <A>(value: A) => [value, value];

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("Claude companion usage", () => {
  const scoped = <A, E>(
    test: (
      fleet: Effect.Success<typeof makeFleet>,
    ) => Effect.Effect<
      A,
      E,
      ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
    >,
  ) => makeFleet.pipe(Effect.flatMap(test), Effect.scoped, Effect.provide(NodeServices.layer));
  const windows = (weekly: number) => [
    ["five_hour", 10],
    ["seven_day", weekly],
  ];
  const scope = JSON.stringify(["fleet-org", owner.email, owner.organization]);

  it.effect("shows the companion's windows for a setup token, at one read per interval", () =>
    scoped(
      Effect.fnUntraced(function* ({ state, launcher, lanes }) {
        const test = yield* lanes(launcher);
        const shown = (weekly: number) =>
          both({ used: windows(weekly), reason: undefined, notice: null, scope });
        assert.deepEqual(yield* publishedBy(test), shown(20));
        state.used = 60;
        assert.deepEqual(yield* publishedBy(test), shown(20));
        assert.equal(state.reads, 1);

        yield* TestClock.adjust("5 minutes");
        assert.deepEqual(yield* publishedBy(test), shown(60));
        assert.equal(state.reads, 2);
        assert.equal(state.credits, 0);
      }),
    ),
  );

  it.effect("says usage is unavailable when this computer has no companion", () =>
    scoped(
      Effect.fnUntraced(function* ({ state, launcher, writeBinding, lanes }) {
        yield* writeBinding("node");
        assert.deepEqual(
          yield* publishedBy(yield* lanes(launcher)),
          both({ used: [], reason: "unsupported", notice: NOT_AVAILABLE, scope: null }),
        );
        assert.equal(state.reads, 0);
      }),
    ),
  );

  it.effect("never shows a companion signed in to a different account", () =>
    scoped(
      Effect.fnUntraced(function* ({ state, launcher, lanes }) {
        const test = yield* lanes(launcher);
        yield* publishedBy(test);
        state.email = "different@example.invalid";
        yield* TestClock.adjust("5 minutes");
        assert.deepEqual(
          yield* publishedBy(test),
          both({
            used: [],
            reason: "unsupported",
            notice: "This account's usage sign-in couldn't be verified. It may be signed out.",
            // A null scope keeps the earlier bars from carrying over.
            scope: null,
          }),
        );
      }),
    ),
  );

  it.effect("reports a failing companion as a failed read, without retrying at once", () =>
    scoped(
      Effect.fnUntraced(function* ({ state, launcher, lanes }) {
        state.fails = true;
        const test = yield* lanes(launcher);
        assert.deepEqual(
          yield* publishedBy(test),
          both({ used: [], reason: "probeFailed", notice: "Could not read limits.", scope }),
        );
        assert.equal(state.reads, 1);
      }),
    ),
  );

  it.effect("publishes nothing when usage access is turned off during the read", () =>
    scoped(
      Effect.fnUntraced(function* ({ state, launcher, lanes }) {
        state.revokeDuringRead = true;
        const test = yield* lanes(launcher);
        assert.isUndefined(yield* test.usage);
        state.allowed = true;
        assert.isUndefined(yield* test.check);
        assert.equal(state.reads, 2);

        // With access off, nothing is launched at all.
        const [refreshed, checked] = yield* publishedBy(test);
        assert.equal(refreshed?.notice, NOT_AVAILABLE);
        assert.equal(checked?.notice, NOT_AVAILABLE);
        assert.equal(state.reads, 2);
      }),
    ),
  );

  it.effect("keeps the old wording for sign-ins without a subscription", () =>
    scoped(
      Effect.fnUntraced(function* ({ state, ordinary, lanes }) {
        const notices = Effect.fnUntraced(function* (probed: ClaudeCapabilitiesProbe) {
          const published = yield* publishedBy(yield* lanes(ordinary, probed));
          return published.map((shown) => shown?.notice);
        });
        assert.deepEqual(yield* notices(setupToken), both(NOT_AVAILABLE));
        for (const probed of [
          { ...setupToken, tokenSource: undefined, apiKeySource: "ANTHROPIC_API_KEY" },
          { ...setupToken, apiProvider: "bedrock" as const },
          { ...setupToken, tokenSource: "claude.ai", subscriptionType: "free" },
        ])
          assert.deepEqual(
            yield* notices(probed),
            both("This account has no subscription limits."),
          );
        assert.equal(state.reads, 0);
      }),
    ),
  );
});
