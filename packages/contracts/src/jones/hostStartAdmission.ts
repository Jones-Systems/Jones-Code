import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, PositiveInt, RunId } from "../baseSchemas.ts";

export const HostStartAdmissionProfile = Schema.Literals(["macos_laptop", "macos_mini", "linux"]);
export type HostStartAdmissionProfile = typeof HostStartAdmissionProfile.Type;

export const HostStartAdmissionMode = Schema.Literals(["standard", "fast", "custom"]);
export type HostStartAdmissionMode = typeof HostStartAdmissionMode.Type;

export const HOST_ADMISSION_MIN_BATCH_CAP = 1;
export const HOST_ADMISSION_MAX_BATCH_CAP = 100;
export const HOST_ADMISSION_MIN_COOLDOWN_MS = 0;
export const HOST_ADMISSION_MAX_COOLDOWN_MS = 300_000;
export const HOST_ADMISSION_MIN_SWAP_WINDOW_MS = 1_000;
export const HOST_ADMISSION_MAX_SWAP_WINDOW_MS = 300_000;
export const HOST_ADMISSION_MIN_SWAP_THRESHOLD_MIB_PER_SEC = 10;
export const HOST_ADMISSION_MAX_SWAP_THRESHOLD_MIB_PER_SEC = 10_000;
export const HOST_ADMISSION_MIN_SWAP_RECHECK_MS = 1_000;
export const HOST_ADMISSION_MAX_SWAP_RECHECK_MS = 300_000;
export const HOST_ADMISSION_MIN_LOAD_PERCENT = 50;
export const HOST_ADMISSION_MAX_LOAD_PERCENT = 1_000;

/** What high host load does: hold new agents, only log what it would have held, or nothing. */
export const HostStartLoadHoldMode = Schema.Literals(["enforce", "record", "off"]);
export type HostStartLoadHoldMode = typeof HostStartLoadHoldMode.Type;

/** 100 x 1-minute load / logical CPUs, the same number as the app's load badge. */
const LoadPercent = Schema.Int.check(
  Schema.isBetween({
    minimum: HOST_ADMISSION_MIN_LOAD_PERCENT,
    maximum: HOST_ADMISSION_MAX_LOAD_PERCENT,
  }),
);

export const HostStartAdmissionCustomConfig = Schema.Struct({
  batchCap: Schema.optional(
    Schema.Int.check(
      Schema.isBetween({
        minimum: HOST_ADMISSION_MIN_BATCH_CAP,
        maximum: HOST_ADMISSION_MAX_BATCH_CAP,
      }),
    ),
  ),
  cooldownMs: Schema.optional(
    Schema.Int.check(
      Schema.isBetween({
        minimum: HOST_ADMISSION_MIN_COOLDOWN_MS,
        maximum: HOST_ADMISSION_MAX_COOLDOWN_MS,
      }),
    ),
  ),
  swapHoldEnabled: Schema.optional(Schema.Boolean),
  swapWindowMs: Schema.optional(
    Schema.Int.check(
      Schema.isBetween({
        minimum: HOST_ADMISSION_MIN_SWAP_WINDOW_MS,
        maximum: HOST_ADMISSION_MAX_SWAP_WINDOW_MS,
      }),
    ),
  ),
  swapThresholdMiBPerSec: Schema.optional(
    Schema.Finite.check(
      Schema.isBetween({
        minimum: HOST_ADMISSION_MIN_SWAP_THRESHOLD_MIB_PER_SEC,
        maximum: HOST_ADMISSION_MAX_SWAP_THRESHOLD_MIB_PER_SEC,
      }),
    ),
  ),
  swapRecheckMs: Schema.optional(
    Schema.Int.check(
      Schema.isBetween({
        minimum: HOST_ADMISSION_MIN_SWAP_RECHECK_MS,
        maximum: HOST_ADMISSION_MAX_SWAP_RECHECK_MS,
      }),
    ),
  ),
  /** Servers that predate the load hold ignore the three load fields. */
  loadHoldMode: Schema.optional(HostStartLoadHoldMode),
  /** New agents slow down from this load, and a hold ends at it. */
  loadSlowPercent: Schema.optional(LoadPercent),
  loadHoldPercent: Schema.optional(LoadPercent),
});
export type HostStartAdmissionCustomConfig = typeof HostStartAdmissionCustomConfig.Type;

export const HostStartAdmissionModeUpdateInput = Schema.Struct({
  mode: HostStartAdmissionMode,
  custom: Schema.optional(HostStartAdmissionCustomConfig),
});
export type HostStartAdmissionModeUpdateInput = typeof HostStartAdmissionModeUpdateInput.Type;

