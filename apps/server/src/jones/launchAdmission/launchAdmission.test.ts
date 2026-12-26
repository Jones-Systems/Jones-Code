import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentPlatform } from "@t3tools/contracts/environment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Arbitrary from "effect/Arbitrary";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as Config from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as HostResources from "../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../resourceTelemetry/NativeTelemetryClient.ts";
import * as Broker from "../hostAdmission/HostStartAdmissionBroker.ts";
import {
  compareShadowVerdict,
  evaluateLaunchAdmission,
  LAUNCH_ADMISSION_SHADOW_PAIRING_WINDOW_MS,
  type LaunchAdmissionBaselineReading,
  type LaunchAdmissionInput,
  type LaunchAdmissionShadowComparisonInput,
  type LaunchAdmissionVerdict,
} from "./launchAdmission.ts";
import * as PressureReading from "./PressureReading.ts";
import { withLaunchAdmissionObservation } from "./observeAdmission.ts";
import {
  DEFAULT_LAUNCH_ADMISSION_POLICY,
  LAUNCH_ADMISSION_MAX_CEILING_BANDS,
  LAUNCH_ADMISSION_MAX_STALE_AFTER_MS,
  LAUNCH_ADMISSION_SERIAL_CPU_LIMIT_PCT,
  LAUNCH_ADMISSION_SERIAL_MAX_STARTS,
  launchAdmissionPolicyDigest,
  resolveLaunchAdmissionPolicy,
  type LaunchAdmissionCpuBand,
  type LaunchAdmissionHostRole,
  type LaunchAdmissionRamBand,
  type LaunchAdmissionWorkload,
} from "./policy.ts";
import {
  observeTelemetrySample,
  parseTelemetrySample,
  TELEMETRY_RING_DEFAULT_CAPACITY,
  TELEMETRY_RING_MAX_CAPACITY,
  TELEMETRY_SAMPLE_INTERVAL_MS,
  TelemetrySampleRing,
  type TelemetrySample,
} from "./sampleRing.ts";

// A fixed instant: no test reads the wall clock.
const NOW_MS = 1_800_000_000_000;
const STALE_AFTER_MS = DEFAULT_LAUNCH_ADMISSION_POLICY.staleAfterMs;
const DEFAULT_DIGEST = launchAdmissionPolicyDigest(DEFAULT_LAUNCH_ADMISSION_POLICY);

const HOST_ROLES = ["laptop", "mac-mini", "test-server", "vps"] as const;
const WORKLOADS = ["test_serial", "agent_batch", "build_heavy"] as const;

const macSample = (overrides: Partial<TelemetrySample> = {}): TelemetrySample => ({
  sampledAtMs: NOW_MS,
  cpuUsedPct: 10,
  coreCount: 12,
  availableRamGiB: null,
  memoryPressure: "normal",
  swapRateMiBPerSec: 0,
  ...overrides,
});

const linuxSample = (overrides: Partial<TelemetrySample> = {}): TelemetrySample => ({
  sampledAtMs: NOW_MS,
  cpuUsedPct: 10,
  coreCount: 8,
  availableRamGiB: 32,
  memoryPressure: null,
  swapRateMiBPerSec: null,
  ...overrides,
});

const isMacRole = (hostRole: LaunchAdmissionHostRole) =>
  hostRole === "laptop" || hostRole === "mac-mini";

const sampleFor = (hostRole: LaunchAdmissionHostRole, overrides: Partial<TelemetrySample> = {}) =>
  isMacRole(hostRole) ? macSample(overrides) : linuxSample(overrides);

const evaluate = (input: Partial<LaunchAdmissionInput> = {}): LaunchAdmissionVerdict =>
  evaluateLaunchAdmission({
    hostRole: "mac-mini",
    workload: "agent_batch",
    nowMs: NOW_MS,
    sample: macSample(),
    ...input,
  });

// The evaluator and the comparison are total over any runtime value, not only typed input.
const evaluateUntrusted = (input: unknown) =>
  evaluateLaunchAdmission(input as LaunchAdmissionInput);
const compareUntrusted = (input: unknown) =>
  compareShadowVerdict(input as LaunchAdmissionShadowComparisonInput);

const assertNoSampleEcho = (verdict: LaunchAdmissionVerdict) => {
  assert.strictEqual(verdict.sampledAtMs, null);
  assert.strictEqual(verdict.sampledCpuPct, null);
  assert.strictEqual(verdict.oneCoreSharePct, null);
  assert.strictEqual(verdict.availableRamGiB, null);
  assert.strictEqual(verdict.memoryPressure, null);
  assert.strictEqual(verdict.swapRateMiBPerSec, null);
};

