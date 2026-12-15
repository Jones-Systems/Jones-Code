import { ObligationKind } from "@t3tools/contracts/jones/threadWait";

import type { ProjectThreadWaitInput } from "../threadWait/projectThreadWait.ts";
import {
  sortKinds,
  type LivenessFinding,
  type LivenessSweep,
  type ReactorHealth,
} from "./ReactorRegistry.ts";

export const LIVENESS_HEALTH_SCHEMA = "jones.liveness-health/v1";
/** A sweep older than this says nothing current about the reactors. */
export const LIVENESS_SWEEP_STALE_AFTER_MS = 30_000;

/**
 * `healthy` needs a fresh sweep after boot was asserted, every reactor running and no finding.
 * A missing, old or untrustworthy sweep is `health check stale`, never healthy.
 */
export type LivenessStatus = "healthy" | "degraded" | "health check stale";

export interface LivenessHealthSnapshot {
  readonly schema: typeof LIVENESS_HEALTH_SCHEMA;
  readonly status: LivenessStatus;
  /** The time the snapshot was read, epoch milliseconds. */
  readonly observedAt: number;
  /** The time the reactors were last evaluated. Null when no sweep was taken. */
  readonly sweptAt: number | null;
  readonly sweepStale: boolean;
  readonly bootAsserted: boolean;
  /** As of `sweptAt`, sorted by id. */
  readonly reactors: ReadonlyArray<ReactorHealth>;
  /** RC-16 findings as of `sweptAt`, sorted by reactor id, then reason. */
  readonly findings: ReadonlyArray<LivenessFinding>;
  /**
   * Kinds no running reactor vouches for, in `ObligationKind` order. Every kind when the sweep is
   * stale, because nothing current says which reactors run.
   */
  readonly unknownKinds: ReadonlyArray<ObligationKind>;
}

export interface LivenessHealthSnapshotInput {
  readonly now: number;
  readonly sweep: LivenessSweep | null | undefined;
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** True when the sweep cannot describe `now`: missing, older than 30 s, or timed after `now`. */
const isSweepStale = (now: number, sweptAt: number | null | undefined): boolean =>
  sweptAt === null ||
  sweptAt === undefined ||
  !Number.isFinite(now) ||
  !Number.isFinite(sweptAt) ||
  sweptAt > now ||
  now - sweptAt > LIVENESS_SWEEP_STALE_AFTER_MS;

/** A pure, deterministic view of server liveness at `now`. */
export const buildLivenessHealthSnapshot = ({
  now,
  sweep,
}: LivenessHealthSnapshotInput): LivenessHealthSnapshot => {
  const sweptAt = sweep === null || sweep === undefined ? null : sweep.sweptAt;
  const sweepStale = isSweepStale(now, sweptAt);
  const reactors = (sweep?.reactors ?? []).toSorted((a, b) => compareText(a.id, b.id));
  const findings = (sweep?.findings ?? []).toSorted(
    (a, b) => compareText(a.reactorId, b.reactorId) || compareText(a.reason, b.reason),
  );
  const bootAsserted = sweep?.bootAsserted === true;
  // Read the reactors as well as the findings, so a sweep that omits a finding still degrades.
  const notRunning = reactors.filter(
    (reactor) => reactor.state !== "running" || reactor.recoveryCode !== null,
  );
  const unknownKinds = sweepStale
    ? ObligationKind.literals
    : sortKinds([
        ...notRunning.flatMap((reactor) => reactor.serves),
        ...findings.flatMap((entry) => entry.kinds),
      ]);
  const status: LivenessStatus = sweepStale
    ? "health check stale"
    : !bootAsserted || notRunning.length > 0 || findings.length > 0
      ? "degraded"
      : "healthy";
  return {
    schema: LIVENESS_HEALTH_SCHEMA,
    status,
    observedAt: now,
    sweptAt,
    sweepStale,
    bootAsserted,
    reactors,
    findings,
    unknownKinds,
  };
};

/**
 * Adds the kinds liveness cannot vouch for to a thread-wait projection input, so the projection
 * reports incomplete coverage instead of idle for them.
 */
export const withLivenessCoverage = (
  input: ProjectThreadWaitInput,
  snapshot: Pick<LivenessHealthSnapshot, "unknownKinds">,
): ProjectThreadWaitInput => ({
  ...input,
  unobservedKinds: sortKinds([...(input.unobservedKinds ?? []), ...snapshot.unknownKinds]),
});