export class HostStartAdmissionConfigError extends Schema.TaggedError<HostStartAdmissionConfigError>()(
  "HostStartAdmissionConfigError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * Closed on the wire: a released client rejects the whole snapshot, `delegate_task` result or
 * capabilities reply on a literal it does not know. Do not add one. Send the nearest known reason
 * and describe the new hold in an optional field, as `hostLoad` does for the load hold.
 */
export const HostStartAdmissionHoldReason = Schema.Literals([
  "batch_cooldown",
  "macos_swap_hold",
  "reserved_capacity",
]);
export type HostStartAdmissionHoldReason = typeof HostStartAdmissionHoldReason.Type;

/**
 * Load hold state. While `held` is true the hold comes from host load or memory, and the accompanying
 * `batch_cooldown` reason is only there for clients that predate this field.
 */
export const HostStartLoad = Schema.Struct({
  mode: HostStartLoadHoldMode,
  held: Schema.Boolean,
  slowPercent: Schema.Number,
  holdPercent: Schema.Number,
  /** 100 x 1-minute load / logical CPUs. Null when it was not read. */
  loadPercent: Schema.NullOr(Schema.Number),
  logicalCpus: Schema.NullOr(PositiveInt),
  /** macOS memory pressure holds new agents, whatever the load is. */
  memoryHeld: Schema.optional(Schema.Boolean),
  /** macOS `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical. */
  memoryPressureLevel: Schema.optional(Schema.NullOr(Schema.Number)),
  /** CPU pressure of the agents' own cgroup, on a machine they share with CI. */
  agentsCpuPressurePercent: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Congestion evidence, null when missing: Linux pressure averages, or CPU use on a Mac. */
  cpuPressurePercent: Schema.optional(Schema.NullOr(Schema.Number)),
  ioPressurePercent: Schema.optional(Schema.NullOr(Schema.Number)),
  cpuBusyPercent: Schema.optional(Schema.NullOr(Schema.Number)),
});
export type HostStartLoad = typeof HostStartLoad.Type;

/**
 * Per-task / per-thread hold status surfaced when a host-level start admission
 * policy is currently delaying a worker start. Omitted when not held.
 */
export const HostStartAdmissionStatus = Schema.Struct({
  state: Schema.Literal("held"),
  mode: Schema.optional(HostStartAdmissionMode),
  reason: HostStartAdmissionHoldReason,
  detail: Schema.String,
  nextEligibleAt: IsoDateTime,
  queuePosition: Schema.optional(PositiveInt),
  queueDepth: Schema.optional(NonNegativeInt),
  batchCap: PositiveInt,
  cooldownMs: NonNegativeInt,
  swapAverageMiBPerSec: Schema.optional(Schema.NullOr(Schema.Number)),
  swapThresholdMiBPerSec: Schema.optional(Schema.Number),
  hostLoad: Schema.optional(HostStartLoad),
  /** The thread itself holds this start, not the host; `reason` is only there for older clients. */
  startHold: Schema.optional(Schema.Struct({ blocker: Schema.String, waits: Schema.Boolean })),
});
export type HostStartAdmissionStatus = typeof HostStartAdmissionStatus.Type;

/**
 * Host-wide start admission policy and live queue/hold state advertised on
 * `orchestrator_capabilities` and live host admission queries. Older clients
 * ignore optional fields.
 */
export const HostStartAdmissionSnapshot = Schema.Struct({
  profile: HostStartAdmissionProfile,
  mode: Schema.optional(HostStartAdmissionMode),
  custom: Schema.optional(Schema.NullOr(HostStartAdmissionCustomConfig)),
  batchCap: PositiveInt,
  batchUsed: NonNegativeInt,
  cooldownMs: NonNegativeInt,
  defaultBatchCap: Schema.optional(PositiveInt),
  defaultCooldownMs: Schema.optional(NonNegativeInt),
  fastBatchCap: Schema.optional(PositiveInt),
  fastCooldownMs: Schema.optional(NonNegativeInt),
  activeStarts: Schema.optional(NonNegativeInt),
  state: Schema.Literals(["open", "held"]),
  holdReason: Schema.NullOr(HostStartAdmissionHoldReason),
  detail: Schema.NullOr(Schema.String),
  nextEligibleAt: Schema.NullOr(IsoDateTime),
  queueDepth: NonNegativeInt,
  swapHoldEnabled: Schema.Boolean,
  swapWindowMs: Schema.optional(PositiveInt),
  swapThresholdMiBPerSec: Schema.optional(Schema.Number),
  swapRecheckMs: Schema.optional(PositiveInt),
  swapAverageMiBPerSec: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Present when this server can measure host load, whatever the hold mode is. */
  hostLoad: Schema.optional(HostStartLoad),
  /** The hold on the run the client asked about; null when that run is not held. */
  runHold: Schema.optional(Schema.NullOr(HostStartAdmissionStatus)),
});
export type HostStartAdmissionSnapshot = typeof HostStartAdmissionSnapshot.Type;

/** Servers without the `runStartHold` capability ignore `runId` and answer without `runHold`. */
export const HostStartAdmissionReadInput = Schema.Struct({
  runId: Schema.optional(RunId),
});
export type HostStartAdmissionReadInput = typeof HostStartAdmissionReadInput.Type;
