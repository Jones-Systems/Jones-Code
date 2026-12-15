import * as Schema from "effect/Schema";
import {
  NonNegativeInt,
  PositiveInt,
  IsoDateTime,
  ForwardCompatibleOptional,
} from "./baseSchemas.ts";

export const HostStatusId = Schema.Literals(["vps", "test", "mini", "home"]);
export type HostStatusId = typeof HostStatusId.Type;

export const HostStatus = Schema.Union([
  Schema.Struct({
    id: HostStatusId,
    status: Schema.Literal("available"),
    cpuUsagePercent: Schema.Number.check(
      Schema.isFinite(),
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(100),
    ),
    /** Normalized 1-minute load demand: `(load1 / logicalCpuCount) * 100`; may exceed 100%. */
    cpuDemandPercent: Schema.optional(
      Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
    ),
    /** Linux CPU PSI `some 10` percentage (0-100): share of the last 10s with runnable tasks waiting. */
    cpuWaitPercent: Schema.optional(
      Schema.Number.check(
        Schema.isFinite(),
        Schema.isGreaterThanOrEqualTo(0),
        Schema.isLessThanOrEqualTo(100),
      ),
    ),
    logicalCpuCount: PositiveInt,
    // Occupied is total minus free, including reclaimable memory.
    occupiedMemoryBytes: NonNegativeInt,
    availableMemoryBytes: Schema.optional(NonNegativeInt),
    availableStorageBytes: Schema.optional(
      NonNegativeInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
    ),
    totalStorageBytes: Schema.optional(
      PositiveInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
    ),
    storageMountPoint: Schema.optional(Schema.String.check(Schema.isPattern(/^\//))),
    swapIoBytesPerSecond: Schema.optional(
      Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
    ),
    totalMemoryBytes: PositiveInt,
    sampledAt: IsoDateTime,
  }),
  Schema.Struct({
    id: HostStatusId,
    status: Schema.Literal("unavailable"),
    reason: Schema.Literals([
      "not_configured",
      "upstream_unavailable",
      "invalid_response",
      "stale",
    ]),
    diagnostic: ForwardCompatibleOptional(
      Schema.Literals(["collector_disconnected", "sample_expired", "upstream_failure"]),
    ),
  }),
]);
export type HostStatus = typeof HostStatus.Type;

export const HostStatusSnapshot = Schema.Struct({ hosts: Schema.Array(HostStatus) });
export type HostStatusSnapshot = typeof HostStatusSnapshot.Type;