describe("evaluateLaunchAdmission conformance vectors", () => {
  it.each([
    ["mac-mini", 0, 100, "admitted_host_cap"],
    ["mac-mini", 84.99, 100, "admitted_host_cap"],
    ["mac-mini", 85, 100, "admitted_host_cap"],
    ["mac-mini", 89.99999999999999, 100, "admitted_host_cap"],
    ["mac-mini", 90, 2, "admitted_cpu_ceiling"],
    ["mac-mini", 94.99999999999999, 2, "admitted_cpu_ceiling"],
    ["mac-mini", 95, 0, "cpu_limit_reached"],
    ["mac-mini", 100, 0, "cpu_limit_reached"],
    ["laptop", 0, 4, "admitted_host_cap"],
    ["laptop", 89.99, 4, "admitted_host_cap"],
    ["laptop", 90, 2, "admitted_cpu_ceiling"],
    ["laptop", 95, 0, "cpu_limit_reached"],
    ["vps", 89.99, 100, "admitted_host_cap"],
    ["vps", 92.5, 2, "admitted_cpu_ceiling"],
    ["test-server", 94.99, 2, "admitted_cpu_ceiling"],
    ["test-server", 95, 0, "cpu_limit_reached"],
  ] as const)(
    "agent_batch on %s at %s percent CPU allows %s (%s)",
    (hostRole, cpuUsedPct, allowedStarts, reasonCode) => {
      const verdict = evaluate({ hostRole, sample: sampleFor(hostRole, { cpuUsedPct }) });
      assert.strictEqual(verdict.allowedStarts, allowedStarts);
      assert.strictEqual(verdict.reasonCode, reasonCode);
      assert.strictEqual(verdict.sampledCpuPct, cpuUsedPct);
    },
  );

  it.each([
    ["test_serial", "mac-mini", 0, 1],
    ["test_serial", "mac-mini", 84.99999999999999, 1],
    ["test_serial", "mac-mini", 85, 0],
    ["test_serial", "mac-mini", 100, 0],
    ["test_serial", "test-server", 84.99, 1],
    ["test_serial", "vps", 85, 0],
    ["build_heavy", "mac-mini", 84.99999999999999, 1],
    ["build_heavy", "mac-mini", 85, 0],
    ["build_heavy", "vps", 12, 1],
    ["build_heavy", "test-server", 91, 0],
  ] as const)(
    "%s on %s at %s percent CPU allows %s",
    (workload, hostRole, cpuUsedPct, allowedStarts) => {
      const verdict = evaluate({ hostRole, workload, sample: sampleFor(hostRole, { cpuUsedPct }) });
      assert.strictEqual(verdict.allowedStarts, allowedStarts);
      assert.strictEqual(
        verdict.reasonCode,
        allowedStarts === 0 ? "cpu_limit_reached" : "admitted_serial",
      );
    },
  );

  it.each([
    [0, 0, "ram_below_floor"],
    [3, 0, "ram_below_floor"],
    [3.0000000000000004, 3, "admitted_ram_ceiling"],
    [6.5, 3, "admitted_ram_ceiling"],
    [6.500000000000001, 15, "admitted_ram_ceiling"],
    [10, 15, "admitted_ram_ceiling"],
    [10.000000000000002, 20, "admitted_ram_ceiling"],
    [16, 20, "admitted_ram_ceiling"],
    [16.000000000000004, 100, "admitted_host_cap"],
    [512, 100, "admitted_host_cap"],
  ] as const)(
    "agent_batch on a Linux host with %s GiB available allows %s (%s)",
    (availableRamGiB, allowedStarts, reasonCode) => {
      for (const hostRole of ["test-server", "vps"] as const) {
        const verdict = evaluate({ hostRole, sample: linuxSample({ availableRamGiB }) });
        assert.strictEqual(verdict.allowedStarts, allowedStarts, hostRole);
        assert.strictEqual(verdict.reasonCode, reasonCode, hostRole);
        assert.strictEqual(verdict.availableRamGiB, availableRamGiB, hostRole);
      }
    },
  );

  it("takes the lower of the CPU and RAM ceilings and holds serial work under the RAM floor", () => {
    const tightRam = linuxSample({ availableRamGiB: 5, cpuUsedPct: 92 });
    const cpuBound = evaluate({ hostRole: "vps", sample: tightRam });
    assert.strictEqual(cpuBound.allowedStarts, 2);
    assert.strictEqual(cpuBound.reasonCode, "admitted_cpu_ceiling");

    for (const workload of ["test_serial", "build_heavy"] as const) {
      const floor = evaluate({
        hostRole: "vps",
        workload,
        sample: linuxSample({ availableRamGiB: 3 }),
      });
      assert.strictEqual(floor.allowedStarts, 0, workload);
      assert.strictEqual(floor.reasonCode, "ram_below_floor", workload);
      const above = evaluate({
        hostRole: "vps",
        workload,
        sample: linuxSample({ availableRamGiB: 3.0000000000000004 }),
      });
      assert.strictEqual(above.allowedStarts, 1, workload);
      assert.strictEqual(above.reasonCode, "admitted_serial", workload);
    }
  });

  it("treats available RAM on a macOS host as diagnostic: it is echoed and never gates", () => {
    for (const hostRole of ["laptop", "mac-mini"] as const) {
      const starved = evaluate({ hostRole, sample: macSample({ availableRamGiB: 0.25 }) });
      const roomy = evaluate({ hostRole, sample: macSample({ availableRamGiB: 28 }) });
      assert.strictEqual(starved.allowedStarts, roomy.allowedStarts, hostRole);
      assert.strictEqual(starved.reasonCode, "admitted_host_cap", hostRole);
      assert.strictEqual(starved.availableRamGiB, 0.25, hostRole);
    }
  });

  it.each([
    ["normal", 0, 100, "admitted_host_cap"],
    ["warning", 149.5, 100, "admitted_host_cap"],
    ["normal", 150, 100, "admitted_host_cap"],
    ["normal", 150.00000000000003, 0, "swap_rate_hold"],
    ["warning", 900, 0, "swap_rate_hold"],
    ["critical", 0, 0, "memory_pressure_critical"],
    ["critical", 900, 0, "memory_pressure_critical"],
  ] as const)(
    "%s pressure with swap at %s MiB/s allows %s (%s)",
    (memoryPressure, swapRateMiBPerSec, allowedStarts, reasonCode) => {
      const sample = macSample({ memoryPressure, swapRateMiBPerSec });
      const batch = evaluate({ sample });
      assert.strictEqual(batch.allowedStarts, allowedStarts);
      assert.strictEqual(batch.reasonCode, reasonCode);
      const test = evaluate({ workload: "test_serial", sample });
      assert.strictEqual(test.allowedStarts, Math.min(allowedStarts, 1));
      assert.strictEqual(test.reasonCode, allowedStarts === 0 ? reasonCode : "admitted_serial");
    },
  );

  it("applies a pressure or swap reading that a Linux collector chose to report", () => {
    const critical = evaluate({
      hostRole: "vps",
      sample: linuxSample({ memoryPressure: "critical" }),
    });
    assert.strictEqual(critical.allowedStarts, 0);
    assert.strictEqual(critical.reasonCode, "memory_pressure_critical");
    const swapping = evaluate({ hostRole: "vps", sample: linuxSample({ swapRateMiBPerSec: 151 }) });
    assert.strictEqual(swapping.allowedStarts, 0);
    assert.strictEqual(swapping.reasonCode, "swap_rate_hold");
    const calm = evaluate({
      hostRole: "vps",
      sample: linuxSample({ memoryPressure: "warning", swapRateMiBPerSec: 150 }),
    });
    assert.strictEqual(calm.allowedStarts, 100);
  });

  it.each([
    [0, 1, "admitted_serial", false],
    [STALE_AFTER_MS, 1, "admitted_serial", false],
    [STALE_AFTER_MS + 1, 0, "fail_closed_missing_evidence", true],
    [86_400_000, 0, "fail_closed_missing_evidence", true],
    [-TELEMETRY_SAMPLE_INTERVAL_MS, 1, "admitted_serial", false],
    [-TELEMETRY_SAMPLE_INTERVAL_MS - 1, 0, "fail_closed_missing_evidence", false],
  ] as const)(
    "a sample aged %s ms allows %s (%s, stale %s)",
    (ageMs, allowedStarts, reasonCode, stale) => {
      const sample = macSample({ sampledAtMs: NOW_MS - ageMs, cpuUsedPct: 42 });
      const verdict = evaluate({ workload: "test_serial", sample });
      assert.strictEqual(verdict.allowedStarts, allowedStarts);
      assert.strictEqual(verdict.reasonCode, reasonCode);
      assert.strictEqual(verdict.stale, stale);
      // A well-formed sample is echoed even when it is too old or too new to use.
      assert.strictEqual(verdict.sampledAtMs, NOW_MS - ageMs);
      assert.strictEqual(verdict.sampledCpuPct, 42);
    },
  );

  it("moves the staleness cutoff with a policy override, up to the 120-second fleet limit", () => {
    const sample = macSample({ sampledAtMs: NOW_MS - LAUNCH_ADMISSION_MAX_STALE_AFTER_MS });
    const policyOverrides = { staleAfterMs: LAUNCH_ADMISSION_MAX_STALE_AFTER_MS };
    assert.strictEqual(evaluate({ sample }).stale, true);
    assert.strictEqual(evaluate({ sample, policyOverrides }).allowedStarts, 100);
    const older = macSample({ sampledAtMs: NOW_MS - LAUNCH_ADMISSION_MAX_STALE_AFTER_MS - 1 });
    assert.strictEqual(evaluate({ sample: older, policyOverrides }).stale, true);

    const tooLoose = evaluate({
      sample: macSample(),
      policyOverrides: { staleAfterMs: LAUNCH_ADMISSION_MAX_STALE_AFTER_MS + 1 },
    });
    assert.strictEqual(tooLoose.allowedStarts, 0);
    assert.strictEqual(tooLoose.reasonCode, "fail_closed_invalid_policy");
  });

  it.each(["test_serial", "build_heavy"] as const)(
    "forbids %s on the laptop however idle it is",
    (workload) => {
      const idle = macSample({ cpuUsedPct: 0, swapRateMiBPerSec: 0, memoryPressure: "normal" });
      const verdict = evaluate({ hostRole: "laptop", workload, sample: idle });
      assert.strictEqual(verdict.allowedStarts, 0);
      assert.strictEqual(verdict.reasonCode, "laptop_tests_builds_forbidden");
      assert.strictEqual(verdict.stale, false);
      // No override reopens it: the prohibition is not policy data.
      const loosest = evaluate({
        hostRole: "laptop",
        workload,
        sample: idle,
        policyOverrides: { agentBatchHostCaps: { laptop: 100 } },
      });
      assert.strictEqual(loosest.reasonCode, "laptop_tests_builds_forbidden");
    },
  );

  it("still admits an agent batch on the laptop, capped at four", () => {
    const verdict = evaluate({ hostRole: "laptop", sample: macSample({ cpuUsedPct: 0 }) });
    assert.strictEqual(verdict.allowedStarts, 4);
    assert.strictEqual(verdict.reasonCode, "admitted_host_cap");
  });

  it.each([
    ["NaN CPU", macSample({ cpuUsedPct: Number.NaN })],
    ["negative CPU", macSample({ cpuUsedPct: -1 })],
    ["infinite CPU", macSample({ cpuUsedPct: Number.POSITIVE_INFINITY })],
    ["negatively infinite CPU", macSample({ cpuUsedPct: Number.NEGATIVE_INFINITY })],
    ["CPU above 100%", macSample({ cpuUsedPct: 100.00000000000001 })],
    ["zero cores", macSample({ coreCount: 0 })],
    ["negative cores", macSample({ coreCount: -1 })],
    ["fractional cores", macSample({ coreCount: 1.5 })],
    ["NaN core count", macSample({ coreCount: Number.NaN })],
    ["infinite core count", macSample({ coreCount: Number.POSITIVE_INFINITY })],
    ["negative RAM", linuxSample({ availableRamGiB: -1 })],
    ["NaN RAM", linuxSample({ availableRamGiB: Number.NaN })],
    ["infinite RAM", linuxSample({ availableRamGiB: Number.POSITIVE_INFINITY })],
    ["negative swap rate", macSample({ swapRateMiBPerSec: -1 })],
    ["NaN swap rate", macSample({ swapRateMiBPerSec: Number.NaN })],
    ["infinite swap rate", macSample({ swapRateMiBPerSec: Number.POSITIVE_INFINITY })],
    ["unknown pressure state", { ...macSample(), memoryPressure: "urgent" }],
    ["raw kernel pressure level", { ...macSample(), memoryPressure: 4 }],
    ["negative timestamp", macSample({ sampledAtMs: -1 })],
    ["fractional timestamp", macSample({ sampledAtMs: NOW_MS + 0.5 })],
    ["NaN timestamp", macSample({ sampledAtMs: Number.NaN })],
    ["infinite timestamp", macSample({ sampledAtMs: Number.POSITIVE_INFINITY })],
    ["numeric string CPU", { ...macSample(), cpuUsedPct: "10" }],
    ["missing CPU", { ...macSample(), cpuUsedPct: undefined }],
    ["missing memory fields", { sampledAtMs: NOW_MS, cpuUsedPct: 10, coreCount: 12 }],
    ["null", null],
    ["undefined", undefined],
    ["a number", 42],
    ["a string", "sample"],
    ["an array", [macSample()]],
  ] as ReadonlyArray<readonly [string, unknown]>)(
    "a malformed reading (%s) is rejected by the ring and fails closed",
    (_label, reading) => {
      assert.strictEqual(parseTelemetrySample(reading), null);
      assert.strictEqual(
        observeTelemetrySample(reading, NOW_MS, STALE_AFTER_MS).freshness,
        "missing",
      );

      const ring = new TelemetrySampleRing();
      assert.deepStrictEqual(ring.push(reading), { accepted: false, rejection: "malformed" });
      assert.strictEqual(ring.size, 0);
      assert.strictEqual(ring.latest(), null);

      for (const hostRole of HOST_ROLES) {
        for (const workload of WORKLOADS) {
          const verdict = evaluateUntrusted({ hostRole, workload, nowMs: NOW_MS, sample: reading });
          assert.strictEqual(verdict.allowedStarts, 0);
          assert.strictEqual(verdict.reasonCode, "fail_closed_missing_evidence");
          assert.strictEqual(verdict.stale, false);
          assert.strictEqual(verdict.policyDigest, DEFAULT_DIGEST);
          assertNoSampleEcho(verdict);
        }
      }
    },
  );

  it("fails closed on an empty ring", () => {
    const ring = new TelemetrySampleRing();
    assert.strictEqual(ring.capacity, TELEMETRY_RING_DEFAULT_CAPACITY);
    assert.strictEqual(ring.size, 0);
    assert.strictEqual(ring.latest(), null);
    assert.deepStrictEqual(ring.snapshot(), []);
    assert.deepStrictEqual(ring.observe(NOW_MS, STALE_AFTER_MS), {
      freshness: "missing",
      sample: null,
      ageMs: null,
    });
    const verdict = evaluate({ workload: "test_serial", sample: ring.latest() });
    assert.strictEqual(verdict.allowedStarts, 0);
    assert.strictEqual(verdict.reasonCode, "fail_closed_missing_evidence");
    assertNoSampleEcho(verdict);
  });

  it.each([
    ["a macOS host without a pressure state", "mac-mini", macSample({ memoryPressure: null })],
    ["a macOS host without a swap rate", "laptop", macSample({ swapRateMiBPerSec: null })],
    [
      "a macOS host reporting only available RAM",
      "mac-mini",
      macSample({ availableRamGiB: 24, memoryPressure: null, swapRateMiBPerSec: null }),
    ],
    ["a Linux host without available RAM", "vps", linuxSample({ availableRamGiB: null })],
    [
      "a Linux host reporting only pressure and swap",
      "test-server",
      linuxSample({ availableRamGiB: null, memoryPressure: "normal", swapRateMiBPerSec: 0 }),
    ],
  ] as const)("fails closed for %s", (_label, hostRole, sample) => {
    for (const workload of WORKLOADS) {
      const verdict = evaluate({ hostRole, workload, sample });
      assert.strictEqual(verdict.allowedStarts, 0, workload);
      assert.strictEqual(verdict.reasonCode, "fail_closed_missing_evidence", workload);
      assert.strictEqual(verdict.stale, false, workload);
      assert.strictEqual(verdict.sampledCpuPct, sample.cpuUsedPct, workload);
    }
  });

  it.each([
    ["an unknown host role", { hostRole: "mac-studio" }],
    ["a missing host role", { hostRole: undefined }],
    ["an unknown workload", { workload: "deploy" }],
    ["a NaN instant", { nowMs: Number.NaN }],
    ["a negative instant", { nowMs: -1 }],
    ["a fractional instant", { nowMs: NOW_MS + 0.5 }],
    ["an infinite instant", { nowMs: Number.POSITIVE_INFINITY }],
  ] as ReadonlyArray<readonly [string, Record<string, unknown>]>)(
    "fails closed on a request with %s",
    (_label, fault) => {
      const verdict = evaluateUntrusted({
        hostRole: "mac-mini",
        workload: "agent_batch",
        nowMs: NOW_MS,
        sample: macSample(),
        ...fault,
      });
      assert.strictEqual(verdict.allowedStarts, 0);
      assert.strictEqual(verdict.reasonCode, "fail_closed_invalid_request");
      assert.strictEqual(verdict.stale, false);
    },
  );

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a number", 7],
    ["a string", "request"],
    ["an empty array", []],
    ["a function", () => 1],
  ] as ReadonlyArray<readonly [string, unknown]>)(
    "fails closed when the whole request is %s",
    (_label, input) => {
      const verdict = evaluateUntrusted(input);
      assert.strictEqual(verdict.allowedStarts, 0);
      assert.strictEqual(verdict.reasonCode, "fail_closed_invalid_request");
      assert.strictEqual(verdict.hostRole, null);
      assert.strictEqual(verdict.workload, null);
      assert.strictEqual(verdict.evaluatedAtMs, null);
      assertNoSampleEcho(verdict);
    },
  );

  it("returns a deterministic receipt naming the request, the sample and the policy", () => {
    const input: LaunchAdmissionInput = {
      hostRole: "mac-mini",
      workload: "test_serial",
      nowMs: NOW_MS,
      sample: macSample({
        sampledAtMs: NOW_MS - 400,
        cpuUsedPct: 7.93,
        availableRamGiB: 11.5,
        memoryPressure: "warning",
        swapRateMiBPerSec: 3.5,
      }),
    };
    const expected: LaunchAdmissionVerdict = {
      allowedStarts: 1,
      reasonCode: "admitted_serial",
      hostRole: "mac-mini",
      workload: "test_serial",
      evaluatedAtMs: NOW_MS,
      sampledAtMs: NOW_MS - 400,
      sampledCpuPct: 7.93,
      oneCoreSharePct: 100 / 12,
      availableRamGiB: 11.5,
      memoryPressure: "warning",
      swapRateMiBPerSec: 3.5,
      stale: false,
      policyDigest: DEFAULT_DIGEST,
    };
    assert.deepStrictEqual(evaluateLaunchAdmission(input), expected);
    assert.deepStrictEqual(evaluateLaunchAdmission(structuredClone(input)), expected);
    assert.strictEqual(evaluate({ sample: macSample({ coreCount: 1 }) }).oneCoreSharePct, 100);
  });

  it("stamps the digest of the policy that produced the verdict, and none for a refused override", () => {
    const tightened = { agentBatchHostCaps: { "mac-mini": 10 } } as const;
    const resolved = resolveLaunchAdmissionPolicy(tightened);
    assert.isTrue(resolved.valid);
    const verdict = evaluate({ policyOverrides: tightened });
    assert.strictEqual(verdict.allowedStarts, 10);
    assert.strictEqual(verdict.policyDigest, resolved.valid ? resolved.digest : null);
    assert.notStrictEqual(verdict.policyDigest, DEFAULT_DIGEST);
    assert.strictEqual(evaluate({ policyOverrides: null }).policyDigest, DEFAULT_DIGEST);

    const refused = evaluateUntrusted({
      hostRole: "mac-mini",
      workload: "agent_batch",
      nowMs: NOW_MS,
      sample: macSample(),
      policyOverrides: { agentBatchHostCap: { "mac-mini": 10 } },
    });
    assert.strictEqual(refused.allowedStarts, 0);
    assert.strictEqual(refused.reasonCode, "fail_closed_invalid_policy");
    assert.strictEqual(refused.policyDigest, null);
    assert.strictEqual(refused.sampledCpuPct, 10);
  });
});

