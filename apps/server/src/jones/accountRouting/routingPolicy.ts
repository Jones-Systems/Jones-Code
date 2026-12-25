import type { AccountKey, FamilyRoutingPolicy } from "@t3tools/contracts/jones/accountRouting";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  chooseAccount,
  currentObservation,
  blockingReset,
  admitsPaidSafety,
  paidSafety,
  type AccountAllowance,
  type FamilyRoutingTraits,
  type ObservedPaidSafety,
  type AccountQuotaWindow,
  type RoutingAllowanceEvidence,
} from "./policy.ts";
import { mayBeSameAccount, NO_ACCOUNT_LINKS, type AccountLinks } from "./accountLinks.ts";
import type { LiveBilling, ReportedBillingByAccount } from "./claudeBilling.ts";
import { matchingLimit, type ReactiveLimit } from "./reactiveAccountLimits.ts";

export { FamilyRoutingPolicy } from "@t3tools/contracts/jones/accountRouting";
export type {
  AccountKey,
  AccountRoutingPhase,
  AccountRoutingRule,
} from "@t3tools/contracts/jones/accountRouting";

type BillingSafetyAttestation = NonNullable<
  FamilyRoutingPolicy["billingSafetyAttestations"]
>[number];
const MAX_ATTESTATION_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export const PhaseLatchReason = Schema.Literals(["weeklyZero", "accountWindowZero"]);
export interface PhaseAccountLatch {
  readonly ruleId: string;
  readonly phaseIndex: number;
  readonly accountKey: AccountKey;
  readonly hitAt: string;
  readonly reason: typeof PhaseLatchReason.Type;
  readonly resetsAt?: number;
}

export interface PhaseLatchCandidate extends PhaseAccountLatch {
  readonly evidence: AccountQuotaWindow & {
    readonly observedAt: number;
    readonly resetsAt: number;
  };
}

export function timestamp(value: string | null | undefined, fallback: number): number {
  if (value == null) return fallback;
  // Require an unambiguous time zone and reject dates that Date.parse would normalize.
  const date =
    /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(
      value,
    );
  if (!date) return NaN;
  const midnight = DateTime.make(`${date[1]}T00:00:00Z`);
  if (Option.isNone(midnight) || !DateTime.formatIso(midnight.value).startsWith(`${date[1]}T`))
    return NaN;
  return Date.parse(value);
}

function validBillingAttestation(attestation: BillingSafetyAttestation): boolean {
  const issuedAt = timestamp(attestation.issuedAt, NaN);
  const expiresAt = timestamp(attestation.expiresAt, NaN);
  return expiresAt > issuedAt && expiresAt - issuedAt <= MAX_ATTESTATION_AGE_MS;
}

export function validateRoutingPolicy(policy: FamilyRoutingPolicy): string | undefined {
  if (!Number.isFinite(timestamp(policy.updatedAt, NaN))) return "Invalid policy update time.";
  if (policy.revision < 0 || policy.epoch < 0) return "Invalid policy revision or epoch.";
  const attestations = policy.billingSafetyAttestations ?? [];
  if (
    attestations.length > 0 &&
    (policy.family !== "claudeAgent" ||
      new Set(attestations.map(({ accountKey }) => accountKey)).size !== attestations.length ||
      attestations.some((attestation) => !validBillingAttestation(attestation)))
  )
    return "Invalid Claude billing safety attestation.";
  const ruleIds = new Set<string>();
  const excluded = new Set(policy.exclude);
  for (const rule of policy.rules) {
    if (ruleIds.has(rule.id)) return "Duplicate rule ID.";
    ruleIds.add(rule.id);
    if (!(timestamp(rule.startsAt, -Infinity) < timestamp(rule.expiresAt, Infinity)))
      return "Invalid rule time window.";
    if (rule.phases.length === 0) return "A rule must contain a phase.";
    const phaseIds = new Set<string>();
    for (const phase of rule.phases) {
      if (phaseIds.has(phase.id)) return "Duplicate phase ID in a rule.";
      phaseIds.add(phase.id);
      if (phase.accounts.length === 0) return "A phase must contain an account.";
      if (new Set(phase.accounts).size !== phase.accounts.length) return "Duplicate phase account.";
      if (rule.enabled && phase.accounts.some((account) => excluded.has(account)))
        return "Excluded phase account.";
    }
  }
}

