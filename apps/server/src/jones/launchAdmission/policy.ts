/**
 * Ceiling tables and limits for the dark launch-admission evaluator. An override is
 * accepted only while every table stays monotone, so rising CPU or falling available RAM
 * can never raise a ceiling.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A policy digest needs a synchronous SHA-256.
import * as NodeCrypto from "node:crypto";

import {
  HOST_ADMISSION_MAX_BATCH_CAP,
  HOST_ADMISSION_MAX_SWAP_THRESHOLD_MIB_PER_SEC,
  HOST_ADMISSION_MIN_BATCH_CAP,
  HOST_ADMISSION_MIN_SWAP_THRESHOLD_MIB_PER_SEC,
} from "@t3tools/contracts/jones/hostStartAdmission";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { TELEMETRY_SAMPLE_INTERVAL_MS } from "./sampleRing.ts";
import { decodeUntrusted } from "./untrusted.ts";

export const LaunchAdmissionHostRole = Schema.Literals([
  "laptop",
  "mac-mini",
  "test-server",
  "vps",
]);
export type LaunchAdmissionHostRole = typeof LaunchAdmissionHostRole.Type;

export const LaunchAdmissionWorkload = Schema.Literals([
  "test_serial",
  "agent_batch",
  "build_heavy",
]);
export type LaunchAdmissionWorkload = typeof LaunchAdmissionWorkload.Type;

// No override can loosen these: a test or heavy build needs CPU below 85% and runs alone,
// and evidence older than the fleet's 120-second admission freshness limit is never usable.
export const LAUNCH_ADMISSION_SERIAL_CPU_LIMIT_PCT = 85;
export const LAUNCH_ADMISSION_SERIAL_MAX_STARTS = 1;
export const LAUNCH_ADMISSION_MAX_STALE_AFTER_MS = 120_000;
export const LAUNCH_ADMISSION_MAX_CEILING_BANDS = 16;

export const LaunchAdmissionStartCount = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: HOST_ADMISSION_MAX_BATCH_CAP }),
);

/** CPU used strictly below `belowCpuPct` allows at most `maxStarts`; the first match wins. */
export const LaunchAdmissionCpuBand = Schema.Struct({
  belowCpuPct: Schema.Finite.check(
    Schema.isBetween({ minimum: 0, maximum: 100, exclusiveMinimum: true }),
  ),
  maxStarts: LaunchAdmissionStartCount,
});
export type LaunchAdmissionCpuBand = typeof LaunchAdmissionCpuBand.Type;

/** Available RAM strictly above `aboveRamGiB` allows at most `maxStarts`; the last match wins. */
export const LaunchAdmissionRamBand = Schema.Struct({
  aboveRamGiB: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  maxStarts: LaunchAdmissionStartCount,
});
export type LaunchAdmissionRamBand = typeof LaunchAdmissionRamBand.Type;

const bandCount = [
  Schema.isMinLength(1),
  Schema.isMaxLength(LAUNCH_ADMISSION_MAX_CEILING_BANDS),
] as const;
const hostCap = Schema.Int.check(
  Schema.isBetween({
    minimum: HOST_ADMISSION_MIN_BATCH_CAP,
    maximum: HOST_ADMISSION_MAX_BATCH_CAP,
  }),
);

const policyFields = {
  /** A sample older than this fails closed. */
  staleAfterMs: Schema.Int.check(
    Schema.isBetween({
      minimum: TELEMETRY_SAMPLE_INTERVAL_MS,
      maximum: LAUNCH_ADMISSION_MAX_STALE_AFTER_MS,
    }),
  ),
  /** `test_serial` and `build_heavy` get one start below this CPU share and none at or above it. */
  serialCpuLimitPct: Schema.Finite.check(
    Schema.isBetween({
      minimum: 0,
      maximum: LAUNCH_ADMISSION_SERIAL_CPU_LIMIT_PCT,
      exclusiveMinimum: true,
    }),
  ),
  /** CPU at or above the last band allows no `agent_batch` start. */
  agentBatchCpuCeilings: Schema.Array(LaunchAdmissionCpuBand).check(...bandCount),
  /** RAM at or below the first band is under the floor. Read on Linux host roles only. */
  ramCeilings: Schema.Array(LaunchAdmissionRamBand).check(...bandCount),
  /** A swap rate strictly above this holds every start. */
  swapHoldAboveMiBPerSec: Schema.Finite.check(
    Schema.isBetween({
      minimum: HOST_ADMISSION_MIN_SWAP_THRESHOLD_MIB_PER_SEC,
      maximum: HOST_ADMISSION_MAX_SWAP_THRESHOLD_MIB_PER_SEC,
    }),
  ),
} as const;