describe("launch admission policy", () => {
  it("restates the standing fleet ceilings by default", () => {
    assert.deepStrictEqual(DEFAULT_LAUNCH_ADMISSION_POLICY, {
      staleAfterMs: 5_000,
      serialCpuLimitPct: 85,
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
    assert.strictEqual(LAUNCH_ADMISSION_SERIAL_CPU_LIMIT_PCT, 85);
    assert.strictEqual(LAUNCH_ADMISSION_SERIAL_MAX_STARTS, 1);
    // Frozen at every level, so the cached default digest cannot drift from the tables.
    for (const part of [
      DEFAULT_LAUNCH_ADMISSION_POLICY,
      DEFAULT_LAUNCH_ADMISSION_POLICY.agentBatchCpuCeilings,
      DEFAULT_LAUNCH_ADMISSION_POLICY.agentBatchCpuCeilings[0],
      DEFAULT_LAUNCH_ADMISSION_POLICY.ramCeilings,
      DEFAULT_LAUNCH_ADMISSION_POLICY.ramCeilings[3],
      DEFAULT_LAUNCH_ADMISSION_POLICY.agentBatchHostCaps,
    ]) {
      assert.isTrue(Object.isFrozen(part));
    }
    // Pinned so a change to the default tables is a visible edit to this line.
    assert.strictEqual(
      DEFAULT_DIGEST,
      "8085c8eddb47840333f18a9c2225c35bea566e194d96ce14fc4cf024dfbcb753",
    );
    for (const overrides of [undefined, null, {}]) {
      assert.deepStrictEqual(resolveLaunchAdmissionPolicy(overrides), {
        valid: true,
        policy: DEFAULT_LAUNCH_ADMISSION_POLICY,
        digest: DEFAULT_DIGEST,
      });
    }
  });

  it("lays overrides over the defaults one field and one host at a time", () => {
    const resolution = resolveLaunchAdmissionPolicy({
      serialCpuLimitPct: 70,
      agentBatchHostCaps: { laptop: 2 },
      ramCeilings: [{ aboveRamGiB: 8, maxStarts: 6 }],
    });
    assert.isTrue(resolution.valid);
    if (!resolution.valid) return;
    assert.deepStrictEqual(resolution.policy, {
      ...DEFAULT_LAUNCH_ADMISSION_POLICY,
      serialCpuLimitPct: 70,
      ramCeilings: [{ aboveRamGiB: 8, maxStarts: 6 }],
      agentBatchHostCaps: { laptop: 2, "mac-mini": 100, "test-server": 100, vps: 100 },
    });
    assert.strictEqual(resolution.digest, launchAdmissionPolicyDigest(resolution.policy));

    const policyOverrides = { serialCpuLimitPct: 70 };
    const below = evaluate({
      workload: "test_serial",
      policyOverrides,
      sample: macSample({ cpuUsedPct: 69.9 }),
    });
    const at = evaluate({
      workload: "test_serial",
      policyOverrides,
      sample: macSample({ cpuUsedPct: 70 }),
    });
    assert.strictEqual(below.allowedStarts, 1);
    assert.strictEqual(at.allowedStarts, 0);
    assert.strictEqual(at.reasonCode, "cpu_limit_reached");
  });

  it("digests the policy content, not the order its keys were written in", () => {
    const { staleAfterMs, agentBatchHostCaps, ...rest } = DEFAULT_LAUNCH_ADMISSION_POLICY;
    const reordered = { ...rest, agentBatchHostCaps, staleAfterMs };
    assert.strictEqual(launchAdmissionPolicyDigest(reordered), DEFAULT_DIGEST);
    assert.notStrictEqual(
      launchAdmissionPolicyDigest({ ...reordered, staleAfterMs: staleAfterMs + 1 }),
      DEFAULT_DIGEST,
    );
  });

  const band = { belowCpuPct: 50, maxStarts: 1 };
  it.each([
    ["an unknown key", { staleAfterMS: 5_000 }],
    ["an unknown host", { agentBatchHostCaps: { "mac-studio": 4 } }],
    [
      "a stale cutoff under one sample interval",
      { staleAfterMs: TELEMETRY_SAMPLE_INTERVAL_MS - 1 },
    ],
    ["a fractional stale cutoff", { staleAfterMs: 5_000.5 }],
    ["a serial CPU limit above 85%", { serialCpuLimitPct: 85.00000000000001 }],
    ["a serial CPU limit of zero", { serialCpuLimitPct: 0 }],
    ["a NaN serial CPU limit", { serialCpuLimitPct: Number.NaN }],
    ["an empty CPU table", { agentBatchCpuCeilings: [] }],
    ["an empty RAM table", { ramCeilings: [] }],
    [
      "a CPU table over the band limit",
      {
        agentBatchCpuCeilings: Array.from(
          { length: LAUNCH_ADMISSION_MAX_CEILING_BANDS + 1 },
          (_unused, index) => ({ belowCpuPct: index + 1, maxStarts: 1 }),
        ),
      },
    ],
    ["a CPU bound of zero", { agentBatchCpuCeilings: [{ ...band, belowCpuPct: 0 }] }],
    ["a CPU bound above 100%", { agentBatchCpuCeilings: [{ ...band, belowCpuPct: 100.5 }] }],
    ["a ceiling above 100 starts", { agentBatchCpuCeilings: [{ ...band, maxStarts: 101 }] }],
    ["a fractional ceiling", { agentBatchCpuCeilings: [{ ...band, maxStarts: 1.5 }] }],
    ["a negative ceiling", { ramCeilings: [{ aboveRamGiB: 3, maxStarts: -1 }] }],
    ["a negative RAM bound", { ramCeilings: [{ aboveRamGiB: -0.5, maxStarts: 3 }] }],
    [
      "an infinite RAM bound",
      { ramCeilings: [{ aboveRamGiB: Number.POSITIVE_INFINITY, maxStarts: 3 }] },
    ],
    ["a swap hold under the supported range", { swapHoldAboveMiBPerSec: 9.99 }],
    ["a swap hold over the supported range", { swapHoldAboveMiBPerSec: 10_001 }],
    ["a host cap of zero", { agentBatchHostCaps: { vps: 0 } }],
    ["a host cap above 100", { agentBatchHostCaps: { laptop: 101 } }],
    ["a non-object", "strict"],
    ["an array", [{ staleAfterMs: 5_000 }]],
  ] as ReadonlyArray<readonly [string, unknown]>)(
    "refuses overrides with %s and fails closed",
    (_label, overrides) => {
      assert.deepStrictEqual(resolveLaunchAdmissionPolicy(overrides), {
        valid: false,
        violations: ["malformed_overrides"],
      });
      const verdict = evaluateUntrusted({
        hostRole: "mac-mini",
        workload: "agent_batch",
        nowMs: NOW_MS,
        sample: macSample(),
        policyOverrides: overrides,
      });
      assert.strictEqual(verdict.allowedStarts, 0);
      assert.strictEqual(verdict.reasonCode, "fail_closed_invalid_policy");
      assert.strictEqual(verdict.policyDigest, null);
    },
  );

  const withCpuBands = (...bands: ReadonlyArray<readonly [number, number]>) => ({
    agentBatchCpuCeilings: bands.map(([belowCpuPct, maxStarts]) => ({ belowCpuPct, maxStarts })),
  });
  const withRamBands = (...bands: ReadonlyArray<readonly [number, number]>) => ({
    ramCeilings: bands.map(([aboveRamGiB, maxStarts]) => ({ aboveRamGiB, maxStarts })),
  });

  it.each([
    ["equal CPU bounds", "cpu_bounds_not_increasing", withCpuBands([90, 5], [90, 2])],
    ["falling CPU bounds", "cpu_bounds_not_increasing", withCpuBands([95, 5], [90, 2])],
    ["a rising CPU ceiling", "cpu_ceiling_rises_with_cpu", withCpuBands([90, 2], [95, 3])],
    ["equal RAM bounds", "ram_bounds_not_increasing", withRamBands([6.5, 3], [6.5, 15])],
    ["falling RAM bounds", "ram_bounds_not_increasing", withRamBands([10, 3], [3, 15])],
    ["a falling RAM ceiling", "ram_ceiling_falls_with_ram", withRamBands([3, 15], [10, 14])],
  ] as const)("refuses a table with %s (%s)", (_label, violation, overrides) => {
    assert.deepStrictEqual(resolveLaunchAdmissionPolicy(overrides), {
      valid: false,
      violations: [violation],
    });
    assert.strictEqual(
      evaluate({ policyOverrides: overrides }).reasonCode,
      "fail_closed_invalid_policy",
    );
  });

  it("reports every broken table at once", () => {
    assert.deepStrictEqual(
      resolveLaunchAdmissionPolicy({
        ...withCpuBands([95, 1], [90, 2]),
        ...withRamBands([10, 9], [3, 8]),
      }),
      {
        valid: false,
        violations: [
          "cpu_bounds_not_increasing",
          "cpu_ceiling_rises_with_cpu",
          "ram_bounds_not_increasing",
          "ram_ceiling_falls_with_ram",
        ],
      },
    );
  });
});

describe("TelemetrySampleRing", () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, TELEMETRY_RING_MAX_CAPACITY + 1])(
    "refuses a capacity of %s",
    (capacity) => {
      assert.throws(() => new TelemetrySampleRing(capacity), RangeError);
    },
  );

  it("keeps the newest samples in order and overwrites the oldest once full", () => {
    const ring = new TelemetrySampleRing(3);
    const samples = [0, 1, 2, 3, 4].map((second) =>
      macSample({
        sampledAtMs: NOW_MS + second * TELEMETRY_SAMPLE_INTERVAL_MS,
        cpuUsedPct: second,
      }),
    );
    for (const sample of samples) {
      assert.deepStrictEqual(ring.push(sample), { accepted: true, sample });
    }
    assert.strictEqual(ring.capacity, 3);
    assert.strictEqual(ring.size, 3);
    assert.deepStrictEqual(ring.snapshot(), samples.slice(2));
    assert.deepStrictEqual(ring.latest(), samples[4]);
    assert.strictEqual(new TelemetrySampleRing(TELEMETRY_RING_MAX_CAPACITY).capacity, 3_600);
  });

  it("stores a frozen copy that later edits to the reading cannot reach", () => {
    const ring = new TelemetrySampleRing();
    const reading = { ...macSample({ cpuUsedPct: 20 }), collector: "extra field" };
    ring.push(reading);
    reading.cpuUsedPct = 99;
    const stored = ring.latest();
    assert.deepStrictEqual(stored, macSample({ cpuUsedPct: 20 }));
    assert.isTrue(Object.isFrozen(stored));
    assert.strictEqual(evaluate({ sample: ring.latest() }).allowedStarts, 100);
  });

  it("refuses a reading that is not newer than the newest retained sample", () => {
    const ring = new TelemetrySampleRing();
    const first = macSample({ sampledAtMs: NOW_MS });
    ring.push(first);
    for (const sampledAtMs of [NOW_MS, NOW_MS - 1, 0]) {
      assert.deepStrictEqual(ring.push(macSample({ sampledAtMs, cpuUsedPct: 99 })), {
        accepted: false,
        rejection: "not_newer",
      });
    }
    assert.deepStrictEqual(ring.snapshot(), [first]);
    assert.isTrue(ring.push(macSample({ sampledAtMs: NOW_MS + 1 })).accepted);
  });

  it("leaves the last good sample to age out when a later reading is malformed", () => {
    const ring = new TelemetrySampleRing();
    const good = macSample({ sampledAtMs: NOW_MS });
    ring.push(good);
    ring.push(macSample({ sampledAtMs: NOW_MS + 1_000, cpuUsedPct: Number.NaN }));
    assert.deepStrictEqual(ring.latest(), good);

    assert.deepStrictEqual(ring.observe(NOW_MS + STALE_AFTER_MS, STALE_AFTER_MS), {
      freshness: "fresh",
      sample: good,
      ageMs: STALE_AFTER_MS,
    });
    assert.deepStrictEqual(ring.observe(NOW_MS + STALE_AFTER_MS + 1, STALE_AFTER_MS), {
      freshness: "stale",
      sample: good,
      ageMs: STALE_AFTER_MS + 1,
    });
    const verdict = evaluate({ nowMs: NOW_MS + STALE_AFTER_MS + 1, sample: ring.latest() });
    assert.strictEqual(verdict.allowedStarts, 0);
    assert.strictEqual(verdict.stale, true);
  });

  it("judges freshness only from the instant and cutoff it is given", () => {
    const ring = new TelemetrySampleRing();
    const sample = macSample({ sampledAtMs: NOW_MS });
    ring.push(sample);
    assert.strictEqual(ring.observe(NOW_MS - TELEMETRY_SAMPLE_INTERVAL_MS, 0).freshness, "fresh");
    assert.deepStrictEqual(ring.observe(NOW_MS - TELEMETRY_SAMPLE_INTERVAL_MS - 1, 0), {
      freshness: "future",
      sample,
      ageMs: -TELEMETRY_SAMPLE_INTERVAL_MS - 1,
    });
    assert.strictEqual(ring.observe(NOW_MS, 0).freshness, "fresh");
    assert.strictEqual(ring.observe(NOW_MS + 1, 0).freshness, "stale");
    for (const [nowMs, staleAfterMs] of [
      [Number.NaN, STALE_AFTER_MS],
      [-1, STALE_AFTER_MS],
      [NOW_MS + 0.5, STALE_AFTER_MS],
      [NOW_MS, Number.NaN],
      [NOW_MS, -1],
      [NOW_MS, Number.POSITIVE_INFINITY],
    ] as const) {
      assert.strictEqual(ring.observe(nowMs, staleAfterMs).freshness, "missing");
      assert.strictEqual(observeTelemetrySample(sample, nowMs, staleAfterMs).freshness, "missing");
    }
  });

  it("forgets everything on clear and accepts an older clock afterwards", () => {
    const ring = new TelemetrySampleRing(2);
    ring.push(macSample({ sampledAtMs: NOW_MS }));
    ring.push(macSample({ sampledAtMs: NOW_MS + 1_000 }));
    ring.clear();
    assert.strictEqual(ring.size, 0);
    assert.strictEqual(ring.latest(), null);
    assert.deepStrictEqual(ring.snapshot(), []);
    const afterStep = macSample({ sampledAtMs: NOW_MS - 60_000 });
    assert.isTrue(ring.push(afterStep).accepted);
    assert.deepStrictEqual(ring.snapshot(), [afterStep]);
  });
});

