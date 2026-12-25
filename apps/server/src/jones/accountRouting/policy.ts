import type { AccountRoutingPreview } from "@t3tools/contracts/jones/accountRouting";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

const ACCOUNT_EVIDENCE_MAX_AGE_MS = 120_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface FamilyRoutingTraits {
  readonly shortResetSessionDetour?: boolean;
  readonly allowUnknownInRules?: boolean;
  readonly requiresPaidSafety?: boolean;
}

/** Extra usage as Claude reported it on a turn. "limited" is on, but out of credits or at a cap. */
export type ReportedBilling = "off" | "on" | "limited";

export type PaidSafety = NonNullable<
  NonNullable<(typeof AccountRoutingPreview.Type)["billingSafety"]>[number]["decision"]
>;

/** `attestationAllowed` marks a verified launcher that cannot report billing at all. */
export type ObservedPaidSafety = (
  | { readonly status: "verified_off" | "on" }
  | { readonly status: "unknown"; readonly attestationAllowed: boolean }
) & {
  /** When a live check of this account that found extra usage off began. */
  readonly offAt?: number;
};

/**
 * Saved reports without each "on" that a newer live check found off, so turning extra usage off
 * takes effect at once. The check covers every launcher on the account, unless one still finds it
 * on. A live off can also mean out of credits, so it removes a report and never stands in for one.
 */
export function reconciledBilling<
  Reading extends { readonly state: ReportedBilling; readonly observedAt: number },
>(
  saved: ReadonlyMap<string, Reading>,
  live: ReadonlyArray<{ readonly accountKey: string; readonly safety: ObservedPaidSafety }>,
): ReadonlyMap<string, Reading> {
  const paid = new Set(
    live.flatMap(({ accountKey, safety }) => (safety.status === "on" ? [accountKey] : [])),
  );
  const contradicted = (key: string, observedAt: number) =>
    !paid.has(key) &&
    live.some(
      ({ accountKey, safety }) =>
        accountKey === key && safety.offAt !== undefined && safety.offAt > observedAt,
    );
  return new Map(
    [...saved].filter(
      ([key, { state, observedAt }]) => state !== "on" || !contradicted(key, observedAt),
    ),
  );
}

/**
 * The one billing decision for an account, from a live check and its reconciled saved report.
 * Selection, preview, the check before a prompt and the running-worker check all use it, so none
 * can refuse a launch that another admitted.
 */
export function paidSafety(
  observed: ObservedPaidSafety,
  reported: ReportedBilling | undefined,
): PaidSafety {
  if (reported === "on") return "on";
  if (observed.status !== "unknown") return observed.status;
  if (reported === "off") return "reported_off";
  if (reported === "limited") return "reported_limited";
  // The first turn on a launcher that cannot report billing supplies the reading.
  return observed.attestationAllowed ? "unreported" : "unknown";
}

export const admitsPaidSafety = (safety: PaidSafety) =>
  safety === "verified_off" || safety === "reported_off" || safety === "unreported";

export interface AllowanceWindow {
  readonly usedPercent: number;
  readonly resetsAt: number | null;
  readonly durationMs: number;
}

export type AccountAllowance =
  | { readonly status: "unknown" }
  | { readonly status: "blocked"; readonly resetsAt: number | null }
  | {
      readonly status: "eligible";
      readonly weekly: ReadonlyArray<AllowanceWindow>;
      readonly session?: AllowanceWindow;
    };

export interface AccountQuotaWindow extends AllowanceWindow {
  readonly scope: "weekly" | "account";
}

export interface RoutingAllowanceEvidence {
  /** Positive, current native readings. These never count as phase latch evidence. */
  readonly headroom?: readonly string[];
  readonly observedAt: number;
  readonly windows: ReadonlyArray<AccountQuotaWindow>;
  readonly expiringWeeklyAllowance?: AccountAllowance;
  readonly zeroAllowance?: AccountAllowance;
}

// Keep native observation metadata private to routing and preserve the allowance shape
// used by existing observers and admission checks.
const routingEvidence = new WeakMap<AccountAllowance, RoutingAllowanceEvidence>();

export function withRoutingEvidence(
  allowance: AccountAllowance,
  evidence: RoutingAllowanceEvidence,
): AccountAllowance {
  routingEvidence.set(allowance, evidence);
  return allowance;
}

export const readRoutingEvidence = (allowance: AccountAllowance) => routingEvidence.get(allowance);

export function currentObservation(observedAt: number, now: number): boolean {
  return observedAt <= now && now - observedAt <= ACCOUNT_EVIDENCE_MAX_AGE_MS;
}

function hasCurrentReset(window: AllowanceWindow, now: number): boolean {
  return window.resetsAt !== null && window.resetsAt > now;
}

export function isExpiringWeeklyReset(resetsAt: number | null, now: number): resetsAt is number {
  return (
    resetsAt !== null && Number.isFinite(resetsAt) && resetsAt > now && resetsAt - now <= DAY_MS
  );
}

