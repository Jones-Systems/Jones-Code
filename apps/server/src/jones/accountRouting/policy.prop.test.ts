import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Schema from "effect/Schema";

import {
  chooseAccount,
  claudeAllowance,
  isExpiringWeeklyReset,
  type AccountAllowance,
  type AllowanceWindow,
  type FamilyRoutingTraits,
} from "./policy.ts";

// Fixed runs and seed keep these properties deterministic and fast in PR CI.
const checks = { arbitrary: { runs: 300, seed: 20261211 } } as const;

const now = Date.parse("2026-11-18T16:00:00.000Z");
const hour = 3_600_000;
const day = 24 * hour;
const week = 7 * day;

type ClaudeInput = Parameters<typeof claudeAllowance>[0];
type Member = { readonly instanceId: ProviderInstanceId; readonly allowance: AccountAllowance };
type Selection = ReturnType<typeof chooseAccount>;

const integer = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));
const finite = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Finite.check(Schema.isBetween({ minimum, maximum })));
// Shrinks toward the first table entry.
const pick = <A>(table: ReadonlyArray<A>) =>
  Arbitrary.map(integer(0, table.length - 1), (index) => table[index]!);
const oneOf = <A>(...choices: ReadonlyArray<Arbitrary.Arbitrary<A>>) =>
  Arbitrary.flatMap(integer(0, choices.length - 1), (index) => choices[index]!);
const optional = <A>(value: Arbitrary.Arbitrary<A>) =>
  oneOf<A | undefined>(Arbitrary.Constant(undefined), value);
const boolean = pick([false, true]);
// Optional properties are omitted rather than set to undefined.
const present = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> =>
  value === undefined ? {} : ({ [key]: value } as Record<K, V>);

// Values straddle every threshold the policy compares against.
const usedPercent = oneOf(
  pick([0, 30, 55, 60, 60.1, 69.99, 70, 70.01, 89.99, 90, 95, 99.99, 100, 120]),
  finite(0, 120),
);
// Usage percentages outside the reported contract (finite and non-negative).
const unreportedPercent = pick([
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  -5,
]);
const anyPercent = oneOf(usedPercent, unreportedPercent);

const resetOffset = oneOf(
  pick([
    -hour,
    0,
    hour / 2,
    hour,
    3 * hour,
    12 * hour - 1,
    12 * hour,
    23 * hour,
    day,
    day + 1,
    2 * day,
    5 * day,
    week,
  ]),
  finite(-day, 8 * day),
);
const resetsAt = oneOf<number | null>(
  Arbitrary.Constant(null),
  Arbitrary.map(resetOffset, (offset) => now + offset),
);

const windowOf = (percent: Arbitrary.Arbitrary<number>) =>
  Arbitrary.map(
    Arbitrary.all({ usedPercent: percent, resetsAt, durationMs: pick([5 * hour, week]) }),
    (window): AllowanceWindow => window,
  );
const reportedWindow = windowOf(usedPercent);
const anyWindow = windowOf(anyPercent);

const claudeInputOf = (window: Arbitrary.Arbitrary<AllowanceWindow>) =>
  Arbitrary.map(
    Arbitrary.all({
      session: optional(window),
      weekly: Arbitrary.array(window, { maxLength: 3 }),
      hasOverallWeek: boolean,
      hasUnreadableWindows: optional(boolean),
      drainToZero: optional(boolean),
    }),
    ({ hasUnreadableWindows, drainToZero, ...input }): ClaudeInput => ({
      ...input,
      ...present("hasUnreadableWindows", hasUnreadableWindows),
      ...present("drainToZero", drainToZero),
      now,
    }),
  );
const claudeInput = claudeInputOf(reportedWindow);
const anyClaudeInput = claudeInputOf(anyWindow);

const allowanceOf = (window: Arbitrary.Arbitrary<AllowanceWindow>) =>
  oneOf<AccountAllowance>(
    Arbitrary.Constant({ status: "unknown" }),
    Arbitrary.map(resetsAt, (reset) => ({ status: "blocked", resetsAt: reset })),
    Arbitrary.map(
      Arbitrary.all({
        session: optional(window),
        weekly: Arbitrary.array(window, { maxLength: 3 }),
      }),
      ({ session, weekly }) => ({
        status: "eligible",
        weekly,
        ...(session === undefined ? {} : { session }),
      }),
    ),
    // Allowances as production observations derive them.
    Arbitrary.map(claudeInputOf(window), claudeAllowance),
  );
const allowance = allowanceOf(reportedWindow);
const anyAllowance = allowanceOf(anyWindow);

const memberId = (index: number) => ProviderInstanceId.make(`acct-${index}`);
// Distinct IDs whose sort order is unrelated to generation order.
const membersOf = (allowances: Arbitrary.Arbitrary<AccountAllowance>) =>
  Arbitrary.map(
    Arbitrary.all({
      allowances: Arbitrary.array(allowances, { maxLength: 6 }),
      seed: integer(0, 1_000_000),
    }),
    ({ allowances: generated, seed }): ReadonlyArray<Member> =>
      shuffle(
        generated.map((_, index) => memberId(index)),
        seed,
      ).map((instanceId, index) => ({ instanceId, allowance: generated[index]! })),
  );
