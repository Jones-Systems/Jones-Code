import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, PositiveInt } from "../baseSchemas.ts";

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

export const HostStartAdmissionHoldReason = Schema.Literals([
  "batch_cooldown",
  "macos_swap_hold",
  "reserved_capacity",
]);
export type HostStartAdmissionHoldReason = typeof HostStartAdmissionHoldReason.Type;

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
});
export type HostStartAdmissionSnapshot = typeof HostStartAdmissionSnapshot.Type;
