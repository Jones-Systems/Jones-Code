/* oxlint-disable t3code/no-mock-soup-in-tests -- the SDK query is the process boundary; launchers and receiver are real scripts */
// oxlint-disable effecttsgo/node-builtin-import -- constructs the synthetic fleet identity hash.
import * as NodeCrypto from "node:crypto";

import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderResetCredits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { limitsNotice } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import {
  checkClaudeProviderStatus,
  type ClaudeCapabilitiesProbe,
} from "../../provider/ClaudeProvider.ts";
import { claudeResetCreditsToContract } from "../../provider/claudeResetCredits.ts";
import { claudeUsageResponseToLimits } from "../../provider/claudeUsageLimits.ts";
import { makeClaudeCompanionUsage } from "./claudeCompanionUsage.ts";
import { claudeResetAccount } from "./claudeResetAccount.ts";
import { codexResetAccount } from "./codex/codexResetAccount.ts";
import { makeCodexResets } from "./codex/codexResets.testkit.ts";
import { makeClaudeFullCapabilitiesProbe } from "./claudeUsageProbe.full.ts";
import { captureClaudeUsageLogin, checkClaudeUsageLimits } from "./claudeUsageProbe.ts";
import { makeResetClaims } from "./resetClaims.ts";
import { showUnconfirmedResets } from "./unconfirmedResets.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const measuredAt = "2026-06-10T00:00:00.000Z";

const signedIn = (overrides: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  status: "ready",
  enabled: true,
  installed: true,
  auth: { status: "authenticated" },
  checkedAt: measuredAt,
  version: "2.0.0",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

/** A saved Claude sign-in: a subscription with no API key behind it. */
const savedSignIn: ClaudeCapabilitiesProbe = {
  email: "a@example.com",
  subscriptionType: "pro",
  tokenSource: "oauth",
  apiKeySource: undefined,
  apiProvider: "firstParty",
  slashCommands: [],
  usageCheckedAt: measuredAt,
  usage: {
    rate_limits_available: true,
    rate_limits: { five_hour: { utilization: 33, resets_at: "2026-06-10T05:00:00.000Z" } },
  },
};
const measured = claudeUsageResponseToLimits({
  checkedAt: measuredAt,
  response: savedSignIn.usage!,
}).limits;

interface Scenario {
  readonly organization: string | undefined;
  /** The organization Claude writes while the SDK probe is running. */
  readonly duringProbe?: { readonly organization: string | undefined };
  /** The organization Claude writes while the reset credits are being read. */
  readonly duringCredits?: { readonly organization: string | undefined };
  readonly capabilities?: ClaudeCapabilitiesProbe;
  readonly probeFails?: boolean;
  readonly oauthTokenOverridesSavedSignIn?: boolean;
  readonly enabled?: boolean;
  readonly current?: ServerProvider;
  /** Usage access is revoked while the organization read with this 1-based number runs. */
  readonly revokeAccessDuringOrganizationRead?: number;
}

const resetCredits = { availableCount: 2 };

class ProbeFailed extends Schema.TaggedError<ProbeFailed>()("ProbeFailed", {}) {}

type Checked = Effect.Success<ReturnType<typeof checkClaudeUsageLimits>>;
const limitsOf = (result: Checked) => result?.usageLimits;
const authOf = (result: Checked) => (result && "auth" in result ? result.auth : undefined);
const scopeOf = (result: Checked) =>
  result && "usageScope" in result ? result.usageScope : undefined;

/** Runs the probe with the organization file under the scenario's control. */
const check = (scenario: Scenario) =>
  Effect.gen(function* () {
    const organization = yield* Ref.make(scenario.organization);
    const discarded = yield* Ref.make(0);
    const recorded = yield* Ref.make(0);
    const creditReads = yield* Ref.make(0);
    const probes = yield* Ref.make(0);
    const usageAccess = yield* Ref.make(true);
    const organizationReads = yield* Ref.make(0);

    const result = yield* checkClaudeUsageLimits({
      enabled: scenario.enabled ?? true,
      readCurrentSnapshot: Effect.succeed(scenario.current ?? signedIn()),
      probeCapabilities: Ref.update(probes, (count) => count + 1).pipe(
        Effect.andThen(
          scenario.duringProbe
            ? Ref.set(organization, scenario.duringProbe.organization)
            : Effect.void,
        ),
        Effect.andThen(
          scenario.probeFails
            ? Effect.fail(new ProbeFailed())
            : Effect.succeed(scenario.capabilities ?? savedSignIn),
        ),
      ),
      oauthTokenOverridesSavedSignIn: scenario.oauthTokenOverridesSavedSignIn ?? false,
      usageAccess: Ref.get(usageAccess),
      readOrganizationId: Ref.updateAndGet(organizationReads, (count) => count + 1).pipe(
        Effect.flatMap((read) =>
          read === scenario.revokeAccessDuringOrganizationRead
            ? Ref.set(usageAccess, false)
            : Effect.void,
        ),
        Effect.andThen(Ref.get(organization)),
      ),
      recordLimitNames: () => Ref.update(recorded, (count) => count + 1),
      readResetCredits: () =>
        Ref.update(creditReads, (count) => count + 1).pipe(
          Effect.andThen(
            scenario.duringCredits
              ? Ref.set(organization, scenario.duringCredits.organization)
              : Effect.void,
          ),
          Effect.as(resetCredits),
        ),
      discardAccountCaches: Ref.update(discarded, (count) => count + 1),
    });

    const recordedBeforeCommit = yield* Ref.get(recorded);
    yield* (result && "onCommit" in result ? result.onCommit : undefined) ?? Effect.void;
    return {
      result,
      discarded: yield* Ref.get(discarded),
      recorded: yield* Ref.get(recorded),
      recordedBeforeCommit,
      creditReads: yield* Ref.get(creditReads),
      probes: yield* Ref.get(probes),
    };
  });

describe("checkClaudeUsageLimits", () => {
  it.effect("pairs usage with the organization it was measured under", () =>
    Effect.gen(function* () {
      const outcome = yield* check({ organization: "org-a" });
      assert.deepStrictEqual(limitsOf(outcome.result), { ...measured, resetCredits });
      assert.deepStrictEqual(authOf(outcome.result), {
        email: "a@example.com",
        workspaceId: "org-a",
      });
      assert.strictEqual(outcome.discarded, 0);
      assert.strictEqual(outcome.recordedBeforeCommit, 0);
      assert.strictEqual(outcome.recorded, 1);
    }),
  );

  it.effect("discards usage when another organization signs in during the probe", () =>
    Effect.gen(function* () {
      const outcome = yield* check({
        organization: "org-a",
        duringProbe: { organization: "org-b" },
      });
      // The usage was measured for org-a and the file now says org-b: publishing it for either
      // account would be wrong, so it is dropped and the next refresh measures org-b.
      assert.isUndefined(outcome.result);
      assert.strictEqual(outcome.discarded, 0);
      assert.strictEqual(outcome.recorded, 0);
      assert.strictEqual(outcome.creditReads, 0);
    }),
  );

  it.effect("treats an organization appearing or disappearing during the probe as a change", () =>
    Effect.gen(function* () {
      const appeared = yield* check({
        organization: undefined,
        duringProbe: { organization: "org-b" },
      });
      assert.isUndefined(appeared.result);
      assert.strictEqual(appeared.discarded, 0);

      const disappeared = yield* check({
        organization: "org-a",
        duringProbe: { organization: undefined },
      });
      assert.isUndefined(disappeared.result);
      assert.strictEqual(disappeared.discarded, 0);
    }),
  );

  it.effect("discards usage when the organization changes while reset credits are read", () =>
    Effect.gen(function* () {
      const outcome = yield* check({
        organization: "org-a",
        duringCredits: { organization: "org-b" },
      });
      // The credits belong to whichever sign-in was current when the token was read.
      assert.isUndefined(outcome.result);
      assert.strictEqual(outcome.discarded, 0);
      assert.strictEqual(outcome.recorded, 0);
      assert.strictEqual(outcome.creditReads, 1);
    }),
  );

  it.effect("skips credits when the organization stays missing", () =>
    Effect.gen(function* () {
      const outcome = yield* check({ organization: undefined });
      assert.deepStrictEqual(limitsOf(outcome.result), measured);
      assert.deepStrictEqual(authOf(outcome.result), { email: "a@example.com" });
      assert.strictEqual(outcome.creditReads, 0);
    }),
  );

  it.effect("ignores the saved organization when an environment token replaces the sign-in", () =>
    Effect.gen(function* () {
      const outcome = yield* check({
        organization: "org-a",
        duringProbe: { organization: "org-b" },
        oauthTokenOverridesSavedSignIn: true,
      });
      // The file's organization is not the account that was probed, so its change cannot matter
      // and must not be attributed to the usage.
      assert.deepStrictEqual(limitsOf(outcome.result), measured);
      assert.deepStrictEqual(authOf(outcome.result), { email: "a@example.com" });
      assert.strictEqual(outcome.creditReads, 0);
    }),
  );

  it.effect("ignores the saved organization for an API key", () =>
    Effect.gen(function* () {
      const outcome = yield* check({
        organization: "org-a",
        duringProbe: { organization: "org-b" },
        capabilities: { ...savedSignIn, apiKeySource: "environment" },
      });
      assert.deepStrictEqual(limitsOf(outcome.result), measured);
      assert.deepStrictEqual(authOf(outcome.result), { email: "a@example.com" });
    }),
  );

  it.effect("reports a failed probe without identity or an organization check", () =>
    Effect.gen(function* () {
      const outcome = yield* check({
        organization: "org-a",
        duringProbe: { organization: "org-b" },
        probeFails: true,
      });
      assert.strictEqual(limitsOf(outcome.result)?.unavailable?.reason, "probeFailed");
      assert.isUndefined(authOf(outcome.result));
      assert.strictEqual(outcome.discarded, 0);
    }),
  );

  it.effect("reports another organization seen by a failed probe instead of the previous one", () =>
    Effect.gen(function* () {
      const previous = signedIn({
        auth: { status: "authenticated", email: "a@example.com", workspaceId: "org-a" },
      });
      const switched = yield* check({ organization: "org-b", probeFails: true, current: previous });
      assert.strictEqual(limitsOf(switched.result)?.unavailable?.reason, "probeFailed");
      assert.deepStrictEqual(authOf(switched.result), { workspaceId: "org-b" });
      assert.isNull(scopeOf(switched.result));
      assert.strictEqual(switched.discarded, 1);

      // An organization that moves again during the probe was not observed reliably.
      const moved = yield* check({
        organization: "org-b",
        duringProbe: { organization: "org-c" },
        probeFails: true,
        current: previous,
      });
      assert.isUndefined(moved.result);

      const revoked = yield* check({
        organization: "org-b",
        probeFails: true,
        current: previous,
        revokeAccessDuringOrganizationRead: 2,
      });
      assert.isUndefined(revoked.result);

      const same = yield* check({ organization: "org-a", probeFails: true, current: previous });
      assert.strictEqual(limitsOf(same.result)?.unavailable?.reason, "probeFailed");
      assert.isUndefined(authOf(same.result));
      assert.isUndefined(scopeOf(same.result));
      assert.strictEqual(same.discarded, 0);
    }),
  );

  it.effect("publishes no saved workspace when usage access is revoked during the last read", () =>
    Effect.gen(function* () {
      const { usage: _usage, ...withoutUsage } = savedSignIn;
      const outcome = yield* check({
        organization: "org-a",
        capabilities: withoutUsage,
        revokeAccessDuringOrganizationRead: 2,
      });
      assert.isUndefined(outcome.result);
      assert.strictEqual(outcome.recorded, 0);
    }),
  );

  it.effect("keeps the identity of a probe that returned no usage", () =>
    Effect.gen(function* () {
      const { usage: _usage, ...withoutUsage } = savedSignIn;
      const outcome = yield* check({ organization: "org-a", capabilities: withoutUsage });
      assert.strictEqual(limitsOf(outcome.result)?.unavailable?.reason, "probeFailed");
      assert.deepStrictEqual(authOf(outcome.result), {
        email: "a@example.com",
        workspaceId: "org-a",
      });
      assert.strictEqual(outcome.recorded, 0);
    }),
  );

  it.effect("discards cached results when the probed account differs from the snapshot's", () =>
    Effect.gen(function* () {
      const outcome = yield* check({
        organization: "org-a",
        current: signedIn({ auth: { status: "authenticated", email: "other@example.com" } }),
      });
      assert.strictEqual(outcome.discarded, 1);
      assert.strictEqual(limitsOf(outcome.result)?.resetCredits?.availableCount, 2);
    }),
  );

  it.effect("does not probe when usage limits are disabled", () =>
    Effect.gen(function* () {
      const outcome = yield* check({ organization: "org-a", enabled: false });
      assert.isUndefined(outcome.result);
      assert.strictEqual(outcome.probes, 0);
    }),
  );
});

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

const decodeResetClaim = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ grant_id: Schema.String, request_id: Schema.String })),
);

