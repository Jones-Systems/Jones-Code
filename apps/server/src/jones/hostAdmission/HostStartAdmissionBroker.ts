import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import {
  HOST_ADMISSION_MAX_BATCH_CAP,
  HOST_ADMISSION_MAX_COOLDOWN_MS,
  HOST_ADMISSION_MAX_LOAD_THRESHOLD_PERCENT,
  HOST_ADMISSION_MAX_SWAP_RECHECK_MS,
  HOST_ADMISSION_MAX_SWAP_THRESHOLD_MIB_PER_SEC,
  HOST_ADMISSION_MAX_SWAP_WINDOW_MS,
  HOST_ADMISSION_MIN_BATCH_CAP,
  HOST_ADMISSION_MIN_COOLDOWN_MS,
  HOST_ADMISSION_MIN_LOAD_THRESHOLD_PERCENT,
  HOST_ADMISSION_MIN_SWAP_RECHECK_MS,
  HOST_ADMISSION_MIN_SWAP_THRESHOLD_MIB_PER_SEC,
  HOST_ADMISSION_MIN_SWAP_WINDOW_MS,
  HostStartAdmissionConfigError,
  type HostStartAdmissionCustomConfig,
  type HostStartAdmissionHoldReason,
  type HostStartAdmissionMode,
  type HostStartAdmissionModeUpdateInput,
  type HostStartAdmissionProfile,
  type HostStartAdmissionSnapshot,
  type HostStartAdmissionStatus,
  type HostStartLoad,
} from "@t3tools/contracts/jones/hostStartAdmission";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
export const HOST_ADMISSION_LINUX_LOAD_THRESHOLD_PERCENT = 150;
export const HOST_ADMISSION_LINUX_LOAD_RECHECK_MS = 30_000;
/** The kernel updates the load average every 5 seconds, so a fresher read says nothing new. */
const HOST_LOAD_SAMPLE_TTL_MS = 5_000;
const HOST_ADMISSION_CAPACITY_RECHECK_MS = 30_000;

const ADMITTED_KEY_TTL_MS = 10 * 60_000;
const ADMITTED_KEY_MAX_ENTRIES = 2_000;
const SWAP_SAMPLE_MAX_FUTURE_SKEW_MS = 5_000;
const HELD_ENTRY_STALE_GRACE_MS = 60_000;

/**
 * `scheduled_wake` is one timer-fired run of a scheduled task. It is not a bulk worker start, so
 * it never waits behind the worker batch cap, cooldown, reserved capacity or Linux load hold, but it
 * still waits out a macOS swap hold: that protects the host, not the batch.
 */
export type HostStartAdmissionLane = "control" | "owner_input" | "worker_launch" | "scheduled_wake";

export interface HostStartAdmissionPolicy {
  readonly profile: HostStartAdmissionProfile;
  readonly batchCap: number;
  readonly cooldownMs: number;
  readonly swapHoldEnabled: boolean;
  readonly swapWindowMs: number;
  readonly swapThresholdMiBPerSec: number;
  readonly swapRecheckMs: number;
  readonly loadHoldEnabled: boolean;
  readonly loadThresholdPercent: number;
}

/** `linux_load_hold` never reaches the wire, see `HostStartAdmissionHoldReason`. */
type HoldReason = HostStartAdmissionHoldReason | "linux_load_hold";

const wireHoldReason = (reason: HoldReason): HostStartAdmissionHoldReason =>
  reason === "linux_load_hold" ? "batch_cooldown" : reason;

export interface HostStartAdmissionRequest {
  readonly key: string;
  readonly threadId: ThreadId;
  readonly runId?: RunId | null | undefined;
  readonly lane: HostStartAdmissionLane;
  /** Resumes or messages an existing worker. The Linux load hold only stops new ones. */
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
        loadHoldEnabled: false,
        loadThresholdPercent: HOST_ADMISSION_LINUX_LOAD_THRESHOLD_PERCENT,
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
        loadHoldEnabled: false,
        loadThresholdPercent: HOST_ADMISSION_LINUX_LOAD_THRESHOLD_PERCENT,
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
        loadHoldEnabled: true,
        loadThresholdPercent: HOST_ADMISSION_LINUX_LOAD_THRESHOLD_PERCENT,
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
    custom.loadThresholdPercent === undefined
      ? null
      : validateBoundedInt(
          "loadThresholdPercent",
          custom.loadThresholdPercent,
          HOST_ADMISSION_MIN_LOAD_THRESHOLD_PERCENT,
          HOST_ADMISSION_MAX_LOAD_THRESHOLD_PERCENT,
        ),
  ];
  const firstError = errors.find((error) => error !== null);
  if (firstError !== undefined && firstError !== null) {
    return Effect.fail(firstError);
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
    ...(custom.loadHoldEnabled === undefined ? {} : { loadHoldEnabled: custom.loadHoldEnabled }),
    ...(custom.loadThresholdPercent === undefined
      ? {}
      : { loadThresholdPercent: custom.loadThresholdPercent }),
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
      loadHoldEnabled: custom.loadHoldEnabled ?? standardPolicy.loadHoldEnabled,
      loadThresholdPercent: custom.loadThresholdPercent ?? standardPolicy.loadThresholdPercent,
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
  readonly overloaded: boolean;
  readonly load: HostLoad.HostLoadSample | null;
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
    case "linux_load_hold": {
      const reading =
        input.load === null
          ? "elevated"
          : `${Math.round(HostLoad.loadPercent(input.load))}% of ${input.load.usableCpus} usable CPUs`;
      return input.overloaded
        ? `Host is overloaded: 1-minute load is ${reading}. New workers wait until it falls to ${HostLoad.resumePercent(input.policy.loadThresholdPercent)}%; running work continues. Next check at ${input.nextEligibleAt}.`
        : `Workers that just started could push host load (now ${reading}) past ${input.policy.loadThresholdPercent}%. New workers wait for their load to show. Next check at ${input.nextEligibleAt}.`;
    }
    case "reserved_capacity":
      return `Worker launch slots are busy while preserving capacity for Stop and owner input. Waiting for a release, with a safety check at ${input.nextEligibleAt}.`;
  }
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

