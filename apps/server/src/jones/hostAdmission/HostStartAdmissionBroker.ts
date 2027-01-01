import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import {
  HOST_ADMISSION_MAX_BATCH_CAP,
  HOST_ADMISSION_MAX_COOLDOWN_MS,
  HOST_ADMISSION_MAX_LOAD_PERCENT,
  HOST_ADMISSION_MAX_SWAP_RECHECK_MS,
  HOST_ADMISSION_MAX_SWAP_THRESHOLD_MIB_PER_SEC,
  HOST_ADMISSION_MAX_SWAP_WINDOW_MS,
  HOST_ADMISSION_MIN_BATCH_CAP,
  HOST_ADMISSION_MIN_COOLDOWN_MS,
  HOST_ADMISSION_MIN_LOAD_PERCENT,
  HOST_ADMISSION_MIN_SWAP_RECHECK_MS,
  HOST_ADMISSION_MIN_SWAP_THRESHOLD_MIB_PER_SEC,
  HOST_ADMISSION_MIN_SWAP_WINDOW_MS,
  HostStartAdmissionConfigError,
  type HostStartAdmissionCustomConfig,
  type HostStartAdmissionHoldReason,
  type HostStartAdmissionMode,
  type HostStartAdmissionModeUpdateInput,
  type HostStartAdmissionProfile,
  type HostStartAdmissionReadInput,
  type HostStartAdmissionSnapshot,
  type HostStartAdmissionStatus,
  type HostStartLoad,
  type HostStartLoadHoldMode,
} from "@t3tools/contracts/jones/hostStartAdmission";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import type * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as HostLoad from "./HostLoad.ts";
import type { StartCapacityHold } from "./StartCapacityQueue.ts";

export const HOST_ADMISSION_LAPTOP_BATCH_CAP = 4;
export const HOST_ADMISSION_MAC_MINI_BATCH_CAP = 10;
export const HOST_ADMISSION_LINUX_BATCH_CAP = 10;
export const HOST_ADMISSION_BATCH_COOLDOWN_MS = 10_000;
export const HOST_ADMISSION_MACOS_SWAP_WINDOW_MS = 20_000;
export const HOST_ADMISSION_MACOS_SWAP_HOLD_THRESHOLD_MIB_PER_SEC = 150;
export const HOST_ADMISSION_MACOS_SWAP_RECHECK_MS = 30_000;
const HOST_ADMISSION_MACOS_SWAP_SAMPLE_INTERVAL_MS = 5_000;
/** M Jones's limits. Up to 150% is fine on a shared machine; his laptop also has to serve him. */
const SHARED_MACHINE_LOAD_LIMITS = { loadSlowPercent: 150, loadHoldPercent: 200 };
const LAPTOP_LOAD_LIMITS = { loadSlowPercent: 80, loadHoldPercent: 100 };
/** The first in line checks again after one step, the next after two, up to the maximum. */
const LOAD_RECHECK_STEP_MS = HostLoad.SLOW_START_INTERVAL_MS;
const LOAD_RECHECK_MAX_MS = 30_000;
/** The kernel updates the load average every 5 seconds, so a fresher read says nothing new. */
const HOST_LOAD_SAMPLE_TTL_MS = 5_000;
const HOST_ADMISSION_CAPACITY_RECHECK_MS = 30_000;

const ADMITTED_KEY_TTL_MS = 10 * 60_000;
const ADMITTED_KEY_MAX_ENTRIES = 2_000;
const HELD_ENTRY_STALE_GRACE_MS = 60_000;

/**
 * `scheduled_wake` is one timer-fired run of a scheduled task. It is not a bulk worker start, so
 * it never waits behind the worker batch cap, cooldown, reserved capacity or load hold, but it still
 * waits out a macOS swap hold: that protects the host, not the batch.
 */
export type HostStartAdmissionLane = "control" | "owner_input" | "worker_launch" | "scheduled_wake";

export interface HostStartAdmissionPolicy extends HostLoad.HostLoadLimits {
  readonly profile: HostStartAdmissionProfile;
  readonly batchCap: number;
  readonly cooldownMs: number;
  readonly swapHoldEnabled: boolean;
  readonly swapWindowMs: number;
  readonly swapThresholdMiBPerSec: number;
  readonly swapRecheckMs: number;
  readonly loadHoldMode: HostStartLoadHoldMode;
}

/** `host_load_hold` never reaches the wire, see `HostStartAdmissionHoldReason`. */
type HoldReason = HostStartAdmissionHoldReason | "host_load_hold";

const wireHoldReason = (reason: HoldReason): HostStartAdmissionHoldReason =>
  reason === "host_load_hold" ? "batch_cooldown" : reason;

export interface HostStartAdmissionRequest {
  readonly key: string;
  readonly threadId: ThreadId;
  readonly runId?: RunId | null | undefined;
  readonly lane: HostStartAdmissionLane;
  /** Resumes or messages an existing worker. The load hold only stops new ones. */
  readonly continuesWork?: boolean | undefined;
  readonly trackInFlight?: boolean | undefined;
  readonly maxConcurrentWorkerStarts?: number | undefined;
  readonly notifyCapacity?: Effect.Effect<void> | undefined;
}

export type HostStartAdmissionDecision =
  | {
      readonly admitted: true;
      readonly alreadyAdmitted: boolean;
      readonly release: Effect.Effect<void>;
    }
  | {
      readonly admitted: false;
      readonly wakeAtMs: number;
      readonly capacityHold?: StartCapacityHold;
      readonly status: HostStartAdmissionStatus;
    };

export interface MacosVmStatSnapshot {
  readonly pageSizeBytes: number;
  readonly swapins: number;
  readonly swapouts: number;
}

export function parseMacosVmStat(stdout: string): MacosVmStatSnapshot | null {
  const pageSizeMatch = /page size of (\d+) bytes/i.exec(stdout);
  const swapinsMatch = /^\s*Swapins:\s*(\d+)\.?/im.exec(stdout);
  const swapoutsMatch = /^\s*Swapouts:\s*(\d+)\.?/im.exec(stdout);
  if (!pageSizeMatch || !swapinsMatch || !swapoutsMatch) return null;
  const pageSizeBytes = Number(pageSizeMatch[1]);
  const swapins = Number(swapinsMatch[1]);
  const swapouts = Number(swapoutsMatch[1]);
  if (
    !Number.isSafeInteger(pageSizeBytes) ||
    pageSizeBytes <= 0 ||
    !Number.isSafeInteger(swapins) ||
    swapins < 0 ||
    !Number.isSafeInteger(swapouts) ||
    swapouts < 0
  ) {
    return null;
  }
  return { pageSizeBytes, swapins, swapouts };
}

export function computeMacosSwapRateMiBPerSec(
  previous: MacosVmStatSnapshot,
  current: MacosVmStatSnapshot,
  elapsedMs: number,
): number | null {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return null;
  const deltaIn = current.swapins - previous.swapins;
  const deltaOut = current.swapouts - previous.swapouts;
  if (deltaIn < 0 || deltaOut < 0) return null;
  // Scale before dividing: `elapsedMs / 1000` underflows to 0 for a subnormal interval.
  const bytesPerSecond = ((deltaIn + deltaOut) * current.pageSizeBytes * 1000) / elapsedMs;
  const mibPerSec = bytesPerSecond / 1024 ** 2;
  return Number.isFinite(mibPerSec) && mibPerSec >= 0 ? mibPerSec : null;
}