/** Claude's replies when it used a reset but nobody can tell, and when it used none. */
const LOST = {
  "loses the answer": [504, {}],
  "can't confirm it": [200, { result: "unavailable" }],
} as const;
const REFUSED = {
  "never gets it": [502, {}],
  "rate limits": [429, {}],
  "signs out": [401, {}],
  "cools down": [200, { result: "cooldown" }],
  "has nothing to reset": [200, { result: "not_limited" }],
  "has none left": [200, { result: "ineligible" }],
  "used it already": [200, { result: "already_used" }],
} as const;
type ResetAnswer = "answers" | keyof typeof LOST | keyof typeof REFUSED;
const isIn = <T extends object>(replies: T, answer: PropertyKey): answer is keyof T =>
  answer in replies;

/** Said when the limits that the person saw are not the ones the server has now. */
const CHANGED = "This changed since your limits were shown, so nothing was used now";

/** A Claude account with resets. Like Claude, it counts a repeated request ID once. */
const makeResetAccount = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  const accountConfigPath = path.join(directory, ".claude.json");
  const signIn = (organization: string | undefined, person = "person", without?: "member") =>
    fs.writeFileString(
      accountConfigPath,
      organization === undefined
        ? "{}"
        : `{"oauthAccount":{"organizationUuid":"${organization}",${
            without ? "" : `"accountUuid":"${person}",`
          }"emailAddress":"${person}@example.com"}}`,
    );
  yield* signIn("org-1");
  yield* fs.writeFileString(
    path.join(directory, ".credentials.json"),
    '{"claudeAiOauth":{"accessToken":"fake-token"}}',
  );

  const grants = [
    { id: "session_c", clears: ["five_hour"], resets: 1 },
    { id: "session_a", clears: ["five_hour"], resets: 1 },
    { id: "weekly_b", clears: ["seven_day"], resets: 1 },
  ];
  const spentBy = new Map<string, string>();
  const requests: Array<string> = [];
  const state: {
    next: string;
    readonly withdrawn: Set<string>;
    /** Request IDs that Claude fails on every time. */
    readonly broken: Set<string>;
    listFails: boolean;
    /** Claude's list still counts the resets that were used. */
    listIsOld: boolean;
    access: boolean;
    /** What the last check of this account found, where that differs. */
    status: Partial<ServerProvider>;
    claude: ResetAnswer;
    onList: Effect.Effect<void>;
    onClaim: Effect.Effect<void>;
    onRefresh: Effect.Effect<void>;
    onStart: Effect.Effect<void>;
  } = {
    next: "session_a",
    withdrawn: new Set(),
    broken: new Set(),
    listFails: false,
    listIsOld: false,
    access: true,
    status: {},
    claude: "answers",
    onList: Effect.void,
    onClaim: Effect.void,
    onRefresh: Effect.void,
    onStart: Effect.void,
  };
  const listed = (used: ReadonlyArray<string>) =>
    grants
      .map(({ resets, ...grant }) => ({
        ...grant,
        resets_left: resets - used.filter((id) => id === grant.id).length,
        usable_now: true,
      }))
      .filter(({ id, resets_left }) => resets_left > 0 && !state.withdrawn.has(id));
  const usable = () => listed([...spentBy.values()]);
  const block = () => ({
    eligible: true,
    next_grant_id: state.next,
    grants: state.listIsOld ? listed([]) : usable(),
  });
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const reply = (status: number, body: unknown) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      if (request.url.endsWith("/api/oauth/usage")) {
        yield* state.onList;
        if (state.listFails) return reply(503, {});
        return reply(200, { cedar_ember: block() });
      }
      const body =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      const claim = yield* decodeResetClaim(body);
      requests.push(claim.request_id);
      const answer = state.claude;
      yield* state.onClaim;
      if (isIn(REFUSED, answer)) return reply(REFUSED[answer][0], REFUSED[answer][1]);
      if (state.broken.has(claim.request_id)) return reply(502, {});
      if (!spentBy.has(claim.request_id)) {
        if (!usable().some(({ id }) => id === claim.grant_id)) {
          return reply(200, { result: "ineligible" });
        }
        spentBy.set(claim.request_id, claim.grant_id);
      }
      return isIn(LOST, answer)
        ? reply(LOST[answer][0], LOST[answer][1])
        : reply(200, { result: "reset" });
    }).pipe(Effect.orDie),
  );

  const checked = Effect.sync(() => {
    const resetCredits = state.listFails ? undefined : claudeResetCreditsToContract(block(), 0);
    return signedIn({
      auth: { status: "authenticated", workspaceId: "org-1", email: "Person@example.com" },
      usageLimits: {
        checkedAt: measuredAt,
        windows: [],
        ...(resetCredits ? { resetCredits } : {}),
      },
      ...state.status,
    });
  });
  let ids = 0;
  let servers = 0;
  /** Another computer signed in to the same account keeps its own state folder. */
  const startServer = Effect.fnUntraced(function* (stateFolder = "state") {
    const claims = yield* makeResetClaims(
      Effect.sync(() => `request-${++ids}`),
      `server-${++servers}`,
    );
    const records = {
      provider: "Claude" as const,
      stateDir: path.join(directory, stateFolder),
      holder: "claudeAgent",
    };
    const press = (requested: string | undefined, binding: string | undefined) =>
      claims
        .use({
          ...records,
          account: claudeResetAccount({
            configDir: directory,
            accountConfigPath,
            shown: checked,
          }).pipe(
            Effect.provideService(HttpClient.HttpClient, client),
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          ),
          usageAccess: Effect.suspend(() => state.onStart).pipe(
            Effect.andThen(Effect.sync(() => state.access)),
          ),
          requested,
          binding,
          refresh: () => Effect.suspend(() => state.onRefresh).pipe(Effect.as(true)),
        })
        .pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.match({ onSuccess: String, onFailure: (error) => error.message }),
        );
    const published = yield* showUnconfirmedResets(
      {
        resolveMaintenance: () => Effect.die("unused"),
        getSnapshot: checked,
        refresh: checked,
        streamChanges: Stream.never,
        applyUsageLimits: () => Effect.void,
      },
      claims,
      records,
    );
    const show = Effect.map(published.getSnapshot, ({ usageLimits }) => usageLimits?.resetCredits);
    /** Pressed by someone who sees the current limits. */
    const use = (requested?: string) =>
      Effect.flatMap(show, (credits) => press(requested, credits?.binding));
    return Object.assign(use, { press, show, changes: published.streamChanges });
  });
  return {
    state,
    signIn,
    stateDir: path.join(directory, "state"),
    grants,
    requests,
    spent: () => [...spentBy.values()],
    startServer,
  };
});