export const LaunchAdmissionPolicy = Schema.Struct({
  ...policyFields,
  agentBatchHostCaps: Schema.Struct({
    laptop: hostCap,
    "mac-mini": hostCap,
    "test-server": hostCap,
    vps: hostCap,
  }),
});
export type LaunchAdmissionPolicy = typeof LaunchAdmissionPolicy.Type;

export const LaunchAdmissionPolicyOverrides = Schema.Struct({
  staleAfterMs: Schema.optional(policyFields.staleAfterMs),
  serialCpuLimitPct: Schema.optional(policyFields.serialCpuLimitPct),
  agentBatchCpuCeilings: Schema.optional(policyFields.agentBatchCpuCeilings),
  ramCeilings: Schema.optional(policyFields.ramCeilings),
  swapHoldAboveMiBPerSec: Schema.optional(policyFields.swapHoldAboveMiBPerSec),
  agentBatchHostCaps: Schema.optional(
    Schema.Struct({
      laptop: Schema.optional(hostCap),
      "mac-mini": Schema.optional(hostCap),
      "test-server": Schema.optional(hostCap),
      vps: Schema.optional(hostCap),
    }),
  ),
});
export type LaunchAdmissionPolicyOverrides = typeof LaunchAdmissionPolicyOverrides.Type;