function parseProfileOverride(value: string | undefined): HostStartAdmissionProfile | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  switch (normalized) {
    case "laptop":
    case "macos_laptop":
    case "macbook":
    case "home":
      return "macos_laptop";
    case "mini":
    case "mac-mini":
    case "macos_mini":
      return "macos_mini";
    case "linux":
    case "vps":
    case "test":
      return "linux";
    default:
      return undefined;
  }
}

export function resolveHostAdmissionPolicy(input: {
  readonly os: "darwin" | "linux" | "windows" | "unknown";
  readonly machineKind?: EnvironmentMachineKind | null | undefined;
  readonly profileOverride?: string | undefined;
}): HostStartAdmissionPolicy {
  const override = parseProfileOverride(input.profileOverride);
  const profile: HostStartAdmissionProfile =
    override ??
    (input.os === "darwin"
      ? input.machineKind === "mac-mini" ||
        input.machineKind === "mac-studio" ||
        input.machineKind === "desktop"
        ? "macos_mini"
        : "macos_laptop"
      : "linux");

  switch (profile) {
    case "macos_laptop":
      return {
        profile,
        batchCap: HOST_ADMISSION_LAPTOP_BATCH_CAP,
        cooldownMs: HOST_ADMISSION_BATCH_COOLDOWN_MS,
        swapHoldEnabled: true,
        swapWindowMs: HOST_ADMISSION_MACOS_SWAP_WINDOW_MS,
        swapThresholdMiBPerSec: HOST_ADMISSION_MACOS_SWAP_HOLD_THRESHOLD_MIB_PER_SEC,
        swapRecheckMs: HOST_ADMISSION_MACOS_SWAP_RECHECK_MS,
        loadHoldMode: "enforce",
        ...LAPTOP_LOAD_LIMITS,
      };
    case "macos_mini":
      return {
        profile,
        batchCap: HOST_ADMISSION_MAC_MINI_BATCH_CAP,
        cooldownMs: HOST_ADMISSION_BATCH_COOLDOWN_MS,
        swapHoldEnabled: true,
        swapWindowMs: HOST_ADMISSION_MACOS_SWAP_WINDOW_MS,
        swapThresholdMiBPerSec: HOST_ADMISSION_MACOS_SWAP_HOLD_THRESHOLD_MIB_PER_SEC,
        swapRecheckMs: HOST_ADMISSION_MACOS_SWAP_RECHECK_MS,
        loadHoldMode: "enforce",
        ...SHARED_MACHINE_LOAD_LIMITS,
      };
    case "linux":
      return {
        profile,
        batchCap: HOST_ADMISSION_LINUX_BATCH_CAP,
        cooldownMs: HOST_ADMISSION_BATCH_COOLDOWN_MS,
        swapHoldEnabled: false,
        swapWindowMs: HOST_ADMISSION_MACOS_SWAP_WINDOW_MS,
        swapThresholdMiBPerSec: HOST_ADMISSION_MACOS_SWAP_HOLD_THRESHOLD_MIB_PER_SEC,
        swapRecheckMs: HOST_ADMISSION_MACOS_SWAP_RECHECK_MS,
        loadHoldMode: "enforce",
        ...SHARED_MACHINE_LOAD_LIMITS,
      };
  }
}

function resolveHostAdmissionFastPolicy(
  standardPolicy: HostStartAdmissionPolicy,
): HostStartAdmissionPolicy {
  return {
    ...standardPolicy,
    batchCap: Math.min(HOST_ADMISSION_MAX_BATCH_CAP, standardPolicy.batchCap * 2),
    cooldownMs: Math.floor(standardPolicy.cooldownMs / 2),
  };
}

function validateBoundedInt(
  name: string,
  value: number,
  min: number,
  max: number,
): HostStartAdmissionConfigError | null {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return new HostStartAdmissionConfigError({
      detail: `${name} must be an integer between ${min} and ${max}.`,
    });
  }
  return null;
}

function validateBoundedNumber(
  name: string,
  value: number,
  min: number,
  max: number,
): HostStartAdmissionConfigError | null {
  if (!Number.isFinite(value) || value < min || value > max) {
    return new HostStartAdmissionConfigError({
      detail: `${name} must be a finite number between ${min} and ${max}.`,
    });
  }
  return null;
}

function resolveHostAdmissionPolicyForMode(input: {
  readonly standardPolicy: HostStartAdmissionPolicy;
  readonly mode: HostStartAdmissionMode;
  readonly custom?: HostStartAdmissionCustomConfig | undefined;
}): Effect.Effect<
  {
    readonly policy: HostStartAdmissionPolicy;
    readonly custom: HostStartAdmissionCustomConfig | null;
  },
  HostStartAdmissionConfigError