describe("using a Claude reset", () => {
  const withAccount = <E>(
    body: (
      account: Effect.Success<ReturnType<typeof makeResetAccount>>,
    ) => Effect.Effect<void, E, FileSystem.FileSystem | Path.Path>,
  ) =>
    makeResetAccount().pipe(
      Effect.flatMap(body),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    );

  it.effect("uses none while the account can't be identified", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, signIn, requests, spent, startServer }) {
        const use = yield* startServer();
        yield* signIn(undefined);
        assert.include(yield* use(), "Sign in to Claude again");
        // Without the member, a reset saved now would not be found again once Claude names them.
        state.claude = "loses the answer";
        yield* signIn("org-1", "person", "member");
        assert.include(yield* use(), "doesn't say who is signed in, so nothing was used now");
        assert.deepEqual(requests, []);

        yield* signIn("org-1");
        assert.include(yield* use(), "may or may not have been used");
        state.claude = "answers";
        assert.equal(yield* use(), "reset");
        assert.deepEqual(spent(), ["session_a"]);
      }),
    ),
  );

  it.effect("uses none for someone who signed in after the resets were shown", () =>
    withAccount(
      Effect.fnUntraced(function* ({ signIn, requests, startServer }) {
        const use = yield* startServer();
        yield* signIn("org-2");
        assert.include(yield* use(), CHANGED);
        yield* signIn("org-1", "colleague");
        assert.include(yield* use(), CHANGED);
        assert.deepEqual(requests, []);
      }),
    ),
  );

  it.effect("uses none for someone who signs in just before it would be sent", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, signIn, requests, startServer }) {
        const use = yield* startServer();
        state.onList = Effect.orDie(signIn("org-2"));
        assert.include(yield* use(), CHANGED);
        assert.deepEqual(requests, []);
        assert.isUndefined((yield* use.show)?.unconfirmed);
      }),
    ),
  );

  it.effect("uses none for an answer to an older question", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, signIn, requests, startServer }) {
        const use = yield* startServer();
        const atFirst = (yield* use.show)?.binding;
        assert.isString(atFirst);
        state.claude = "loses the answer";
        yield* use("session_a");
        state.claude = "answers";
        const unconfirmed = (yield* use.show)?.binding;
        const old = [atFirst];
        let sent = ["request-1"];
        const refusesOldAnswers = Effect.fnUntraced(function* (server: typeof use) {
          for (const binding of old) {
            for (const picked of [
              "session_a",
              "session_c",
              undefined,
              "after:request-1:weekly_b",
            ]) {
              assert.include(yield* server.press(picked, binding), CHANGED);
            }
          }
          // An app or agent from before this says nothing about what it showed.
          assert.include(yield* server.press("session_a", undefined), "so nothing was used now");
          assert.deepEqual(requests, sent);
        });
        yield* refusesOldAnswers(use);

        // Another computer, or this one after a restart, could have used one in the meantime.
        old.push(unconfirmed);
        yield* refusesOldAnswers(yield* startServer("another-computer"));
        yield* refusesOldAnswers(yield* startServer());

        assert.equal(yield* use.press("session_a", unconfirmed), "reset");
        sent = ["request-1", "request-1"];
        yield* refusesOldAnswers(use);

        // The same limits, shown for someone else.
        old.push((yield* use.show)?.binding);
        state.status = {
          auth: { status: "authenticated", workspaceId: "org-2", email: "person@example.com" },
        };
        yield* signIn("org-2");
        yield* refusesOldAnswers(use);
        assert.equal(yield* use("weekly_b"), "reset");
      }),
    ),
  );

  it.effect("finds a reset again once more is known of its account", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, stateDir, signIn, requests, spent, startServer }) {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const record = path.join(stateDir, "claude-resets.json");
        const use = yield* startServer();
        state.claude = "loses the answer";
        yield* use("session_a");
        state.claude = "answers";
        const saved = yield* fs.readFileString(record);
        assert.include(saved, '"memberId":"person"');
        yield* fs.writeFileString(record, saved.replace('"memberId":"person",', ""));
        const restarted = yield* startServer();
        assert.include(yield* restarted("weekly_b"), "Claude has not confirmed the one you used");
        assert.equal(yield* fs.readFileString(record), saved);

        // The same member with a new address: what is on screen for that address shows no reset.
        yield* fs.writeFileString(record, saved.replace("person@", "previous@"));
        const renamed = yield* startServer();
        assert.isUndefined((yield* renamed.show)?.unconfirmed);
        assert.include(yield* renamed("weekly_b"), CHANGED);
        assert.isDefined((yield* renamed.show)?.unconfirmed);
        assert.equal(yield* renamed("session_a"), "reset");
        yield* signIn("org-1");
        assert.deepEqual(spent(), ["session_a"]);
        assert.deepEqual(requests, ["request-1", "request-1"]);
      }),
    ),
  );

  it.effect("uses none once usage access is off, even for a retry", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer();
        state.claude = "never gets it";
        yield* use("session_a");
        state.claude = "answers";
        state.access = false;
        assert.include(yield* use("session_a"), "Usage access is off");
        assert.deepEqual(spent(), []);

        // The first request is kept, so allowing access again asks about the same reset.
        state.access = true;
        assert.equal(yield* use("session_a"), "reset");
        assert.deepEqual(requests, ["request-1", "request-1"]);
      }),
    ),
  );

  it.effect("checks usage access again just before it uses one", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, startServer }) {
        const use = yield* startServer();
        state.onList = Effect.sync(() => {
          state.access = false;
        });
        assert.include(yield* use(), "Usage access is off");
        assert.deepEqual(requests, []);
      }),
    ),
  );

  it.effect("remembers an unanswered reset that the screen groups under another", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer();
        state.claude = "never gets it";
        yield* use();
        state.claude = "answers";
        assert.include(yield* use("weekly_b"), "5-hour reset: Claude has not confirmed");
        assert.deepEqual(spent(), []);

        // The screen's 5-hour button names the first 5-hour reset, session_c.
        assert.equal(yield* use("session_c"), "reset");
        assert.deepEqual(spent(), ["session_a"]);
        assert.deepEqual(requests, ["request-1", "request-1"]);

        assert.equal(yield* use("weekly_b"), "reset");
        assert.deepEqual(spent(), ["session_a", "weekly_b"]);
      }),
    ),
  );

  it.effect("uses one reset for retries from two windows", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer();
        state.claude = "loses the answer";
        yield* use();
        state.claude = "answers";
        state.next = "weekly_b";
        const retry = Effect.map(use.show, (credits) => use.press(undefined, credits?.binding));
        const twoWindows = [yield* retry, yield* retry];
        const [first, second] = yield* Effect.all(twoWindows, { concurrency: "unbounded" });
        assert.equal(first, "reset");
        assert.include(second, CHANGED);
        assert.deepEqual(spent(), ["session_a"]);
        assert.deepEqual(requests, ["request-1", "request-1"]);
      }),
    ),
  );

  it.effect("uses one reset for two windows that ask at once", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, spent, startServer }) {
        const use = yield* startServer();
        const seen = (yield* use.show)?.binding;
        // The others are pressed while Claude is still working on the first.
        const [asked, slow] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        state.onClaim = Deferred.succeed(asked, undefined).pipe(
          Effect.andThen(Deferred.await(slow)),
        );
        const first = yield* use().pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(asked);
        const others = yield* Effect.forEach(
          ["session_a", "session_c", "weekly_b", undefined],
          (picked) => use.press(picked, seen),
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(slow, undefined);
        assert.equal(yield* Fiber.join(first), "reset");
        for (const other of yield* Fiber.join(others)) assert.include(other, CHANGED);
        assert.deepEqual(spent(), ["session_a"]);

        // Once that is over, a press for another kind is a new reset.
        assert.equal(yield* use("weekly_b"), "reset");
        assert.deepEqual(spent(), ["session_a", "weekly_b"]);
      }),
    ),
  );

  it.effect("asks about the same reset after a restart", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        state.claude = "loses the answer";
        yield* (yield* startServer())();
        state.claude = "answers";
        state.next = "weekly_b";
        assert.equal(yield* (yield* startServer())(), "reset");
        assert.deepEqual(spent(), ["session_a"]);
        assert.deepEqual(requests, ["request-1", "request-1"]);
      }),
    ),
  );

  it.effect("keeps an unanswered reset through a rate limit, but not a first refusal", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer();
        state.claude = "rate limits";
        assert.include(yield* use(), "rate limiting");
        state.claude = "loses the answer";
        yield* use();
        state.claude = "rate limits";
        yield* use();
        state.claude = "answers";
        assert.equal(yield* use(), "reset");
        assert.deepEqual(spent(), ["session_a"]);
        assert.deepEqual(requests, ["request-1", "request-2", "request-2", "request-2"]);
      }),
    ),
  );

  it.effect("carries on for a second window when the first one closes", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer();
        const asked = yield* Deferred.make<void>();
        state.onClaim = Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never));
        const first = yield* use().pipe(Effect.forkChild);
        yield* Deferred.await(asked);
        const second = yield* use().pipe(Effect.forkChild({ startImmediately: true }));
        state.onClaim = Effect.void;
        yield* Fiber.interrupt(first);
        assert.equal(yield* Fiber.join(second), "reset");
        assert.deepEqual(spent(), ["session_a"]);
        assert.deepEqual(requests, ["request-1", "request-1"]);
      }),
    ),
  );

  it.effect("says so when a reset went through but nobody heard", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, spent, startServer }) {
        const use = yield* startServer();
        const answered = yield* Deferred.make<void>();
        state.onRefresh = Deferred.succeed(answered, undefined).pipe(Effect.andThen(Effect.never));
        const first = yield* use().pipe(Effect.forkChild);
        yield* Deferred.await(answered);
        yield* Fiber.interrupt(first);
        state.onRefresh = Effect.void;
        state.next = "weekly_b";

        assert.include(yield* use(), "5-hour reset: the one you just used went through");
        yield* TestClock.adjust("11 minutes");
        assert.include(yield* use(), "5-hour reset: the last one you used went through");
        assert.deepEqual(spent(), ["session_a"]);
        assert.equal(yield* use(), "reset");
        assert.deepEqual(spent(), ["session_a", "weekly_b"]);
      }),
    ),
  );

  it.effect("says so when an old request turns out to have gone through", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, spent, startServer }) {
        const use = yield* startServer();
        state.claude = "loses the answer";
        yield* use();
        state.claude = "answers";
        yield* TestClock.adjust("11 minutes");
        assert.include(yield* use("session_c"), "the one you started earlier went through");
        assert.deepEqual(spent(), ["session_a"]);
      }),
    ),
  );

  it.effect("keeps asking about an unconfirmed reset, whatever a retry is told", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer();
        state.claude = "loses the answer";
        yield* use("session_a");
        state.withdrawn.add("session_a").add("session_c");
        state.listFails = true;
        for (const [answer, reason] of [
          ["has nothing to reset", "Claude says there is nothing to reset now"],
          ["has none left", "Claude no longer offers it"],
          ["rate limits", "Claude is rate limiting resets"],
          ["cools down", "Claude resets are cooling down"],
          ["signs out", "Sign in to Claude again"],
          ["never gets it", "it may or may not have been used"],
          ["can't confirm it", "it may or may not have been used"],
        ] as const) {
          state.claude = answer;
          const message = yield* use("session_a");
          assert.include(message, "5-hour reset: Claude still has not confirmed the one you used");
          assert.include(message, reason);
          assert.include(message, 'If your limits show that it was not used, pick "I checked');
          yield* TestClock.adjust("11 minutes");
        }

        // Usage access that ends during the retry is no answer either.
        let checks = 0;
        state.onStart = Effect.sync(() => {
          state.access = ++checks === 1;
        });
        assert.include(yield* use("session_a"), "Claude still has not confirmed");
        state.onStart = Effect.void;
        state.access = true;

        state.claude = "answers";
        assert.include(yield* use("session_a"), "the one you started earlier went through");
        assert.deepEqual(spent(), ["session_a"]);
        assert.deepEqual([...new Set(requests)], ["request-1"]);
      }),
    ),
  );

  it.effect("takes 'already used' on a retry as the answer to the first request", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer();
        // On a first request it is about an earlier one, so there is nothing to keep.
        state.claude = "used it already";
        assert.equal(yield* use("session_a"), "alreadyRedeemed");
        assert.isUndefined((yield* use.show)?.unconfirmed);

        state.claude = "loses the answer";
        yield* use("session_a");
        assert.isDefined((yield* use.show)?.unconfirmed);
        state.claude = "used it already";
        assert.equal(yield* use("session_a"), "alreadyRedeemed");
        assert.isUndefined((yield* use.show)?.unconfirmed);
        state.claude = "answers";
        assert.include(yield* use("session_c"), "the one you just used went through");
        assert.deepEqual(spent(), ["session_a"]);
        assert.deepEqual(requests, ["request-1", "request-2", "request-2"]);
      }),
    ),
  );

  it.effect("uses no other kind while one is unconfirmed, until the person says so", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer();
        state.claude = "loses the answer";
        yield* use("session_a");
        state.claude = "answers";
        for (const wait of ["1 second", "11 minutes", "30 days"] as const) {
          yield* TestClock.adjust(wait);
          const message = yield* use("weekly_b");
          assert.include(message, "5-hour reset: Claude has not confirmed the one you used first");
          assert.include(message, 'Pick "5-hour reset" to ask about that same one');
          assert.include(message, 'If your limits show that it was not used, pick "I checked');
        }
        assert.deepEqual(spent(), ["session_a"]);
        assert.deepEqual(requests, ["request-1"]);

        assert.equal(yield* use("after:request-1:weekly_b"), "reset");
        assert.deepEqual(spent(), ["session_a", "weekly_b"]);
        assert.isUndefined((yield* use.show)?.unconfirmed);
      }),
    ),
  );

  it.effect("uses no second one for a press that repeats a success", () =>
    withAccount(
      Effect.fnUntraced(function* ({ spent, startServer }) {
        // The phone lost its connection before the answer, or another window has an old screen.
        assert.equal(yield* (yield* startServer())("session_a"), "reset");
        const use = yield* startServer();
        for (const again of ["session_a", "session_c", undefined]) {
          assert.include(yield* use(again), "5-hour reset: the one you just used went through");
        }
        assert.deepEqual(spent(), ["session_a"]);

        assert.equal(yield* use("weekly_b"), "reset");
        yield* TestClock.adjust("11 minutes");
        // Nobody knows whether the first answer arrived, so it is repeated before another is used.
        assert.include(yield* use("session_c"), "5-hour reset: the last one you used went through");
        assert.deepEqual(spent(), ["session_a", "weekly_b"]);
        assert.equal(yield* use("session_c"), "reset");
        assert.deepEqual(spent(), ["session_a", "weekly_b", "session_c"]);
      }),
    ),
  );

  it.effect("asks about the unconfirmed one when none is picked", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, startServer }) {
        const use = yield* startServer();
        state.claude = "never gets it";
        yield* use("session_a");
        state.next = "weekly_b";
        yield* TestClock.adjust("30 days");
        const refusal = "5-hour reset: Claude still has not confirmed the one you used first";
        assert.include(yield* use(), refusal);

        // It stays that way once there is no such kind left to pick.
        state.withdrawn.add("session_a").add("session_c");
        assert.include(yield* use(), refusal);
        state.claude = "answers";
        assert.include(
          yield* use("weekly_b"),
          "5-hour reset: Claude has not confirmed the one you used first",
        );
        assert.deepEqual(requests, ["request-1", "request-1", "request-1"]);
        assert.deepEqual(
          (yield* use.show)?.options?.map(({ creditId }) => creditId),
          ["session_a", "after:request-1:weekly_b"],
        );
        assert.equal(yield* use("after:request-1:weekly_b"), "reset");
        assert.deepEqual(requests.slice(3), ["request-2"]);
      }),
    ),
  );

  it.effect("never starts a new one by itself, even while Claude lists as many as before", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, grants, requests, spent, startServer }) {
        const use = yield* startServer();
        grants[1]!.resets = 2;
        state.listIsOld = true;
        state.claude = "loses the answer";
        yield* use("session_a");
        for (const again of ["session_a", "session_c", "session_a"]) {
          yield* TestClock.adjust("11 minutes");
          assert.include(yield* use(again), "Claude still has not confirmed");
        }
        state.claude = "answers";
        assert.include(yield* use("session_c"), "the one you started earlier went through");
        assert.deepEqual(spent(), ["session_a"]);
        assert.deepEqual([...new Set(requests)], ["request-1"]);
      }),
    ),
  );

  it.effect("starts a new one for a person who says that they checked", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer();
        assert.isUndefined((yield* use.show)?.unconfirmed);
        state.broken.add("request-1");
        yield* use("session_a");

        const shown = yield* use.show;
        assert.deepEqual(shown?.unconfirmed, {
          email: "person@example.com",
          workspaceId: "org-1",
        });
        assert.deepEqual(
          shown?.options?.map((option) => [option.creditId, option.label, option.availableCount]),
          [
            ["session_a", "5-hour reset (not confirmed)", 1],
            ["after:request-1:session_c", "5-hour reset: I checked, start a new one", 2],
            ["after:request-1:weekly_b", "Weekly reset: I checked, start a new one", 1],
          ],
        );

        // A refusal uses nothing, so the first one is as uncertain as it was.
        for (const [refusal, answer] of [
          ["rate limits", "Claude is rate limiting resets"],
          ["has none left", "noCredit"],
        ] as const) {
          state.claude = refusal;
          assert.include(yield* use("after:request-1:session_c"), answer);
          assert.deepEqual(yield* use.show, shown);
        }
        state.claude = "answers";
        assert.include(yield* use("session_c"), "Claude still has not confirmed");
        assert.deepEqual(requests, ["request-1", "request-2", "request-3", "request-1"]);

        const press = use.press("after:request-1:session_c", shown?.binding);
        const [first, second] = yield* Effect.all([press, press], { concurrency: "unbounded" });
        assert.equal(first, "reset");
        assert.include(second, CHANGED);
        assert.include(yield* use("after:request-1:session_c"), CHANGED);
        assert.deepEqual(spent(), ["session_a"]);
        assert.deepEqual(requests.slice(4), ["request-4"]);
        assert.isUndefined((yield* use.show)?.unconfirmed);
      }),
    ),
  );

  it.effect("gives up only on the reset that the person checked", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer();
        state.claude = "never gets it";
        yield* use("session_a");
        yield* use("after:request-1:weekly_b");
        // Another window still shows the choices for the first one.
        state.claude = "answers";
        assert.include(yield* use("after:request-1:session_a"), CHANGED);
        assert.deepEqual(spent(), []);
        assert.deepEqual(requests, ["request-1", "request-2"]);
      }),
    ),
  );

  it.effect("marks an unconfirmed reset, whatever the last check could read", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, startServer }) {
        const use = yield* startServer();
        const another = yield* startServer("another-computer");
        state.claude = "loses the answer";
        const message = yield* use("session_a");
        assert.include(message, "Another computer could use a second one");
        assert.notInclude(message, "can't be used twice");
        const restarted = yield* startServer();

        const nothing = { usageLimits: undefined };
        const person = { status: "authenticated", email: "person@example.com" } as const;
        const statuses: ReadonlyArray<readonly [Partial<ServerProvider>, isMarked: boolean]> = [
          [{}, true],
          [nothing, true],
          [{ ...nothing, auth: person }, true],
          [{ ...nothing, auth: { status: "unknown" } }, true],
          [{ ...nothing, auth: { status: "unauthenticated" } }, true],
          [{ auth: { ...person, workspaceId: "org-2" } }, false],
          [{ auth: { ...person, email: "colleague@example.com" } }, false],
          [{ enabled: false }, false],
        ];
        for (const [status, isMarked] of statuses) {
          state.status = status;
          for (const server of [use, restarted]) {
            const credits = yield* server.show;
            assert.equal(credits?.unconfirmed?.workspaceId, isMarked ? "org-1" : undefined);
            // Without a count of at least one, the screen offers no button to ask again.
            if (isMarked) assert.isAtLeast(credits?.availableCount ?? 0, 1);
          }
          assert.isUndefined((yield* another.show)?.unconfirmed);
        }

        state.status = nothing;
        assert.deepEqual(
          (yield* use.show)?.options?.map(({ creditId }) => creditId),
          ["session_a"],
        );
      }),
    ),
  );

  it.effect("marks a reset while Claude is still being asked about it", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, startServer }) {
        const use = yield* startServer();
        const [marked, cleared] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        yield* use.changes.pipe(
          Stream.runForEach(({ usageLimits }) =>
            Deferred.succeed(usageLimits?.resetCredits?.unconfirmed ? marked : cleared, undefined),
          ),
          Effect.forkChild({ startImmediately: true }),
        );
        // Claude answers only once every other computer could have heard of it.
        state.onClaim = Deferred.await(marked).pipe(
          Effect.andThen(Deferred.isDone(cleared)),
          Effect.map((isCleared) => assert.isFalse(isCleared)),
        );
        assert.equal(yield* use("session_a"), "reset");
        yield* Deferred.await(cleared);
      }),
    ),
  );

  it.effect("doesn't lose a reset that is used while the saved ones are first read", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, startServer }) {
        yield* (yield* startServer())("session_a");
        const fs = yield* FileSystem.FileSystem;
        const [read, slow] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const use = yield* startServer().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: Effect.fnUntraced(function* (file, encoding) {
              const contents = yield* fs.readFileString(file, encoding);
              if (yield* Deferred.succeed(read, undefined)) yield* Deferred.await(slow);
              return contents;
            }),
          }),
        );
        const showing = yield* use.show.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(read);
        state.claude = "loses the answer";
        yield* use("weekly_b");
        yield* Deferred.succeed(slow, undefined);
        assert.isDefined((yield* Fiber.join(showing))?.unconfirmed);
      }),
    ),
  );

  it.effect("isn't held back by a record from a clock that was ahead", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, spent, startServer }) {
        const use = yield* startServer();
        const today = yield* Clock.currentTimeMillis;
        const inThreeMonths = today + 90 * 86_400_000;
        yield* TestClock.setTime(inThreeMonths);
        assert.equal(yield* use("session_a"), "reset");
        yield* TestClock.setTime(today);
        assert.include(yield* use("session_c"), "the last one you used went through");
        assert.equal(yield* use("session_c"), "reset");

        yield* TestClock.setTime(inThreeMonths);
        state.claude = "never gets it";
        yield* use("weekly_b");
        yield* TestClock.setTime(today);
        state.claude = "answers";
        assert.include(yield* use("weekly_b"), "the one you started earlier went through");
        assert.deepEqual(spent(), ["session_a", "session_c", "weekly_b"]);
      }),
    ),
  );

  it.effect("uses none when the list, the record or the disk can't be trusted", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, stateDir, requests, startServer }) {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const use = yield* startServer();
        const seen = (yield* use.show)?.binding;
        state.listFails = true;
        assert.include(yield* use.press(undefined, seen), "did not say which resets you have left");
        state.listFails = false;

        const diskFull = PlatformError.systemError({
          _tag: "Unknown",
          module: "FileSystem",
          method: "makeTempDirectory",
        });
        assert.include(
          yield* use().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              makeTempDirectory: () => Effect.fail(diskFull),
            }),
          ),
          "could not be saved first, so nothing was used now",
        );

        const record = path.join(stateDir, "claude-resets.json");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(record, "{");
        const damaged = yield* use();
        assert.include(damaged, "can't be read, so nothing was used now. Try again soon");
        assert.include(damaged, `delete this file to use resets here again: ${record}`);
        assert.deepEqual(requests, []);
      }),
    ),
  );

  it.effect("holds every reset back until its record can be read again", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        state.claude = "loses the answer";
        yield* (yield* startServer())("session_a");
        state.claude = "answers";
        state.next = "session_c";
        const fs = yield* FileSystem.FileSystem;
        let isReadable = false;
        const busy = PlatformError.systemError({
          _tag: "Busy",
          module: "FileSystem",
          method: "readFileString",
        });
        const provideDisk = Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (file, encoding) =>
            isReadable ? fs.readFileString(file, encoding) : Effect.fail(busy),
        });
        const use = yield* startServer().pipe(provideDisk);
        // Nothing here can tell which reset it is, but other computers have to hold back as well.
        const held = yield* use.show;
        assert.equal(held?.unconfirmed?.workspaceId, "org-1");
        assert.deepEqual(
          held?.options?.map(({ creditId }) => creditId),
          ["check-record"],
        );
        for (const picked of ["session_a", "weekly_b", "check-record", undefined]) {
          assert.include(
            yield* use(picked).pipe(provideDisk),
            "The record of your resets can't be",
          );
        }
        assert.deepEqual(requests, ["request-1"]);

        // One failed read isn't kept as an answer.
        isReadable = true;
        assert.deepEqual(
          (yield* use.show)?.options?.map(({ creditId }) => creditId),
          ["session_a", "after:request-1:session_c", "after:request-1:weekly_b"],
        );
        assert.include(yield* use.press("weekly_b", held?.binding), CHANGED);
        assert.equal(yield* use("session_a"), "reset");
        assert.deepEqual(spent(), ["session_a"]);
        assert.deepEqual(requests, ["request-1", "request-1"]);
      }),
    ),
  );

  it.effect("tells other computers as soon as its record can be read again", () =>
    withAccount(
      Effect.fnUntraced(function* ({ stateDir, startServer }) {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const record = path.join(stateDir, "claude-resets.json");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(record, "{");
        const use = yield* startServer();
        const held = yield* use.show;
        assert.isDefined(held?.unconfirmed);
        const next = yield* use.changes.pipe(
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* fs.remove(record);
        assert.include(yield* use.press("check-record", held?.binding), CHANGED);
        const { usageLimits } = Option.getOrThrow(yield* Fiber.join(next));
        assert.isUndefined(usageLimits?.resetCredits?.unconfirmed);
        assert.equal(yield* use("session_a"), "reset");
      }),
    ),
  );
});