const members = membersOf(allowance);
const anyMembers = membersOf(anyAllowance);

const traits = Arbitrary.map(
  Arbitrary.all({
    shortResetSessionDetour: optional(boolean),
    allowUnknownInRules: optional(boolean),
    requiresPaidSafety: optional(boolean),
  }),
  (generated): FamilyRoutingTraits => ({
    ...present("shortResetSessionDetour", generated.shortResetSessionDetour),
    ...present("allowUnknownInRules", generated.allowUnknownInRules),
    ...present("requiresPaidSafety", generated.requiresPaidSafety),
  }),
);

function shuffle<A>(values: ReadonlyArray<A>, seed: number): Array<A> {
  const result = [...values];
  let state = seed >>> 0 || 1;
  for (let index = result.length - 1; index > 0; index--) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    const other = state % (index + 1);
    [result[index], result[other]] = [result[other]!, result[index]!];
  }
  return result;
}

const statusOf = (selected: ReadonlyArray<Member>, selection: Selection) =>
  "instanceId" in selection
    ? selected.find(({ instanceId }) => instanceId === selection.instanceId)?.allowance.status
    : undefined;

const earliestExpiringReset = (allowance: AccountAllowance) =>
  allowance.status === "eligible"
    ? Math.min(
        ...allowance.weekly.flatMap(({ resetsAt: reset }) =>
          isExpiringWeeklyReset(reset, now) ? [reset] : [],
        ),
      )
    : Number.POSITIVE_INFINITY;

describe("account routing policy properties", () => {
  it.prop(
    "chooseAccount returns a member ID or a next reset, and never throws",
    { traits, members: anyMembers, prioritizeExpiringWeekly: boolean },
    ({ traits, members, prioritizeExpiringWeekly }) => {
      const selection = chooseAccount(traits, members, now, { prioritizeExpiringWeekly });
      expect(Object.keys(selection)).toHaveLength(1);
      if ("instanceId" in selection) {
        expect(members.map(({ instanceId }) => instanceId)).toContain(selection.instanceId);
      } else {
        expect(selection.nextReset === null || typeof selection.nextReset === "number").toBe(true);
      }
    },
    checks,
  );

  it.prop(
    "chooseAccount never selects a blocked member and selects an unknown member only without an eligible one",
    { traits, members: anyMembers, prioritizeExpiringWeekly: boolean },
    ({ traits, members, prioritizeExpiringWeekly }) => {
      const selection = chooseAccount(traits, members, now, { prioritizeExpiringWeekly });
      const statuses = members.map(({ allowance }) => allowance.status);
      const expected = statuses.includes("eligible")
        ? "eligible"
        : statuses.includes("unknown")
          ? "unknown"
          : undefined;
      expect(statusOf(members, selection)).toBe(expected);
    },
    checks,
  );

  it.prop(
    "chooseAccount does not depend on member order",
    {
      traits,
      members: anyMembers,
      prioritizeExpiringWeekly: boolean,
      seed: integer(0, 1_000_000),
    },
    ({ traits, members, prioritizeExpiringWeekly, seed }) => {
      const options = { prioritizeExpiringWeekly };
      expect(chooseAccount(traits, shuffle(members, seed), now, options)).toEqual(
        chooseAccount(traits, members, now, options),
      );
    },
    checks,
  );

  it.prop(
    "chooseAccount reports the earliest known reset when every member is blocked",
    {
      traits,
      resets: Arbitrary.array(resetsAt, { maxLength: 6 }),
      prioritizeExpiringWeekly: boolean,
    },
    ({ traits, resets, prioritizeExpiringWeekly }) => {
      const blocked = resets.map((reset, index) => ({
        instanceId: memberId(index),
        allowance: { status: "blocked" as const, resetsAt: reset },
      }));
      const known = resets.filter((reset) => reset !== null);
      expect(chooseAccount(traits, blocked, now, { prioritizeExpiringWeekly })).toEqual({
        nextReset: known.length > 0 ? Math.min(...known) : null,
      });
    },
    checks,
  );

  it.prop(
    "chooseAccount prioritizes the eligible member whose weekly window expires first within 24 hours",
    { traits, members },
    ({ traits, members }) => {
      const earliest = Math.min(
        ...members.map(({ allowance }) => earliestExpiringReset(allowance)),
      );
      if (!Number.isFinite(earliest)) return;
      const selection = chooseAccount(traits, members, now);
      expect("instanceId" in selection).toBe(true);
      const winner = members.find(
        ({ instanceId }) => "instanceId" in selection && instanceId === selection.instanceId,
      );
      expect(winner && earliestExpiringReset(winner.allowance)).toBe(earliest);
    },
    checks,
  );

  it.prop(
    "claudeAllowance keeps eligible and blocked results when drained to zero",
    { input: anyClaudeInput },
    ({ input }) => {
      const ordinary = claudeAllowance({ ...input, drainToZero: false });
      const drained = claudeAllowance({ ...input, drainToZero: true });
      if (ordinary.status === "eligible") expect(drained.status).toBe("eligible");
      if (drained.status === "blocked") expect(ordinary.status).toBe("blocked");
    },
    checks,
  );

  it.prop(
    "claudeAllowance is eligible only with readable current windows below their thresholds",
    { input: anyClaudeInput },
    ({ input }) => {
      const allowance = claudeAllowance(input);
      if (allowance.status === "blocked") {
        expect(allowance.resetsAt === null || allowance.resetsAt > now).toBe(true);
      }
      if (allowance.status !== "eligible") return;
      const sessionLimit = input.drainToZero ? 100 : 70;
      const weeklyLimit = input.drainToZero ? 100 : 90;
      const { session } = input;
      expect(session).toBeDefined();
      expect(input.hasOverallWeek).toBe(true);
      expect(input.hasUnreadableWindows ?? false).toBe(false);
      expect(allowance.session).toBe(session);
      expect(allowance.weekly).toBe(input.weekly);
      for (const window of [session!, ...input.weekly]) {
        // Only a window that has not started may lack a reset, and then nothing is used.
        if (window.resetsAt === null) expect(window.usedPercent).toBe(0);
        else expect(window.resetsAt).toBeGreaterThan(now);
        expect(Number.isFinite(window.usedPercent)).toBe(true);
        expect(window.usedPercent).toBeGreaterThanOrEqual(0);
      }
      if (input.drainToZero) expect(session!.usedPercent).toBeLessThan(sessionLimit);
      else expect(session!.usedPercent).toBeLessThanOrEqual(sessionLimit);
      for (const window of input.weekly) expect(window.usedPercent).toBeLessThan(weeklyLimit);
    },
    checks,
  );

  it.prop(
    "claudeAllowance matches its contract for reported usage percentages",
    { input: claudeInput },
    ({ input }) => {
      const allowance = claudeAllowance(input);
      const sessionBlocks =
        input.session !== undefined &&
        (input.drainToZero ? input.session.usedPercent >= 100 : input.session.usedPercent > 70) &&
        (input.session.resetsAt === null || input.session.resetsAt > now);
      const weeklyBlocks = input.weekly.some(
        (window) =>
          window.usedPercent >= (input.drainToZero ? 100 : 90) &&
          (window.resetsAt === null || window.resetsAt > now),
      );
      expect(allowance.status === "blocked").toBe(sessionBlocks || weeklyBlocks);
    },
    checks,
  );
});