export interface RoutingCandidate {
  readonly instanceId: ProviderInstanceId;
  readonly accountIdentityDigest?: AccountKey;
  /** The key this launcher itself can prove, when its account goes by another. */
  readonly bindingDigest?: AccountKey;
  readonly billingSafety?: (now: number) => ObservedPaidSafety;
  readonly allowance: AccountAllowance;
  readonly evidence?: RoutingAllowanceEvidence;
  /** Allowance can be transferred only between instances probed for the same model. */
  readonly allowanceKey?: string;
}

function observedUsage(candidate: RoutingCandidate): ReadonlyArray<number> {
  const allowance = candidate.evidence?.zeroAllowance ?? candidate.allowance;
  return [
    ...(candidate.evidence?.windows.map(({ usedPercent }) => usedPercent) ?? []),
    ...(allowance.status === "eligible"
      ? [...allowance.weekly, ...(allowance.session ? [allowance.session] : [])].map(
          ({ usedPercent }) => usedPercent,
        )
      : []),
  ].sort((a, b) => b - a);
}

function compareEvidence(a: RoutingCandidate, b: RoutingCandidate): number {
  // An unsupported sample supplies no allowance with which to supersede a reported limit.
  const aUnknown = a.allowance.status === "unknown";
  const bUnknown = b.allowance.status === "unknown";
  if (aUnknown !== bUnknown) return aUnknown ? 1 : -1;
  const aTime = a.evidence?.observedAt ?? -Infinity;
  const bTime = b.evidence?.observedAt ?? -Infinity;
  if (aTime !== bTime) return bTime - aTime;
  const priority = { blocked: 0, eligible: 1, unknown: 2 };
  const restriction = priority[a.allowance.status] - priority[b.allowance.status];
  if (restriction !== 0) return restriction;
  const left = observedUsage(a);
  const right = observedUsage(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (right[i] ?? -1) - (left[i] ?? -1);
    if (difference !== 0) return difference;
  }
  return 0;
}

export function deduplicateCandidatesByAccount(
  candidates: ReadonlyArray<RoutingCandidate>,
  preferredInstanceId?: ProviderInstanceId,
): ReadonlyArray<RoutingCandidate> {
  const ordered = candidates.toSorted((a, b) => {
    if (a.instanceId === b.instanceId) return 0;
    if (a.instanceId === preferredInstanceId) return -1;
    if (b.instanceId === preferredInstanceId) return 1;
    return a.instanceId < b.instanceId ? -1 : 1;
  });
  const groups = Map.groupBy(ordered, (candidate) => candidate.accountIdentityDigest || Symbol());
  return Array.from(groups.values()).flatMap(([representative, ...aliases]) => {
    if (!representative) return [];
    const freshest = aliases
      .filter((alias) => alias.allowanceKey === representative.allowanceKey)
      .reduce((best, alias) => (compareEvidence(alias, best) < 0 ? alias : best), representative);
    const { evidence, allowance } = freshest;
    const { evidence: _evidence, ...compatible } = representative;
    return [{ ...compatible, allowance, ...(evidence === undefined ? {} : { evidence }) }];
  });
}

export function activeRoutingRule(policy: FamilyRoutingPolicy, now: number) {
  return policy.rules.find(
    (rule) =>
      rule.enabled &&
      now >= timestamp(rule.startsAt, -Infinity) &&
      now < timestamp(rule.expiresAt, Infinity),
  );
}

export function reroutesAgentPins(policy: FamilyRoutingPolicy | undefined, now: number): boolean {
  return (
    policy?.agentPins === "always_reroute" ||
    (policy?.agentPins === "reroute_during_rules" && activeRoutingRule(policy, now) !== undefined)
  );
}

type RoutingDecision =
  | { readonly instanceId: ProviderInstanceId; readonly allowanceVerified: boolean }
  | {
      readonly nextReset: number | null;
      readonly reason: "noAllowance" | "ruleComplete" | "phaseStalled";
    };