// The cached default digest must keep naming the tables in force, so they cannot be edited.
function deepFreeze<Value>(value: Value): Value {
  if (Predicate.isObjectOrArray(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

// Five missed 1 Hz samples make the evidence stale. The CPU and RAM bands, the 150 MiB/s
// swap threshold and the per-batch host caps are the fleet's standing telemetry ceilings.
export const DEFAULT_LAUNCH_ADMISSION_POLICY: LaunchAdmissionPolicy = deepFreeze({
  staleAfterMs: 5 * TELEMETRY_SAMPLE_INTERVAL_MS,
  serialCpuLimitPct: LAUNCH_ADMISSION_SERIAL_CPU_LIMIT_PCT,
  agentBatchCpuCeilings: [
    { belowCpuPct: 90, maxStarts: 100 },
    { belowCpuPct: 95, maxStarts: 2 },
  ],
  ramCeilings: [
    { aboveRamGiB: 3, maxStarts: 3 },
    { aboveRamGiB: 6.5, maxStarts: 15 },
    { aboveRamGiB: 10, maxStarts: 20 },
    { aboveRamGiB: 16, maxStarts: 100 },
  ],
  swapHoldAboveMiBPerSec: 150,
  agentBatchHostCaps: { laptop: 4, "mac-mini": 100, "test-server": 100, vps: 100 },
});

export type LaunchAdmissionPolicyViolation =
  | "malformed_overrides"
  | "cpu_bounds_not_increasing"
  | "cpu_ceiling_rises_with_cpu"
  | "ram_bounds_not_increasing"
  | "ram_ceiling_falls_with_ram";

export type LaunchAdmissionPolicyResolution =
  | { readonly valid: true; readonly policy: LaunchAdmissionPolicy; readonly digest: string }
  | {
      readonly valid: false;
      readonly violations: ReadonlyArray<LaunchAdmissionPolicyViolation>;
    };

// A mistyped override key must not silently leave the default in force.
const decodeOverrides = Schema.decodeUnknownOption(LaunchAdmissionPolicyOverrides, {
  onExcessProperty: "error",
});

function someAdjacent<Band>(
  bands: ReadonlyArray<Band>,
  breaks: (lower: Band, upper: Band) => boolean,
): boolean {
  return bands.some((upper, index) => {
    const lower = index === 0 ? undefined : bands[index - 1];
    return lower !== undefined && breaks(lower, upper);
  });
}

function tableViolations(policy: LaunchAdmissionPolicy): Array<LaunchAdmissionPolicyViolation> {
  const violations: Array<LaunchAdmissionPolicyViolation> = [];
  const cpu = policy.agentBatchCpuCeilings;
  const ram = policy.ramCeilings;
  if (someAdjacent(cpu, (lower, upper) => upper.belowCpuPct <= lower.belowCpuPct)) {
    violations.push("cpu_bounds_not_increasing");
  }
  if (someAdjacent(cpu, (lower, upper) => upper.maxStarts > lower.maxStarts)) {
    violations.push("cpu_ceiling_rises_with_cpu");
  }
  if (someAdjacent(ram, (lower, upper) => upper.aboveRamGiB <= lower.aboveRamGiB)) {
    violations.push("ram_bounds_not_increasing");
  }
  if (someAdjacent(ram, (lower, upper) => upper.maxStarts < lower.maxStarts)) {
    violations.push("ram_ceiling_falls_with_ram");
  }
  return violations;
}

/** SHA-256 over the canonical policy, so a verdict names exactly the tables that produced it. */
export function launchAdmissionPolicyDigest(policy: LaunchAdmissionPolicy): string {
  return NodeCrypto.createHash("sha256")
    .update(stableStringify({ v: 1, kind: "jones.launch-admission.policy", policy }))
    .digest("hex");
}

const DEFAULT_RESOLUTION: LaunchAdmissionPolicyResolution = {
  valid: true,
  policy: DEFAULT_LAUNCH_ADMISSION_POLICY,
  digest: launchAdmissionPolicyDigest(DEFAULT_LAUNCH_ADMISSION_POLICY),
};

/**
 * Lays untrusted overrides over the default policy. Unknown keys, out-of-range values and
 * non-monotone tables are refused as a whole; a refused override never falls back to the
 * default, so the evaluator fails closed on it.
 */
export function resolveLaunchAdmissionPolicy(overrides: unknown): LaunchAdmissionPolicyResolution {
  if (overrides === undefined || overrides === null) return DEFAULT_RESOLUTION;
  const decoded = decodeUntrusted(decodeOverrides, overrides);
  if (decoded === null) return { valid: false, violations: ["malformed_overrides"] };
  const base = DEFAULT_LAUNCH_ADMISSION_POLICY;
  const caps = decoded.agentBatchHostCaps;
  const policy: LaunchAdmissionPolicy = {
    staleAfterMs: decoded.staleAfterMs ?? base.staleAfterMs,
    serialCpuLimitPct: decoded.serialCpuLimitPct ?? base.serialCpuLimitPct,
    agentBatchCpuCeilings: decoded.agentBatchCpuCeilings ?? base.agentBatchCpuCeilings,
    ramCeilings: decoded.ramCeilings ?? base.ramCeilings,
    swapHoldAboveMiBPerSec: decoded.swapHoldAboveMiBPerSec ?? base.swapHoldAboveMiBPerSec,
    agentBatchHostCaps: {
      laptop: caps?.laptop ?? base.agentBatchHostCaps.laptop,
      "mac-mini": caps?.["mac-mini"] ?? base.agentBatchHostCaps["mac-mini"],
      "test-server": caps?.["test-server"] ?? base.agentBatchHostCaps["test-server"],
      vps: caps?.vps ?? base.agentBatchHostCaps.vps,
    },
  };
  const violations = tableViolations(policy);
  if (violations.length > 0) return { valid: false, violations };
  return { valid: true, policy, digest: launchAdmissionPolicyDigest(policy) };
}
