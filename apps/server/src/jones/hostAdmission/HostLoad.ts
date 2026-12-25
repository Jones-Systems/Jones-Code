// oxlint-disable-next-line effecttsgo/node-builtin-import -- one small procfs read, as in HostResources
import * as NodeFSP from "node:fs/promises";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import * as HostResources from "../../resourceTelemetry/HostResources.ts";

/** The 1-minute load average trails real demand by about this long. */
export const LOAD_LAG_MS = 60_000;
/** While the host is busy but not overloaded, new agents start at most this often. */
export const SLOW_START_INTERVAL_MS = 10_000;
/** From here load alone holds new agents, whatever the congestion evidence says. */
const LOAD_CEILING_PERCENT = 250;
/**
 * Load also counts work that is not competing for anything, so a hold needs evidence of congestion:
 * a Linux pressure average (PSI `some avg60`) for CPU or disk, or busy CPUs on a Mac, which has no
 * PSI. A Mac that swaps can show high load while its CPUs idle. Each pair starts a hold and keeps it.
 */
const PRESSURE_PERCENT = { start: 20, keep: 10 };
const CPU_BUSY_PERCENT = { start: 70, keep: 50 };

/** A null reading is missing evidence. It never counts as calm. */
export type CongestionEvidence =
  | {
      readonly kind: "pressure";
      readonly cpuPercent: number | null;
      readonly ioPercent: number | null;
    }
  | { readonly kind: "cpu_busy"; readonly cpuPercent: number | null };

export interface HostLoadSample {
  /** All of the host's CPUs, as in the app's load badge, not only those the server may use. */
  readonly logicalCpus: number;
  readonly load1: number;
  readonly congestion: CongestionEvidence;
}

export interface HostLoadLimits {
  /** New agents slow down from here, and a hold ends here. */
  readonly loadSlowPercent: number;
  readonly loadHoldPercent: number;
}

/** `slow` spaces new agents out; `held` starts none. */
export type LoadBand = "open" | "slow" | "held";

export const loadPercent = (sample: HostLoadSample) => (sample.load1 / sample.logicalCpus) * 100;

function isCongested(evidence: CongestionEvidence, wasHeld: boolean): boolean {
  const limits = evidence.kind === "pressure" ? PRESSURE_PERCENT : CPU_BUSY_PERCENT;
  const calm = (percent: number | null) =>
    percent !== null && percent <= (wasHeld ? limits.keep : limits.start);
  return !(calm(evidence.cpuPercent) && (evidence.kind !== "pressure" || calm(evidence.ioPercent)));
}

const ceilingPercent = (limits: HostLoadLimits) =>
  Math.max(LOAD_CEILING_PERCENT, limits.loadHoldPercent);

export function loadBand(
  sample: HostLoadSample,
  previous: LoadBand,
  limits: HostLoadLimits,
): LoadBand {
  const percent = loadPercent(sample);
  if (percent >= ceilingPercent(limits)) return "held";
  const wasHeld = previous === "held";
  if (!isCongested(sample.congestion, wasHeld)) return "open";
  if (percent >= limits.loadHoldPercent || (wasHeld && percent > limits.loadSlowPercent)) {
    return "held";
  }
  return percent >= limits.loadSlowPercent ? "slow" : "open";
}

/**
 * Whether one more agent may start after the `ahead` agents that were held before it. Each recent
 * start counts as one busy CPU that fades out while the load average catches up with it, so a dip
 * releases a queue gradually. With nobody ahead and no recent start one always fits, so a small
 * host keeps making progress.
 */
export function hasRoomForStart(input: {
  readonly sample: HostLoadSample;
  readonly band: LoadBand;
  readonly limits: HostLoadLimits;
  readonly recentStartAgesMs: ReadonlyArray<number>;
  readonly ahead: number;
}): boolean {
  const { sample, band, limits, ahead } = input;
  if (band === "held") return false;
  // A clock that stepped back makes an age negative. That start is no evidence of anything.
  const ages = input.recentStartAgesMs.filter((ageMs) => ageMs >= 0 && ageMs < LOAD_LAG_MS);
  if (band === "slow" && (ahead > 0 || ages.some((ageMs) => ageMs < SLOW_START_INTERVAL_MS))) {
    return false;
  }
  if (ages.length === 0 && ahead === 0) return true;
  const unseen = ages.reduce((sum, ageMs) => sum + 1 - ageMs / LOAD_LAG_MS, 0);
  const limit = isCongested(sample.congestion, false)
    ? limits.loadHoldPercent
    : ceilingPercent(limits);
  return ((sample.load1 + unseen + ahead + 1) / sample.logicalCpus) * 100 <= limit;
}

const readPressure = (kind: "cpu" | "io") =>
  Effect.promise(() =>
    NodeFSP.readFile(`/proc/pressure/${kind}`, "utf8").then(
      (text) => HostResources.psiAverage(text, "some", "avg60"),
      () => null,
    ),
  );

/**
 * Reads only when the broker asks, which is at most once every few seconds and only while someone
 * wants to start an agent or look at the hold. Undefined where the OS has no load average.
 */
export const makeSampler = Effect.fnUntraced(function* (platform: NodeJS.Platform) {
  if (platform !== "linux" && platform !== "darwin") return undefined;
  const probes = yield* HostResources.HostSystemProbes;
  const logicalCpus = probes.cpus().length;
  if (logicalCpus < 1) return undefined;

  const readCpu = Effect.map(Clock.currentTimeMillis, (at) => ({
    ...HostResources.readCpu(probes.cpus),
    quota: null,
    usage: null,
    ancestors: new Map<string, never>(),
    at,
  }));
  let lastCpu: Effect.Success<typeof readCpu> | null = null;
  const readCongestion: Effect.Effect<CongestionEvidence> =
    platform === "linux"
      ? Effect.all([readPressure("cpu"), readPressure("io")]).pipe(
          Effect.map(([cpuPercent, ioPercent]) => ({ kind: "pressure", cpuPercent, ioPercent })),
        )
      : Effect.gen(function* () {
          let cpu = yield* readCpu;
          let idle = HostResources.cpuIdleBetween(lastCpu, cpu);
          if (idle === null) {
            // No recent reading to compare with: take a second one now, as HostResources does.
            const earlier = cpu;
            yield* Effect.sleep("200 millis");
            cpu = yield* readCpu;
            idle = HostResources.cpuIdleBetween(earlier, cpu);
          }
          lastCpu = cpu;
          return { kind: "cpu_busy", cpuPercent: idle === null ? null : (1 - idle) * 100 };
        });

  return Effect.gen(function* () {
    const load1 = probes.loadavg()[0];
    if (load1 === undefined || !Number.isFinite(load1)) return null;
    return { logicalCpus, load1, congestion: yield* readCongestion } satisfies HostLoadSample;
  });
});