export interface RoutingPolicyEvaluation {
  readonly decision: RoutingDecision;
  readonly candidates: ReadonlyArray<RoutingCandidate>;
  readonly billingSafety: ReturnType<typeof billingSnapshot>;
  /** The saved report that counts for each account. */
  readonly reportedBilling: ReportedBillingByAccount;
  readonly billingDrops: ReadonlyMap<
    ProviderInstanceId,
    "billingSafetyUnverified" | "paidUsageEnabled"
  >;
  readonly launchCandidates: ReadonlyArray<RoutingCandidate>;
  readonly preferredAccounts: ReadonlyArray<AccountKey>;
  /** A stalled rule can spill to baseline while retaining its phase index. */
  readonly preferenceSource: "baseline" | "rule";
  readonly ruleId: string | null;
  readonly phaseIndex: number | null;
  readonly newLatches: ReadonlyArray<PhaseLatchCandidate>;
  readonly completedPhase: boolean;
}

export function isAccountInPreferredSet(
  evaluation: RoutingPolicyEvaluation,
  accountKey: AccountKey,
): boolean {
  return evaluation.preferredAccounts.includes(accountKey);
}

function accountKeys(candidates: ReadonlyArray<RoutingCandidate>): ReadonlyArray<AccountKey> {
  return candidates.flatMap(({ accountIdentityDigest }) =>
    accountIdentityDigest ? [accountIdentityDigest] : [],
  );
}

function nextReset(candidates: ReadonlyArray<RoutingCandidate>, now: number): number | null {
  const resets = candidates.flatMap(({ allowance, evidence }) => {
    const blockers = [
      ...(allowance.status === "blocked" ? [allowance.resetsAt] : []),
      ...(evidence?.windows ?? [])
        .filter(({ usedPercent }) => usedPercent >= 100)
        .map(({ resetsAt }) => resetsAt),
    ].filter((reset): reset is number => reset !== null && Number.isFinite(reset) && reset > now);
    return blockers.length ? [Math.max(...blockers)] : [];
  });
  return resets.length > 0 ? Math.min(...resets) : null;
}

export interface BillingObservation {
  readonly instanceId: ProviderInstanceId;
  readonly accountKey: string;
  readonly bindingDigest?: AccountKey;
  readonly observe: RoutingCandidate["billingSafety"];
}

export const liveBilling = (
  observations: readonly BillingObservation[],
  now: number,
): ReadonlyArray<LiveBilling> =>
  observations.map(({ accountKey, bindingDigest = accountKey, observe }) => ({
    accountKey: bindingDigest,
    safety: observe?.(now) ?? UNOBSERVED,
  }));

export const UNOBSERVED = { status: "unknown", attestationAllowed: false } as const;

export function billingSnapshot(
  observations: readonly BillingObservation[],
  now: number,
  reported: ReportedBillingByAccount = new Map(),
  links: AccountLinks = NO_ACCOUNT_LINKS,
) {
  const live = liveBilling(observations, now);
  return observations.map(({ instanceId, accountKey, bindingDigest = accountKey, observe }) => {
    const safety = observe?.(now) ?? UNOBSERVED;
    const decision = paidSafety(safety, reported.get(bindingDigest)?.state);
    const paidOnVeto = decision === "on" || foundPaid(links, live, bindingDigest);
    return {
      instanceId,
      accountKey,
      status: safety.status,
      attestationAllowed: safety.status === "unknown" && safety.attestationAllowed,
      decision: paidOnVeto ? ("on" as const) : decision,
      paidOnVeto,
    };
  });
}

/** Whether any launcher that may be on this account finds extra usage on right now. */
const foundPaid = (links: AccountLinks, live: ReadonlyArray<LiveBilling>, key: AccountKey) =>
  live.some(
    ({ accountKey, safety }) => safety.status === "on" && mayBeSameAccount(links, accountKey, key),
  );

