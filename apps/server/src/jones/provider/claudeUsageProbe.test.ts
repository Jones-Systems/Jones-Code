import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import type { ClaudeCapabilitiesProbe } from "../../provider/ClaudeProvider.ts";
import { claudeUsageResponseToLimits } from "../../provider/claudeUsageLimits.ts";
import { checkClaudeUsageLimits } from "./claudeUsageProbe.ts";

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