describe("using a Codex reset", () => {
  const withCodex = <E>(
    body: (
      codex: ReturnType<typeof makeCodexResets> & {
        /** Another account's limits stay on screen until they are read again. */
        readonly shown: { accountId: string | undefined; email: string };
        readonly recordFile: string;
        readonly startServer: Effect.Effect<
          ((requested?: string) => Effect.Effect<string>) & {
            readonly press: (
              requested: string | undefined,
              binding: string | undefined,
            ) => Effect.Effect<string>;
            readonly show: Effect.Effect<ServerProviderResetCredits | undefined>;
          }
        >;
      },
    ) => Effect.Effect<void, E, FileSystem.FileSystem>,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const codex = makeCodexResets();
      const shown = { accountId: "workspace-1" as string | undefined, email: "one@example.com" };
      let ids = 0;
      const checked = Effect.sync(() =>
        signedIn({
          auth: {
            status: "authenticated",
            email: shown.email,
            ...(shown.accountId === undefined ? {} : { workspaceId: shown.accountId }),
          },
          usageLimits: {
            checkedAt: measuredAt,
            windows: [],
            resetCredits: { availableCount: codex.available().length },
          },
        }),
      );
      const records = { provider: "Codex" as const, stateDir, holder: "codex" };
      let servers = 0;
      const startServer = Effect.gen(function* () {
        const claims = yield* makeResetClaims(
          Effect.sync(() => `request-${++ids}`),
          `server-${++servers}`,
        );
        const press = (requested: string | undefined, binding: string | undefined) =>
          claims
            .use({
              ...records,
              usageAccess: Effect.succeed(true),
              account: codexResetAccount({ binaryPath: "codex" }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, codex.spawner),
              ),
              requested,
              binding,
              refresh: () => Effect.succeed(true),
            })
            .pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
              Effect.match({ onSuccess: String, onFailure: (error) => error.message }),
            );
        const published = yield* showUnconfirmedResets(
          {
            resolveMaintenance: () => Effect.die("unused"),
            getSnapshot: checked,
            refresh: checked,
            streamChanges: Stream.never,
            applyUsageLimits: () => Effect.void,
          },
          claims,
          records,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
        const show = Effect.map(
          published.getSnapshot,
          ({ usageLimits }) => usageLimits?.resetCredits,
        );
        const use = (requested?: string) =>
          Effect.flatMap(show, (credits) => press(requested, credits?.binding));
        return Object.assign(use, { press, show });
      });
      const recordFile = path.join(stateDir, "codex-resets.json");
      yield* body({ ...codex, shown, recordFile, startServer });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

  it.effect("asks about the same reset from a retry, two windows and a restarted server", () =>
    withCodex(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer;
        state.codex = "loses the answer";
        assert.include(yield* use(), "may or may not have been used");
        assert.include(yield* use(), "may or may not have been used");
        const restarted = yield* startServer;
        assert.include(yield* restarted(), "may or may not have been used");
        state.codex = "answers";
        // Codex says "alreadyRedeemed": the first request went through.
        const seen = (yield* restarted.show)?.binding;
        const window = restarted.press(undefined, seen);
        const [first, second] = yield* Effect.all([window, window], { concurrency: "unbounded" });
        assert.equal(first, "reset");
        assert.include(second, CHANGED);
        assert.deepEqual(spent(), ["credit-soon"]);
        assert.deepEqual(
          requests,
          Array.from({ length: 4 }, () => ({ requestId: "request-1", creditId: "credit-soon" })),
        );
      }),
    ),
  );

  it.effect("names the reset it uses: the one picked, else the next to expire", () =>
    withCodex(
      Effect.fnUntraced(function* ({ requests, spent, startServer }) {
        const use = yield* startServer;
        const afterTheLast = Effect.gen(function* () {
          yield* TestClock.adjust("11 minutes");
          assert.include(yield* use(), "the last one you used went through");
          return yield* use();
        });
        assert.equal(yield* use("credit-forever"), "reset");
        assert.equal(yield* afterTheLast, "reset");
        assert.equal(yield* afterTheLast, "reset");
        assert.equal(yield* afterTheLast, "noCredit");
        assert.equal(yield* use("credit-soon"), "noCredit");
        assert.deepEqual(spent(), ["credit-forever", "credit-soon", "credit-late"]);
        assert.equal(requests.length, 3);
      }),
    ),
  );

  it.effect("uses none when it can't tell whose resets these are, or which ones", () =>
    withCodex(
      Effect.fnUntraced(function* ({ state, shown, requests, startServer }) {
        const use = yield* startServer;
        state.accountId = null;
        assert.include(yield* use(), "did not say which account is signed in");
        state.accountId = "workspace-1";
        state.email = "";
        assert.include(yield* use(), "did not say which account is signed in");
        state.email = "one@example.com";

        state.accountId = "workspace-2";
        assert.include(yield* use(), CHANGED);
        state.accountId = "workspace-1";
        state.email = "two@example.com";
        assert.include(yield* use(), CHANGED);
        state.email = "one@example.com";
        shown.accountId = undefined;
        assert.include(yield* use(), "didn't say which limits you saw");
        shown.accountId = "workspace-1";

        state.lists = false;
        assert.include(yield* use(), "did not say which resets you have left");
        assert.include(yield* use("credit-soon"), "did not say which resets you have left");
        assert.deepEqual(requests, []);
      }),
    ),
  );

  it.effect("uses none for an answer to an older question", () =>
    withCodex(
      Effect.fnUntraced(function* ({ state, shown, requests, spent, startServer }) {
        const use = yield* startServer;
        const atFirst = (yield* use.show)?.binding;
        // By now the limits on screen are of the new account too, but not where the person answers.
        state.email = shown.email = "two@example.com";
        assert.include(yield* use.press(undefined, atFirst), CHANGED);
        state.email = shown.email = "one@example.com";

        state.codex = "loses the answer";
        yield* use();
        state.codex = "answers";
        for (const picked of [undefined, "credit-late", "after:request-1:"]) {
          assert.include(yield* use.press(picked, atFirst), CHANGED);
        }
        assert.deepEqual(spent(), ["credit-soon"]);
        assert.equal(requests.length, 1);
      }),
    ),
  );

  it.effect("holds Codex resets back too while their record can't be read", () =>
    withCodex(
      Effect.fnUntraced(function* ({ state, spent, recordFile, startServer }) {
        state.codex = "loses the answer";
        yield* (yield* startServer)();
        state.codex = "answers";
        const fs = yield* FileSystem.FileSystem;
        const record = yield* fs.readFileString(recordFile);
        yield* fs.writeFileString(recordFile, "");
        const use = yield* startServer;
        assert.deepEqual((yield* use.show)?.unconfirmed, {
          email: "one@example.com",
          workspaceId: "workspace-1",
        });
        assert.include(yield* use(), "The record of your resets can't be read");
        yield* fs.writeFileString(recordFile, record);
        assert.equal((yield* use.show)?.nextCreditId, "credit-soon");
        assert.equal(yield* use(), "reset");
        assert.deepEqual(spent(), ["credit-soon"]);
      }),
    ),
  );

  it.effect("keeps every answer it can't trust, and starts over only after a refusal", () =>
    withCodex(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer;
        state.codex = "refuses";
        assert.include(yield* use(), "refused the reset, so nothing was used now");
        for (const codex of ["never gets it", "exits", "answers something new"] as const) {
          state.codex = codex;
          assert.include(yield* use(), "may or may not have been used");
        }
        // This refusal says nothing about the requests before it.
        state.codex = "refuses";
        yield* use();
        state.codex = "answers";
        assert.equal(yield* use(), "reset");
        assert.deepEqual(spent(), ["credit-soon"]);
        assert.deepEqual(
          requests.map(({ requestId }) => requestId),
          ["request-1", ...Array.from({ length: 5 }, () => "request-2")],
        );
      }),
    ),
  );

  it.effect("keeps asking about an unconfirmed reset, whatever a retry is told", () =>
    withCodex(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer;
        state.codex = "loses the answer";
        yield* use();
        // Codex may stop listing it, or fall back to a bare count.
        state.lists = false;
        for (const [codex, reason] of [
          ["has nothing to reset", "Codex says there is nothing to reset now"],
          ["has none left", "Codex no longer offers it"],
          ["refuses", "Codex refused the reset"],
          ["exits", "it may or may not have been used"],
        ] as const) {
          yield* TestClock.adjust("30 days");
          state.codex = codex;
          const message = yield* use();
          assert.include(message, "Codex still has not confirmed the one you used first");
          assert.include(message, reason);
        }
        state.codex = "answers";
        assert.include(yield* use("credit-late"), "the one you started earlier went through");
        assert.deepEqual(spent(), ["credit-soon"]);
        assert.deepEqual([...new Set(requests.map(({ requestId }) => requestId))], ["request-1"]);
      }),
    ),
  );

  it.effect("starts a new one for a person who says that they checked", () =>
    withCodex(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer;
        const atFirst = yield* use.show;
        assert.deepEqual(atFirst, { availableCount: 3, binding: atFirst?.binding });
        state.codex = "never gets it";
        assert.include(yield* use(), "Another computer could use a second one");
        const shown = yield* use.show;
        assert.deepEqual(shown?.unconfirmed, {
          email: "one@example.com",
          workspaceId: "workspace-1",
        });
        assert.deepEqual(
          shown?.options?.map((option) => [option.creditId, option.label, option.availableCount]),
          [
            ["credit-soon", "Full reset (not confirmed)", 1],
            ["after:request-1:", "Full reset: I checked, start a new one", 3],
          ],
        );

        // A refusal uses nothing, so the first one is as uncertain as it was.
        state.codex = "refuses";
        assert.include(
          yield* use("after:request-1:"),
          "refused the reset, so nothing was used now",
        );
        assert.deepEqual(yield* use.show, shown);

        // The first one is still listed, so a new request for it can't use a second.
        state.codex = "answers";
        assert.equal(yield* use("after:request-1:"), "reset");
        assert.include(yield* use("after:request-1:"), CHANGED);
        assert.deepEqual(spent(), ["credit-soon"]);
        assert.deepEqual(
          requests.map(({ requestId }) => requestId),
          ["request-1", "request-2", "request-3"],
        );
        const atLast = yield* use.show;
        assert.deepEqual(atLast, { availableCount: 2, binding: atLast?.binding });
      }),
    ),
  );

  it.effect("starts a new one with the next reset once the first is no longer listed", () =>
    withCodex(
      Effect.fnUntraced(function* ({ state, spent, startServer }) {
        const use = yield* startServer;
        state.codex = "never gets it";
        yield* use();
        // It expired, or another computer used it.
        state.credits = state.credits.filter(({ id }) => id !== "credit-soon");
        state.codex = "answers";
        for (const again of [undefined, "credit-late", undefined]) {
          assert.include(yield* use(again), "Codex no longer offers it");
        }
        assert.deepEqual(spent(), []);
        assert.equal(yield* use("after:request-1:"), "reset");
        assert.deepEqual(spent(), ["credit-late"]);
      }),
    ),
  );

  it.effect("uses no second one for a press that repeats a success", () =>
    withCodex(
      Effect.fnUntraced(function* ({ spent, startServer }) {
        assert.equal(yield* (yield* startServer)(), "reset");
        const use = yield* startServer;
        for (const again of [undefined, "credit-late"]) {
          assert.include(yield* use(again), "the one you just used went through");
        }
        yield* TestClock.adjust("30 days");
        assert.include(yield* use(), "the last one you used went through");
        assert.deepEqual(spent(), ["credit-soon"]);
        assert.equal(yield* use(), "reset");
        assert.deepEqual(spent(), ["credit-soon", "credit-late"]);
      }),
    ),
  );

  it.effect("asks again about an old reset, though the request names none", () =>
    withCodex(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer;
        state.codex = "never gets it";
        yield* use();
        yield* TestClock.adjust("30 days");
        assert.include(yield* use(), "Codex still has not confirmed");
        yield* TestClock.adjust("30 days");
        state.codex = "answers";
        assert.include(yield* use(), "the one you started earlier went through");
        assert.deepEqual(spent(), ["credit-soon"]);
        assert.deepEqual(
          requests,
          Array.from({ length: 3 }, () => ({ requestId: "request-1", creditId: "credit-soon" })),
        );
      }),
    ),
  );

  it.effect("isn't held back by a record from a clock that was ahead", () =>
    withCodex(
      Effect.fnUntraced(function* ({ spent, startServer }) {
        const use = yield* startServer;
        const today = yield* Clock.currentTimeMillis;
        yield* TestClock.setTime(today + 90 * 86_400_000);
        assert.equal(yield* use(), "reset");
        yield* TestClock.setTime(today);
        assert.include(yield* use(), "the last one you used went through");
        assert.equal(yield* use(), "reset");
        assert.deepEqual(spent(), ["credit-soon", "credit-late"]);
      }),
    ),
  );

  it.effect("keeps the requests of two people in one workspace apart", () =>
    withCodex(
      Effect.fnUntraced(function* ({ state, shown, requests, startServer }) {
        const use = yield* startServer;
        const signIn = (email: string) => {
          state.email = email;
          shown.email = email;
        };
        state.codex = "never gets it";
        yield* use();
        signIn("two@example.com");
        yield* use();
        signIn("one@example.com");
        yield* use();
        assert.deepEqual(
          requests.map(({ requestId }) => requestId),
          ["request-1", "request-2", "request-1"],
        );
      }),
    ),
  );
});

it.effect("rejects a late Claude reading when a different member uses the same saved profile", () =>
  Effect.gen(function* () {
    const auth = yield* Ref.make<ServerProvider["auth"]>({
      status: "authenticated",
      email: "a@example.invalid",
      workspaceId: "shared",
    });
    const capture = captureClaudeUsageLogin({
      launchHash: undefined,
      currentHash: Effect.undefined,
      savedLoginKey: "saved",
      auth: Ref.get(auth),
    });
    const first = yield* capture;
    assert.isTrue(yield* first(null));
    yield* Ref.update(auth, (previous) => ({ ...previous, email: "b@example.invalid" }));
    const second = yield* capture;
    assert.isFalse(yield* first());
    assert.isFalse(yield* first(null));
    assert.isFalse(yield* first("saved"));
    assert.isTrue(yield* second("saved"));
    assert.isFalse(yield* second("token:elsewhere"));
    yield* Ref.update(auth, (previous) => ({ ...previous, workspaceId: "new" }));
    assert.isFalse(yield* second());
  }),
);
