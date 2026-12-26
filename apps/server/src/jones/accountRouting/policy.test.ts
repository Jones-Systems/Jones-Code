import { it as effectIt } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { QualifiedQuotaMap } from "@t3tools/contracts/providerQueue";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "vite-plus/test";

import { layerReaderDatabase, traceSqlRouting } from "../../persistence/testkit/SqliteRouting.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { makeRoutingPolicyStore } from "./routingPolicyStore.ts";
import { isNativeCodexAutoRoute } from "../../provider/CodexProvider.ts";
import type { ClaudeCapabilitiesProbe } from "../../provider/ClaudeProvider.ts";
import type { ClaudeModelCatalog } from "../../provider/ClaudeModelCatalog.ts";
import {
  beginQuotaProbe,
  makeAccountRoutingQuota,
  makeQualifiedQuota,
  readPrivateQuotaProof,
} from "../../provider/qualifiedQuota.ts";
import {
  claudeAutoAccountIdentity,
  claudeAutoModels,
  claudeObservedPaidSafety,
  claudeProbeAllowance,
  hasClaudeSubscription,
} from "./claudeEvidence.ts";
import {
  CodexRoutedAccountUsageLimit,
  codexAllowance,
  makeCodexRoutingQuota,
  routedCodexUsageFailure,
} from "./codexEvidence.ts";
import {
  chooseAccount,
  claudeAllowance,
  readRoutingEvidence,
  type AllowanceWindow,
  type ObservedPaidSafety,
} from "./policy.ts";

import { accountIdentityDigest } from "./accountBinding.ts";
import { rejection } from "./reactiveAccountLimits.ts";
import {
  deduplicateCandidatesByAccount,
  evaluateRoutingPolicy,
  isAccountInPreferredSet,
  validateRoutingPolicy,
  type AccountRoutingPhase,
  type AccountRoutingRule,
  type FamilyRoutingPolicy,
  type PhaseAccountLatch,
  type RoutingCandidate,
} from "./routingPolicy.ts";

const checkedAt = "2026-11-18T16:00:00.000Z";
const now = Date.parse(checkedAt);
const hour = 3_600_000;
const day = 24 * hour;
const a = ProviderInstanceId.make("a");
const b = ProviderInstanceId.make("b");
const c = ProviderInstanceId.make("c");

const window = (usedPercent: number, resetIn: number, durationMs: number): AllowanceWindow => ({
  usedPercent,
  resetsAt: now + resetIn,
  durationMs,
});
const session = (used: number, resetIn = 3 * hour) => window(used, resetIn, 5 * hour);
const weekly = (used: number, resetIn = 2 * day) => window(used, resetIn, 7 * day);
const claude = (fiveHour: AllowanceWindow | undefined, ...weeks: ReadonlyArray<AllowanceWindow>) =>
  claudeAllowance({ session: fiveHour, weekly: weeks, hasOverallWeek: weeks.length > 0, now });

const eligibleAccount = (
  instanceId: ProviderInstanceId,
  ...windows: ReadonlyArray<AllowanceWindow>
) => ({ instanceId, allowance: { status: "eligible" as const, weekly: windows } });

describe("account routing policy", () => {
  it("recognizes an attributed Codex allowance refusal through startup error wrappers", () => {
    const refusal = new CodexRoutedAccountUsageLimit();
    const wrapped = new Error("Failed to start", {
      cause: new Error("Native startup", { cause: refusal }),
    });
    expect(routedCodexUsageFailure(wrapped)?.message).toBe(refusal.message);
    expect(routedCodexUsageFailure(new Error(refusal.message))).toBeUndefined();
  });

  it("ranks useful weekly surplus per day and caps it with applicable model windows", () => {
    const slow = claude(session(30), weekly(20, 5 * day));
    const fast = claude(session(30), weekly(40, 2 * day));
    const scoped = claude(session(30), weekly(40, 2 * day), weekly(80, 2 * day));
    expect(
      chooseAccount(
        { shortResetSessionDetour: true },
        [
          { instanceId: a, allowance: slow },
          { instanceId: b, allowance: fast },
        ],
        now,
      ),
    ).toEqual({ instanceId: b });
    expect(
      chooseAccount(
        { shortResetSessionDetour: true },
        [
          { instanceId: a, allowance: slow },
          { instanceId: b, allowance: scoped },
        ],
        now,
      ),
    ).toEqual({ instanceId: a });
  });

  it("admits 30% session and strictly more than 10% weekly, including with another missing window", () => {
    expect(claude(session(70), weekly(89.999)).status).toBe("eligible");
    expect(claude(session(70.01), weekly(20)).status).toBe("blocked");
    expect(claude(undefined, weekly(90)).status).toBe("blocked");
    expect(claude(session(70), weekly(90), weekly(95, 4 * day))).toEqual({
      status: "blocked",
      resetsAt: now + 4 * day,
    });
    expect(claude(undefined, weekly(40)).status).toBe("unknown");
  });

  it("takes the five-hour detour only while all weekly and five-hour guards hold", () => {
    const normal = { instanceId: a, allowance: claude(session(50), weekly(20)) };
    const alternate = (used: number, week: AllowanceWindow, resetIn = hour) => ({
      instanceId: b,
      allowance: claude(session(used, resetIn), week),
    });
    expect(
      chooseAccount({ shortResetSessionDetour: true }, [normal, alternate(60, weekly(55))], now),
    ).toEqual({
      instanceId: b,
    });
    expect(
      chooseAccount({ shortResetSessionDetour: true }, [normal, alternate(60.1, weekly(55))], now),
    ).toEqual({
      instanceId: a,
    });
    expect(
      chooseAccount(
        { shortResetSessionDetour: true },
        [normal, alternate(50, weekly(89, 5 * day))],
        now,
      ),
    ).toEqual({ instanceId: a });
    expect(
      chooseAccount({ shortResetSessionDetour: true }, [normal, alternate(50, weekly(55), 0)], now),
    ).toEqual({
      instanceId: a,
    });
    expect(
      chooseAccount(
        { shortResetSessionDetour: true },
        [
          { ...normal, allowance: claude(session(50), weekly(20, 11 * hour)) },
          alternate(50, weekly(55)),
        ],
        now,
      ),
    ).toEqual({ instanceId: a });
  });

  it("ranks eligible accounts by their earliest applicable weekly reset", () => {
    const earlier = eligibleAccount(a, weekly(90, 3 * day), weekly(90, 12 * hour));
    const later = eligibleAccount(b, weekly(16, 20 * hour));
    expect(chooseAccount({}, [later, earlier], now)).toEqual({ instanceId: a });
  });

  it.each([
    ["24 hours", now + day, a],
    ["24 hours plus 1 ms", now + day + 1, b],
    ["right now", now, b],
    ["in the past", now - 1, b],
    ["missing", null, b],
    ["infinite", Infinity, b],
    ["not a number", NaN, b],
  ] as const)("uses the appropriate ranking for a reset %s", (_, resetsAt, expected) => {
    expect(
      chooseAccount(
        {},
        [eligibleAccount(a, { ...weekly(90), resetsAt }), eligibleAccount(b, weekly(16, 3 * day))],
        now,
      ),
    ).toEqual({ instanceId: expected });
  });

  it("breaks reset ties by weekly pace, then instance ID", () => {
    const reset = 18 * hour;
    const lowerPace = eligibleAccount(a, weekly(90, reset));
    const higherPace = eligibleAccount(b, weekly(16, reset));
    const equalPace = eligibleAccount(c, weekly(16, reset));
    expect(chooseAccount({}, [equalPace, lowerPace, higherPace], now)).toEqual({ instanceId: b });
  });

  it("uses the expiring account even when a Claude session detour would qualify", () => {
    const expiring = { instanceId: a, allowance: claude(session(50), weekly(20, 18 * hour)) };
    const detour = { instanceId: b, allowance: claude(session(50, hour), weekly(55)) };
    expect(chooseAccount({ shortResetSessionDetour: true }, [detour, expiring], now)).toEqual({
      instanceId: a,
    });
  });

  it("spills from a blocked expiring account to the next eligible account", () => {
    const blocked = { instanceId: a, allowance: claude(session(100), weekly(20, 6 * hour)) };
    const expiring = eligibleAccount(b, weekly(90, 18 * hour));
    const higherPace = eligibleAccount(c, weekly(16, 3 * day));
    expect(chooseAccount({}, [blocked, expiring, higherPace], now)).toEqual({ instanceId: b });
    expect(chooseAccount({}, [blocked, higherPace], now)).toEqual({ instanceId: c });
  });

  it("falls back only to verified unknown, deterministically, and otherwise reports reset", () => {
    const unknown = { status: "unknown" as const };
    const blocked = claude(session(80), weekly(97));
    expect(
      chooseAccount(
        { shortResetSessionDetour: true },
        [
          { instanceId: a, allowance: blocked },
          { instanceId: c, allowance: unknown },
          { instanceId: b, allowance: unknown },
        ],
        now,
      ),
    ).toEqual({ instanceId: b });
    expect(
      chooseAccount(
        { shortResetSessionDetour: true },
        [{ instanceId: a, allowance: blocked }],
        now,
      ),
    ).toEqual({
      nextReset: now + 2 * day,
    });
    expect(chooseAccount({ shortResetSessionDetour: true }, [], now)).toEqual({ nextReset: null });
  });
});

