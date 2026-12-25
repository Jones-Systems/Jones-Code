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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import {
  checkClaudeProviderStatus,
  type ClaudeCapabilitiesProbe,
} from "../../provider/ClaudeProvider.ts";
import { claudeUsageResponseToLimits } from "../../provider/claudeUsageLimits.ts";
import { makeClaudeCompanionUsage } from "./claudeCompanionUsage.ts";
import { claudeResetAccount } from "./claudeResetAccount.ts";
import { codexResetAccount } from "./codex/codexResetAccount.ts";
import { makeCodexResets } from "./codex/codexResets.testkit.ts";
import { makeClaudeFullCapabilitiesProbe } from "./claudeUsageProbe.full.ts";
import { checkClaudeUsageLimits } from "./claudeUsageProbe.ts";
import { makeResetClaims } from "./resetClaims.ts";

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

type ResetAnswer = "answers" | "loses the answer" | "never gets it" | "rate limits";

/** A Claude account with resets. Like Claude, it counts a repeated request ID once. */
const makeResetAccount = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  const accountConfigPath = path.join(directory, ".claude.json");
  const signIn = (organization: string | undefined, person = "person") =>
    fs.writeFileString(
      accountConfigPath,
      organization === undefined
        ? "{}"
        : `{"oauthAccount":{"organizationUuid":"${organization}","accountUuid":"${person}","emailAddress":"${person}@example.com"}}`,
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
    access: boolean;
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
    access: true,
    claude: "answers",
    onList: Effect.void,
    onClaim: Effect.void,
    onRefresh: Effect.void,
    onStart: Effect.void,
  };
  const usable = () =>
    grants
      .map(({ resets, ...grant }) => ({
        ...grant,
        resets_left: resets - [...spentBy.values()].filter((id) => id === grant.id).length,
        usable_now: true,
      }))
      .filter(({ id, resets_left }) => resets_left > 0 && !state.withdrawn.has(id));
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const reply = (status: number, body: unknown) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      if (request.url.endsWith("/api/oauth/usage")) {
        yield* state.onList;
        if (state.listFails) return reply(503, {});
        return reply(200, {
          cedar_ember: { eligible: true, next_grant_id: state.next, grants: usable() },
        });
      }
      const body =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      const claim = yield* decodeResetClaim(body);
      requests.push(claim.request_id);
      const answer = state.claude;
      yield* state.onClaim;
      if (answer === "rate limits") return reply(429, {});
      if (answer === "never gets it" || state.broken.has(claim.request_id)) return reply(502, {});
      if (!spentBy.has(claim.request_id)) {
        if (!usable().some(({ id }) => id === claim.grant_id)) {
          return reply(200, { result: "ineligible" });
        }
        spentBy.set(claim.request_id, claim.grant_id);
      }
      return answer === "loses the answer" ? reply(504, {}) : reply(200, { result: "reset" });
    }).pipe(Effect.orDie),
  );

  let ids = 0;
  const startServer = Effect.sync(() =>
    makeResetClaims(Effect.sync(() => `request-${++ids}`)),
  ).pipe(
    Effect.map(
      ({ use }) =>
        (requested?: string) =>
          use({
            provider: "Claude",
            account: claudeResetAccount({ configDir: directory, accountConfigPath }).pipe(
              Effect.provideService(HttpClient.HttpClient, client),
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            ),
            stateDir: path.join(directory, "state"),
            usageAccess: Effect.suspend(() => state.onStart).pipe(
              Effect.andThen(Effect.sync(() => state.access)),
            ),
            requested,
            getSnapshot: Effect.sync(() =>
              signedIn({
                auth: {
                  status: "authenticated",
                  workspaceId: "org-1",
                  email: "Person@example.com",
                },
                usageLimits: {
                  checkedAt: measuredAt,
                  windows: [],
                  resetCredits: { availableCount: usable().length, nextCreditId: state.next },
                },
              }),
            ),
            refresh: () => Effect.suspend(() => state.onRefresh).pipe(Effect.as(true)),
          }).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.match({ onSuccess: String, onFailure: (error) => error.message }),
          ),
    ),
  );
  return {
    state,
    signIn,
    stateDir: path.join(directory, "state"),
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
        const use = yield* startServer;
        yield* signIn(undefined);
        assert.include(yield* use(), "Sign in to Claude again");
        assert.deepEqual(requests, []);

        yield* signIn("org-1");
        state.claude = "loses the answer";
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
        const use = yield* startServer;
        yield* signIn("org-2");
        assert.include(yield* use(), "not from Claude's current sign-in");
        yield* signIn("org-1", "colleague");
        assert.include(yield* use(), "not from Claude's current sign-in");
        assert.deepEqual(requests, []);
      }),
    ),
  );

  it.effect("uses none once usage access is off, even for a retry", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer;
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
        const use = yield* startServer;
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
        const use = yield* startServer;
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

  it.effect("gives retries from two windows the same reset", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer;
        state.claude = "loses the answer";
        yield* use();
        state.claude = "answers";
        state.next = "weekly_b";
        assert.deepEqual(yield* Effect.all([use(), use()], { concurrency: "unbounded" }), [
          "reset",
          "reset",
        ]);
        assert.deepEqual(spent(), ["session_a"]);
        assert.deepEqual(requests, ["request-1", "request-1"]);
      }),
    ),
  );

  it.effect("uses one reset for two windows that ask at once", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, spent, startServer }) {
        const use = yield* startServer;
        // Both start with the first, but read who is signed in only after it is over.
        const slow = yield* Deferred.make<void>();
        state.onStart = Deferred.await(slow);
        const same = yield* use().pipe(Effect.forkChild({ startImmediately: true }));
        const different = yield* use("weekly_b").pipe(Effect.forkChild({ startImmediately: true }));
        state.onStart = Effect.void;
        assert.equal(yield* use(), "reset");
        state.next = "weekly_b";
        yield* Deferred.succeed(slow, undefined);
        assert.equal(yield* Fiber.join(same), "reset");
        assert.include(yield* Fiber.join(different), "Another reset was being used");
        assert.deepEqual(spent(), ["session_a"]);

        // Once that is over, a new press is a new reset.
        assert.equal(yield* use(), "reset");
        assert.deepEqual(spent(), ["session_a", "weekly_b"]);
      }),
    ),
  );

  it.effect("asks about the same reset after a restart", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        state.claude = "loses the answer";
        yield* (yield* startServer)();
        state.claude = "answers";
        state.next = "weekly_b";
        assert.equal(yield* (yield* startServer)(), "reset");
        assert.deepEqual(spent(), ["session_a"]);
        assert.deepEqual(requests, ["request-1", "request-1"]);
      }),
    ),
  );

  it.effect("keeps an unanswered reset through a rate limit, but not a first refusal", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer;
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
        const use = yield* startServer;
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
        const use = yield* startServer;
        const answered = yield* Deferred.make<void>();
        state.onRefresh = Deferred.succeed(answered, undefined).pipe(Effect.andThen(Effect.never));
        const first = yield* use().pipe(Effect.forkChild);
        yield* Deferred.await(answered);
        yield* Fiber.interrupt(first);
        state.onRefresh = Effect.void;
        state.next = "weekly_b";

        assert.include(yield* use(), "5-hour reset: the one you started earlier went through");
        assert.deepEqual(spent(), ["session_a"]);
        assert.equal(yield* use(), "reset");
        assert.deepEqual(spent(), ["session_a", "weekly_b"]);
      }),
    ),
  );

  it.effect("says so when an old request turns out to have gone through", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, spent, startServer }) {
        const use = yield* startServer;
        state.claude = "loses the answer";
        yield* use();
        state.claude = "answers";
        yield* TestClock.adjust("11 minutes");
        assert.include(yield* use("session_c"), "the one you started earlier went through");
        assert.deepEqual(spent(), ["session_a"]);
      }),
    ),
  );

  it.effect("lets go of a reset Claude never confirms and no longer offers", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, spent, startServer }) {
        const use = yield* startServer;
        state.claude = "never gets it";
        yield* use();
        state.withdrawn.add("session_a");
        state.next = "weekly_b";
        assert.include(yield* use(), "may or may not have been used");
        yield* TestClock.adjust("11 minutes");
        assert.include(yield* use("session_a"), "Claude never confirmed the one you used first");
        state.claude = "answers";
        assert.deepEqual(spent(), []);
        assert.equal(yield* use(), "reset");
        assert.deepEqual(spent(), ["weekly_b"]);
      }),
    ),
  );

  it.effect("keeps an unanswered reset while another kind is used", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer;
        state.claude = "loses the answer";
        yield* use("session_a");
        state.claude = "answers";
        // Claude has one fewer 5-hour reset now, so the weekly one needn't wait.
        assert.equal(yield* use("weekly_b"), "reset");
        assert.equal(yield* use("session_c"), "reset");
        assert.deepEqual(spent(), ["session_a", "weekly_b"]);
        assert.deepEqual(requests, ["request-1", "request-2", "request-1"]);
      }),
    ),
  );

  it.effect("keeps an unanswered reset after ten minutes, too", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer;
        state.claude = "never gets it";
        yield* use("session_a");
        state.claude = "answers";
        yield* TestClock.adjust("11 minutes");
        assert.equal(yield* use("weekly_b"), "reset");
        yield* use("session_c");
        assert.deepEqual(spent(), ["weekly_b", "session_a"]);
        assert.deepEqual(requests, ["request-1", "request-2", "request-1"]);
      }),
    ),
  );

  it.effect("uses no second one for a press that repeats a success", () =>
    withAccount(
      Effect.fnUntraced(function* ({ spent, startServer }) {
        // The phone lost its connection before the answer, or another window has an old screen.
        assert.equal(yield* (yield* startServer)("session_a"), "reset");
        const use = yield* startServer;
        for (const again of ["session_a", "session_c"]) {
          assert.include(yield* use(again), "5-hour reset: the one you just used went through");
        }
        assert.deepEqual(spent(), ["session_a"]);

        assert.equal(yield* use("weekly_b"), "reset");
        yield* TestClock.adjust("11 minutes");
        assert.equal(yield* use("session_c"), "reset");
        assert.deepEqual(spent(), ["session_a", "weekly_b", "session_c"]);
      }),
    ),
  );

  it.effect("asks which one is meant before it repeats an old request", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, startServer }) {
        const use = yield* startServer;
        state.claude = "never gets it";
        yield* use("session_a");
        state.claude = "answers";
        state.next = "weekly_b";
        yield* TestClock.adjust("30 days");
        assert.include(yield* use(), "5-hour reset: Claude never confirmed the one you used first");
        assert.deepEqual(requests, ["request-1"]);

        // Once there is no such kind left to pick, saying so is enough.
        state.withdrawn.add("session_a").add("session_c");
        assert.include(yield* use(), "it is gone now");
        assert.equal(yield* use(), "reset");
        assert.deepEqual(requests, ["request-1", "request-2"]);
      }),
    ),
  );

  it.effect("says that an unanswered reset has expired", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, spent, startServer }) {
        const use = yield* startServer;
        state.claude = "never gets it";
        yield* use("session_a");
        state.claude = "answers";
        state.withdrawn.add("session_a");
        assert.include(yield* use("session_a"), "it is gone now: used or expired");
        assert.equal(yield* use("session_c"), "reset");
        assert.deepEqual(spent(), ["session_c"]);
      }),
    ),
  );

  it.effect("tries a new request only once Claude shows that the old one used nothing", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer;
        state.broken.add("request-1");
        yield* use("session_a");
        yield* TestClock.adjust("11 minutes");
        assert.include(yield* use("session_a"), "wait 10 minutes before the next try");
        yield* TestClock.adjust("9 minutes");
        yield* use("session_a");
        assert.deepEqual(requests, ["request-1", "request-1", "request-1"]);

        // The count could be out of date, so the new request is for the same reset.
        yield* TestClock.adjust("11 minutes");
        assert.equal(yield* use("session_c"), "reset");
        assert.deepEqual(spent(), ["session_a"]);
        assert.deepEqual(requests.slice(3), ["request-2"]);
      }),
    ),
  );

  it.effect("never tries a new request while Claude has fewer left", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer;
        state.claude = "loses the answer";
        yield* use("session_a");
        yield* TestClock.adjust("1 minute");
        yield* use("session_a");
        yield* TestClock.adjust("11 minutes");
        assert.include(yield* use("session_c"), "it is gone now");
        assert.deepEqual(spent(), ["session_a"]);
        assert.deepEqual(requests, ["request-1", "request-1", "request-1"]);
      }),
    ),
  );

  it.effect("uses none when the list, the record or the disk can't be trusted", () =>
    withAccount(
      Effect.fnUntraced(function* ({ state, stateDir, requests, startServer }) {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const use = yield* startServer;
        state.listFails = true;
        assert.include(yield* use(), "did not say which resets you have left");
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

        const records = path.join(stateDir, "claude-resets");
        yield* fs.makeDirectory(records, { recursive: true });
        yield* fs.writeFileString(path.join(records, "org-1_person.json"), "{");
        const damaged = yield* use();
        assert.include(damaged, "can't be read, so nothing was used now. Check your limits");
        assert.include(damaged, `delete this file to use resets here again: ${records}`);
        assert.deepEqual(requests, []);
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
        readonly startServer: Effect.Effect<(requested?: string) => Effect.Effect<string>>;
      },
    ) => Effect.Effect<void, E>,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const codex = makeCodexResets();
      const shown = { accountId: "workspace-1" as string | undefined, email: "one@example.com" };
      let ids = 0;
      const startServer = Effect.sync(() => {
        const { use } = makeResetClaims(Effect.sync(() => `request-${++ids}`));
        return (requested?: string) =>
          use({
            provider: "Codex",
            stateDir,
            usageAccess: Effect.succeed(true),
            account: codexResetAccount({ binaryPath: "codex", cwd: stateDir }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, codex.spawner),
            ),
            requested,
            getSnapshot: Effect.sync(() =>
              signedIn({
                auth: {
                  status: "authenticated",
                  email: shown.email,
                  ...(shown.accountId === undefined ? {} : { workspaceId: shown.accountId }),
                },
              }),
            ),
            refresh: () => Effect.succeed(true),
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.match({ onSuccess: String, onFailure: (error) => error.message }),
          );
      });
      yield* body({ ...codex, shown, startServer });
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
        assert.deepEqual(
          yield* Effect.all([restarted(), restarted()], { concurrency: "unbounded" }),
          ["reset", "reset"],
        );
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
        assert.equal(yield* use("credit-forever"), "reset");
        yield* TestClock.adjust("11 minutes");
        assert.equal(yield* use(), "reset");
        yield* TestClock.adjust("11 minutes");
        assert.equal(yield* use(), "reset");
        yield* TestClock.adjust("11 minutes");
        assert.equal(yield* use(), "noCredit");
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

        state.accountId = "workspace-2";
        assert.include(yield* use(), "not from Codex's current sign-in");
        state.accountId = "workspace-1";
        state.email = "two@example.com";
        assert.include(yield* use(), "not from Codex's current sign-in");
        state.email = "one@example.com";
        shown.accountId = undefined;
        assert.include(yield* use(), "not from Codex's current sign-in");
        shown.accountId = "workspace-1";

        state.lists = false;
        assert.include(yield* use(), "did not say which resets you have left");
        assert.include(yield* use("credit-soon"), "did not say which resets you have left");
        assert.deepEqual(requests, []);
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

  it.effect("says so when nobody can tell whether the first request used its reset", () =>
    withCodex(
      Effect.fnUntraced(function* ({ state, spent, startServer }) {
        const use = yield* startServer;
        state.codex = "never gets it";
        yield* use();
        // It expired, or another computer used it.
        state.credits = state.credits.filter(({ id }) => id !== "credit-soon");
        state.codex = "answers";
        assert.include(yield* use(), "Codex never confirmed the one you used first");
        assert.deepEqual(spent(), []);
        assert.equal(yield* use(), "reset");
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
        assert.deepEqual(spent(), ["credit-soon"]);
      }),
    ),
  );

  it.effect("asks about an old unanswered reset before it uses another", () =>
    withCodex(
      Effect.fnUntraced(function* ({ state, requests, spent, startServer }) {
        const use = yield* startServer;
        state.codex = "never gets it";
        yield* use();
        yield* TestClock.adjust("30 days");
        yield* use("credit-late");

        // Codex failed on that request twice and still offers its reset.
        yield* TestClock.adjust("11 minutes");
        state.codex = "answers";
        assert.equal(yield* use("credit-late"), "reset");
        assert.deepEqual(spent(), ["credit-soon"]);
        assert.deepEqual(
          requests.map(({ requestId }) => requestId),
          ["request-1", "request-1", "request-2"],
        );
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
