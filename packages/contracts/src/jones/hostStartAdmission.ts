import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, PositiveInt } from "../baseSchemas.ts";

export const HostStartAdmissionProfile = Schema.Literals(["macos_laptop", "macos_mini", "linux"]);
export type HostStartAdmissionProfile = typeof HostStartAdmissionProfile.Type;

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
 * `orchestrator_capabilities`. Older clients ignore this optional field.
 */
export const HostStartAdmissionSnapshot = Schema.Struct({
  profile: HostStartAdmissionProfile,
  batchCap: PositiveInt,
  batchUsed: NonNegativeInt,
  cooldownMs: NonNegativeInt,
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