describe("Claude baseline routing", () => {
  const family = ProviderDriverKind.make("claudeAgent");
  const candidate = (
    instanceId: ProviderInstanceId,
    sessionUsed: number,
    weeklyUsed: number,
    resetIn: number,
    scope: "weekly" | "account" = "weekly",
    billing: ObservedPaidSafety = { status: "verified_off" },
  ) => {
    const week = weekly(weeklyUsed, resetIn);
    const input = { session: session(sessionUsed), weekly: [week], hasOverallWeek: true, now };
    return {
      instanceId,
      accountIdentityDigest: accountIdentityDigest(family, `baseline-${instanceId}`),
      billingSafety: () => billing,
      allowance: claudeAllowance(input),
      evidence: {
        observedAt: now,
        windows: [{ ...week, scope }],
        expiringWeeklyAllowance: claudeAllowance({ ...input, relaxExpiringWeekly: true }),
        zeroAllowance: claudeAllowance({ ...input, drainToZero: true }),
      },
    };
  };
  const fallback = candidate(b, 10, 16, 3 * day);
  const evaluate = (candidates: ReadonlyArray<RoutingCandidate>, policy?: FamilyRoutingPolicy) =>
    evaluateRoutingPolicy({
      family,
      candidates,
      now,
      traits: { requiresPaidSafety: true },
      ...(policy ? { policy } : {}),
    });

  it.each([
    [50, 92],
    [70, 99.9],
  ])(
    "verifies expiring allowance at %s%% session and %s%% weekly usage",
    (sessionUsed, weeklyUsed) => {
      const expiring = candidate(a, sessionUsed, weeklyUsed, day);
      const result = evaluate([expiring, fallback]);
      expect(result.decision).toEqual({ instanceId: a, allowanceVerified: true });
      expect(result.launchCandidates[0]?.allowance).toMatchObject({ status: "eligible" });
    },
  );

  it.each([
    [70.01, 50],
    [99.9, 99.9],
    [100, 50],
    [50, 100],
  ])("spills at %s%% session and %s%% weekly usage", (sessionUsed, weeklyUsed) => {
    expect(evaluate([candidate(a, sessionUsed, weeklyUsed, day), fallback]).decision).toEqual({
      instanceId: b,
      allowanceVerified: true,
    });
  });

  it.each([
    [75, 50],
    [50, 92],
  ])(
    "keeps normal reserves after 24 hours at %s%% session and %s%% weekly usage",
    (sessionUsed, weeklyUsed) => {
      expect(evaluate([candidate(a, sessionUsed, weeklyUsed, day + 1), fallback]).decision).toEqual(
        {
          instanceId: b,
          allowanceVerified: true,
        },
      );
    },
  );

  it("never relaxes the session reserve for an account reset", () => {
    expect(evaluate([candidate(a, 75, 50, day, "account"), fallback]).decision).toEqual({
      instanceId: b,
      allowanceVerified: true,
    });
  });

  const policy: FamilyRoutingPolicy = {
    schemaVersion: 1,
    family,
    revision: 1,
    epoch: 1,
    updatedAt: checkedAt,
    agentPins: "honor",
    exclude: [],
    rules: [],
  };

  it.each(["normal", "zero"] as const)(
    "applies %s reserves only as requested in a manual phase",
    (drainTo) => {
      const expiring = candidate(a, 75, 92, day);
      expect(
        evaluate([expiring, fallback], {
          ...policy,
          rules: [
            {
              id: "manual",
              label: "Manual",
              enabled: true,
              onComplete: "hold",
              phases: [
                {
                  id: "first",
                  accounts: [expiring.accountIdentityDigest, fallback.accountIdentityDigest],
                  strategy: "ordered",
                  drainTo,
                  until: "allHitWeeklyZero",
                  whenStalled: "wait",
                },
              ],
            },
          ],
        }),
      ).toMatchObject({
        decision: { instanceId: drainTo === "zero" ? a : b, allowanceVerified: true },
        ruleId: "manual",
        phaseIndex: 0,
      });
    },
  );

  it.each([
    { status: "on" },
    { status: "unknown", attestationAllowed: false },
  ] satisfies ReadonlyArray<ObservedPaidSafety>)(
    "excludes expiring allowance with paid safety $status",
    (billing) => {
      expect(evaluate([candidate(a, 60, 92, day, "weekly", billing), fallback]).decision).toEqual({
        instanceId: b,
        allowanceVerified: true,
      });
    },
  );

  it("honors explicit exclusions and reactive limits on expiring accounts", () => {
    const expiring = candidate(c, 65, 92, day);
    const candidates = [expiring, fallback];
    expect(
      evaluate(candidates, { ...policy, exclude: [expiring.accountIdentityDigest] }).decision,
    ).toEqual({ instanceId: b, allowanceVerified: true });

    const limit = rejection(family, expiring.accountIdentityDigest, now + hour, now, "five_hour")!;
    expect(
      evaluateRoutingPolicy({
        family,
        candidates,
        now,
        traits: { requiresPaidSafety: true },
        limits: [limit],
      }).decision,
    ).toEqual({ instanceId: b, allowanceVerified: true });
  });
});