describe("compareShadowVerdict", () => {
  const baselineFor = (
    verdict: LaunchAdmissionVerdict,
    overrides: Partial<LaunchAdmissionBaselineReading> = {},
  ): LaunchAdmissionBaselineReading => ({
    hostRole: verdict.hostRole ?? "mac-mini",
    workload: verdict.workload ?? "agent_batch",
    observedAtMs: NOW_MS,
    allowedStarts: verdict.allowedStarts,
    cpuUsedPct: null,
    ...overrides,
  });

  it("records a like-for-like pair that agrees as a match", () => {
    const verdict = evaluate({ workload: "test_serial", sample: macSample({ cpuUsedPct: 12.5 }) });
    const baseline = baselineFor(verdict, { observedAtMs: NOW_MS - 1_500, cpuUsedPct: 10 });
    assert.deepStrictEqual(compareShadowVerdict({ verdict, baseline }), {
      outcome: "match",
      unpairedReason: null,
      hostRole: "mac-mini",
      workload: "test_serial",
      shadowAllowedStarts: 1,
      baselineAllowedStarts: 1,
      startsDelta: 0,
      shadowReasonCode: "admitted_serial",
      cpuDeltaPct: 2.5,
      pairingSkewMs: 1_500,
      policyDigest: DEFAULT_DIGEST,
    });
  });

  it("separates the safe direction of disagreement from the unsafe one", () => {
    const throttled = evaluate({ sample: macSample({ cpuUsedPct: 92 }) });
    const stricter = compareShadowVerdict({
      verdict: throttled,
      baseline: baselineFor(throttled, { allowedStarts: 10 }),
    });
    assert.strictEqual(stricter.outcome, "shadow_stricter");
    assert.strictEqual(stricter.startsDelta, -8);
    assert.strictEqual(stricter.cpuDeltaPct, null);

    const looser = compareShadowVerdict({
      verdict: throttled,
      baseline: baselineFor(throttled, { allowedStarts: 0 }),
    });
    assert.strictEqual(looser.outcome, "shadow_looser");
    assert.strictEqual(looser.startsDelta, 2);
    assert.strictEqual(looser.unpairedReason, null);
  });

  it("pairs a fail-closed verdict by its evaluation instant, so a telemetry gap shows as stricter", () => {
    const gap = evaluate({ workload: "test_serial", sample: null });
    const comparison = compareShadowVerdict({
      verdict: gap,
      baseline: baselineFor(gap, { allowedStarts: 1, cpuUsedPct: 8 }),
    });
    assert.strictEqual(comparison.outcome, "shadow_stricter");
    assert.strictEqual(comparison.shadowReasonCode, "fail_closed_missing_evidence");
    assert.strictEqual(comparison.cpuDeltaPct, null);
  });

  it.each([
    [LAUNCH_ADMISSION_SHADOW_PAIRING_WINDOW_MS, undefined, true],
    [-LAUNCH_ADMISSION_SHADOW_PAIRING_WINDOW_MS, undefined, true],
    [LAUNCH_ADMISSION_SHADOW_PAIRING_WINDOW_MS + 1, undefined, false],
    [30_000, 30_000, true],
    [1, 0, false],
    [0, 0, true],
    [0, Number.NaN, false],
    [0, -1, false],
  ] as const)(
    "a reading %s ms from the verdict with window %s is paired: %s",
    (skewMs, pairingWindowMs, paired) => {
      const verdict = evaluate();
      const comparison = compareShadowVerdict({
        verdict,
        baseline: baselineFor(verdict, { observedAtMs: NOW_MS + skewMs }),
        pairingWindowMs,
      });
      assert.strictEqual(comparison.outcome, paired ? "match" : "unpaired");
      assert.strictEqual(comparison.unpairedReason, paired ? null : "outside_pairing_window");
      assert.strictEqual(comparison.startsDelta, paired ? 0 : null);
      assert.strictEqual(comparison.pairingSkewMs, Math.abs(skewMs));
    },
  );

  it("never counts a pair that is not like for like", () => {
    const verdict = evaluate({ sample: macSample({ cpuUsedPct: 30 }) });
    const cases = [
      ["host_role_mismatch", verdict, baselineFor(verdict, { hostRole: "laptop" })],
      ["workload_mismatch", verdict, baselineFor(verdict, { workload: "test_serial" })],
      ["unusable_baseline", verdict, baselineFor(verdict, { allowedStarts: Number.NaN })],
      ["unusable_baseline", verdict, baselineFor(verdict, { allowedStarts: -1 })],
      ["unusable_baseline", verdict, baselineFor(verdict, { cpuUsedPct: 101 })],
      ["unusable_baseline", verdict, null],
      ["unusable_verdict", evaluateUntrusted({ hostRole: "mac-studio" }), baselineFor(verdict)],
      [
        "unusable_verdict",
        { ...verdict, allowedStarts: Number.POSITIVE_INFINITY },
        baselineFor(verdict),
      ],
      ["unusable_verdict", undefined, baselineFor(verdict)],
    ] as const;
    for (const [unpairedReason, shadow, baseline] of cases) {
      const comparison = compareUntrusted({ verdict: shadow, baseline });
      assert.strictEqual(comparison.outcome, "unpaired", unpairedReason);
      assert.strictEqual(comparison.unpairedReason, unpairedReason);
      assert.strictEqual(comparison.startsDelta, null, unpairedReason);
      assert.strictEqual(comparison.cpuDeltaPct, null, unpairedReason);
    }
    for (const input of [null, undefined, 3, "pair", []]) {
      assert.strictEqual(compareUntrusted(input).unpairedReason, "unusable_verdict");
    }
  });
});

