/**
 * Dark launch-admission verdicts: how many starts one host may take for one workload, from
 * a single telemetry sample. Nothing calls this at runtime yet. It is pure and total, so a
 * shadow run can pair its verdicts with manual readings before any live behaviour changes.
 */
import * as Schema from "effect/Schema";

import {
  LAUNCH_ADMISSION_SERIAL_MAX_STARTS,
  LaunchAdmissionHostRole,
  type LaunchAdmissionPolicy,
  type LaunchAdmissionPolicyOverrides,
  LaunchAdmissionStartCount,
  LaunchAdmissionWorkload,
  resolveLaunchAdmissionPolicy,
} from "./policy.ts";
import {
  observeTelemetrySample,
  parseTelemetrySample,
  TelemetryEpochMs,
  TelemetryMemoryPressure,
  TelemetryNonNegative,
  TelemetryPercent,
  type TelemetrySample,
} from "./sampleRing.ts";
import { decodeUntrusted, readUntrustedFields } from "./untrusted.ts";

export const LaunchAdmissionReasonCode = Schema.Literals([
  "fail_closed_invalid_request",
  "fail_closed_invalid_policy",
  "fail_closed_missing_evidence",
  "laptop_tests_builds_forbidden",
  "cpu_limit_reached",
  "memory_pressure_critical",
  "ram_below_floor",
  "swap_rate_hold",
  "admitted_serial",
  "admitted_cpu_ceiling",
  "admitted_ram_ceiling",
  "admitted_host_cap",
]);
export type LaunchAdmissionReasonCode = typeof LaunchAdmissionReasonCode.Type;

/**
 * The receipt for one evaluation. Sample fields echo any well-formed sample, including a
 * stale one, and are `null` otherwise. `stale` is true only when such a sample was older
 * than the policy cutoff. `policyDigest` is `null` when the overrides were refused.
 */
export const LaunchAdmissionVerdict = Schema.Struct({
  allowedStarts: LaunchAdmissionStartCount,
  reasonCode: LaunchAdmissionReasonCode,
  hostRole: Schema.NullOr(LaunchAdmissionHostRole),
  workload: Schema.NullOr(LaunchAdmissionWorkload),
  evaluatedAtMs: Schema.NullOr(TelemetryEpochMs),
  sampledAtMs: Schema.NullOr(TelemetryEpochMs),
  sampledCpuPct: Schema.NullOr(TelemetryPercent),
  oneCoreSharePct: Schema.NullOr(TelemetryPercent),
  availableRamGiB: Schema.NullOr(TelemetryNonNegative),
  memoryPressure: Schema.NullOr(TelemetryMemoryPressure),
  swapRateMiBPerSec: Schema.NullOr(TelemetryNonNegative),
  stale: Schema.Boolean,
  policyDigest: Schema.NullOr(Schema.String),
});
export type LaunchAdmissionVerdict = typeof LaunchAdmissionVerdict.Type;

export interface LaunchAdmissionInput {
  readonly hostRole: LaunchAdmissionHostRole;
  readonly workload: LaunchAdmissionWorkload;
  /** Evaluation instant in epoch milliseconds. The evaluator never reads a clock. */
  readonly nowMs: number;
  /** Newest reading, normally `TelemetrySampleRing.latest()`. It is validated again here. */
  readonly sample: TelemetrySample | null | undefined;
  readonly policyOverrides?: LaunchAdmissionPolicyOverrides | null | undefined;
}

// macOS hosts are gated on kernel memory pressure and swap rate, and their available RAM is
// diagnostic only. Linux hosts are gated on available RAM.
const MEMORY_EVIDENCE: Record<LaunchAdmissionHostRole, "pressure" | "available_ram"> = {
  laptop: "pressure",
  "mac-mini": "pressure",
  "test-server": "available_ram",
  vps: "available_ram",
};

const isHostRole = Schema.is(LaunchAdmissionHostRole);
const isWorkload = Schema.is(LaunchAdmissionWorkload);
const isEpochMs = Schema.is(TelemetryEpochMs);

const REQUEST_FIELDS = ["hostRole", "workload", "nowMs", "sample", "policyOverrides"] as const;
const COMPARISON_FIELDS = ["verdict", "baseline", "pairingWindowMs"] as const;

function cpuCeiling(
  policy: LaunchAdmissionPolicy,
  workload: LaunchAdmissionWorkload,
  cpuUsedPct: number,
): number {
  if (workload !== "agent_batch") {
    return cpuUsedPct < policy.serialCpuLimitPct ? LAUNCH_ADMISSION_SERIAL_MAX_STARTS : 0;
  }
  return policy.agentBatchCpuCeilings.find((band) => cpuUsedPct < band.belowCpuPct)?.maxStarts ?? 0;
}

function ramCeiling(policy: LaunchAdmissionPolicy, availableRamGiB: number): number {
  return policy.ramCeilings.findLast((band) => availableRamGiB > band.aboveRamGiB)?.maxStarts ?? 0;
}