describe("account routing policy regressions", () => {
  it("claudeAllowance is unknown rather than eligible for unreported usage percentages", () => {
    const window = (usedPercent: number, durationMs: number): AllowanceWindow => ({
      usedPercent,
      resetsAt: now + 3 * hour,
      durationMs,
    });
    for (const unreported of [Number.NaN, Number.NEGATIVE_INFINITY, -5]) {
      expect(
        claudeAllowance({
          session: window(unreported, 5 * hour),
          weekly: [window(20, week)],
          hasOverallWeek: true,
          now,
        }),
      ).toEqual({ status: "unknown" });
      expect(
        claudeAllowance({
          session: window(20, 5 * hour),
          weekly: [window(unreported, week)],
          hasOverallWeek: true,
          drainToZero: true,
          now,
        }),
      ).toEqual({ status: "unknown" });
    }
  });

  it("claudeAllowance reads an unstarted window, with no reset and nothing used, as eligible", () => {
    // Codex-V3 routing vectors RV-0276 and RV-0277 found that an idle account read as unknown,
    // so it started only through the unknown fallback or lost to a partly used account.
    const unstarted = (durationMs: number): AllowanceWindow => ({
      usedPercent: 0,
      resetsAt: null,
      durationMs,
    });
    const started = (usedPercent: number, resetIn: number, durationMs: number) => ({
      usedPercent,
      resetsAt: now + resetIn,
      durationMs,
    });
    const allowance = (session: AllowanceWindow, weekly: AllowanceWindow) =>
      claudeAllowance({ session, weekly: [weekly], hasOverallWeek: true, now });
    expect(allowance(unstarted(5 * hour), started(20, 3 * hour, week)).status).toBe("eligible");
    expect(allowance(started(20, 3 * hour, 5 * hour), unstarted(week)).status).toBe("eligible");
    // Any usage without a current reset stays unreadable.
    expect(
      allowance({ ...unstarted(5 * hour), usedPercent: 0.01 }, started(20, 3 * hour, week)),
    ).toEqual({ status: "unknown" });
    const partlyUsed = {
      instanceId: ProviderInstanceId.make("a-partly-used"),
      allowance: allowance(started(60, 3 * hour, 5 * hour), started(50, 5 * day, week)),
    };
    const idle = {
      instanceId: ProviderInstanceId.make("b-idle"),
      allowance: allowance(unstarted(5 * hour), started(10, 5 * day, week)),
    };
    expect(chooseAccount({}, [partlyUsed, idle], now)).toEqual({ instanceId: idle.instanceId });
  });
});