> {
  const { standardPolicy, mode, custom } = input;
  if (mode !== "custom") {
    if (custom !== undefined && Object.values(custom).some((value) => value !== undefined)) {
      return Effect.fail(
        new HostStartAdmissionConfigError({
          detail: "Custom admission values can only be supplied when mode is 'custom'.",
        }),
      );
    }
    return Effect.succeed({
      policy: mode === "fast" ? resolveHostAdmissionFastPolicy(standardPolicy) : standardPolicy,
      custom: null,
    });
  }

  if (custom === undefined) {
    return Effect.succeed({ policy: standardPolicy, custom: {} });
  }

  const errors = [
    custom.batchCap === undefined
      ? null
      : validateBoundedInt(
          "batchCap",
          custom.batchCap,
          HOST_ADMISSION_MIN_BATCH_CAP,
          HOST_ADMISSION_MAX_BATCH_CAP,
        ),
    custom.cooldownMs === undefined
      ? null
      : validateBoundedInt(
          "cooldownMs",
          custom.cooldownMs,
          HOST_ADMISSION_MIN_COOLDOWN_MS,
          HOST_ADMISSION_MAX_COOLDOWN_MS,
        ),
    custom.swapWindowMs === undefined
      ? null
      : validateBoundedInt(
          "swapWindowMs",
          custom.swapWindowMs,
          HOST_ADMISSION_MIN_SWAP_WINDOW_MS,
          HOST_ADMISSION_MAX_SWAP_WINDOW_MS,
        ),
    custom.swapThresholdMiBPerSec === undefined
      ? null
      : validateBoundedNumber(
          "swapThresholdMiBPerSec",
          custom.swapThresholdMiBPerSec,
          HOST_ADMISSION_MIN_SWAP_THRESHOLD_MIB_PER_SEC,
          HOST_ADMISSION_MAX_SWAP_THRESHOLD_MIB_PER_SEC,
        ),
    custom.swapRecheckMs === undefined
      ? null
      : validateBoundedInt(
          "swapRecheckMs",
          custom.swapRecheckMs,
          HOST_ADMISSION_MIN_SWAP_RECHECK_MS,
          HOST_ADMISSION_MAX_SWAP_RECHECK_MS,
        ),
    ...(["loadSlowPercent", "loadHoldPercent"] as const).map((name) => {
      const value = custom[name];
      return value === undefined
        ? null
        : validateBoundedInt(
            name,
            value,
            HOST_ADMISSION_MIN_LOAD_PERCENT,
            HOST_ADMISSION_MAX_LOAD_PERCENT,
          );
    }),
  ];
  const firstError = errors.find((error) => error !== null);
  if (firstError !== undefined && firstError !== null) {
    return Effect.fail(firstError);
  }

  const loadHoldPercent = custom.loadHoldPercent ?? standardPolicy.loadHoldPercent;
  // A lower hold line on its own takes the default slow line down with it.
  const loadSlowPercent =
    custom.loadSlowPercent ?? Math.min(standardPolicy.loadSlowPercent, loadHoldPercent);
  if (loadSlowPercent > loadHoldPercent) {
    return Effect.fail(
      new HostStartAdmissionConfigError({
        detail: `loadSlowPercent (${loadSlowPercent}) must not be above loadHoldPercent (${loadHoldPercent}).`,
      }),
    );
  }

  const normalizedCustom: HostStartAdmissionCustomConfig = {
    ...(custom.batchCap === undefined ? {} : { batchCap: custom.batchCap }),
    ...(custom.cooldownMs === undefined ? {} : { cooldownMs: custom.cooldownMs }),
    ...(custom.swapHoldEnabled === undefined ? {} : { swapHoldEnabled: custom.swapHoldEnabled }),
    ...(custom.swapWindowMs === undefined ? {} : { swapWindowMs: custom.swapWindowMs }),
    ...(custom.swapThresholdMiBPerSec === undefined
      ? {}
      : { swapThresholdMiBPerSec: custom.swapThresholdMiBPerSec }),
    ...(custom.swapRecheckMs === undefined ? {} : { swapRecheckMs: custom.swapRecheckMs }),
    ...(custom.loadHoldMode === undefined ? {} : { loadHoldMode: custom.loadHoldMode }),
    ...(custom.loadSlowPercent === undefined ? {} : { loadSlowPercent: custom.loadSlowPercent }),
    ...(custom.loadHoldPercent === undefined ? {} : { loadHoldPercent: custom.loadHoldPercent }),
  };

  return Effect.succeed({
    policy: {
      profile: standardPolicy.profile,
      batchCap: custom.batchCap ?? standardPolicy.batchCap,
      cooldownMs: custom.cooldownMs ?? standardPolicy.cooldownMs,
      swapHoldEnabled: custom.swapHoldEnabled ?? standardPolicy.swapHoldEnabled,
      swapWindowMs: custom.swapWindowMs ?? standardPolicy.swapWindowMs,
      swapThresholdMiBPerSec:
        custom.swapThresholdMiBPerSec ?? standardPolicy.swapThresholdMiBPerSec,
      swapRecheckMs: custom.swapRecheckMs ?? standardPolicy.swapRecheckMs,
      loadHoldMode: custom.loadHoldMode ?? standardPolicy.loadHoldMode,
      loadSlowPercent,
      loadHoldPercent,
    },
    custom: normalizedCustom,
  });
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function formatHoldDetail(input: {
  readonly reason: HoldReason;
  readonly nextEligibleAt: string;
  readonly policy: HostStartAdmissionPolicy;
  readonly swapAverageMiBPerSec: number | null;
  readonly load: LoadReading | null;
}): string {
  switch (input.reason) {
    case "batch_cooldown":
      return `Host start batch cap (${input.policy.batchCap}/batch) reached; ${Math.round(input.policy.cooldownMs / 1000)}s cooldown active until ${input.nextEligibleAt}.`;
    case "macos_swap_hold": {
      const reading =
        input.swapAverageMiBPerSec === null
          ? "elevated"
          : `${roundTenth(input.swapAverageMiBPerSec).toFixed(1)} MiB/s`;
      return `macOS 20s combined swap average (${reading}) exceeds ${input.policy.swapThresholdMiBPerSec} MiB/s; holding new batches until recheck at ${input.nextEligibleAt}.`;
    }
    case "host_load_hold": {
      const sample = input.load?.sample ?? null;
      const reading =
        sample === null
          ? "1-minute load could not be read"
          : `1-minute load is ${Math.round(HostLoad.loadPercent(sample))}% of ${sample.logicalCpus} CPUs`;
      const { loadSlowPercent, loadHoldPercent } = input.policy;
      const next = `Running work continues. Next check at ${input.nextEligibleAt}.`;
      if (input.load?.memoryHeld) {
        return `macOS memory pressure is or was just high (${reading}). New agents wait in order until it has been normal for ${HostLoad.MEMORY_RECOVERY_MS / 1000}s. ${next}`;
      }
      switch (input.load?.band) {
        case "held":
          return `Host is overloaded: ${reading}. New agents wait in order until it falls to ${loadSlowPercent}%. ${next}`;
        case "slow":
          return `Host is busy: ${reading}. From ${loadSlowPercent}%, new agents start in order, at most one every ${HostLoad.SLOW_START_INTERVAL_MS / 1000}s. ${next}`;
        default:
          return `Agents that just started could push the host past ${loadHoldPercent}% (${reading}). Waiting agents start in order, at most one every ${HostLoad.SLOW_START_INTERVAL_MS / 1000}s. ${next}`;
      }
    }
    case "reserved_capacity":
      return `Worker launch slots are busy while preserving capacity for Stop and owner input. Waiting for a release, with a safety check at ${input.nextEligibleAt}.`;
  }
}

function hostLoadReading(sample: HostLoad.HostLoadSample | null) {
  if (sample === null) return { loadPercent: null, logicalCpus: null };
  const { congestion } = sample;
  const round = (percent: number | null) => (percent === null ? null : Math.round(percent));
  return {
    loadPercent: Math.round(HostLoad.loadPercent(sample)),
    logicalCpus: sample.logicalCpus,
    ...(congestion.kind === "pressure"
      ? {
          cpuPressurePercent: round(congestion.cpuPercent),
          ioPressurePercent: round(congestion.ioPercent),
        }
      : congestion.kind === "agents_pressure"
        ? { agentsCpuPressurePercent: round(congestion.cpuPercent) }
        : { cpuBusyPercent: round(congestion.cpuPercent) }),
    ...(sample.memoryLevel === undefined ? {} : { memoryPressureLevel: sample.memoryLevel }),
  };
}

export interface HostStartAdmissionBrokerService {
  readonly enabled: boolean;
  readonly tryAdmit: (
    request: HostStartAdmissionRequest,
  ) => Effect.Effect<HostStartAdmissionDecision>;
  readonly awaitAdmit: (request: HostStartAdmissionRequest) => Effect.Effect<Effect.Effect<void>>;
  readonly cancelHeld: (target: {
    readonly key?: string | undefined;
    readonly threadId?: ThreadId | undefined;
    readonly runId?: RunId | null | undefined;
  }) => Effect.Effect<void>;
  readonly recordSwapSample: (swapMiBPerSec: number) => Effect.Effect<void>;
  readonly getHoldStatus: (target: {
    readonly threadId: ThreadId;
    readonly runId?: RunId | null | undefined;
  }) => Effect.Effect<HostStartAdmissionStatus | undefined>;
  /** The hold on exactly this run. Never another run's, a pool's or the host's. */
  readonly heldRunStatus: (runId: RunId) => Effect.Effect<HostStartAdmissionStatus | undefined>;
  readonly snapshot: Effect.Effect<HostStartAdmissionSnapshot | undefined>;
  readonly setMode: (
    input: HostStartAdmissionModeUpdateInput,
  ) => Effect.Effect<HostStartAdmissionSnapshot, HostStartAdmissionConfigError>;
}

const permissiveBroker: HostStartAdmissionBrokerService = {
  enabled: false,
  tryAdmit: () =>
    Effect.succeed({
      admitted: true,
      alreadyAdmitted: false,
      release: Effect.void,
    }),
  awaitAdmit: () => Effect.succeed(Effect.void),
  cancelHeld: () => Effect.void,
  recordSwapSample: () => Effect.void,
  getHoldStatus: () => Effect.undefined,
  heldRunStatus: () => Effect.undefined,
  snapshot: Effect.undefined,
  setMode: () =>
    Effect.fail(
      new HostStartAdmissionConfigError({
        detail: "Host start admission broker is not enabled in this runtime.",
      }),
    ),
};

export class HostStartAdmissionBroker extends Context.Reference<HostStartAdmissionBrokerService>(
  "t3/jones/hostAdmission/HostStartAdmissionBroker",
  {
    defaultValue: () => permissiveBroker,
  },
) {}

export interface HostStartAdmissionBrokerOptions {
  readonly policy?: HostStartAdmissionPolicy | undefined;
  readonly sampleSwapMiBPerSec?: Effect.Effect<number | null> | undefined;
  readonly swapSampleIntervalMs?: number | undefined;
  readonly sampleHostLoad?: Effect.Effect<HostLoad.HostLoadSample | null> | undefined;
}

/**
 * Holds last for elapsed time, so the broker keeps every internal time on this clock: setting the
 * wall clock neither extends nor ends a hold.
 */
const monotonicMs = Clock.monotonicTimeNanos.pipe(
  Effect.map((nanos) => Number(nanos / 1_000_000n)),
);

interface HeldStartEntry {
  readonly key: string;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly enqueuedAtMs: number;
  reason: HoldReason;
  wakeAtMs: number;
  capacity:
    | { readonly limit: number; readonly notify: Effect.Effect<void> | undefined }
    | undefined;
}

interface LoadReading {
  readonly sample: HostLoad.HostLoadSample | null;
  readonly atMs: number;
  readonly band: HostLoad.LoadBand;
  /** Memory pressure was high within the recovery time, whatever the load is. */
  readonly memoryHeld: boolean;
}

interface SwapSample {
  readonly sampledAtMs: number;
  readonly swapMiBPerSec: number;
}

const makeMacosVmStatSampler = (processRunner: ProcessRunner.ProcessRunner["Service"]) => {
  let previous: { readonly snapshot: MacosVmStatSnapshot; readonly sampledAtMs: number } | null =
    null;
  return Effect.gen(function* () {
    const nowMs = yield* monotonicMs;
    const stdout = yield* processRunner
      .run({
        command: "vm_stat",
        args: [],
        timeout: "2 seconds",
        timeoutBehavior: "timedOutResult",
      })
      .pipe(
        Effect.map((result) => (result.code === 0 ? result.stdout : null)),
        Effect.orElseSucceed(() => null),
      );
    if (stdout === null) return null;
    const parsed = parseMacosVmStat(stdout);
    if (parsed === null) return null;
    const prev = previous;
    previous = { snapshot: parsed, sampledAtMs: nowMs };
    if (prev === null) return null;
    return computeMacosSwapRateMiBPerSec(prev.snapshot, parsed, nowMs - prev.sampledAtMs);
  });
};

const makeBroker = Effect.fn("HostStartAdmissionBroker.make")(function* (
  options: HostStartAdmissionBrokerOptions = {},
) {
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const processRunner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
  const hostPlatform = yield* HostProcess.Platform;

  const standardPolicy: HostStartAdmissionPolicy =
    options.policy ??
    // oxlint-disable-next-line effecttsgo/nested-effect-gen-yield -- legacy Jones control flow keeps its nested generator
    (yield* Effect.gen(function* () {
      const descriptor = Option.isSome(serverEnvironment)
        ? yield* serverEnvironment.value.getDescriptor.pipe(Effect.orElseSucceed(() => null))
        : null;
      const os =
        descriptor?.platform.os ??
        (hostPlatform === "darwin"
          ? "darwin"
          : hostPlatform === "linux"
            ? "linux"
            : hostPlatform === "win32"
              ? "windows"
              : "unknown");
      return resolveHostAdmissionPolicy({
        os,
        machineKind: descriptor?.platform.machine,
        // oxlint-disable-next-line effecttsgo/process-env-in-effect -- legacy Jones code reads the host environment directly
        profileOverride: process.env.JONES_HOST_ADMISSION_PROFILE,
      });
    }));

  const fastPolicy = resolveHostAdmissionFastPolicy(standardPolicy);
  // Every server always starts in standard mode. Live mode changes are runtime-only.
  let activeMode: HostStartAdmissionMode = "standard";
  let activeCustom: HostStartAdmissionCustomConfig | null = null;
  let policy: HostStartAdmissionPolicy = standardPolicy;

  const swapSampler =
    options.sampleSwapMiBPerSec ??
    (standardPolicy.swapHoldEnabled && Option.isSome(processRunner)
      ? makeMacosVmStatSampler(processRunner.value)
      : undefined);
  // However a sample ends, inherited interrupts included, it is one missing reading.
  const sampleSwap = swapSampler?.pipe(Effect.catchCause(() => Effect.succeed(null)));

  // An explicit policy comes from a test, which must not depend on the load of its own host.
  const sampleHostLoad = (
    options.sampleHostLoad ??
    (options.policy === undefined ? yield* HostLoad.makeSampler(hostPlatform) : undefined)
  )?.pipe(Effect.catchCause(() => Effect.succeed(null)));

  // Callers and clients compare the next check with the wall clock, so it leaves as wall time.
  let wallOffsetMs = 0;
  const readClock = Effect.gen(function* () {
    const nowMs = yield* monotonicMs;
    wallOffsetMs = (yield* Clock.currentTimeMillis) - nowMs;
    return nowMs;
  });
  const toWallMs = (ms: number) => ms + wallOffsetMs;

  const mutex = yield* Semaphore.make(1);
  let policyChanged = yield* Deferred.make<void>();
  let capacityChanged = yield* Deferred.make<void>();
  let batchUsed = 0;
  let batchStartedAtMs: number | null = null;
  let cooldownUntilMs: number | null = null;
  let swapHoldUntilMs: number | null = null;
  const swapSamples: Array<SwapSample> = [];
  let load: LoadReading | null = null;
  let memoryPressureSeenAtMs: number | null = null;
  let recentWorkerStarts: ReadonlyArray<number> = [];
  const admittedKeys = new Map<string, number>();
  const inFlightKeys = new Set<string>();
  const heldQueue = new Map<string, HeldStartEntry>();

  const pruneSwapSamples = (nowMs: number) => {
    let removeCount = 0;
    while (removeCount < swapSamples.length) {
      const sample = swapSamples[removeCount]!;
      if (nowMs - sample.sampledAtMs > policy.swapWindowMs) {
        removeCount += 1;
      } else {
        break;
      }
    }
    if (removeCount > 0) swapSamples.splice(0, removeCount);
  };

  const currentSwapAverage = (nowMs: number): number | null => {
    pruneSwapSamples(nowMs);
    if (swapSamples.length === 0) return null;
    let sum = 0;
    for (const sample of swapSamples) sum += sample.swapMiBPerSec;
    return sum / swapSamples.length;
  };

  const pushSwapSample = (nowMs: number, swapMiBPerSec: number) => {
    if (!Number.isFinite(swapMiBPerSec) || swapMiBPerSec < 0) return;
    swapSamples.push({ sampledAtMs: nowMs, swapMiBPerSec });
    pruneSwapSamples(nowMs);
  };

  const pruneAdmittedKeys = (nowMs: number) => {
    for (const [key, admittedAtMs] of admittedKeys) {
      if (
        nowMs - admittedAtMs > ADMITTED_KEY_TTL_MS ||
        admittedKeys.size > ADMITTED_KEY_MAX_ENTRIES
      ) {
        admittedKeys.delete(key);
      } else {
        break;
      }
    }
  };

  const pruneStaleHeld = (nowMs: number) => {
    for (const [key, entry] of heldQueue) {
      if (nowMs > entry.wakeAtMs + HELD_ENTRY_STALE_GRACE_MS) {
        heldQueue.delete(key);
      }
    }
  };

  // Untraced: called inside already-traced admission and status operations.
  const advanceState = Effect.fnUntraced(function* (nowMs: number, sampleOnRecheck: boolean) {
    pruneAdmittedKeys(nowMs);
    pruneStaleHeld(nowMs);

    if (cooldownUntilMs !== null && nowMs >= cooldownUntilMs) {
      cooldownUntilMs = null;
      batchUsed = 0;
      batchStartedAtMs = null;
    } else if (
      cooldownUntilMs === null &&
      batchUsed > 0 &&
      batchStartedAtMs !== null &&
      nowMs - batchStartedAtMs >= policy.cooldownMs
    ) {
      batchUsed = 0;
      batchStartedAtMs = null;
    }

    if (policy.swapHoldEnabled && swapHoldUntilMs !== null && nowMs >= swapHoldUntilMs) {
      if (sampleOnRecheck && sampleSwap !== undefined) {
        const reading = yield* sampleSwap;
        if (reading !== null) pushSwapSample(nowMs, reading);
      }
      const avg = currentSwapAverage(nowMs);
      if (avg !== null && avg > policy.swapThresholdMiBPerSec) {
        swapHoldUntilMs = nowMs + policy.swapRecheckMs;
      } else {
        swapHoldUntilMs = null;
      }
    }
  });

  /**
   * Reads on demand, so there is no stale reading to trust. A failed load read holds nothing:
   * broken telemetry must not strand work, and the batch cap still applies.
   */
  const refreshLoad = Effect.fnUntraced(function* (nowMs: number) {
    if (policy.loadHoldMode === "off" || sampleHostLoad === undefined) {
      load = null;
      return;
    }
    const previous = load;
    const ageMs = previous === null ? Number.POSITIVE_INFINITY : nowMs - previous.atMs;
    const reading =
      previous !== null && ageMs < HOST_LOAD_SAMPLE_TTL_MS
        ? { sample: previous.sample, atMs: previous.atMs }
        : { sample: yield* sampleHostLoad, atMs: nowMs };
    // A hold that nobody has checked for a while ended unseen, so it does not carry over.
    const wasBand = previous !== null && ageMs <= HostLoad.LOAD_LAG_MS ? previous.band : "open";
    const band =
      reading.sample === null ? "open" : HostLoad.loadBand(reading.sample, wasBand, policy);
    // A failed read neither starts nor extends a memory hold.
    if (HostLoad.hasMemoryPressure(reading.sample)) memoryPressureSeenAtMs = reading.atMs;
    const memoryHeld =
      memoryPressureSeenAtMs !== null &&
      nowMs - memoryPressureSeenAtMs < HostLoad.MEMORY_RECOVERY_MS;
    load = { ...reading, band, memoryHeld };
    const isHeld = band === "held" || memoryHeld;
    if (isHeld !== (previous?.band === "held" || previous?.memoryHeld === true)) {
      yield* Effect.logInfo(
        isHeld ? "host-start-admission.load-held" : "host-start-admission.load-resumed",
        {
          mode: policy.loadHoldMode,
          memoryHeld,
          ...hostLoadReading(reading.sample),
          queueDepth: heldQueue.size,
        },
      );
    }
  });

  /** How many agents held by load came before `key`, or are waiting in all. */
  const loadHeldBefore = (key?: string) => {
    let ahead = 0;
    for (const entry of heldQueue.values()) {
      if (entry.key === key) break;
      if (entry.reason === "host_load_hold") ahead += 1;
    }
    return ahead;
  };

  /** When to check again if load holds back a new agent behind `ahead` others, else null. */
  const loadRecheckAt = (nowMs: number, ahead: number, waiting: boolean): number | null => {
    if (load === null || load.sample === null) return null;
    const room = HostLoad.hasRoomForStart({
      sample: load.sample,
      band: load.memoryHeld ? "held" : load.band,
      limits: policy,
      recentStartAgesMs: recentWorkerStarts.map((startedAtMs) => nowMs - startedAtMs),
      ahead,
      waiting,
    });
    return room ? null : nowMs + Math.min(LOAD_RECHECK_MAX_MS, LOAD_RECHECK_STEP_MS * (ahead + 1));
  };

  const hostLoadField = (held: boolean): { readonly hostLoad?: HostStartLoad } =>
    sampleHostLoad === undefined
      ? {}
      : {
          hostLoad: {
            mode: policy.loadHoldMode,
            held,
            slowPercent: policy.loadSlowPercent,
            holdPercent: policy.loadHoldPercent,
            ...(load?.memoryHeld ? { memoryHeld: true } : {}),
            ...hostLoadReading(load?.sample ?? null),
          },
        };

  const buildHeldStatus = (
    entry: HeldStartEntry,
    queuePosition: number,
    nowMs: number,
  ): HostStartAdmissionStatus => {
    const swapAvg = policy.swapHoldEnabled ? currentSwapAverage(nowMs) : null;
    const wave =
      entry.reason === "reserved_capacity" || entry.reason === "host_load_hold"
        ? 0
        : Math.floor(Math.max(0, queuePosition - 1) / policy.batchCap);
    const estimatedEligibleAtMs = entry.wakeAtMs + wave * policy.cooldownMs;
    const nextEligibleAt = DateTime.formatIso(DateTime.makeUnsafe(toWallMs(estimatedEligibleAtMs)));
    return {
      state: "held",
      mode: activeMode,
      reason: wireHoldReason(entry.reason),
      detail: formatHoldDetail({
        reason: entry.reason,
        nextEligibleAt,
        policy,
        swapAverageMiBPerSec: swapAvg,
        load,
      }),
      nextEligibleAt,
      queuePosition,
      queueDepth: heldQueue.size,
      batchCap: policy.batchCap,
      cooldownMs: policy.cooldownMs,
      ...(policy.swapHoldEnabled
        ? {
            swapAverageMiBPerSec: swapAvg === null ? null : roundTenth(swapAvg),
            swapThresholdMiBPerSec: policy.swapThresholdMiBPerSec,
          }
        : {}),
      ...(entry.reason === "host_load_hold" ? hostLoadField(true) : {}),
    };
  };

  const capacityBlocked = (entry: HeldStartEntry) =>
    entry.capacity !== undefined &&
    inFlightKeys.size >= entry.capacity.limit &&
    !inFlightKeys.has(entry.key);

  const recordHeld = (
    request: HostStartAdmissionRequest,
    reason: HoldReason,
    wakeAtMs: number,
    nowMs: number,
  ): HostStartAdmissionDecision => {
    // Replacing the value keeps FIFO position. An older deferral cannot cancel a later hold.
    const entry: HeldStartEntry = {
      key: request.key,
      threadId: request.threadId,
      runId: request.runId ?? null,
      enqueuedAtMs: heldQueue.get(request.key)?.enqueuedAtMs ?? nowMs,
      reason,
      wakeAtMs,
      capacity:
        reason === "reserved_capacity" && request.maxConcurrentWorkerStarts !== undefined
          ? { limit: request.maxConcurrentWorkerStarts, notify: request.notifyCapacity }
          : undefined,
    };
    heldQueue.set(request.key, entry);
    let queuePosition = 1;
    for (const candidateKey of heldQueue.keys()) {
      if (candidateKey === request.key) break;
      queuePosition += 1;
    }
    return {
      admitted: false,
      wakeAtMs: toWallMs(wakeAtMs),
      status: buildHeldStatus(entry, queuePosition, nowMs),
      ...(entry.capacity === undefined
        ? {}
        : {
            capacityHold: {
              blocked: () => heldQueue.get(entry.key) === entry && capacityBlocked(entry),
              recheckAt: DateTime.makeUnsafe(toWallMs(wakeAtMs)),
              cancel: mutex.withPermits(1)(
                Effect.sync(() => {
                  if (heldQueue.get(entry.key) === entry) heldQueue.delete(entry.key);
                }),
              ),
            },
          }),
    };
  };

  if (policy.swapHoldEnabled && sampleSwap !== undefined) {
    const intervalMs = Math.max(
      100,
      options.swapSampleIntervalMs ?? HOST_ADMISSION_MACOS_SWAP_SAMPLE_INTERVAL_MS,
    );
    const sampleTick = Effect.gen(function* () {
      const reading = yield* sampleSwap;
      if (reading === null) return;
      const nowMs = yield* readClock;
      yield* mutex.withPermits(1)(
        Effect.sync(() => {
          pushSwapSample(nowMs, reading);
        }),
      );
    });
    yield* sampleTick.pipe(
      Effect.andThen(Effect.sleep(Duration.millis(intervalMs))),
      Effect.forever,
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  // Untraced inside the release span. Capture the wake under the lock and send it outside.
  const releaseLocked = Effect.fnUntraced(function* (key: string) {
    if (!inFlightKeys.delete(key) || heldQueue.size === 0) return;
    const previous = capacityChanged;
    capacityChanged = yield* Deferred.make<void>();
    yield* Deferred.succeed(previous, undefined);
    for (const entry of heldQueue.values()) {
      if (entry.capacity?.notify !== undefined && !capacityBlocked(entry)) {
        return entry.capacity.notify;
      }
    }
  });

  const releaseInFlight = Effect.fn("HostStartAdmissionBroker.release")(function* (key: string) {
    const notify = yield* mutex.withPermits(1)(releaseLocked(key));
    // One queued wake per released slot. The normal claim order and admission check still apply.
    if (notify !== undefined) yield* notify;
  });

  const tryAdmit = Effect.fn("HostStartAdmissionBroker.tryAdmit")(function* (
    request: HostStartAdmissionRequest,
  ): Effect.fn.Return<HostStartAdmissionDecision> {
    if (request.lane === "control" || request.lane === "owner_input") {
      return { admitted: true, alreadyAdmitted: false, release: Effect.void };
    }

    return yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = yield* readClock;
        yield* advanceState(nowMs, true);

        const alreadyAdmitted = admittedKeys.has(request.key);
        const scheduledWake = request.lane === "scheduled_wake";
        const maxConcurrent = scheduledWake ? undefined : request.maxConcurrentWorkerStarts;
        const heldSince = heldQueue.get(request.key)?.enqueuedAtMs;

        if (alreadyAdmitted) {
          if (
            maxConcurrent !== undefined &&
            maxConcurrent >= 1 &&
            inFlightKeys.size >= maxConcurrent &&
            !inFlightKeys.has(request.key)
          ) {
            const wakeAtMs = nowMs + HOST_ADMISSION_CAPACITY_RECHECK_MS;
            return recordHeld(request, "reserved_capacity", wakeAtMs, nowMs);
          }
          heldQueue.delete(request.key);
          if (request.trackInFlight) {
            inFlightKeys.add(request.key);
            return {
              admitted: true as const,
              alreadyAdmitted: true,
              release: releaseInFlight(request.key),
            };
          }
          return { admitted: true as const, alreadyAdmitted: true, release: Effect.void };
        }

        const holdScheduledWake = (decision: HostStartAdmissionDecision) =>
          scheduledWake && heldSince === undefined
            ? Effect.logInfo("scheduled-task.host-admission-held", {
                key: request.key,
                threadId: request.threadId,
                reason: decision.admitted ? null : decision.status.reason,
                wakeAt: decision.admitted
                  ? null
                  : DateTime.formatIso(DateTime.makeUnsafe(decision.wakeAtMs)),
              }).pipe(Effect.as(decision))
            : Effect.succeed(decision);

        if (policy.swapHoldEnabled) {
          if (swapHoldUntilMs !== null && nowMs < swapHoldUntilMs) {
            return yield* holdScheduledWake(
              recordHeld(request, "macos_swap_hold", swapHoldUntilMs, nowMs),
            );
          }
          const swapAvg = currentSwapAverage(nowMs);
          if (swapAvg !== null && swapAvg > policy.swapThresholdMiBPerSec) {
            swapHoldUntilMs = nowMs + policy.swapRecheckMs;
            return yield* holdScheduledWake(
              recordHeld(request, "macos_swap_hold", swapHoldUntilMs, nowMs),
            );
          }
        }

        const newWorker = !scheduledWake && request.continuesWork !== true;
        let recordedLoadHold = false;
        if (newWorker) {
          yield* refreshLoad(nowMs);
          const recheckAtMs = loadRecheckAt(
            nowMs,
            loadHeldBefore(request.key),
            heldQueue.get(request.key)?.reason === "host_load_hold",
          );
          if (recheckAtMs !== null && policy.loadHoldMode === "enforce") {
            return recordHeld(request, "host_load_hold", recheckAtMs, nowMs);
          }
          recordedLoadHold = recheckAtMs !== null;
        }

        if (!scheduledWake && cooldownUntilMs !== null && nowMs < cooldownUntilMs) {
          return recordHeld(request, "batch_cooldown", cooldownUntilMs, nowMs);
        }

        if (
          maxConcurrent !== undefined &&
          maxConcurrent >= 1 &&
          inFlightKeys.size >= maxConcurrent &&
          !inFlightKeys.has(request.key)
        ) {
          const wakeAtMs = nowMs + HOST_ADMISSION_CAPACITY_RECHECK_MS;
          return recordHeld(request, "reserved_capacity", wakeAtMs, nowMs);
        }

        heldQueue.delete(request.key);
        if (recordedLoadHold) {
          yield* Effect.logInfo("host-start-admission.load-would-hold", {
            key: request.key,
            threadId: request.threadId,
            band: load?.band,
            memoryHeld: load?.memoryHeld,
            ...hostLoadReading(load?.sample ?? null),
          });
        }
        if (scheduledWake && heldSince !== undefined) {
          yield* Effect.logInfo("scheduled-task.host-admission-admitted", {
            key: request.key,
            threadId: request.threadId,
            waitedMs: Math.max(0, nowMs - heldSince),
          });
        }
        // A scheduled wake is not part of a worker batch: it neither fills the cap nor starts a cooldown.
        if (!scheduledWake) {
          if (batchUsed === 0) batchStartedAtMs = nowMs;
          batchUsed += 1;
        }
        if (newWorker) {
          recentWorkerStarts = [
            ...recentWorkerStarts.filter((atMs) => nowMs - atMs < HostLoad.LOAD_LAG_MS),
            nowMs,
          ];
        }
        admittedKeys.set(request.key, nowMs);
        if (!scheduledWake && batchUsed >= policy.batchCap) {
          if (policy.cooldownMs > 0) {
            cooldownUntilMs = nowMs + policy.cooldownMs;
          } else {
            batchUsed = 0;
            batchStartedAtMs = null;
          }
        }
        if (request.trackInFlight) {
          inFlightKeys.add(request.key);
          return {
            admitted: true as const,
            alreadyAdmitted: false,
            release: releaseInFlight(request.key),
          };
        }
        return { admitted: true as const, alreadyAdmitted: false, release: Effect.void };
      }),
    );
  });

  const cancelHeld = Effect.fn("HostStartAdmissionBroker.cancelHeld")(function* (target: {
    readonly key?: string | undefined;
    readonly threadId?: ThreadId | undefined;
    readonly runId?: RunId | null | undefined;
  }) {
    yield* mutex.withPermits(1)(
      Effect.sync(() => {
        if (target.key !== undefined) heldQueue.delete(target.key);
        for (const [key, entry] of heldQueue) {
          const matchesRun =
            target.runId !== undefined && target.runId !== null && entry.runId === target.runId;
          const matchesThread =
            target.threadId !== undefined &&
            (target.runId === undefined || target.runId === null) &&
            entry.threadId === target.threadId;
          if (matchesRun || matchesThread) heldQueue.delete(key);
        }
      }),
    );
  });

  const awaitAdmit = Effect.fn("HostStartAdmissionBroker.awaitAdmit")(function* (
    request: HostStartAdmissionRequest,
  ): Effect.fn.Return<Effect.Effect<void>> {
    if (request.lane === "control" || request.lane === "owner_input") return Effect.void;
    return yield* Effect.gen(function* () {
      while (true) {
        const signal = policyChanged;
        const released = capacityChanged;
        const decision = yield* tryAdmit(request);
        if (decision.admitted) return decision.release;
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const delayMs = Math.max(50, decision.wakeAtMs - nowMs);
        const changed =
          decision.capacityHold === undefined
            ? Deferred.await(signal)
            : Effect.raceFirst(Deferred.await(signal), Deferred.await(released));
        yield* Effect.raceFirst(Effect.sleep(Duration.millis(delayMs)), changed);
      }
    }).pipe(Effect.onInterrupt(() => cancelHeld({ key: request.key })));
  });

  const recordSwapSample = Effect.fn("HostStartAdmissionBroker.recordSwapSample")(function* (
    swapMiBPerSec: number,
  ) {
    const nowMs = yield* readClock;
    yield* mutex.withPermits(1)(
      Effect.sync(() => {
        pushSwapSample(nowMs, swapMiBPerSec);
      }),
    );
  });

  // Untraced inside the two status spans.
  const findHoldStatus = Effect.fnUntraced(function* (
    matches: (entry: HeldStartEntry) => boolean,
  ): Effect.fn.Return<HostStartAdmissionStatus | undefined> {
    return yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = yield* readClock;
        yield* advanceState(nowMs, false);
        let index = 0;
        for (const entry of heldQueue.values()) {
          index += 1;
          if (matches(entry) && (entry.capacity === undefined || capacityBlocked(entry))) {
            // Show the load as it is now, not as it was at the entry's last check.
            if (entry.reason === "host_load_hold") yield* refreshLoad(nowMs);
            return buildHeldStatus(entry, index, nowMs);
          }
        }
        return undefined;
      }),
    );
  });

  const getHoldStatus = Effect.fn("HostStartAdmissionBroker.getHoldStatus")(
    (target: { readonly threadId: ThreadId; readonly runId?: RunId | null | undefined }) =>
      findHoldStatus((entry) =>
        target.runId !== undefined && target.runId !== null
          ? entry.runId === target.runId ||
            (entry.runId === null && entry.threadId === target.threadId)
          : entry.threadId === target.threadId,
      ),
  );

  const heldRunStatus = Effect.fn("HostStartAdmissionBroker.heldRunStatus")((runId: RunId) =>
    findHoldStatus((entry) => entry.runId === runId),
  );

  // Untraced: called inside already-traced snapshot and setMode operations while holding mutex.
  const buildSnapshotLocked = Effect.fnUntraced(function* (nowMs: number) {
    yield* advanceState(nowMs, false);
    const swapAvg = policy.swapHoldEnabled ? currentSwapAverage(nowMs) : null;
    yield* refreshLoad(nowMs);
    const loadHeldUntilMs =
      policy.loadHoldMode === "enforce" ? loadRecheckAt(nowMs, loadHeldBefore(), false) : null;
    let holdReason: HoldReason | null = null;
    let nextEligibleAtMs: number | null = null;

    if (policy.swapHoldEnabled && swapHoldUntilMs !== null && nowMs < swapHoldUntilMs) {
      holdReason = "macos_swap_hold";
      nextEligibleAtMs = swapHoldUntilMs;
    } else if (
      policy.swapHoldEnabled &&
      swapAvg !== null &&
      swapAvg > policy.swapThresholdMiBPerSec
    ) {
      holdReason = "macos_swap_hold";
      nextEligibleAtMs = nowMs + policy.swapRecheckMs;
    } else if (loadHeldUntilMs !== null) {
      holdReason = "host_load_hold";
      nextEligibleAtMs = loadHeldUntilMs;
    } else if (cooldownUntilMs !== null && nowMs < cooldownUntilMs) {
      holdReason = "batch_cooldown";
      nextEligibleAtMs = cooldownUntilMs;
    } else {
      for (const entry of heldQueue.values()) {
        if (!capacityBlocked(entry)) continue;
        holdReason = "reserved_capacity";
        nextEligibleAtMs = Math.max(nowMs, entry.wakeAtMs);
        break;
      }
    }

    const nextEligibleAt =
      nextEligibleAtMs === null
        ? null
        : DateTime.formatIso(DateTime.makeUnsafe(toWallMs(nextEligibleAtMs)));

    return {
      profile: policy.profile,
      mode: activeMode,
      custom: activeMode === "custom" ? activeCustom : null,
      batchCap: policy.batchCap,
      batchUsed,
      cooldownMs: policy.cooldownMs,
      defaultBatchCap: standardPolicy.batchCap,
      defaultCooldownMs: standardPolicy.cooldownMs,
      fastBatchCap: fastPolicy.batchCap,
      fastCooldownMs: fastPolicy.cooldownMs,
      activeStarts: inFlightKeys.size,
      state: holdReason === null ? "open" : "held",
      holdReason: holdReason === null ? null : wireHoldReason(holdReason),
      detail:
        holdReason === null || nextEligibleAt === null
          ? null
          : formatHoldDetail({
              reason: holdReason,
              nextEligibleAt,
              policy,
              swapAverageMiBPerSec: swapAvg,
              load,
            }),
      nextEligibleAt,
      queueDepth: heldQueue.size,
      swapHoldEnabled: policy.swapHoldEnabled,
      ...(policy.swapHoldEnabled
        ? {
            swapWindowMs: policy.swapWindowMs,
            swapThresholdMiBPerSec: policy.swapThresholdMiBPerSec,
            swapRecheckMs: policy.swapRecheckMs,
            swapAverageMiBPerSec: swapAvg === null ? null : roundTenth(swapAvg),
          }
        : {}),
      ...hostLoadField(holdReason === "host_load_hold"),
    } satisfies HostStartAdmissionSnapshot;
  });

  const snapshot = mutex.withPermits(1)(
    Effect.gen(function* () {
      const nowMs = yield* readClock;
      return yield* buildSnapshotLocked(nowMs);
    }),
  );

  const setMode = Effect.fn("HostStartAdmissionBroker.setMode")(function* (
    input: HostStartAdmissionModeUpdateInput,
  ): Effect.fn.Return<HostStartAdmissionSnapshot, HostStartAdmissionConfigError> {
    const resolved = yield* resolveHostAdmissionPolicyForMode({
      standardPolicy,
      mode: input.mode,
      custom: input.custom,
    });
    return yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = yield* readClock;
        yield* advanceState(nowMs, false);

        activeMode = input.mode;
        activeCustom = resolved.custom;
        policy = resolved.policy;

        if (!policy.swapHoldEnabled) {
          swapHoldUntilMs = null;
        } else if (swapHoldUntilMs !== null) {
          swapHoldUntilMs = Math.min(swapHoldUntilMs, nowMs + policy.swapRecheckMs);
        }

        // Judge the load afresh by the new limits instead of continuing a hold from the old ones.
        if (load !== null) load = { ...load, band: "open" };

        if (cooldownUntilMs !== null) {
          if (policy.cooldownMs === 0) {
            cooldownUntilMs = null;
            batchUsed = 0;
            batchStartedAtMs = null;
          } else if (batchUsed < policy.batchCap) {
            cooldownUntilMs = null;
          } else {
            cooldownUntilMs = Math.min(cooldownUntilMs, nowMs + policy.cooldownMs);
          }
        } else if (batchUsed >= policy.batchCap) {
          if (policy.cooldownMs === 0) {
            batchUsed = 0;
            batchStartedAtMs = null;
          } else {
            const targetEnd = (batchStartedAtMs ?? nowMs) + policy.cooldownMs;
            if (targetEnd <= nowMs) {
              batchUsed = 0;
              batchStartedAtMs = null;
            } else {
              cooldownUntilMs = targetEnd;
            }
          }
        }

        for (const entry of heldQueue.values()) {
          if (entry.reason === "batch_cooldown") {
            entry.wakeAtMs =
              cooldownUntilMs === null
                ? Math.min(entry.wakeAtMs, nowMs)
                : Math.min(entry.wakeAtMs, cooldownUntilMs);
          } else if (entry.reason === "macos_swap_hold") {
            entry.wakeAtMs =
              !policy.swapHoldEnabled || swapHoldUntilMs === null
                ? Math.min(entry.wakeAtMs, nowMs)
                : Math.min(entry.wakeAtMs, swapHoldUntilMs);
          } else if (entry.reason === "host_load_hold") {
            entry.wakeAtMs = Math.min(entry.wakeAtMs, nowMs);
          }
        }

        const previousSignal = policyChanged;
        policyChanged = yield* Deferred.make<void>();
        yield* Deferred.succeed(previousSignal, undefined);

        return yield* buildSnapshotLocked(nowMs);
      }),
    );
  });

  return {
    enabled: true,
    tryAdmit,
    awaitAdmit,
    cancelHeld,
    recordSwapSample,
    getHoldStatus,
    heldRunStatus,
    snapshot,
    setMode,
  } satisfies HostStartAdmissionBrokerService;
});