/**
 * Decides the allowed starts for one host and workload. Total: a malformed request, a
 * refused policy override, or a missing, malformed, stale or future-dated sample yields
 * zero starts, never an exception. Rising CPU, falling RAM or rising swap never adds a start.
 */
export function evaluateLaunchAdmission(input: LaunchAdmissionInput): LaunchAdmissionVerdict {
  const fields = readUntrustedFields(input, REQUEST_FIELDS);
  const hostRole = isHostRole(fields.hostRole) ? fields.hostRole : null;
  const workload = isWorkload(fields.workload) ? fields.workload : null;
  const evaluatedAtMs = isEpochMs(fields.nowMs) ? fields.nowMs : null;
  const resolution = resolveLaunchAdmissionPolicy(fields.policyOverrides);
  const sample = parseTelemetrySample(fields.sample);

  const verdict = (
    allowedStarts: number,
    reasonCode: LaunchAdmissionReasonCode,
    stale = false,
  ): LaunchAdmissionVerdict => ({
    allowedStarts,
    reasonCode,
    hostRole,
    workload,
    evaluatedAtMs,
    sampledAtMs: sample?.sampledAtMs ?? null,
    sampledCpuPct: sample?.cpuUsedPct ?? null,
    oneCoreSharePct: sample === null ? null : 100 / sample.coreCount,
    availableRamGiB: sample?.availableRamGiB ?? null,
    memoryPressure: sample?.memoryPressure ?? null,
    swapRateMiBPerSec: sample?.swapRateMiBPerSec ?? null,
    stale,
    policyDigest: resolution.valid ? resolution.digest : null,
  });

  if (hostRole === null || workload === null || evaluatedAtMs === null) {
    return verdict(0, "fail_closed_invalid_request");
  }
  if (!resolution.valid) return verdict(0, "fail_closed_invalid_policy");
  const policy = resolution.policy;

  const { freshness } = observeTelemetrySample(sample, evaluatedAtMs, policy.staleAfterMs);
  if (sample === null || freshness !== "fresh") {
    return verdict(0, "fail_closed_missing_evidence", freshness === "stale");
  }
  const memoryEvidence = MEMORY_EVIDENCE[hostRole];
  const gatingRamGiB = memoryEvidence === "available_ram" ? sample.availableRamGiB : null;
  const hasMemoryEvidence =
    memoryEvidence === "available_ram"
      ? gatingRamGiB !== null
      : sample.memoryPressure !== null && sample.swapRateMiBPerSec !== null;
  if (!hasMemoryEvidence) return verdict(0, "fail_closed_missing_evidence");

  if (hostRole === "laptop" && workload !== "agent_batch") {
    return verdict(0, "laptop_tests_builds_forbidden");
  }

  const cpuLimit = cpuCeiling(policy, workload, sample.cpuUsedPct);
  if (cpuLimit === 0) return verdict(0, "cpu_limit_reached");
  // Stricter than the live broker, which holds only on critical pressure together with swap
  // above the threshold: here either signal holds on its own.
  if (sample.memoryPressure === "critical") return verdict(0, "memory_pressure_critical");
  const ramLimit = gatingRamGiB === null ? null : ramCeiling(policy, gatingRamGiB);
  if (ramLimit === 0) return verdict(0, "ram_below_floor");
  if (
    sample.swapRateMiBPerSec !== null &&
    sample.swapRateMiBPerSec > policy.swapHoldAboveMiBPerSec
  ) {
    return verdict(0, "swap_rate_hold");
  }

  if (workload !== "agent_batch") return verdict(cpuLimit, "admitted_serial");
  // The reason names the binding limit. On a tie the host cap wins, then RAM, then CPU.
  let allowedStarts = policy.agentBatchHostCaps[hostRole];
  let reasonCode: LaunchAdmissionReasonCode = "admitted_host_cap";
  if (ramLimit !== null && ramLimit < allowedStarts) {
    allowedStarts = ramLimit;
    reasonCode = "admitted_ram_ceiling";
  }
  if (cpuLimit < allowedStarts) {
    allowedStarts = cpuLimit;
    reasonCode = "admitted_cpu_ceiling";
  }
  return verdict(allowedStarts, reasonCode);
}

/** What an operator read by hand on the same host, for the same workload, near the same instant. */
export const LaunchAdmissionBaselineReading = Schema.Struct({
  hostRole: LaunchAdmissionHostRole,
  workload: LaunchAdmissionWorkload,
  observedAtMs: TelemetryEpochMs,
  allowedStarts: LaunchAdmissionStartCount,
  cpuUsedPct: Schema.NullOr(TelemetryPercent),
});
export type LaunchAdmissionBaselineReading = typeof LaunchAdmissionBaselineReading.Type;

// The manual collector averages over at most five seconds, so a verdict further than that
// from the manual reading describes a different moment.
export const LAUNCH_ADMISSION_SHADOW_PAIRING_WINDOW_MS = 5_000;