// Fixed seed: every run explores the same inputs, so a failure always replays.
// `size` lets a generated sequence reach its full length instead of the small default.
const runs = (count: number, size?: number) => ({
  arbitrary: { seed: 20_261_211, runs: count, ...(size === undefined ? {} : { size }) },
});

const int = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));
const finite = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Finite.check(Schema.isBetween({ minimum, maximum })));
const pick = <const A>(values: ReadonlyArray<A>) =>
  Arbitrary.map(int(0, values.length - 1), (index) => values[index]!);
const oneOf = <A>(...choices: ReadonlyArray<Arbitrary.Arbitrary<A>>) =>
  Arbitrary.flatMap(int(0, choices.length - 1), (index) => choices[index]!);

const hostRole = pick(HOST_ROLES);
const workload = pick(WORKLOADS);
// Schema-derived doubles cluster near zero, so most readings are evenly spread scaled
// integers. Every band edge and its nearest neighbour is added by name.
const scaled = (maximum: number, perUnit: number) =>
  Arbitrary.map(int(0, maximum * perUnit), (value) => value / perUnit);
const cpuPct = oneOf(
  scaled(100, 100),
  scaled(100, 100),
  scaled(100, 100),
  finite(0, 100),
  pick([0, 84.99999999999999, 85, 89.99999999999999, 90, 94.99999999999999, 95, 100]),
);
const ramGiB = oneOf(
  scaled(64, 100),
  scaled(64, 100),
  scaled(64, 100),
  finite(0, 64),
  pick([0, 3, 3.0000000000000004, 6.5, 6.500000000000001, 10, 16, 16.000000000000004]),
);
// Weighted towards a calm host, so most verdicts are decided by the ceilings under test.
const swapRate = oneOf(
  scaled(9, 100),
  scaled(9, 100),
  scaled(9, 100),
  finite(0, 9),
  scaled(400, 10),
  pick([149.99999999999997, 150, 150.00000000000003]),
);
const pressure = pick([
  "normal",
  "normal",
  "normal",
  "normal",
  "warning",
  "warning",
  "critical",
] as const);

// Fresh under every valid cutoff, with the evidence both platforms need.
const sampleOf = (readings: {
  readonly cpuUsedPct: Arbitrary.Arbitrary<number>;
  readonly availableRamGiB: Arbitrary.Arbitrary<number>;
  readonly memoryPressure: Arbitrary.Arbitrary<"normal" | "warning" | "critical">;
  readonly swapRateMiBPerSec: Arbitrary.Arbitrary<number>;
}) =>
  Arbitrary.all({
    sampledAtMs: Arbitrary.map(int(0, TELEMETRY_SAMPLE_INTERVAL_MS), (ageMs) => NOW_MS - ageMs),
    coreCount: int(1, 128),
    ...readings,
  });
const freshSample = sampleOf({
  cpuUsedPct: cpuPct,
  availableRamGiB: ramGiB,
  memoryPressure: pressure,
  swapRateMiBPerSec: swapRate,
});
// A host that no default limit holds back, so the one reading a property varies decides.
const idleSample = sampleOf({
  cpuUsedPct: scaled(50, 100),
  availableRamGiB: Arbitrary.map(scaled(40, 100), (aboveTwenty) => 20 + aboveTwenty),
  memoryPressure: pick(["normal", "warning"] as const),
  swapRateMiBPerSec: scaled(9, 100),
});
const baseSample = oneOf(idleSample, idleSample, freshSample);

const cpuBand = Arbitrary.all({
  belowCpuPct: oneOf(int(1, 100), finite(1, 100), pick([50, 85, 90, 95, 100])),
  maxStarts: oneOf(int(0, 100), pick([0, 2, 100])),
});
const ramBand = Arbitrary.all({
  aboveRamGiB: oneOf(scaled(64, 10), finite(0, 64), pick([0, 3, 6.5, 10, 16])),
  maxStarts: oneOf(int(0, 100), pick([0, 3, 100])),
});
const bySize = (left: number, right: number) => left - right;
// Monotone by construction: distinct sorted bounds paired with sorted ceilings.
const monotoneCpuTable = Arbitrary.map(
  Arbitrary.array(cpuBand, { minLength: 1, maxLength: 5 }),
  (bands): ReadonlyArray<LaunchAdmissionCpuBand> => {
    const bounds = [...new Set(bands.map((entry) => entry.belowCpuPct))].sort(bySize);
    const ceilings = bands.map((entry) => entry.maxStarts).sort((left, right) => right - left);
    return bounds.map((belowCpuPct, index) => ({ belowCpuPct, maxStarts: ceilings[index]! }));
  },
);
const monotoneRamTable = Arbitrary.map(
  Arbitrary.array(ramBand, { minLength: 1, maxLength: 5 }),
  (bands): ReadonlyArray<LaunchAdmissionRamBand> => {
    const bounds = [...new Set(bands.map((entry) => entry.aboveRamGiB))].sort(bySize);
    const ceilings = bands.map((entry) => entry.maxStarts).sort(bySize);
    return bounds.map((aboveRamGiB, index) => ({ aboveRamGiB, maxStarts: ceilings[index]! }));
  },
);
const anyCpuTable = oneOf<ReadonlyArray<LaunchAdmissionCpuBand>>(
  monotoneCpuTable,
  Arbitrary.array(cpuBand, { minLength: 1, maxLength: 4 }),
);
const anyRamTable = oneOf<ReadonlyArray<LaunchAdmissionRamBand>>(
  monotoneRamTable,
  Arbitrary.array(ramBand, { minLength: 1, maxLength: 4 }),
);
const tableOverrides = (
  cpuTable: Arbitrary.Arbitrary<ReadonlyArray<LaunchAdmissionCpuBand>>,
  ramTable: Arbitrary.Arbitrary<ReadonlyArray<LaunchAdmissionRamBand>>,
) =>
  Arbitrary.all({
    serialCpuLimitPct: oneOf(int(1, LAUNCH_ADMISSION_SERIAL_CPU_LIMIT_PCT), finite(1, 85)),
    agentBatchCpuCeilings: cpuTable,
    ramCeilings: ramTable,
    swapHoldAboveMiBPerSec: oneOf(int(10, 400), finite(10, 400)),
    agentBatchHostCaps: Arbitrary.all({
      laptop: int(1, 100),
      "mac-mini": int(1, 100),
      "test-server": int(1, 100),
      vps: int(1, 100),
    }),
  });
