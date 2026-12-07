import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  chooseAccount,
  currentObservation,
  isPaidSafetyOff,
  paidSafetyStatus,
  type AccountAllowance,
  type FamilyRoutingTraits,
  type ObservedPaidSafety,
  type AccountQuotaWindow,
  type RoutingAllowanceEvidence,
} from "./policy.ts";

import { reactiveAccountLimit } from "./reactiveAccountLimits.ts";

const AccountKey = Schema.NonEmptyString;
export type AccountKey = typeof AccountKey.Type;

const RoutingStrategy = Schema.Literals(["ordered", "balanced"]);
export type RoutingStrategy = typeof RoutingStrategy.Type;

const PhaseUntil = Schema.Literals(["allHitWeeklyZero", "allHitAnyAccountWindowZero"]);
export type PhaseUntil = typeof PhaseUntil.Type;

const DrainTo = Schema.Literals(["zero", "normal"]);
export type DrainTo = typeof DrainTo.Type;

const WhenStalled = Schema.Literals(["spill", "wait"]);
export type WhenStalled = typeof WhenStalled.Type;

const OnComplete = Schema.Literals(["baseline", "hold"]);
export type OnComplete = typeof OnComplete.Type;

const AgentPinMode = Schema.Literals(["honor", "reroute_during_rules", "always_reroute"]);
export type AgentPinMode = typeof AgentPinMode.Type;

const AccountRoutingPhase = Schema.Struct({
  id: Schema.NonEmptyString,
  accounts: Schema.Array(AccountKey),
  strategy: RoutingStrategy,
  drainTo: DrainTo,
  until: PhaseUntil,
  whenStalled: WhenStalled,
});
export type AccountRoutingPhase = typeof AccountRoutingPhase.Type;

const AccountRoutingRule = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.String,
  enabled: Schema.Boolean,
  startsAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  expiresAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  phases: Schema.Array(AccountRoutingPhase),
  onComplete: OnComplete,
  refreshLongRunners: Schema.optionalKey(Schema.Boolean),
});
export type AccountRoutingRule = typeof AccountRoutingRule.Type;

const BillingSafetyAttestation = Schema.Struct({
  accountKey: AccountKey,
  paidSafety: Schema.Literal("owner_attested_off"),
  issuedAt: Schema.String,
  expiresAt: Schema.String,
});
const MAX_ATTESTATION_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export const FamilyRoutingPolicy = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  family: ProviderDriverKind,
  revision: Schema.Int,
  epoch: Schema.Int,
  updatedAt: Schema.String,
  agentPins: AgentPinMode,
  exclude: Schema.Array(AccountKey),
  billingSafetyAttestations: Schema.optionalKey(Schema.Array(BillingSafetyAttestation)),
  rules: Schema.Array(AccountRoutingRule),
});
export type FamilyRoutingPolicy = typeof FamilyRoutingPolicy.Type;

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

function timestamp(value: string | null | undefined, fallback: number): number {
  if (value == null) return fallback;
  // Require an unambiguous time zone and reject dates that Date.parse would normalize.
  const date = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!date) return NaN;
  const midnight = DateTime.make(`${date[1]}T00:00:00Z`);
  if (Option.isNone(midnight) || !DateTime.formatIso(midnight.value).startsWith(`${date[1]}T`))
    return NaN;
  return Date.parse(value);
}

function validBillingAttestation(attestation: typeof BillingSafetyAttestation.Type): boolean {
  const issuedAt = timestamp(attestation.issuedAt, NaN);
  const expiresAt = timestamp(attestation.expiresAt, NaN);
  return expiresAt > issuedAt && expiresAt - issuedAt <= MAX_ATTESTATION_AGE_MS;
}

export function hasActiveBillingAttestation(
  policy: FamilyRoutingPolicy | undefined,
  accountKey: string,
  now: number,
): boolean {
  return (
    policy?.family === "claudeAgent" &&
    (policy.billingSafetyAttestations ?? []).some(
      (attestation) =>
        attestation.accountKey === accountKey &&
        validBillingAttestation(attestation) &&
        timestamp(attestation.issuedAt, NaN) <= now &&
        now < timestamp(attestation.expiresAt, NaN),
    )
  );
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
      if (phase.accounts.some((account) => excluded.has(account))) return "Excluded phase account.";
    }
  }
}

