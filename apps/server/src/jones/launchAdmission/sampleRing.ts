/**
 * Bounded window of validated 1 Hz host telemetry for the dark launch-admission evaluator.
 * Callers supply every timestamp: nothing here reads a clock, starts a collector or feeds
 * the live `HostStartAdmissionBroker`.
 */
import * as Schema from "effect/Schema";

import { decodeUntrusted } from "./untrusted.ts";

export const TELEMETRY_SAMPLE_INTERVAL_MS = 1_000;
export const TELEMETRY_RING_DEFAULT_CAPACITY = 60;
export const TELEMETRY_RING_MAX_CAPACITY = 3_600;
const TELEMETRY_MAX_CORE_COUNT = 4_096;

export const TelemetryEpochMs = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const TelemetryPercent = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

export const TelemetryNonNegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

export const TelemetryMemoryPressure = Schema.Literals(["normal", "warning", "critical"]);
export type TelemetryMemoryPressure = typeof TelemetryMemoryPressure.Type;

/**
 * One host reading. `availableRamGiB` gates Linux hosts; `memoryPressure` with
 * `swapRateMiBPerSec` gates macOS hosts, where available RAM is diagnostic only. A signal
 * the collector did not measure is `null`, never a placeholder number.
 */
export const TelemetrySample = Schema.Struct({
  sampledAtMs: TelemetryEpochMs,
  cpuUsedPct: TelemetryPercent,
  coreCount: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: TELEMETRY_MAX_CORE_COUNT })),
  availableRamGiB: Schema.NullOr(TelemetryNonNegative),
  memoryPressure: Schema.NullOr(TelemetryMemoryPressure),
  swapRateMiBPerSec: Schema.NullOr(TelemetryNonNegative),
});
export type TelemetrySample = typeof TelemetrySample.Type;

const decodeTelemetrySample = Schema.decodeUnknownOption(TelemetrySample);
const isEpochMs = Schema.is(TelemetryEpochMs);

/**
 * Returns a frozen copy of a well-formed reading, or `null` for anything else: `NaN`,
 * infinities, negative or out-of-range numbers, missing fields and non-objects.
 */
export function parseTelemetrySample(reading: unknown): TelemetrySample | null {
  const decoded = decodeUntrusted(decodeTelemetrySample, reading);
  if (decoded === null) return null;
  return Object.freeze({
    sampledAtMs: decoded.sampledAtMs,
    cpuUsedPct: decoded.cpuUsedPct,
    coreCount: decoded.coreCount,
    availableRamGiB: decoded.availableRamGiB,
    memoryPressure: decoded.memoryPressure,
    swapRateMiBPerSec: decoded.swapRateMiBPerSec,
  });
}

export type TelemetryFreshness = "fresh" | "stale" | "future" | "missing";

export interface TelemetryObservation {
  readonly freshness: TelemetryFreshness;
  /** The well-formed reading that was judged; `null` only when `freshness` is "missing". */
  readonly sample: TelemetrySample | null;
  /** `nowMs - sampledAtMs`; negative when the reading is dated ahead of the caller's clock. */
  readonly ageMs: number | null;
}

const MISSING_OBSERVATION: TelemetryObservation = Object.freeze({
  freshness: "missing",
  sample: null,
  ageMs: null,
});

function judgeFreshness(
  sample: TelemetrySample | null,
  nowMs: number,
  staleAfterMs: number,
): TelemetryObservation {
  if (sample === null || !isEpochMs(nowMs) || !isEpochMs(staleAfterMs)) return MISSING_OBSERVATION;
  const ageMs = nowMs - sample.sampledAtMs;
  if (ageMs < -TELEMETRY_SAMPLE_INTERVAL_MS) return { freshness: "future", sample, ageMs };
  if (ageMs > staleAfterMs) return { freshness: "stale", sample, ageMs };
  return { freshness: "fresh", sample, ageMs };
}

/**
 * Judges one untrusted reading at a caller-supplied instant. Only a well-formed reading no
 * older than `staleAfterMs`, and no more than one sample interval ahead of `nowMs`, is
 * "fresh". A malformed reading, instant or cutoff is "missing".
 */
export function observeTelemetrySample(
  reading: unknown,
  nowMs: number,
  staleAfterMs: number,
): TelemetryObservation {
  return judgeFreshness(parseTelemetrySample(reading), nowMs, staleAfterMs);
}

export type TelemetryPushResult =
  | { readonly accepted: true; readonly sample: TelemetrySample }
  | { readonly accepted: false; readonly rejection: "malformed" | "not_newer" };

export class TelemetrySampleRing {
  readonly capacity: number;
  readonly #slots: Array<TelemetrySample | null>;
  #writeIndex = 0;
  #size = 0;

  /** @throws RangeError unless `capacity` is an integer from 1 to `TELEMETRY_RING_MAX_CAPACITY`. */
  constructor(capacity: number = TELEMETRY_RING_DEFAULT_CAPACITY) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > TELEMETRY_RING_MAX_CAPACITY) {
      throw new RangeError(
        `Telemetry ring capacity must be an integer from 1 to ${TELEMETRY_RING_MAX_CAPACITY}.`,
      );
    }
    this.capacity = capacity;
    this.#slots = Array.from({ length: capacity }, () => null);
  }

  get size(): number {
    return this.#size;
  }

  /**
   * Stores a validated copy in O(1), overwriting the oldest sample once full. A malformed
   * reading, or one not newer than the newest retained sample, changes nothing: the last
   * good sample then ages out through the staleness cutoff.
   */
  push(reading: unknown): TelemetryPushResult {
    const sample = parseTelemetrySample(reading);
    if (sample === null) return { accepted: false, rejection: "malformed" };
    const newest = this.latest();
    if (newest !== null && sample.sampledAtMs <= newest.sampledAtMs) {
      return { accepted: false, rejection: "not_newer" };
    }
    this.#slots[this.#writeIndex] = sample;
    this.#writeIndex = (this.#writeIndex + 1) % this.capacity;
    this.#size = Math.min(this.#size + 1, this.capacity);
    return { accepted: true, sample };
  }

  latest(): TelemetrySample | null {
    if (this.#size === 0) return null;
    return this.#slots[(this.#writeIndex - 1 + this.capacity) % this.capacity] ?? null;
  }

  /** Freshness of the newest retained sample; an empty ring is "missing". */
  observe(nowMs: number, staleAfterMs: number): TelemetryObservation {
    return judgeFreshness(this.latest(), nowMs, staleAfterMs);
  }

  /** Retained samples, oldest first. */
  snapshot(): ReadonlyArray<TelemetrySample> {
    const oldest = (this.#writeIndex - this.#size + this.capacity) % this.capacity;
    const samples: Array<TelemetrySample> = [];
    for (let offset = 0; offset < this.#size; offset++) {
      const sample = this.#slots[(oldest + offset) % this.capacity];
      if (sample !== null && sample !== undefined) samples.push(sample);
    }
    return samples;
  }

  /** Drops every sample, for a caller that detected a clock step or a collector restart. */
  clear(): void {
    this.#slots.fill(null);
    this.#writeIndex = 0;
    this.#size = 0;
  }
}