export type LaunchAdmissionShadowOutcome =
  | "match"
  | "shadow_stricter"
  | "shadow_looser"
  | "unpaired";

export type LaunchAdmissionShadowUnpairedReason =
  | "unusable_verdict"
  | "unusable_baseline"
  | "host_role_mismatch"
  | "workload_mismatch"
  | "outside_pairing_window";

/**
 * One row for the shadow gate. Only a paired row is a comparison, and only it carries
 * deltas. `shadow_looser` is the unsafe direction: the shadow would have allowed more
 * starts than the operator did.
 */
export interface LaunchAdmissionShadowComparison {
  readonly outcome: LaunchAdmissionShadowOutcome;
  readonly unpairedReason: LaunchAdmissionShadowUnpairedReason | null;
  readonly hostRole: LaunchAdmissionHostRole | null;
  readonly workload: LaunchAdmissionWorkload | null;
  readonly shadowAllowedStarts: number | null;
  readonly baselineAllowedStarts: number | null;
  /** Shadow minus baseline. */
  readonly startsDelta: number | null;
  readonly shadowReasonCode: LaunchAdmissionReasonCode | null;
  /** Shadow sampled CPU minus baseline CPU, when both were measured. */
  readonly cpuDeltaPct: number | null;
  /** Distance between the verdict's evaluation instant and the manual reading. */
  readonly pairingSkewMs: number | null;
  readonly policyDigest: string | null;
}

export interface LaunchAdmissionShadowComparisonInput {
  readonly verdict: LaunchAdmissionVerdict;
  readonly baseline: LaunchAdmissionBaselineReading;
  readonly pairingWindowMs?: number | undefined;
}

const decodeVerdict = Schema.decodeUnknownOption(LaunchAdmissionVerdict);
const decodeBaseline = Schema.decodeUnknownOption(LaunchAdmissionBaselineReading);

/**
 * Pairs one shadow verdict with one manual baseline reading. Total: anything that cannot be
 * a like-for-like pair comes back "unpaired" with the reason, never as a match.
 */
export function compareShadowVerdict(
  input: LaunchAdmissionShadowComparisonInput,
): LaunchAdmissionShadowComparison {
  const fields = readUntrustedFields(input, COMPARISON_FIELDS);
  const verdict = decodeUntrusted(decodeVerdict, fields.verdict);
  const baseline = decodeUntrusted(decodeBaseline, fields.baseline);
  const pairingWindowMs = fields.pairingWindowMs ?? LAUNCH_ADMISSION_SHADOW_PAIRING_WINDOW_MS;

  const row = (
    outcome: LaunchAdmissionShadowOutcome,
    unpairedReason: LaunchAdmissionShadowUnpairedReason | null,
    pairingSkewMs: number | null = null,
    deltas: Pick<LaunchAdmissionShadowComparison, "startsDelta" | "cpuDeltaPct"> = {
      startsDelta: null,
      cpuDeltaPct: null,
    },
  ): LaunchAdmissionShadowComparison => ({
    outcome,
    unpairedReason,
    hostRole: verdict?.hostRole ?? null,
    workload: verdict?.workload ?? null,
    shadowAllowedStarts: verdict?.allowedStarts ?? null,
    baselineAllowedStarts: baseline?.allowedStarts ?? null,
    startsDelta: deltas.startsDelta,
    shadowReasonCode: verdict?.reasonCode ?? null,
    cpuDeltaPct: deltas.cpuDeltaPct,
    pairingSkewMs,
    policyDigest: verdict?.policyDigest ?? null,
  });

  if (
    verdict === null ||
    verdict.hostRole === null ||
    verdict.workload === null ||
    verdict.evaluatedAtMs === null
  ) {
    return row("unpaired", "unusable_verdict");
  }
  if (baseline === null) return row("unpaired", "unusable_baseline");
  const pairingSkewMs = Math.abs(verdict.evaluatedAtMs - baseline.observedAtMs);
  if (verdict.hostRole !== baseline.hostRole) {
    return row("unpaired", "host_role_mismatch", pairingSkewMs);
  }
  if (verdict.workload !== baseline.workload) {
    return row("unpaired", "workload_mismatch", pairingSkewMs);
  }
  if (!isEpochMs(pairingWindowMs) || pairingSkewMs > pairingWindowMs) {
    return row("unpaired", "outside_pairing_window", pairingSkewMs);
  }

  const startsDelta = verdict.allowedStarts - baseline.allowedStarts;
  const cpuDeltaPct =
    verdict.sampledCpuPct === null || baseline.cpuUsedPct === null
      ? null
      : verdict.sampledCpuPct - baseline.cpuUsedPct;
  const outcome =
    startsDelta === 0 ? "match" : startsDelta > 0 ? "shadow_looser" : "shadow_stricter";
  return row(outcome, null, pairingSkewMs, { startsDelta, cpuDeltaPct });
}