export interface RoutingCandidate {
  readonly instanceId: ProviderInstanceId;
  readonly accountIdentityDigest?: AccountKey;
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

type RoutingDecision =
  | { readonly instanceId: ProviderInstanceId; readonly allowanceVerified: boolean }
  | {
      readonly nextReset: number | null;
      readonly reason: "noAllowance" | "ruleComplete" | "phaseStalled";
    };

export interface RoutingPolicyEvaluation {
  readonly decision: RoutingDecision;
  readonly candidates: ReadonlyArray<RoutingCandidate>;
  readonly preferredAccounts: ReadonlyArray<AccountKey>;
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
  const resets = candidates
    .flatMap(({ allowance, evidence }) => [
      ...(allowance.status === "blocked" && allowance.resetsAt !== null
        ? [allowance.resetsAt]
        : []),
      ...(evidence?.windows ?? [])
        .filter(({ usedPercent }) => usedPercent >= 100)
        .map(({ resetsAt }) => resetsAt),
    ])
    .filter((reset): reset is number => reset !== null && Number.isFinite(reset) && reset > now);
  return resets.length > 0 ? Math.min(...resets) : null;
}

export function evaluateRoutingPolicy(input: {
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
  const observed = input.candidates.map((candidate) => ({
    candidate,
    billing: candidate.billingSafety?.(now),
  }));
  const paidAccounts = new Set(
    observed.flatMap(({ candidate, billing }) =>
      billing?.status === "on" ? [candidate.accountIdentityDigest] : [],
    ),
  );
  const candidates = deduplicateCandidatesByAccount(
    observed.flatMap(({ candidate, billing }) => {
      const key = candidate.accountIdentityDigest;
      if (key && excluded.has(key)) return [];
      if (!traits.requiresPaidSafety) return [candidate];
      return key !== undefined &&
        !paidAccounts.has(key) &&
        billing !== undefined &&
        isPaidSafetyOff(paidSafetyStatus(billing, hasActiveBillingAttestation(policy, key, now)))
        ? [candidate]
        : [];
    }),
    input.preferredInstanceId,
  ).map((candidate) => {
    const key = candidate.accountIdentityDigest;
    const blocked = key === undefined ? undefined : reactiveAccountLimit(family, key, now);
    if (blocked === undefined) return candidate;
    const { allowance, evidence } = candidate;
    const resetsAt =
      allowance.status === "blocked"
        ? allowance.resetsAt === null || blocked.resetsAt === null
          ? null
          : Math.max(allowance.resetsAt, blocked.resetsAt)
        : blocked.resetsAt;
    const combined = { status: "blocked" as const, resetsAt };
    return {
      ...candidate,
      allowance: combined,
      ...(evidence === undefined ? {} : { evidence: { ...evidence, zeroAllowance: combined } }),
    };
  });
  const rule = policy && activeRoutingRule(policy, now);
  const base = { candidates, ruleId: rule?.id ?? null };
  const newLatches: Array<PhaseLatchCandidate> = [];
  let completedPhase = false;

  const baseline = (phaseIndex: number | null): RoutingPolicyEvaluation => {
    const selection = chooseAccount(traits, candidates, now);
    return {
      ...base,
      decision:
        "instanceId" in selection
          ? {
              ...selection,
              allowanceVerified: candidates.some(
                ({ instanceId, allowance }) =>
                  instanceId === selection.instanceId && allowance.status === "eligible",
              ),
            }
          : { ...selection, reason: "noAllowance" },
      preferredAccounts: accountKeys(candidates),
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
          : chooseAccount(traits, launchable, now);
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
  const knownResets = [...latchesByPhase.values()]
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
    phaseIndex: null,
    newLatches,
    completedPhase,
  };
}