interface SwapSample {
  readonly sampledAtMs: number;
  readonly swapMiBPerSec: number;
}

const makeMacosVmStatSampler = (processRunner: ProcessRunner.ProcessRunner["Service"]) => {
  let previous: { readonly snapshot: MacosVmStatSnapshot; readonly sampledAtMs: number } | null =
    null;
  return Effect.gen(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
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
    (options.policy === undefined && hostPlatform === "linux"
      ? HostLoad.sampleLinuxHostLoad
      : undefined)
  )?.pipe(Effect.catchCause(() => Effect.succeed(null)));

  const mutex = yield* Semaphore.make(1);
  let policyChanged = yield* Deferred.make<void>();
  let capacityChanged = yield* Deferred.make<void>();
  let batchUsed = 0;
  let batchStartedAtMs: number | null = null;
  let cooldownUntilMs: number | null = null;
  let swapHoldUntilMs: number | null = null;
  const swapSamples: Array<SwapSample> = [];
  let load: { readonly sample: HostLoad.HostLoadSample | null; readonly atMs: number } | null =
    null;
  let overloaded = false;
  let loadRecheckAtMs: number | null = null;
  let recentWorkerStarts: ReadonlyArray<number> = [];
  const admittedKeys = new Map<string, number>();
  const inFlightKeys = new Set<string>();
  const heldQueue = new Map<string, HeldStartEntry>();

  const pruneSwapSamples = (nowMs: number) => {
    let removeCount = 0;
    while (removeCount < swapSamples.length) {
      const sample = swapSamples[removeCount]!;
      if (
        nowMs - sample.sampledAtMs > policy.swapWindowMs ||
        sample.sampledAtMs > nowMs + SWAP_SAMPLE_MAX_FUTURE_SKEW_MS
      ) {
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
   * The next check time while Linux load holds new workers, else null. Reads on demand, so there is
   * no stale reading to trust: a failed read ends any hold at its next check, because broken
   * telemetry says nothing about the host and must not strand work. The batch cap still applies.
   */
  const checkLoadHold = Effect.fnUntraced(function* (nowMs: number) {
    if (!policy.loadHoldEnabled || sampleHostLoad === undefined) return null;
    // Bounded both ways, so a clock that steps back cannot stretch a hold or keep an old reading.
    const recheckInMs = loadRecheckAtMs === null ? 0 : loadRecheckAtMs - nowMs;
    if (recheckInMs > 0 && recheckInMs <= HOST_ADMISSION_LINUX_LOAD_RECHECK_MS) {
      return loadRecheckAtMs;
    }
    if (load === null || Math.abs(nowMs - load.atMs) >= HOST_LOAD_SAMPLE_TTL_MS) {
      load = { sample: yield* sampleHostLoad, atMs: nowMs };
    }
    const sample = load.sample;
    const wasOverloaded = overloaded;
    overloaded =
      sample !== null && HostLoad.isOverloaded(sample, wasOverloaded, policy.loadThresholdPercent);
    if (overloaded !== wasOverloaded) {
      yield* Effect.logInfo(
        overloaded ? "host-start-admission.load-held" : "host-start-admission.load-resumed",
        { ...sample, queueDepth: heldQueue.size },
      );
    }
    const held =
      overloaded ||
      (sample !== null &&
        !HostLoad.hasRoomForStart(
          sample,
          recentWorkerStarts.map((startedAtMs) => nowMs - startedAtMs),
          policy.loadThresholdPercent,
        ));
    loadRecheckAtMs = held ? nowMs + HOST_ADMISSION_LINUX_LOAD_RECHECK_MS : null;
    return loadRecheckAtMs;
  });

  const hostLoadField = (held: boolean): { readonly hostLoad?: HostStartLoad } => {
    if (sampleHostLoad === undefined) return {};
    const sample = load?.sample ?? null;
    return {
      hostLoad: {
        enabled: policy.loadHoldEnabled,
        held,
        thresholdPercent: policy.loadThresholdPercent,
        resumePercent: HostLoad.resumePercent(policy.loadThresholdPercent),
        loadPercent: sample === null ? null : Math.round(HostLoad.loadPercent(sample)),
        cpuPressurePercent: sample?.cpuPressurePercent ?? null,
        usableCpus: sample?.usableCpus ?? null,
      },
    };
  };

  const buildHeldStatus = (
    entry: HeldStartEntry,
    queuePosition: number,
    nowMs: number,
  ): HostStartAdmissionStatus => {
    const swapAvg = policy.swapHoldEnabled ? currentSwapAverage(nowMs) : null;
    const wave =
      entry.reason === "reserved_capacity" || entry.reason === "linux_load_hold"
        ? 0
        : Math.floor(Math.max(0, queuePosition - 1) / policy.batchCap);
    const estimatedEligibleAtMs = entry.wakeAtMs + wave * policy.cooldownMs;
    const nextEligibleAt = DateTime.formatIso(DateTime.makeUnsafe(estimatedEligibleAtMs));
    return {
      state: "held",
      mode: activeMode,
      reason: wireHoldReason(entry.reason),
      detail: formatHoldDetail({
        reason: entry.reason,
        nextEligibleAt,
        policy,
        swapAverageMiBPerSec: swapAvg,
        overloaded,
        load: load?.sample ?? null,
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
      ...(entry.reason === "linux_load_hold" ? hostLoadField(true) : {}),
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
      wakeAtMs,
      status: buildHeldStatus(entry, queuePosition, nowMs),
      ...(entry.capacity === undefined
        ? {}
        : {
            capacityHold: {
              blocked: () => heldQueue.get(entry.key) === entry && capacityBlocked(entry),
              recheckAt: DateTime.makeUnsafe(wakeAtMs),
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
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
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
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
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
        if (newWorker) {
          const recheckAtMs = yield* checkLoadHold(nowMs);
          if (recheckAtMs !== null) {
            return recordHeld(request, "linux_load_hold", recheckAtMs, nowMs);
          }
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
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    yield* mutex.withPermits(1)(
      Effect.sync(() => {
        pushSwapSample(nowMs, swapMiBPerSec);
      }),
    );
  });

  const getHoldStatus = Effect.fn("HostStartAdmissionBroker.getHoldStatus")(function* (target: {
    readonly threadId: ThreadId;
    readonly runId?: RunId | null | undefined;
  }): Effect.fn.Return<HostStartAdmissionStatus | undefined> {
    return yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        yield* advanceState(nowMs, false);
        let index = 0;
        for (const entry of heldQueue.values()) {
          index += 1;
          const matches =
            target.runId !== undefined && target.runId !== null
              ? entry.runId === target.runId ||
                (entry.runId === null && entry.threadId === target.threadId)
              : entry.threadId === target.threadId;
          if (matches && (entry.capacity === undefined || capacityBlocked(entry))) {
            return buildHeldStatus(entry, index, nowMs);
          }
        }
        return undefined;
      }),
    );
  });

  // Untraced: called inside already-traced snapshot and setMode operations while holding mutex.
  const buildSnapshotLocked = Effect.fnUntraced(function* (nowMs: number) {
    yield* advanceState(nowMs, false);
    const swapAvg = policy.swapHoldEnabled ? currentSwapAverage(nowMs) : null;
    const loadHeldUntilMs = yield* checkLoadHold(nowMs);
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
      holdReason = "linux_load_hold";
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
      nextEligibleAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(nextEligibleAtMs));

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
              overloaded,
              load: load?.sample ?? null,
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
      ...hostLoadField(holdReason === "linux_load_hold"),
    } satisfies HostStartAdmissionSnapshot;
  });

  const snapshot = mutex.withPermits(1)(
    Effect.gen(function* () {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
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
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        yield* advanceState(nowMs, false);

        activeMode = input.mode;
        activeCustom = resolved.custom;
        policy = resolved.policy;

        if (!policy.swapHoldEnabled) {
          swapHoldUntilMs = null;
        } else if (swapHoldUntilMs !== null) {
          swapHoldUntilMs = Math.min(swapHoldUntilMs, nowMs + policy.swapRecheckMs);
        }

        // Judge the load again now. A hold in force resumes at the new policy's lower limit.
        loadRecheckAtMs = null;
        if (!policy.loadHoldEnabled) overloaded = false;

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
          } else if (entry.reason === "linux_load_hold") {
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
    snapshot,
    setMode,
  } satisfies HostStartAdmissionBrokerService;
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
      readonly continuesWork?: true;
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