describe("Codex contextual evidence", () => {
  const input = {
    instanceId: a,
    probeId: "dd09a06e-b3a2-47ce-8177-2a84d7fb06ec",
    attemptedAt: checkedAt,
    probeCompletedAt: checkedAt,
    quotaReceivedAt: checkedAt,
    accountId: "synthetic-account",
    ordinaryUsageAllowed: true,
  };
  const map = {
    codex: {
      secondary: { usedPercent: 55, resetsAt: (now + day) / 1_000, windowDurationMins: 10_080 },
    },
    tool_model: {
      normalModelSlug: "gpt-scoped",
      primary: { usedPercent: 100, resetsAt: (now + hour) / 1_000, windowDurationMins: 300 },
      credits: { balance: "1000", hasCredits: true, unlimited: true },
    },
  } satisfies QualifiedQuotaMap;

  it("uses the backend model mapping and excludes credits as allowance", () => {
    const quota = makeAccountRoutingQuota({ ...input, rateLimitsByLimitId: map });
    expect(codexAllowance(quota, "gpt-general", now)?.status).toBe("eligible");
    expect(codexAllowance(quota, "gpt-scoped", now)).toEqual({
      status: "blocked",
      resetsAt: now + hour,
    });
    expect(codexAllowance(quota, "gpt-general", now + 120_001)).toBeUndefined();
  });

  it("reports only general non-session Codex windows as account exhaustion evidence", () => {
    const quota = makeAccountRoutingQuota({
      ...input,
      rateLimitsByLimitId: {
        codex: {
          primary: { usedPercent: 100, resetsAt: (now + hour) / 1_000, windowDurationMins: 300 },
          secondary: { ...map.codex.secondary, usedPercent: 100 },
        },
        tool_model: {
          ...map.tool_model,
          secondary: { ...map.codex.secondary, usedPercent: 100 },
        },
      },
    });
    const scoped = codexAllowance(quota, "gpt-scoped", now);
    expect(scoped?.status).toBe("blocked");
    expect(scoped && readRoutingEvidence(scoped)).toEqual({
      observedAt: now,
      windows: [{ ...weekly(100, day), scope: "weekly" }],
    });
  });

  it("blocks an overdrawn model bucket instead of offering it as unknown allowance", () => {
    const quota = makeAccountRoutingQuota({
      ...input,
      rateLimitsByLimitId: {
        ...map,
        tool_model: {
          ...map.tool_model,
          primary: { ...map.tool_model.primary, usedPercent: 105 },
        },
      },
    });
    expect(codexAllowance(quota, "gpt-scoped", now)).toEqual({
      status: "blocked",
      resetsAt: now + hour,
    });
    expect(codexAllowance(quota, "gpt-general", now)?.status).toBe("eligible");
  });

  it("distinguishes ordinary denial, verified unknown, and objects without private proof", () => {
    const denied = makeAccountRoutingQuota({ ...input, ordinaryUsageAllowed: false });
    const unknown = makeAccountRoutingQuota(input);
    expect(codexAllowance(denied, "gpt-general", now)).toEqual({
      status: "blocked",
      resetsAt: null,
    });
    expect(codexAllowance(unknown, "gpt-general", now)).toEqual({ status: "unknown" });
    expect(codexAllowance({ ...unknown }, "gpt-general", now)).toBeUndefined();
    expect(
      codexAllowance(makeAccountRoutingQuota({ ...input, accountId: "" }), "gpt-general", now),
    ).toBeUndefined();
  });

  it("keeps another model's block out of the selected model's weekly pace", () => {
    const quota = makeAccountRoutingQuota({
      ...input,
      rateLimitsByLimitId: {
        ...map,
        tool_model: { ...map.tool_model, rateLimitReachedType: "rate_limit_reached" },
      },
    });
    expect(quota.status).toBe("unknown");
    expect(codexAllowance(quota, "gpt-general", now)?.status).toBe("eligible");
    expect(codexAllowance(quota, "gpt-scoped", now)?.status).toBe("blocked");
  });

  it("preserves legacy and model-scoped blockers when both response forms are present", () => {
    const quota = makeCodexRoutingQuota({
      ...input,
      rateLimitsByLimitId: map,
      legacyRateLimit: { limitId: "codex", spendControlReached: true },
    });
    expect(codexAllowance(quota, "gpt-general", now)).toEqual({
      status: "blocked",
      resetsAt: null,
    });
    const legacyScoped = makeCodexRoutingQuota({
      ...input,
      rateLimitsByLimitId: { codex: map.codex },
      legacyRateLimit: { ...map.tool_model, limitId: "tool_model" },
    });
    expect(codexAllowance(legacyScoped, "gpt-scoped", now)).toEqual({
      status: "blocked",
      resetsAt: now + hour,
    });
    expect(codexAllowance(legacyScoped, "gpt-general", now)?.status).toBe("eligible");
  });

  it("excludes contradictory quota evidence from verified-unknown fallback", () => {
    const inconsistent = makeCodexRoutingQuota({
      ...input,
      rateLimitsByLimitId: map,
      legacyRateLimit: {
        limitId: "codex",
        secondary: { ...map.codex.secondary, usedPercent: 10 },
      },
    });
    expect(codexAllowance(inconsistent, "gpt-general", now)).toBeUndefined();
    expect(codexAllowance(inconsistent, "gpt-scoped", now)?.status).toBe("blocked");
    const conflictingScope = makeAccountRoutingQuota({
      ...input,
      rateLimitsByLimitId: { codex: { ...map.codex, limitId: "other_bucket" } },
    });
    expect(codexAllowance(conflictingScope, "gpt-general", now)).toBeUndefined();
  });

  it("keeps contextual and failover proof lifetimes independent", () => {
    const probeBinding = beginQuotaProbe(input.instanceId, input.probeId);
    const failover = makeQualifiedQuota({ ...input, rateLimitsByLimitId: map, probeBinding });
    const contextual = makeAccountRoutingQuota({ ...input, rateLimitsByLimitId: map });
    expect(readPrivateQuotaProof(failover)?.ordinaryUsageAllowed).toBe(true);
    expect(readPrivateQuotaProof(contextual)).toBeUndefined();
    expect(codexAllowance(failover, "gpt-general", now)).toBeUndefined();
  });

  it("rejects custom providers and project or environment endpoints", () => {
    expect(isNativeCodexAutoRoute({ model_provider: "openai" }, {})).toBe(true);
    expect(isNativeCodexAutoRoute({ model_provider: "gateway" }, {})).toBe(false);
    expect(isNativeCodexAutoRoute({ chatgpt_base_url: "https://gateway.invalid" }, {})).toBe(false);
    expect(isNativeCodexAutoRoute({}, { OPENAI_BASE_URL: "https://api.openai.com:3550" })).toBe(
      false,
    );
  });
});