// Default policy, accepted overrides and refused overrides, in roughly equal measure.
const anyOverrides = oneOf<unknown>(
  Arbitrary.Constant(undefined),
  tableOverrides(monotoneCpuTable, monotoneRamTable),
  tableOverrides(anyCpuTable, anyRamTable),
);

// Independent of the implementation: every pair of bands, not only neighbours.
const everyPair = <Band>(
  bands: ReadonlyArray<Band>,
  holds: (lower: Band, upper: Band) => boolean,
) => bands.every((upper, index) => bands.slice(0, index).every((lower) => holds(lower, upper)));
const cpuTableIsMonotone = (bands: ReadonlyArray<LaunchAdmissionCpuBand>) =>
  everyPair(
    bands,
    (lower, upper) => lower.belowCpuPct < upper.belowCpuPct && lower.maxStarts >= upper.maxStarts,
  );
const ramTableIsMonotone = (bands: ReadonlyArray<LaunchAdmissionRamBand>) =>
  everyPair(
    bands,
    (lower, upper) => lower.aboveRamGiB < upper.aboveRamGiB && lower.maxStarts <= upper.maxStarts,
  );

const startsFor = (input: {
  readonly hostRole: LaunchAdmissionHostRole;
  readonly workload: LaunchAdmissionWorkload;
  readonly sample: TelemetrySample;
  readonly policyOverrides: unknown;
}) => evaluateUntrusted({ ...input, nowMs: NOW_MS }).allowedStarts;

describe("launch admission monotonicity", () => {
  it.prop(
    "raising CPU never adds a start, under the default policy or any override",
    [hostRole, workload, baseSample, cpuPct, cpuPct, anyOverrides],
    ([role, load, sample, first, second, policyOverrides]) => {
      const starts = (cpuUsedPct: number) =>
        startsFor({
          hostRole: role,
          workload: load,
          sample: { ...sample, cpuUsedPct },
          policyOverrides,
        });
      assert.isAtMost(starts(Math.max(first, second)), starts(Math.min(first, second)));
    },
    runs(1_000),
  );

  it.prop(
    "lowering available RAM never adds a start, and never changes a macOS verdict",
    [hostRole, workload, baseSample, ramGiB, ramGiB, anyOverrides],
    ([role, load, sample, first, second, policyOverrides]) => {
      const starts = (availableRamGiB: number) =>
        startsFor({
          hostRole: role,
          workload: load,
          sample: { ...sample, availableRamGiB },
          policyOverrides,
        });
      const lower = starts(Math.min(first, second));
      const higher = starts(Math.max(first, second));
      assert.isAtMost(lower, higher);
      if (isMacRole(role)) assert.strictEqual(lower, higher);
    },
    runs(1_000),
  );

  it.prop(
    "raising the swap rate or the memory pressure never adds a start",
    [hostRole, workload, baseSample, swapRate, swapRate, anyOverrides],
    ([role, load, sample, first, second, policyOverrides]) => {
      const starts = (overrides: Partial<TelemetrySample>) =>
        startsFor({
          hostRole: role,
          workload: load,
          sample: { ...sample, ...overrides },
          policyOverrides,
        });
      assert.isAtMost(
        starts({ swapRateMiBPerSec: Math.max(first, second) }),
        starts({ swapRateMiBPerSec: Math.min(first, second) }),
      );
      assert.isAtMost(starts({ memoryPressure: "warning" }), starts({ memoryPressure: "normal" }));
      assert.strictEqual(starts({ memoryPressure: "critical" }), 0);
    },
    runs(500),
  );

  it.prop(
    "no override lets a test or heavy build start at 85% CPU, in parallel, or on the laptop",
    [hostRole, pick(["test_serial", "build_heavy"] as const), baseSample, anyOverrides],
    ([role, load, sample, policyOverrides]) => {
      const starts = startsFor({ hostRole: role, workload: load, sample, policyOverrides });
      assert.isAtMost(starts, LAUNCH_ADMISSION_SERIAL_MAX_STARTS);
      if (sample.cpuUsedPct >= LAUNCH_ADMISSION_SERIAL_CPU_LIMIT_PCT || role === "laptop") {
        assert.strictEqual(starts, 0);
      }
    },
    runs(1_000),
  );

  it.prop(
    "an agent batch gets the lowest of the host cap and the default ceilings, or nothing under a hold",
    [hostRole, freshSample],
    ([role, sample]) => {
      // The fleet rules restated without the policy tables.
      const cpu = sample.cpuUsedPct;
      const ram = sample.availableRamGiB;
      const cpuCeiling = cpu < 90 ? 100 : cpu < 95 ? 2 : 0;
      const ramCeiling =
        isMacRole(role) || ram > 16 ? 100 : ram > 10 ? 20 : ram > 6.5 ? 15 : ram > 3 ? 3 : 0;
      const held = sample.memoryPressure === "critical" || sample.swapRateMiBPerSec > 150;
      const expected = held ? 0 : Math.min(role === "laptop" ? 4 : 100, cpuCeiling, ramCeiling);

      const verdict = evaluate({ hostRole: role, sample });
      assert.strictEqual(verdict.allowedStarts, expected);
      assert.strictEqual(verdict.allowedStarts > 0, verdict.reasonCode.startsWith("admitted_"));
    },
    runs(1_000),
  );
});

describe("launch admission policy validation", () => {
  it.prop(
    "accepts a ceiling table exactly when it is monotone",
    [anyCpuTable, anyRamTable],
    ([agentBatchCpuCeilings, ramCeilings]) => {
      const resolution = resolveLaunchAdmissionPolicy({ agentBatchCpuCeilings, ramCeilings });
      const cpuMonotone = cpuTableIsMonotone(agentBatchCpuCeilings);
      const ramMonotone = ramTableIsMonotone(ramCeilings);
      assert.strictEqual(resolution.valid, cpuMonotone && ramMonotone);
      if (resolution.valid) {
        assert.deepStrictEqual(resolution.policy.agentBatchCpuCeilings, agentBatchCpuCeilings);
        assert.strictEqual(resolution.digest, launchAdmissionPolicyDigest(resolution.policy));
        return;
      }
      assert.strictEqual(
        resolution.violations.some((violation) => violation.startsWith("cpu_")),
        !cpuMonotone,
      );
      assert.strictEqual(
        resolution.violations.some((violation) => violation.startsWith("ram_")),
        !ramMonotone,
      );
    },
    runs(1_000),
  );

  // A ceiling table is a step function: its edges, plus one point between each pair of
  // neighbouring edges, are every value it can take.
  const probes = (edges: ReadonlyArray<number>, maximum: number) => {
    const sorted = [...new Set([0, ...edges, maximum])].sort(bySize);
    return sorted.flatMap((edge, index) => {
      const next = sorted[index + 1];
      return next === undefined ? [edge] : [edge, (edge + next) / 2];
    });
  };

  it.prop(
    "evaluates every table it accepts monotonically across all of that table's bands",
    [anyCpuTable, anyRamTable],
    ([agentBatchCpuCeilings, ramCeilings]) => {
      const cpuEdges = agentBatchCpuCeilings.map((band) => band.belowCpuPct);
      const startsByRisingCpu = probes(cpuEdges, 100).map(
        (cpuUsedPct) =>
          evaluate({
            sample: macSample({ cpuUsedPct }),
            policyOverrides: { agentBatchCpuCeilings },
          }).allowedStarts,
      );
      const ramEdges = ramCeilings.map((band) => band.aboveRamGiB);
      const startsByRisingRam = probes(ramEdges, 128).map(
        (availableRamGiB) =>
          evaluate({
            hostRole: "vps",
            sample: linuxSample({ availableRamGiB }),
            policyOverrides: { ramCeilings },
          }).allowedStarts,
      );
      assert.deepStrictEqual(
        startsByRisingCpu,
        [...startsByRisingCpu].sort((left, right) => right - left),
      );
      assert.deepStrictEqual(startsByRisingRam, [...startsByRisingRam].sort(bySize));
    },
    runs(1_000),
  );

  it.prop(
    "is total: any value is either a usable policy or a refusal, and a refusal admits nothing",
    [Arbitrary.schema(Schema.Unknown), hostRole, workload, freshSample],
    ([policyOverrides, role, load, sample]) => {
      const resolution = resolveLaunchAdmissionPolicy(policyOverrides);
      const verdict = evaluateUntrusted({
        hostRole: role,
        workload: load,
        nowMs: NOW_MS,
        sample,
        policyOverrides,
      });
      if (resolution.valid) {
        assert.strictEqual(verdict.policyDigest, resolution.digest);
        return;
      }
      assert.isAbove(resolution.violations.length, 0);
      assert.strictEqual(verdict.allowedStarts, 0);
      assert.strictEqual(verdict.reasonCode, "fail_closed_invalid_policy");
    },
    runs(500),
  );
});

// Written without the schema, so a validator regression cannot hide behind itself.
const isWellFormedReading = (reading: unknown): reading is TelemetrySample => {
  if (!Predicate.isReadonlyObject(reading)) return false;
  const nonNegative = (value: unknown): value is number =>
    Predicate.isNumber(value) && Number.isFinite(value) && value >= 0;
  const { sampledAtMs, cpuUsedPct, coreCount, availableRamGiB, memoryPressure, swapRateMiBPerSec } =
    reading;
  return (
    nonNegative(sampledAtMs) &&
    Number.isSafeInteger(sampledAtMs) &&
    nonNegative(cpuUsedPct) &&
    cpuUsedPct <= 100 &&
    nonNegative(coreCount) &&
    Number.isSafeInteger(coreCount) &&
    coreCount >= 1 &&
    coreCount <= 4_096 &&
    (availableRamGiB === null || nonNegative(availableRamGiB)) &&
    (memoryPressure === null ||
      memoryPressure === "normal" ||
      memoryPressure === "warning" ||
      memoryPressure === "critical") &&
    (swapRateMiBPerSec === null || nonNegative(swapRateMiBPerSec))
  );
};