/**
 * The host-wide state, with the hold on `runId` beside it when the client asks about one run. A run
 * its own thread holds after a refused start is not waiting for the host.
 */
export const readHostStartAdmission = Effect.fnUntraced(function* (
  broker: HostStartAdmissionBrokerService,
  input: HostStartAdmissionReadInput,
  readStartHold: (runId: RunId) => Effect.Effect<HostStartAdmissionStatus["startHold"]>,
) {
  const snapshot = yield* broker.snapshot;
  if (snapshot === undefined) return null;
  if (input.runId === undefined) return snapshot;
  const hostHold = yield* broker.heldRunStatus(input.runId);
  if (hostHold !== undefined) return { ...snapshot, runHold: hostHold };
  const startHold = yield* readStartHold(input.runId);
  const runHold: HostStartAdmissionStatus | null =
    startHold === undefined
      ? null
      : {
          state: "held",
          reason: "batch_cooldown",
          detail: "This message waits in its thread's queue.",
          nextEligibleAt: DateTime.formatIso(yield* DateTime.now),
          batchCap: snapshot.batchCap,
          cooldownMs: snapshot.cooldownMs,
          startHold,
        };
  return { ...snapshot, runHold };
});

export const layerWithOptions = (options: HostStartAdmissionBrokerOptions = {}) =>
  Layer.effect(HostStartAdmissionBroker, makeBroker(options));