describe("Claude contextual evidence", () => {
  const resetAt = "2026-11-19T16:00:00.000Z";
  const probe = {
    email: "synthetic@example.invalid",
    organization: "Synthetic Organization",
    subscriptionType: "pro",
    tokenSource: "oauth",
    apiKeySource: "none",
    apiProvider: "firstParty",
    slashCommands: [],
    usageCheckedAt: checkedAt,
    usage: {
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 33, resets_at: "2026-11-18T17:00:00.000Z" },
        seven_day: { utilization: 20, resets_at: resetAt },
        seven_day_opus: { utilization: 90, resets_at: resetAt },
        extra_usage: {
          is_enabled: false,
          monthly_limit: null,
          used_credits: null,
          utilization: null,
        },
        ...({
          model_scoped: [{ display_name: "Fable", utilization: 95, resets_at: resetAt }],
        } as object),
      },
    },
  } satisfies ClaudeCapabilitiesProbe;

  it("matches both explicit model-scoped and legacy applicable weekly windows", () => {
    expect(claudeProbeAllowance(probe, "claude-sonnet-4-6", now, now)?.status).toBe("eligible");
    expect(claudeProbeAllowance(probe, "claude-opus-4-6", now, now)?.status).toBe("blocked");
    expect(claudeProbeAllowance(probe, "claude-fable-5", now, now)?.status).toBe("blocked");
  });

  it("requires consistent positive headroom when Opus is reported twice", () => {
    const allowance = claudeProbeAllowance(
      {
        ...probe,
        usage: {
          ...probe.usage,
          rate_limits: {
            ...probe.usage.rate_limits,
            seven_day_opus: { utilization: 100, resets_at: resetAt },
            ...({
              model_scoped: [{ display_name: "Opus", utilization: 10, resets_at: resetAt }],
            } as object),
          },
        },
      },
      "claude-opus-4-6",
      now,
      now,
    );
    expect(allowance && readRoutingEvidence(allowance)?.headroom).toEqual([
      "five_hour",
      "seven_day",
    ]);
  });

  const allowanceWith = (fields: Record<string, unknown>) =>
    claudeProbeAllowance(
      {
        ...probe,
        usage: { ...probe.usage, rate_limits: { ...probe.usage.rate_limits, ...fields } },
      },
      "claude-opus-4-6",
      now,
      now,
    )!;
  it("relaxes only weekly windows expiring in the next day", () => {
    const allowance = allowanceWith({
      seven_day: { utilization: 95, resets_at: resetAt },
      seven_day_opus: { utilization: 90, resets_at: "2026-11-20T16:00:00Z" },
    });
    const evidence = readRoutingEvidence(allowance)!;
    const result = evaluateRoutingPolicy({
      family: ProviderDriverKind.make("claudeAgent"),
      now,
      candidates: [{ instanceId: a, allowance, evidence }],
    });
    expect(result.decision).toEqual({ reason: "noAllowance", nextReset: now + 2 * day });
    expect(evidence.zeroAllowance?.status).toBe("eligible");
  });

  it("requires explicit idle or unambiguous future resets for headroom", () => {
    const base = { seven_day_opus: null };
    for (const five_hour of [
      undefined,
      { utilization: 0 },
      ...["bad", "2026-12-01", "2026-12-01T11:00:00", "2027-02-30T10:00:00Z", checkedAt].map(
        (resets_at) => ({ utilization: 0, resets_at }),
      ),
    ]) {
      const allowance = allowanceWith({ ...base, five_hour });
      expect(allowance.status).toBe("unknown");
      expect(readRoutingEvidence(allowance)?.headroom).not.toContain("five_hour");
    }
    expect(allowanceWith({ ...base, seven_day: undefined }).status).toBe("unknown");
    expect(allowanceWith({ ...base, five_hour: { utilization: 0, resets_at: null } }).status).toBe(
      "eligible",
    );
    expect(
      allowanceWith({
        ...base,
        five_hour: { utilization: 95, resets_at: "bad" },
        seven_day: undefined,
      }),
    ).toEqual({ status: "blocked", resetsAt: null });
  });

  it("counts session exhaustion only for any-account phases and ignores model caps", () => {
    const family = ProviderDriverKind.make("claudeAgent");
    const accountIdentityDigest = "claude-synthetic";
    const evaluate = (used: number, until: AccountRoutingPhase["until"]) => {
      const allowance = allowanceWith({
        five_hour: { ...probe.usage.rate_limits.five_hour, utilization: used },
        seven_day_opus: { utilization: 100, resets_at: resetAt },
      });
      return evaluateRoutingPolicy({
        family,
        now,
        candidates: [
          {
            instanceId: a,
            accountIdentityDigest,
            allowance,
            evidence: readRoutingEvidence(allowance)!,
          },
        ],
        policy: {
          family,
          schemaVersion: 1,
          revision: 1,
          epoch: 1,
          updatedAt: checkedAt,
          agentPins: "honor",
          exclude: [],
          rules: [
            {
              id: "test",
              label: "Test",
              enabled: true,
              onComplete: "hold",
              phases: [
                {
                  id: "one",
                  accounts: [accountIdentityDigest],
                  strategy: "ordered",
                  drainTo: "zero",
                  until,
                  whenStalled: "wait",
                },
              ],
            },
          ],
        },
      });
    };
    expect(evaluate(100, "allHitAnyAccountWindowZero")).toMatchObject({
      decision: { reason: "ruleComplete", nextReset: now + hour },
      newLatches: [{ reason: "accountWindowZero" }],
    });
    expect(evaluate(100, "allHitWeeklyZero")).toMatchObject({
      decision: { reason: "phaseStalled", nextReset: now + day },
      newLatches: [],
    });
    expect(evaluate(99, "allHitAnyAccountWindowZero").newLatches).toEqual([]);
  });

  it("blocks overdrawn Claude allowance even with paid fallback disabled", () => {
    const overdrawn = {
      ...probe,
      usage: {
        ...probe.usage,
        rate_limits: {
          ...probe.usage.rate_limits,
          seven_day: { utilization: 110, resets_at: resetAt },
        },
      },
    };
    expect(claudeProbeAllowance(overdrawn, "claude-sonnet-4-6", now, now)).toEqual({
      status: "blocked",
      resetsAt: Date.parse(resetAt),
    });
  });

  it("separates Claude's account-wide weekly evidence from model and session caps", () => {
    const blocked = claudeProbeAllowance(
      {
        ...probe,
        usage: {
          ...probe.usage,
          rate_limits: {
            ...probe.usage.rate_limits,
            five_hour: { ...probe.usage.rate_limits.five_hour, utilization: 100 },
            seven_day_opus: { ...probe.usage.rate_limits.seven_day_opus, utilization: 100 },
          },
        },
      },
      "claude-opus-4-6",
      now,
      now,
    );
    expect(blocked?.status).toBe("blocked");
    expect(blocked && readRoutingEvidence(blocked)).toMatchObject({
      observedAt: now,
      windows: [
        { ...weekly(20, day), scope: "weekly" },
        { ...session(100, hour), scope: "account" },
      ],
      zeroAllowance: { status: "blocked" },
    });
    const softBlock = claudeProbeAllowance(probe, "claude-opus-4-6", now, now);
    expect(softBlock?.status).toBe("blocked");
    expect(softBlock && readRoutingEvidence(softBlock)?.zeroAllowance?.status).toBe("eligible");
  });

  it("keeps paid fallback evidence independent from readable quota windows", () => {
    const usageWith = (fields: Record<string, unknown>): ClaudeCapabilitiesProbe => ({
      ...probe,
      usage: { ...probe.usage, rate_limits: { ...probe.usage.rate_limits, ...fields } },
    });
    const unreadableSonnet = { seven_day_sonnet: { utilization: null, resets_at: resetAt } };
    for (const [fields, status] of [
      [{ extra_usage: { is_enabled: true } }, "on"],
      [{ extra_usage: undefined }, "unknown"],
      [{ extra_usage: { is_enabled: "false" } }, "unknown"],
      [{ spend: { enabled: true } }, "on"],
      [{ spend: { enabled: false } }, "verified_off"],
    ] as const) {
      const complete = usageWith(fields);
      expect(claudeObservedPaidSafety(complete.usage).status).toBe(status);
      expect(claudeProbeAllowance(complete, "claude-sonnet-4-6", now, now)?.status).toBe(
        "eligible",
      );
      expect(claudeProbeAllowance(complete, "claude-opus-4-6", now, now)?.status).toBe("blocked");
      expect(
        claudeProbeAllowance(
          usageWith({ ...unreadableSonnet, ...fields }),
          "claude-sonnet-4-6",
          now,
          now,
        ),
      ).toEqual({ status: "unknown" });
    }
    const malformedScope = usageWith({
      model_scoped: [{ utilization: 1 }],
    });
    expect(claudeProbeAllowance(malformedScope, "claude-sonnet-4-6", now, now)?.status).toBe(
      "unknown",
    );
    const unreadableReset = usageWith({ seven_day_sonnet: { utilization: 95, resets_at: {} } });
    expect(claudeProbeAllowance(unreadableReset, "claude-sonnet-4-6", now, now)).toEqual({
      status: "blocked",
      resetsAt: null,
    });
  });

  it("admits only reported native efforts within the effective model cap", () => {
    const model: ServerProviderModel = {
      slug: "claude-test-opus",
      name: "Synthetic Opus",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            options: ["low", "medium", "high", "xhigh", "max"].map((id) => ({ id, label: id })),
          },
        ],
      },
    };
    const catalog: ClaudeModelCatalog = { models: [{ model, runtime: {}, compatibility: {} }] };
    const models = claudeAutoModels(catalog, [model], {
      ...probe,
      models: [
        {
          value: "claude-test-opus",
          displayName: model.name,
          description: "",
          supportsEffort: true,
          supportedEffortLevels: ["medium", "high", "xhigh", "max"],
        },
      ],
      effortCapSources: [{ modelMaxEffortLevels: new Map([[model.slug, "high"]]) }],
    });
    const effort = models[0]?.capabilities?.optionDescriptors?.[0];
    expect(effort?.type === "select" && effort.options.map(({ id }) => id)).toEqual([
      "medium",
      "high",
    ]);
  });

  it("binds the private Claude UUID and email to the observed organization name", () => {
    const identity = claudeAutoAccountIdentity("org-test", "person@example.invalid", "Test Org");
    expect(claudeAutoAccountIdentity(" ORG-TEST ", " Person@EXAMPLE.invalid ", " Test Org ")).toBe(
      identity,
    );
    expect(claudeAutoAccountIdentity("org-other", "person@example.invalid", "Test Org")).not.toBe(
      identity,
    );
    expect(
      claudeAutoAccountIdentity("org-test", "person@example.invalid", "Different Org"),
    ).not.toBe(identity);
    expect(claudeAutoAccountIdentity("", "person@example.invalid", "Test Org")).toBeUndefined();
    expect(claudeAutoAccountIdentity("org-test", undefined, "Test Org")).toBeUndefined();
    expect(
      claudeAutoAccountIdentity("org-test", "person@example.invalid", undefined),
    ).toBeUndefined();
  });

  it("reports unreadable quota independently of identity and distinguishes unsupported usage from failed IPC", () => {
    const { usage: _usage, ...withoutUsage } = probe;
    const unsupported = { rate_limits_available: false, rate_limits: null };
    expect(claudeProbeAllowance(withoutUsage, "claude-opus-4-6", now, now)).toEqual({
      status: "unknown",
    });
    expect(
      claudeProbeAllowance({ ...probe, usage: unsupported }, "claude-sonnet-4-6", now, now),
    ).toEqual({ status: "unknown" });
    expect(claudeObservedPaidSafety(unsupported)).toEqual({
      status: "unknown",
      attestationAllowed: true,
    });
    expect(claudeObservedPaidSafety(undefined)).toEqual({
      status: "unknown",
      attestationAllowed: false,
    });
    expect(claudeObservedPaidSafety({ ...probe.usage, rate_limits_available: false })).toEqual({
      status: "unknown",
      attestationAllowed: false,
    });
    expect(hasClaudeSubscription(probe)).toBe(true);
    for (const patch of [
      { email: undefined },
      { organization: undefined },
      { apiProvider: "bedrock" },
      { apiKeySource: "environment" },
      { tokenSource: undefined },
      { subscriptionType: undefined },
    ]) {
      expect(hasClaudeSubscription({ ...probe, ...patch })).toBe(false);
    }
    expect(claudeProbeAllowance(probe, "claude-sonnet-4-6", now, now + 120_001)).toBeUndefined();
  });
});