const CORRUPTIONS: ReadonlyArray<readonly [keyof TelemetrySample, unknown]> = [
  ["sampledAtMs", Number.NaN],
  ["sampledAtMs", Number.POSITIVE_INFINITY],
  ["sampledAtMs", -1],
  ["sampledAtMs", 0.5],
  ["sampledAtMs", null],
  ["cpuUsedPct", Number.NaN],
  ["cpuUsedPct", Number.POSITIVE_INFINITY],
  ["cpuUsedPct", Number.NEGATIVE_INFINITY],
  ["cpuUsedPct", -1],
  ["cpuUsedPct", -Number.MIN_VALUE],
  ["cpuUsedPct", 100.00000000000001],
  ["cpuUsedPct", "10"],
  ["cpuUsedPct", null],
  ["cpuUsedPct", undefined],
  ["coreCount", Number.NaN],
  ["coreCount", Number.POSITIVE_INFINITY],
  ["coreCount", 0],
  ["coreCount", -1],
  ["coreCount", 2.5],
  ["coreCount", 4_097],
  ["availableRamGiB", Number.NaN],
  ["availableRamGiB", Number.POSITIVE_INFINITY],
  ["availableRamGiB", -1],
  ["availableRamGiB", undefined],
  ["memoryPressure", "urgent"],
  ["memoryPressure", 4],
  ["memoryPressure", undefined],
  ["swapRateMiBPerSec", Number.NaN],
  ["swapRateMiBPerSec", Number.POSITIVE_INFINITY],
  ["swapRateMiBPerSec", -1],
  ["swapRateMiBPerSec", undefined],
];
const corruptedSample = Arbitrary.map(
  Arbitrary.all([freshSample, pick(CORRUPTIONS)]),
  ([sample, [field, value]]): unknown => ({ ...sample, [field]: value }),
);
const beyond = int(1, 30 * 24 * 60 * 60 * 1_000);
const staleSample = Arbitrary.map(
  Arbitrary.all([freshSample, beyond]),
  ([sample, ageBeyondCutoffMs]): unknown => ({
    ...sample,
    sampledAtMs: NOW_MS - STALE_AFTER_MS - ageBeyondCutoffMs,
  }),
);
const futureSample = Arbitrary.map(
  Arbitrary.all([freshSample, beyond]),
  ([sample, aheadBeyondToleranceMs]): unknown => ({
    ...sample,
    sampledAtMs: NOW_MS + TELEMETRY_SAMPLE_INTERVAL_MS + aheadBeyondToleranceMs,
  }),
);
const anything = Arbitrary.schema(Schema.Unknown);
const unusableSample = oneOf<unknown>(
  corruptedSample,
  staleSample,
  futureSample,
  anything,
  Arbitrary.Constant(null),
  Arbitrary.Constant(undefined),
);

describe("launch admission fail-closed totality", () => {
  it.prop(
    "a malformed, stale, future-dated or absent sample never throws and never admits a start",
    [hostRole, workload, unusableSample, anyOverrides],
    ([role, load, sample, policyOverrides]) => {
      const verdict = evaluateUntrusted({
        hostRole: role,
        workload: load,
        nowMs: NOW_MS,
        sample,
        policyOverrides,
      });
      assert.strictEqual(verdict.allowedStarts, 0);
      const wellFormed = isWellFormedReading(sample);
      assert.strictEqual(parseTelemetrySample(sample) !== null, wellFormed);
      if (verdict.reasonCode !== "fail_closed_invalid_policy") {
        assert.strictEqual(verdict.reasonCode, "fail_closed_missing_evidence");
        assert.strictEqual(
          verdict.stale,
          wellFormed && NOW_MS - sample.sampledAtMs > STALE_AFTER_MS,
        );
      }
      assert.strictEqual(verdict.sampledCpuPct, wellFormed ? sample.cpuUsedPct : null);
    },
    runs(2_000),
  );

  it("stays total when merely reading its input throws", () => {
    const hostile = (): unknown =>
      new Proxy(
        {},
        {
          get: () => {
            throw new Error("hostile property read");
          },
          has: () => {
            throw new Error("hostile key probe");
          },
          ownKeys: () => {
            throw new Error("hostile key listing");
          },
        },
      );
    const request = {
      hostRole: "mac-mini",
      workload: "agent_batch",
      nowMs: NOW_MS,
      sample: macSample(),
    };

    assert.strictEqual(parseTelemetrySample(hostile()), null);
    assert.strictEqual(
      observeTelemetrySample(hostile(), NOW_MS, STALE_AFTER_MS).freshness,
      "missing",
    );
    const ring = new TelemetrySampleRing();
    assert.deepStrictEqual(ring.push(hostile()), { accepted: false, rejection: "malformed" });
    assert.deepStrictEqual(resolveLaunchAdmissionPolicy(hostile()), {
      valid: false,
      violations: ["malformed_overrides"],
    });

    const badSample = evaluateUntrusted({ ...request, sample: hostile() });
    assert.strictEqual(badSample.allowedStarts, 0);
    assert.strictEqual(badSample.reasonCode, "fail_closed_missing_evidence");
    const badPolicy = evaluateUntrusted({ ...request, policyOverrides: hostile() });
    assert.strictEqual(badPolicy.allowedStarts, 0);
    assert.strictEqual(badPolicy.reasonCode, "fail_closed_invalid_policy");
    for (const badRequest of [
      hostile(),
      { ...request, hostRole: hostile() },
      { ...request, workload: hostile() },
      { ...request, nowMs: hostile() },
    ]) {
      const refused = evaluateUntrusted(badRequest);
      assert.strictEqual(refused.allowedStarts, 0);
      assert.strictEqual(refused.reasonCode, "fail_closed_invalid_request");
    }

    for (const input of [hostile(), { verdict: hostile(), baseline: hostile() }]) {
      assert.strictEqual(compareUntrusted(input).unpairedReason, "unusable_verdict");
    }
    const verdict = evaluateUntrusted(request);
    assert.strictEqual(
      compareUntrusted({ verdict, baseline: hostile() }).unpairedReason,
      "unusable_baseline",
    );
    assert.strictEqual(
      compareUntrusted({
        verdict,
        baseline: { ...verdict, observedAtMs: NOW_MS, cpuUsedPct: null },
        pairingWindowMs: hostile(),
      }).unpairedReason,
      "outside_pairing_window",
    );
    assert.strictEqual(ring.observe(hostile() as number, STALE_AFTER_MS).freshness, "missing");
  });

  it.prop(
    "any value at all, as the request or as the comparison input, yields a zero-start refusal",
    [anything, anything],
    ([first, second]) => {
      const verdict = evaluateUntrusted(first);
      assert.strictEqual(verdict.allowedStarts, 0);
      assert.strictEqual(verdict.reasonCode, "fail_closed_invalid_request");
      for (const input of [
        first,
        { verdict: first, baseline: second },
        { verdict, baseline: second },
      ]) {
        const comparison = compareUntrusted(input);
        assert.strictEqual(comparison.outcome, "unpaired");
        assert.strictEqual(comparison.startsDelta, null);
      }
    },
    runs(500),
  );
});

describe("TelemetrySampleRing capacity", () => {
  // Mostly forward steps of a running clock, so pushes outnumber the capacity and wrap.
  const clockStep = Arbitrary.all({
    sample: freshSample,
    stepMs: oneOf(int(1, 3_000), int(1, 3_000), int(1, 3_000), int(-2_000, 0)),
  });
  const push = oneOf<{
    readonly sample?: TelemetrySample;
    readonly stepMs?: number;
    readonly raw?: unknown;
  }>(
    clockStep,
    clockStep,
    clockStep,
    Arbitrary.map(corruptedSample, (raw) => ({ raw })),
    Arbitrary.map(anything, (raw) => ({ raw })),
  );

  it.prop(
    "never holds more than its capacity and always equals the newest accepted samples",
    [int(1, 8), Arbitrary.array(push, { minLength: 1, maxLength: 60 })],
    ([capacity, pushes]) => {
      const ring = new TelemetrySampleRing(capacity);
      let clockMs = NOW_MS;
      const accepted: Array<TelemetrySample> = [];
      for (const { sample, stepMs, raw } of pushes) {
        if (stepMs !== undefined) clockMs += stepMs;
        const candidate: unknown = sample === undefined ? raw : { ...sample, sampledAtMs: clockMs };
        const newest = accepted.at(-1);
        const expectAccepted =
          isWellFormedReading(candidate) &&
          (newest === undefined || candidate.sampledAtMs > newest.sampledAtMs);

        const result = ring.push(candidate);
        assert.strictEqual(result.accepted, expectAccepted);
        if (result.accepted) accepted.push(result.sample);
        assert.isAtMost(ring.size, capacity);
        assert.strictEqual(ring.size, Math.min(accepted.length, capacity));
        assert.deepStrictEqual(ring.snapshot(), accepted.slice(-capacity));
        assert.deepStrictEqual(ring.latest(), accepted.at(-1) ?? null);
        assert.strictEqual(ring.capacity, capacity);
      }
    },
    runs(300, 100),
  );
});