export const layer = layerWithOptions();

export type EffectStartClassification =
  | { readonly kind: "bypass" }
  | {
      readonly kind: "check";
      readonly key: string;
      readonly runId: RunId;
      readonly lane: HostStartAdmissionLane;
      readonly continuesWork?: boolean;
    };

/**
 * Classifies an orchestration outbox effect for host-level start admission.
 * Control effects (`Stop`, interrupt, runtime-request responses) and human
 * owner input never wait behind worker launches. Only a thread's first turn is a new worker: a
 * restart, a continuation or a message to an existing thread continues work already under way.
 */
export const classifyStartEffect = Effect.fnUntraced(function* (
  effect: EffectOutbox.OrchestrationEffectV2,
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"] | undefined,
): Effect.fn.Return<EffectStartClassification> {
  if (effect.nativeCreationExecutionReference !== undefined) {
    return { kind: "bypass" };
  }
  const runId =
    effect.request.type === "provider-turn.start" || effect.request.type === "provider-turn.restart"
      ? effect.request.runId
      : effect.request.type === "provider-runtime.continue"
        ? effect.request.sourceRunId
        : undefined;
  if (runId === undefined) {
    return { kind: "bypass" };
  }
  if (projectionStore === undefined) {
    return { kind: "check", key: `run:${runId}`, runId, lane: "worker_launch" };
  }

  const [thread, run] = yield* Effect.all([
    projectionStore.findThread(effect.threadId).pipe(Effect.orElseSucceed(() => null)),
    projectionStore.getRun(effect.threadId, runId).pipe(Effect.orElseSucceed(() => null)),
  ]);

  const worker = {
    kind: "check",
    key: `run:${runId}`,
    runId,
    lane: "worker_launch",
    ...(run !== undefined &&
    run !== null &&
    (effect.request.type !== "provider-turn.start" || run.ordinal > 1)
      ? { continuesWork: true }
      : {}),
  } as const;

  if (run?.delegatedTaskId !== undefined) {
    return worker;
  }
  if (run !== undefined && run !== null) {
    const messages = yield* projectionStore
      .getMessagesById(effect.threadId, [run.userMessageId])
      .pipe(Effect.orElseSucceed(() => new Map()));
    const userMessage = messages.get(run.userMessageId);
    if (userMessage !== undefined) {
      if (userMessage.scheduledTaskId !== undefined) {
        return { kind: "check", key: `run:${runId}`, runId, lane: "scheduled_wake" };
      }
      if (
        userMessage.createdBy === "agent" ||
        userMessage.senderThreadId !== undefined ||
        userMessage.linkedSender !== undefined
      ) {
        return worker;
      }
      if (userMessage.createdBy === "user") {
        return { kind: "check", key: `run:${runId}`, runId, lane: "owner_input" };
      }
    }
  }
  if (
    thread?.delegatedFrom !== undefined ||
    thread?.workflowRun !== undefined ||
    thread?.createdBy === "agent"
  ) {
    return worker;
  }
  return { kind: "check", key: `run:${runId}`, runId, lane: "owner_input" };
});