export function evaluateRoutingPolicy(input: {
  readonly limits?: readonly ReactiveLimit[];
  readonly billingObservations?: readonly BillingObservation[];
  readonly reportedBilling?: ReportedBillingByAccount;
  readonly links?: AccountLinks;
  readonly family: ProviderDriverKind;
  readonly policy?: FamilyRoutingPolicy;
  readonly traits?: FamilyRoutingTraits;
  readonly candidates: ReadonlyArray<RoutingCandidate>;
  readonly latches?: ReadonlyArray<PhaseAccountLatch>;
  readonly preferredInstanceId?: ProviderInstanceId;
  readonly now: number;
}): RoutingPolicyEvaluation {
  const { family, now } = input;
  const policy = input.policy?.family === family ? input.policy : undefined;
  const excluded = new Set(policy?.exclude);
  const traits = input.traits ?? {};
  const links = input.links ?? NO_ACCOUNT_LINKS;
  const reportedBilling: ReportedBillingByAccount = input.reportedBilling ?? new Map();
  const billingObservations = input.billingObservations ?? [];
  const checked = input.candidates.map((candidate) => {
    const key = candidate.bindingDigest ?? candidate.accountIdentityDigest;
    const live = key === undefined ? undefined : candidate.billingSafety?.(now);
    return { candidate, key, live: live ?? UNOBSERVED };
  });
  const live = [
    ...liveBilling(billingObservations, now),
    ...checked.flatMap(({ key, live }) =>
      key === undefined ? [] : [{ accountKey: key, safety: live }],
    ),
  ];
  const observed = checked.map(({ candidate, key, live: safety }) => ({
    candidate,
    safety:
      key !== undefined && foundPaid(links, live, key)
        ? ("on" as const)
        : paidSafety(safety, key === undefined ? undefined : reportedBilling.get(key)?.state),
  }));
  const billingSafety = billingSnapshot(billingObservations, now, reportedBilling, links);
  const billingDrops = new Map<
    ProviderInstanceId,
    "billingSafetyUnverified" | "paidUsageEnabled"
  >();
  const candidates = deduplicateCandidatesByAccount(
    observed.flatMap(({ candidate, safety }) => {
      const key = candidate.accountIdentityDigest;
      if (key && excluded.has(key)) return [];
      if (!traits.requiresPaidSafety) return [candidate];
      if (safety === "on" || safety === "reported_limited") {
        billingDrops.set(candidate.instanceId, "paidUsageEnabled");
        return [];
      }
      if (!admitsPaidSafety(safety)) {
        billingDrops.set(candidate.instanceId, "billingSafetyUnverified");
        return [];
      }
      return [candidate];
    }),
    input.preferredInstanceId,
  ).map((candidate) => {
    const blocked = matchingLimit(input.limits ?? [], candidate);
    if (blocked === undefined) return candidate;
    const { allowance, evidence } = candidate;
    const restrict = (value: AccountAllowance) =>
      value.status === "blocked"
        ? {
            status: "blocked" as const,
            resetsAt: blockingReset([value.resetsAt, blocked.resetsAt]),
          }
        : blocked;
    return {
      ...candidate,
      allowance: restrict(allowance),
      ...(evidence === undefined
        ? {}
        : {
            evidence: {
              ...evidence,
              expiringWeeklyAllowance: restrict(evidence.expiringWeeklyAllowance ?? allowance),
              zeroAllowance: restrict(evidence.zeroAllowance ?? allowance),
            },
          }),
    };
  });
  const rule = policy && activeRoutingRule(policy, now);
  const base = {
    candidates,
    billingSafety,
    reportedBilling,
    billingDrops,
    ruleId: rule?.id ?? null,
    preferenceSource: "rule" as const,
  };
  const newLatches: Array<PhaseLatchCandidate> = [];
  let completedPhase = false;

  const baseline = (phaseIndex: number | null): RoutingPolicyEvaluation => {
    const launchCandidates = candidates.map((candidate) => {
      const allowance = candidate.evidence?.expiringWeeklyAllowance;
      return allowance ? { ...candidate, allowance } : candidate;
    });
    const selection = chooseAccount(traits, launchCandidates, now);
    return {
      ...base,
      decision:
        "instanceId" in selection
          ? {
              ...selection,
              allowanceVerified: launchCandidates.some(
                ({ instanceId, allowance }) =>
                  instanceId === selection.instanceId && allowance.status === "eligible",
              ),
            }
          : { ...selection, reason: "noAllowance" },
      preferredAccounts: accountKeys(candidates),
      preferenceSource: "baseline",
      launchCandidates,
      phaseIndex,
      newLatches,
      completedPhase,
    };
  };
  if (!policy || !rule) return baseline(null);

  const byAccount = new Map(
    candidates.map((candidate) => [candidate.accountIdentityDigest, candidate]),
  );
  const latchesByPhase = Map.groupBy(
    (input.latches ?? []).filter((latch) => latch.ruleId === rule.id),
    (latch) => latch.phaseIndex,
  );
  const ruleStartedAt = Math.max(
    timestamp(rule.startsAt, -Infinity),
    timestamp(policy.updatedAt, -Infinity),
  );
  let priorPhaseCompletedAt = -Infinity;
  for (const [phaseIndex, phase] of rule.phases.entries()) {
    const durable = new Map(
      (latchesByPhase.get(phaseIndex) ?? []).map((latch) => [latch.accountKey, latch]),
    );
    const waiting = phase.accounts.filter((account) => !durable.has(account));
    const latchedNow = new Set<AccountKey>();
    for (const accountKey of waiting) {
      const member = byAccount.get(accountKey);
      const evidence = member?.evidence;
      if (
        !evidence ||
        member?.allowance.status === "unknown" ||
        evidence.observedAt < ruleStartedAt ||
        evidence.observedAt <= priorPhaseCompletedAt ||
        !currentObservation(evidence.observedAt, now)
      )
        continue;
      const window = evidence.windows.find(
        ({ scope, resetsAt, usedPercent }) =>
          (scope === "weekly" || phase.until === "allHitAnyAccountWindowZero") &&
          resetsAt !== null &&
          Number.isFinite(resetsAt) &&
          resetsAt > now &&
          Number.isFinite(usedPercent) &&
          usedPercent >= 100,
      );
      if (!window || window.resetsAt === null) continue;
      latchedNow.add(accountKey);
      newLatches.push({
        ruleId: rule.id,
        phaseIndex,
        accountKey,
        hitAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
        reason: window.scope === "weekly" ? "weeklyZero" : "accountWindowZero",
        resetsAt: window.resetsAt,
        evidence: { ...window, resetsAt: window.resetsAt, observedAt: evidence.observedAt },
      });
    }
    if (waiting.length === latchedNow.size) {
      completedPhase ||= waiting.length > 0;
      // A sample that completed an earlier phase cannot also exhaust a later phase.
      for (const account of phase.accounts) {
        const latch = durable.get(account);
        priorPhaseCompletedAt = Math.max(
          priorPhaseCompletedAt,
          latch ? Date.parse(latch.hitAt) : now,
        );
      }
      continue;
    }

    // Latches record progress. An account with restored allowance can launch in
    // the current phase until the phase itself is complete.
    const preferredAccounts = phase.accounts;
    const remaining = preferredAccounts.flatMap((account) => {
      const member = byAccount.get(account);
      if (!member) return [];
      return [
        phase.drainTo === "zero" && member.evidence?.zeroAllowance
          ? { ...member, allowance: member.evidence.zeroAllowance }
          : member,
      ];
    });
    const launchable = remaining.filter(
      ({ allowance }) =>
        allowance.status === "eligible" ||
        (traits.allowUnknownInRules && allowance.status === "unknown"),
    );
    const ordered = launchable[0];
    if (ordered) {
      const decision =
        phase.strategy === "ordered"
          ? { instanceId: ordered.instanceId }
          : chooseAccount(traits, launchable, now, { prioritizeExpiringWeekly: false });
      if ("instanceId" in decision)
        return {
          ...base,
          decision: {
            ...decision,
            allowanceVerified: launchable.some(
              ({ instanceId, allowance }) =>
                instanceId === decision.instanceId && allowance.status === "eligible",
            ),
          },
          preferredAccounts,
          launchCandidates: remaining,
          phaseIndex,
          newLatches,
          completedPhase,
        };
    }
    if (phase.whenStalled === "spill") return baseline(phaseIndex);
    return {
      ...base,
      decision: { reason: "phaseStalled", nextReset: nextReset(remaining, now) },
      preferredAccounts,
      launchCandidates: remaining,
      phaseIndex,
      newLatches,
      completedPhase,
    };
  }
  if (rule.onComplete === "baseline") return baseline(null);
  const observedReset = nextReset(
    candidates.filter(
      ({ accountIdentityDigest }) =>
        accountIdentityDigest &&
        rule.phases.some((phase) => phase.accounts.includes(accountIdentityDigest)),
    ),
    now,
  );
  const knownResets = [...latchesByPhase.values(), newLatches]
    .flat()
    .flatMap(({ resetsAt }) => (resetsAt !== undefined && resetsAt > now ? [resetsAt] : []));
  if (observedReset !== null) knownResets.push(observedReset);
  return {
    ...base,
    decision: {
      reason: "ruleComplete",
      nextReset: knownResets.length > 0 ? Math.min(...knownResets) : null,
    },
    preferredAccounts: [],
    launchCandidates: [],
    phaseIndex: null,
    newLatches,
    completedPhase,
  };
}