describe("family routing policies", () => {
  const family = ProviderDriverKind.make("codex");
  const monday = Date.parse("2026-11-23T12:00:00Z");
  const day = 86_400_000;
  const tuesday = monday + day;
  const weeklyReset = monday + 5 * day;
  const steven = accountIdentityDigest("codex", "synthetic-steven");
  const malcolm = accountIdentityDigest("codex", "synthetic-malcolm");
  const wallace = accountIdentityDigest("codex", "synthetic-wallace");
  const umich = accountIdentityDigest("codex", "synthetic-umich");

  const phase = (id: string, accounts: ReadonlyArray<string>): AccountRoutingPhase => ({
    id,
    accounts,
    strategy: "ordered",
    drainTo: "zero",
    until: "allHitWeeklyZero",
    whenStalled: "wait",
  });

  const policy = (
    phases: ReadonlyArray<AccountRoutingPhase>,
    rule: Partial<AccountRoutingRule> = {},
  ): FamilyRoutingPolicy => ({
    schemaVersion: 1,
    family,
    revision: 1,
    epoch: 1,
    updatedAt: DateTime.formatIso(DateTime.makeUnsafe(monday - 1)),
    agentPins: "reroute_during_rules",
    exclude: [],
    rules: [{ id: "burn", label: "Burn-down", enabled: true, phases, onComplete: "hold", ...rule }],
  });

  effectIt.effect(
    "routes standalone policy reads to SQLite readers while a writer edits the rule",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = makeRoutingPolicyStore(sql, makeJonesTablePresence(sql));
        const { queries, trace } = traceSqlRouting();
        expect(yield* store.readEpoch(family, monday).pipe(trace)).toBeUndefined();
        const edit = policy([phase("first", [steven])]);
        const saved = yield* store.save(edit, 0, monday);
        expect(yield* store.readEpoch(family, monday).pipe(trace)).toEqual(saved);
        expect(yield* store.peek(family).pipe(trace)).toEqual({ policy: saved, latches: [] });
        expect(new Set(queries.map((row) => row.connection))).toEqual(new Set(["reader"]));

        const start = yield* Deferred.make<void>();
        const reader = yield* Deferred.await(start).pipe(
          Effect.andThen(store.readEpoch(family, monday)),
          Effect.forkChild,
        );
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const next = yield* store.save({ ...edit, rules: [] }, saved.revision, monday);
            expect(yield* store.readEpoch(family, monday)).toEqual(next);
            expect((yield* store.peek(family))?.policy).toEqual(next);
            yield* Deferred.succeed(start, undefined);
            expect(yield* Fiber.join(reader)).toEqual(saved);
          }),
        );
        expect((yield* store.readEpoch(family, monday))?.revision).toBe(2);
      }).pipe(Effect.provide(layerReaderDatabase)),
  );

  effectIt.effect("rechecks a timed rule on the writer and persists each epoch change once", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = makeRoutingPolicyStore(sql, makeJonesTablePresence(sql));
      const edit = policy([phase("first", [steven])], {
        startsAt: DateTime.formatIso(DateTime.makeUnsafe(monday)),
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(tuesday)),
      });
      const saved = yield* store.save(edit, 0, monday - 1);
      const stable = traceSqlRouting();
      expect(yield* store.readEpoch(family, monday - 1).pipe(stable.trace)).toEqual(saved);
      expect(stable.queries.map((row) => row.connection)).toEqual(["reader"]);

      const transition = traceSqlRouting();
      const activated = yield* Effect.all(
        [store.readEpoch(family, monday), store.readEpoch(family, monday)],
        { concurrency: 2 },
      ).pipe(transition.trace);
      expect(activated.map((value) => value?.epoch)).toEqual([2, 2]);
      const writes = transition.queries.filter(({ query }) =>
        query.includes("INSERT INTO jones_account_routing_policies"),
      );
      expect(writes.map((row) => row.connection)).toEqual(["writer"]);
      expect(
        transition.queries.some(
          ({ query, connection }) =>
            connection === "writer" && query.includes("FROM jones_account_routing_policies"),
        ),
      ).toBe(true);
      expect((yield* store.peek(family))?.policy).toEqual({ ...saved, epoch: 2 });
      expect((yield* store.readEpoch(family, tuesday))?.epoch).toBe(3);
      expect((yield* store.peek(family))?.policy).toEqual({ ...saved, epoch: 3 });
      expect((yield* store.readEpoch(family, tuesday + 1))?.epoch).toBe(3);
    }).pipe(Effect.provide(layerReaderDatabase)),
  );

  const account = (
    instance: string,
    accountIdentityDigest: string,
    usedPercent: number,
    observedAt = monday,
    scope: "weekly" | "account" = "weekly",
  ): RoutingCandidate => {
    const window = { scope, usedPercent, resetsAt: weeklyReset, durationMs: 7 * day };
    return {
      instanceId: ProviderInstanceId.make(instance),
      accountIdentityDigest,
      allowance:
        usedPercent >= 100
          ? { status: "blocked", resetsAt: weeklyReset }
          : { status: "eligible", weekly: [window] },
      evidence: { windows: [window], observedAt },
    };
  };

  const evaluate = (
    policy: FamilyRoutingPolicy,
    candidates: ReadonlyArray<RoutingCandidate>,
    now = monday,
    latches: ReadonlyArray<PhaseAccountLatch> = [],
  ) => evaluateRoutingPolicy({ family, policy, candidates, latches, now });

  describe("logical accounts", () => {
    it("keeps one verified account, uses its newest sample and respects explicit compatible aliases", () => {
      const native = account("codex", malcolm, 80);
      const alias = account("codex_malcolm_codex", malcolm, 30, monday + 1);
      expect(deduplicateCandidatesByAccount([alias, native])).toEqual([
        { ...alias, instanceId: native.instanceId },
      ]);
      expect(deduplicateCandidatesByAccount([native, alias], alias.instanceId)).toEqual([alias]);
      expect(
        deduplicateCandidatesByAccount([
          { ...native, allowanceKey: "one" },
          { ...alias, allowanceKey: "other" },
        ]),
      ).toEqual([{ ...native, allowanceKey: "one" }]);
      expect(
        deduplicateCandidatesByAccount([account("codex_malcolm_codex", malcolm, 90), native]),
      ).toEqual([{ ...account("codex", malcolm, 90) }]);
    });

    it("keeps missing identity evidence separate and conservatively handles simultaneous denial", () => {
      const missing = {
        instanceId: ProviderInstanceId.make("unknown"),
        allowance: { status: "unknown" },
      } as const;
      const usable = account("codex", malcolm, 40);
      const blocked = account("codex_malcolm_codex", malcolm, 100);
      expect(deduplicateCandidatesByAccount([missing, missing])).toEqual([missing, missing]);
      expect(deduplicateCandidatesByAccount([usable, blocked])).toEqual([
        { ...blocked, instanceId: usable.instanceId },
      ]);
      expect(
        deduplicateCandidatesByAccount([
          {
            ...usable,
            allowance: { status: "unknown" },
            evidence: { observedAt: monday + 1, windows: [] },
          },
          blocked,
        ]),
      ).toEqual([{ ...blocked, instanceId: usable.instanceId }]);
    });
  });

  describe("routing rules", () => {
    it("validates membership and time bounds and allows an account to recur in another phase", () => {
      const phases = [phase("one", [malcolm, wallace]), phase("two", [umich, wallace])];
      expect(validateRoutingPolicy(policy(phases))).toBeUndefined();
      const invalid = [
        policy([]),
        policy([phase("one", [])]),
        policy([phase("one", [malcolm, malcolm])]),
        { ...policy(phases), exclude: [wallace] },
        policy(phases, { startsAt: "2026-02-30T00:00:00Z" }),
        policy(phases, {
          startsAt: "2026-11-23T12:00:00Z",
          expiresAt: "2026-11-23T07:00:00-05:00",
        }),
      ];
      for (const value of invalid) expect(validateRoutingPolicy(value)).toBeDefined();
    });

    it("drains Steven before falling back to baseline or holding with the earliest known reset", () => {
      const phases = [phase("steven-first", [steven])];
      const other = account("codex", malcolm, 5);
      const low = account("steven", steven, 99);
      const limited = {
        ...low,
        allowance: { status: "blocked", resetsAt: weeklyReset } as const,
        evidence: { ...low.evidence!, zeroAllowance: low.allowance },
      };
      expect(evaluate(policy(phases), [other, limited]).decision).toMatchObject({
        instanceId: "steven",
      });
      expect(
        evaluate(policy([{ ...phases[0]!, drainTo: "normal" }]), [other, limited]).decision,
      ).toMatchObject({ reason: "phaseStalled" });
      const spent = account("steven", steven, 100);
      const held = evaluate(policy(phases), [other, spent]);
      expect(held.decision).toEqual({ reason: "ruleComplete", nextReset: weeklyReset });
      expect(held.completedPhase).toBe(true);
      expect(evaluate(policy(phases), [other], monday + 1, held.newLatches).decision).toEqual({
        reason: "ruleComplete",
        nextReset: weeklyReset,
      });
      expect(
        evaluate(policy(phases, { onComplete: "baseline" }), [other, spent]).decision,
      ).toMatchObject({ instanceId: "codex" });
    });

    it("latches staggered exhaustion and allows Wallace's reset credit to re-enter only phase two", () => {
      const plan = policy([phase("one", [malcolm, wallace]), phase("two", [wallace, umich])]);
      const first = evaluate(plan, [
        account("malcolm", malcolm, 80),
        account("wallace", wallace, 100),
        account("umich", umich, 5),
      ]);
      expect(first.newLatches.map(({ accountKey }) => accountKey)).toEqual([wallace]);
      expect(first.decision).toMatchObject({ instanceId: "malcolm" });
      expect(isAccountInPreferredSet(first, malcolm)).toBe(true);
      expect(isAccountInPreferredSet(first, wallace)).toBe(true);
      expect(isAccountInPreferredSet(first, umich)).toBe(false);

      const second = evaluate(
        plan,
        [
          account("malcolm", malcolm, 100, tuesday),
          account("wallace", wallace, 100, tuesday),
          account("umich", umich, 5, tuesday),
        ],
        tuesday,
        first.newLatches,
      );
      expect(second.phaseIndex).toBe(1);
      expect(
        second.newLatches.map(({ phaseIndex, accountKey }) => [phaseIndex, accountKey]),
      ).toEqual([[0, malcolm]]);
      expect(second.decision).toMatchObject({ instanceId: "umich" });

      const phaseTwoLatches = [...first.newLatches, ...second.newLatches];
      const stillEmpty = evaluate(
        plan,
        [account("wallace", wallace, 100, tuesday + 1), account("umich", umich, 5, tuesday + 1)],
        tuesday + 1,
        phaseTwoLatches,
      );
      expect(
        stillEmpty.newLatches.map(({ phaseIndex, accountKey }) => [phaseIndex, accountKey]),
      ).toEqual([[1, wallace]]);
      const reentered = evaluate(
        plan,
        [
          account("wallace", wallace, 3, tuesday + 2),
          account("malcolm", malcolm, 10, tuesday + 2),
          account("umich", umich, 5, tuesday + 2),
        ],
        tuesday + 2,
        [...phaseTwoLatches, ...stillEmpty.newLatches],
      );
      expect(reentered.phaseIndex).toBe(1);
      expect(reentered.decision).toMatchObject({ instanceId: "wallace" });
      expect(isAccountInPreferredSet(reentered, wallace)).toBe(true);
      expect(isAccountInPreferredSet(reentered, malcolm)).toBe(false);
    });

    it("distinguishes weekly and other account-wide zero from unknown, model or session blockers", () => {
      const weekly = phase("one", [malcolm]);
      const daily = account("codex", malcolm, 100, monday, "account");
      expect(evaluate(policy([weekly]), [daily]).newLatches).toEqual([]);
      const any = policy([{ ...weekly, until: "allHitAnyAccountWindowZero" }]);
      expect(evaluate(any, [daily]).newLatches[0]?.reason).toBe("accountWindowZero");
      const unknown = { ...daily, allowance: { status: "unknown" } } as const;
      const { evidence: _, ...modelOrSessionBlocker } = daily;
      for (const candidate of [
        unknown,
        modelOrSessionBlocker,
        account("codex", malcolm, 100, monday - 120_001),
      ]) {
        expect(evaluate(any, [candidate]).newLatches).toEqual([]);
      }
      expect(evaluate(any, [daily], weeklyReset).newLatches).toEqual([]);
    });

    it("orders accounts by phase or balances by weekly pace within the phase", () => {
      const first = phase("one", [malcolm, wallace]);
      const members = [
        account("wallace", wallace, 20),
        account("malcolm", malcolm, 90),
        account("umich", umich, 1),
      ];
      expect(evaluate(policy([first]), members).decision).toMatchObject({ instanceId: "malcolm" });
      expect(
        evaluate(policy([{ ...first, strategy: "balanced" }]), members).decision,
      ).toMatchObject({
        instanceId: "wallace",
      });
    });

    it("keeps weekly pace ranking in an active Balanced phase", () => {
      const first = { ...phase("one", [malcolm, wallace]), strategy: "balanced" } as const;
      const expiring = {
        ...account("malcolm", malcolm, 89),
        allowance: {
          status: "eligible",
          weekly: [{ usedPercent: 89, resetsAt: monday + day, durationMs: 7 * day }],
        } as const,
      };
      const higherPace = account("wallace", wallace, 16);
      expect(evaluate(policy([first]), [expiring, higherPace]).decision).toMatchObject({
        instanceId: "wallace",
      });
    });

    it("waits for the last blocker on each account before comparing accounts", () => {
      const first = phase("one", [malcolm, wallace]);
      const member = (key: string, sessionReset: number, modelReset: number) => {
        const sample = account(
          key === malcolm ? "malcolm" : "wallace",
          key,
          100,
          monday,
          "account",
        );
        return {
          ...sample,
          allowance: { status: "blocked" as const, resetsAt: monday + modelReset },
          evidence: {
            observedAt: monday,
            windows: [{ ...sample.evidence!.windows[0]!, resetsAt: monday + sessionReset }],
          },
        };
      };
      expect(
        evaluate(policy([first]), [member(malcolm, 100, 900), member(wallace, 600, 300)]).decision,
      ).toEqual({ reason: "phaseStalled", nextReset: monday + 600 });
    });

    it("spills to baseline or waits for the earliest known reset within the phase", () => {
      const first = phase("one", [malcolm, wallace]);
      const familyWindow = account("malcolm", malcolm, 100, monday, "account");
      const { evidence: _, ...wallaceSessionLimit } = account("wallace", wallace, 100);
      const members = [
        familyWindow,
        {
          ...wallaceSessionLimit,
          allowance: { status: "blocked", resetsAt: monday + 500 },
        } as const,
        account("umich", umich, 1),
      ];
      expect(evaluate(policy([first]), members).decision).toEqual({
        reason: "phaseStalled",
        nextReset: monday + 500,
      });
      expect(
        evaluate(policy([{ ...first, whenStalled: "spill" }]), members).decision,
      ).toMatchObject({
        instanceId: "umich",
      });
    });

    it("falls back at the expiry boundary, with exclusions applied before ranking", () => {
      const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(tuesday));
      const plan = {
        ...policy([phase("one", [malcolm])], { expiresAt }),
        exclude: [umich],
      };
      const members = [
        account("malcolm", malcolm, 50),
        account("umich", umich, 0),
        account("wallace", wallace, 15),
      ];
      expect(evaluate(plan, members, tuesday - 1).decision).toMatchObject({
        instanceId: "malcolm",
      });
      const expired = evaluate(plan, members, tuesday);
      expect(expired.ruleId).toBeNull();
      expect(expired.decision).toMatchObject({ instanceId: "wallace" });
      expect(isAccountInPreferredSet(expired, umich)).toBe(false);
    });
  });
});