export function isReportedUsagePercent(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

// Unreported usage (NaN, infinite or negative) is unreadable, not headroom: NaN passes every threshold.
// A window that has not started reports no reset; with nothing used it is fully readable.
function isReadableWindow(window: AllowanceWindow, now: number): boolean {
  return (
    isReportedUsagePercent(window.usedPercent) &&
    (hasCurrentReset(window, now) || (window.resetsAt === null && window.usedPercent === 0))
  );
}

export function blockingReset(resets: ReadonlyArray<number | null>): number | null {
  const dated = resets.filter((reset): reset is number => reset !== null);
  return dated.length > 0 && dated.length === resets.length ? Math.max(...dated) : null;
}

export function claudeAllowance(input: {
  readonly session: AllowanceWindow | undefined;
  readonly weekly: ReadonlyArray<AllowanceWindow>;
  readonly hasOverallWeek: boolean;
  readonly hasUnreadableWindows?: boolean;
  readonly relaxExpiringWeekly?: boolean;
  readonly drainToZero?: boolean;
  readonly now: number;
}): AccountAllowance {
  const { session, weekly, hasOverallWeek, now } = input;
  const blockers = [
    ...(session && (input.drainToZero ? session.usedPercent >= 100 : session.usedPercent > 70)
      ? [session]
      : []),
    ...weekly.filter((window) => {
      const relax =
        input.drainToZero ||
        (input.relaxExpiringWeekly && isExpiringWeeklyReset(window.resetsAt, now));
      return window.usedPercent >= (relax ? 100 : 90);
    }),
  ].filter((window) => window.resetsAt === null || window.resetsAt > now);
  if (blockers.length > 0) {
    return {
      status: "blocked",
      resetsAt: blockingReset(blockers.map((window) => window.resetsAt)),
    };
  }
  if (
    !session ||
    !hasOverallWeek ||
    input.hasUnreadableWindows ||
    !isReadableWindow(session, now) ||
    !weekly.every((window) => isReadableWindow(window, now))
  ) {
    return { status: "unknown" };
  }
  return { status: "eligible", session, weekly };
}

function pace(window: AllowanceWindow, now: number) {
  const remainingMs = (window.resetsAt ?? now) - now;
  const fraction = Math.max(0, Math.min(1, 1 - remainingMs / window.durationMs));
  const ahead = window.usedPercent - 100 * fraction ** 0.75;
  return {
    ahead,
    surplusPerDay: remainingMs > 0 ? Math.max(0, -ahead) / (remainingMs / DAY_MS) : 0,
  };
}

export function chooseAccount(
  traits: FamilyRoutingTraits,
  members: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly allowance: AccountAllowance;
  }>,
  now: number,
  { prioritizeExpiringWeekly = true } = {},
): { readonly instanceId: ProviderInstanceId } | { readonly nextReset: number | null } {
  const ordered = members.toSorted((a, b) =>
    a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0,
  );
  const eligible = ordered
    .flatMap(({ instanceId, allowance }) => {
      if (allowance.status !== "eligible") return [];
      const weeklyPace = allowance.weekly.map((window) => ({ ...pace(window, now), window }));
      return [
        {
          instanceId,
          session: allowance.session,
          weeklyPace,
          score:
            weeklyPace.length > 0 ? Math.min(...weeklyPace.map((entry) => entry.surplusPerDay)) : 0,
          earliestExpiringResetAt: Math.min(
            ...allowance.weekly.flatMap(({ resetsAt }) =>
              isExpiringWeeklyReset(resetsAt, now) ? [resetsAt] : [],
            ),
          ),
        },
      ];
    })
    .sort((a, b) => b.score - a.score);
  if (prioritizeExpiringWeekly) {
    // Iteration order already breaks ties by descending score, then ascending instance ID.
    let winner: (typeof eligible)[number] | undefined;
    for (const candidate of eligible) {
      if (candidate.earliestExpiringResetAt < (winner?.earliestExpiringResetAt ?? Infinity)) {
        winner = candidate;
      }
    }
    if (winner) return { instanceId: winner.instanceId };
  }
  const normal = eligible[0];
  if (normal) {
    if (!traits.shortResetSessionDetour || !normal.session)
      return { instanceId: normal.instanceId };
    const normalReset = normal.session.resetsAt;
    const behind = normal.weeklyPace.filter((entry) => entry.ahead < 0);
    if (
      normalReset !== null &&
      behind.length > 0 &&
      behind.every(
        ({ window }) => window.resetsAt !== null && window.resetsAt - now >= 12 * HOUR_MS,
      )
    ) {
      const detour = eligible
        .slice(1)
        .find(
          ({ session, weeklyPace }) =>
            session !== undefined &&
            session.usedPercent <= 60 &&
            session.resetsAt !== null &&
            session.resetsAt > now &&
            session.resetsAt <= now + HOUR_MS &&
            session.resetsAt < normalReset &&
            weeklyPace.every((entry) => entry.ahead <= 15),
        );
      if (detour) return { instanceId: detour.instanceId };
    }
    return { instanceId: normal.instanceId };
  }
  const unknown = ordered.find(({ allowance }) => allowance.status === "unknown");
  if (unknown) return { instanceId: unknown.instanceId };
  const resets = ordered.flatMap(({ allowance }) =>
    allowance.status === "blocked" && allowance.resetsAt !== null ? [allowance.resetsAt] : [],
  );
  return { nextReset: resets.length > 0 ? Math.min(...resets) : null };
}