describe("compareShadowVerdict pairing", () => {
  // `null` stands for "the same as the shadow verdict", so about half the pairs are like for like.
  const sameOr = <A>(other: Arbitrary.Arbitrary<A>) =>
    oneOf<A | null>(Arbitrary.Constant(null), Arbitrary.Constant(null), other);
  const skew = oneOf(int(-5_000, 5_000), int(-5_000, 5_000), int(-8_000, 8_000));

  it.prop(
    "classifies every like-for-like pair by the sign of the start difference",
    [
      hostRole,
      workload,
      freshSample,
      sameOr(hostRole),
      sameOr(workload),
      skew,
      sameOr(int(0, 100)),
    ],
    ([role, load, sample, otherRole, otherLoad, skewMs, otherStarts]) => {
      const verdict = evaluate({ hostRole: role, workload: load, sample });
      const baseline: LaunchAdmissionBaselineReading = {
        hostRole: otherRole ?? role,
        workload: otherLoad ?? load,
        observedAtMs: NOW_MS + skewMs,
        allowedStarts: otherStarts ?? verdict.allowedStarts,
        cpuUsedPct: sample.cpuUsedPct,
      };
      const comparison = compareShadowVerdict({ verdict, baseline });
      const paired =
        role === baseline.hostRole &&
        load === baseline.workload &&
        Math.abs(skewMs) <= LAUNCH_ADMISSION_SHADOW_PAIRING_WINDOW_MS;
      assert.strictEqual(comparison.outcome !== "unpaired", paired);
      assert.strictEqual(comparison.unpairedReason === null, paired);
      assert.strictEqual(comparison.shadowAllowedStarts, verdict.allowedStarts);
      assert.strictEqual(comparison.pairingSkewMs, Math.abs(skewMs));
      if (!paired) {
        assert.strictEqual(comparison.startsDelta, null);
        assert.strictEqual(comparison.cpuDeltaPct, null);
        return;
      }
      const delta = verdict.allowedStarts - baseline.allowedStarts;
      assert.strictEqual(comparison.startsDelta, delta);
      assert.strictEqual(comparison.cpuDeltaPct, 0);
      assert.strictEqual(
        comparison.outcome,
        delta === 0 ? "match" : delta > 0 ? "shadow_looser" : "shadow_stricter",
      );
    },
    runs(1_000),
  );
});

describe("withLaunchAdmissionObservation", () => {
  const laptop = { os: "darwin", arch: "arm64", machine: "laptop" } as const;

  function setup(platform: ExecutionEnvironmentPlatform = laptop) {
    const rows: unknown[] = [];
    const environmentId = EnvironmentId.make("private-environment");
    let descriptorReads = 0;
    // The real broker also holds starts by host load, which must not come from the test machine.
    const quietHost = Layer.succeed(HostResources.HostSystemProbes, {
      ...HostResources.HostSystemProbes.defaultValue(),
      loadavg: () => [0, 0, 0],
      cpus: () =>
        Array.from({ length: 16 }, () => ({
          times: { user: 0, nice: 0, sys: 0, idle: 1, irq: 0 },
        })),
    });
    const layer = withLaunchAdmissionObservation(Broker.layer).pipe(
      Layer.provide(quietHost),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.sync(() => {
            descriptorReads++;
            return {
              environmentId,
              platform,
              serverVersion: "test",
              label: "private-label",
              capabilities: { repositoryIdentity: false },
            };
          }),
        }),
      ),
      Layer.provideMerge(PressureReading.layer),
      Layer.provideMerge(
        Logger.layer([
          Logger.make(({ message }) => {
            if (Array.isArray(message) && message[0] === "launch-admission.laptop-shadow") {
              rows.push(message[1]);
            }
          }),
        ]),
      ),
    );
    return { rows, layer, descriptorReads: () => descriptorReads };
  }

  const worker = (key: string) => ({
    key,
    threadId: ThreadId.make("private-thread"),
    lane: "worker_launch" as const,
    trackInFlight: true,
  });

  it.effect(
    "pairs the existing Darwin pressure stream with a real broker read without holding starts",
    () => {
      const { rows, layer, descriptorReads } = setup();
      let probes = 0;
      const resources = HostResources.layer.pipe(
        Layer.provide(PressureReading.layer),
        Layer.provide(
          NativeTelemetryClient.layerTest({
            memoryPressureLevel: Effect.sync(() => {
              probes++;
              return 4;
            }),
          }),
        ),
        Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        Layer.provide(Config.layerTest(process.cwd(), { prefix: "shadow-pressure-" })),
        Layer.provide(NodeServices.layer),
      );
      return Effect.gen(function* () {
        const broker = yield* Broker.HostStartAdmissionBroker;
        const host = yield* HostResources.HostResources;
        const pressure = yield* PressureReading.PressureReading;
        yield* host.readPressure;
        const initial = pressure.latest();
        expect(initial).toMatchObject({ darwinMemoryLevel: 4, cpuIdle: null });
        yield* broker.recordSwapSample(1.5);
        yield* broker.snapshot;
        expect(rows[0]).toMatchObject({
          memoryPressure: "critical",
          cpuUsedPct: null,
          wouldHold: null,
        });
        // Supply a deterministic second CPU interval at the same telemetry seam.
        yield* TestClock.adjust("5 seconds");
        pressure.record({
          sampledAtMs: yield* Clock.currentTimeMillis,
          cpuIdle: 0.75,
          coreCount: 8,
          darwinMemoryLevel: initial?.darwinMemoryLevel ?? null,
        });
        const first = yield* broker.tryAdmit(worker("first"));
        expect(first.admitted).toBe(true);
        if (first.admitted) yield* first.release;
        expect(rows).toHaveLength(1);
        const snapshot = yield* broker.snapshot;
        expect(snapshot).toMatchObject({
          batchCap: 4,
          batchUsed: 1,
          activeStarts: 0,
          state: "open",
        });
        expect(rows).toHaveLength(2);
        expect(rows[1]).toMatchObject({
          cpuUsedPct: 25,
          oneCoreSharePct: 12.5,
          memoryPressure: "critical",
          swapAverageMiBPerSec: 1.5,
          batchUsed: 1,
          activeStarts: 0,
          liveRemaining: 3,
          shadowRemaining: 0,
          outcome: "shadow_stricter",
          wouldHold: true,
          reason: "memory_pressure_critical",
        });
        expect((yield* broker.tryAdmit(worker("second"))).admitted).toBe(true);
        expect(yield* broker.snapshot).toMatchObject({ state: "open", batchUsed: 2 });
        expect(rows).toHaveLength(2);
        expect(JSON.stringify(rows)).not.toContain("private-");
        expect(descriptorReads()).toBe(1);
        expect(probes).toBe(1);
      }).pipe(Effect.provide(Layer.merge(layer, resources)));
    },
  );

  it.effect(
    "keeps missing, stale, invalid and rounded threshold evidence out of hold counts",
    () => {
      const { rows, layer } = setup();
      return Effect.gen(function* () {
        const broker = yield* Broker.HostStartAdmissionBroker;
        const pressure = yield* PressureReading.PressureReading;
        yield* broker.snapshot;
        yield* TestClock.adjust("5 seconds");
        const reading = {
          sampledAtMs: yield* Clock.currentTimeMillis,
          cpuIdle: 0.02,
          coreCount: 8,
          darwinMemoryLevel: 1,
        };
        pressure.record(reading);
        yield* broker.snapshot;
        yield* broker.recordSwapSample(0);
        yield* TestClock.adjust("6 seconds");
        yield* broker.snapshot;
        yield* TestClock.adjust("5 seconds");
        pressure.record({
          ...reading,
          sampledAtMs: yield* Clock.currentTimeMillis,
          darwinMemoryLevel: 3,
        });
        yield* broker.snapshot;
        yield* TestClock.adjust("5 seconds");
        pressure.record({ ...reading, sampledAtMs: yield* Clock.currentTimeMillis });
        yield* broker.recordSwapSample(300);
        yield* broker.snapshot;
        expect(rows).toHaveLength(5);
        for (const row of rows) {
          expect(row).toMatchObject({ outcome: "unknown", shadowRemaining: null, wouldHold: null });
        }
        expect(rows[1]).toMatchObject({ swapAverageMiBPerSec: null });
        expect(rows[2]).toMatchObject({ stale: true });
        expect(rows[3]).toMatchObject({ memoryPressure: null });
        expect(rows[4]).toMatchObject({ ambiguousSwap: true });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("compares both ceilings against batch usage and distinguishes an existing hold", () => {
    const { rows, layer } = setup();
    return Effect.gen(function* () {
      const broker = yield* Broker.HostStartAdmissionBroker;
      const pressure = yield* PressureReading.PressureReading;
      yield* broker.recordSwapSample(0);
      for (const key of ["one", "two"]) yield* broker.tryAdmit(worker(key));
      pressure.record({
        sampledAtMs: yield* Clock.currentTimeMillis,
        cpuIdle: 0.08,
        coreCount: 8,
        darwinMemoryLevel: 2,
      });
      yield* broker.snapshot;
      expect(rows[0]).toMatchObject({
        liveRemaining: 2,
        shadowRemaining: 0,
        wouldHold: true,
        reason: "admitted_cpu_ceiling",
      });
      for (const key of ["three", "four"]) yield* broker.tryAdmit(worker(key));
      yield* TestClock.adjust("5 seconds");
      yield* broker.snapshot;
      expect(rows[1]).toMatchObject({
        liveRemaining: 0,
        shadowRemaining: 0,
        wouldHold: false,
        holdReason: "batch_cooldown",
      });
      expect((yield* broker.tryAdmit({ ...worker("human"), lane: "owner_input" })).admitted).toBe(
        true,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "measures a stricter swap hold against the actual custom cap without changing it",
    () => {
      const { rows, layer } = setup();
      return Effect.gen(function* () {
        const broker = yield* Broker.HostStartAdmissionBroker;
        const pressure = yield* PressureReading.PressureReading;
        yield* broker.setMode({
          mode: "custom",
          custom: { batchCap: 6, swapThresholdMiBPerSec: 250 },
        });
        yield* broker.recordSwapSample(172);
        pressure.record({
          sampledAtMs: yield* Clock.currentTimeMillis,
          cpuIdle: 0.8,
          coreCount: 8,
          darwinMemoryLevel: 1,
        });
        expect(yield* broker.snapshot).toMatchObject({ batchCap: 6, state: "open" });
        expect(rows[0]).toMatchObject({
          liveRemaining: 6,
          shadowRemaining: 0,
          wouldHold: true,
          reason: "swap_rate_hold",
        });
        expect((yield* broker.tryAdmit(worker("launch"))).admitted).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "does not treat an unidentified Mac with the broker's laptop fallback as a MacBook",
    () => {
      const { rows, layer } = setup({ os: "darwin", arch: "arm64" });
      return Effect.gen(function* () {
        const broker = yield* Broker.HostStartAdmissionBroker;
        expect(yield* broker.snapshot).toMatchObject({ profile: "macos_laptop" });
        expect(rows).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    },
  );
});
