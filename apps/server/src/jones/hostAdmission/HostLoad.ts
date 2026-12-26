// oxlint-disable-next-line effecttsgo/node-builtin-import -- one small procfs read, as in HostResources
import * as NodeFSP from "node:fs/promises";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as HostResources from "../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../resourceTelemetry/NativeTelemetryClient.ts";

/** The 1-minute load average trails real demand by about this long. */
export const LOAD_LAG_MS = 60_000;
/** How often one new agent starts while the host is busy, or while others wait for a hold to clear. */
export const SLOW_START_INTERVAL_MS = 15_000;
/** macOS memory pressure has to stay normal this long before new agents start again. */
export const MEMORY_RECOVERY_MS = 60_000;
/** `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical. */
const MEMORY_WARNING_LEVEL = 2;
/** The agents' own cgroup on a machine shared with CI. Absent on other machines. */
const AGENTS_SLICE_CPU_PRESSURE = "/sys/fs/cgroup/hostdev.slice/cpu.pressure";
/** From here load alone holds new agents, whatever the congestion evidence says. */
const LOAD_CEILING_PERCENT = 250;
/**
 * Load also counts work that competes for nothing, so a hold needs congestion too: Linux PSI
 * `some avg60` for CPU or disk, or busy CPUs on a Mac, which has no PSI. Beside CI only the agents'
 * own CPU pressure counts, so a CI burst alone does not hold them. Each pair starts and keeps a hold.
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
  | { readonly kind: "agents_pressure"; readonly cpuPercent: number }
  | { readonly kind: "cpu_busy"; readonly cpuPercent: number | null };

export interface HostLoadSample {
  /** All of the host's CPUs, as in the app's load badge, not only those the server may use. */
  readonly logicalCpus: number;
  readonly load1: number;
  readonly congestion: CongestionEvidence;
  /** macOS memory pressure level, null when it could not be read. */
  readonly memoryLevel?: number | null;
}

export interface HostLoadLimits {
  /** New agents slow down from here, and a hold ends here. */
  readonly loadSlowPercent: number;
  readonly loadHoldPercent: number;
}

/** `slow` spaces new agents out; `held` starts none. */
export type LoadBand = "open" | "slow" | "held";

export const loadPercent = (sample: HostLoadSample) => (sample.load1 / sample.logicalCpus) * 100;

export const hasMemoryPressure = (sample: HostLoadSample | null) =>
  (sample?.memoryLevel ?? 0) >= MEMORY_WARNING_LEVEL;

function isCongested(evidence: CongestionEvidence, wasHeld: boolean): boolean {
  const limits = evidence.kind === "cpu_busy" ? CPU_BUSY_PERCENT : PRESSURE_PERCENT;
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
 * Whether one more agent may start. Each recent start counts as one busy CPU that fades out while
 * the load average catches up. On a busy host, and for agents a hold left `waiting`, starts are also
 * spaced out. With nobody ahead and no recent start one always fits, so a small host makes progress.
 */
export function hasRoomForStart(input: {
  readonly sample: HostLoadSample;
  readonly band: LoadBand;
  readonly limits: HostLoadLimits;
  readonly recentStartAgesMs: ReadonlyArray<number>;
  readonly ahead: number;
  readonly waiting: boolean;
}): boolean {
  const { sample, band, limits, ahead } = input;
  if (band === "held") return false;
  // A clock that stepped back makes an age negative. That start is no evidence of anything.
  const ages = input.recentStartAgesMs.filter((ageMs) => ageMs >= 0 && ageMs < LOAD_LAG_MS);
  if (ahead > 0) return false;
  if ((band === "slow" || input.waiting) && ages.some((ageMs) => ageMs < SLOW_START_INTERVAL_MS)) {
    return false;
  }
  if (ages.length === 0) return true;
  const unseen = ages.reduce((sum, ageMs) => sum + 1 - ageMs / LOAD_LAG_MS, 0);
  const limit = isCongested(sample.congestion, false)
    ? limits.loadHoldPercent
    : ceilingPercent(limits);
  return ((sample.load1 + unseen + 1) / sample.logicalCpus) * 100 <= limit;
}

const readPressure = (path: string) =>
  Effect.promise(() =>
    NodeFSP.readFile(path, "utf8").then(
      (text) => HostResources.psiAverage(text, "some", "avg60"),
      () => null,
    ),
  );

/**
 * Reads only when the broker asks, which is at most once every few seconds and only while someone
 * wants to start an agent or look at the hold. Undefined where the OS has no load average.
 */
export const makeSampler = Effect.fnUntraced(function* (
  platform: NodeJS.Platform,
  agentsPressurePath = AGENTS_SLICE_CPU_PRESSURE,
) {
  if (platform !== "linux" && platform !== "darwin") return undefined;
  const probes = yield* HostResources.HostSystemProbes;
  const logicalCpus = probes.cpus().length;
  if (logicalCpus < 1) return undefined;

  const telemetry = yield* Effect.serviceOption(NativeTelemetryClient.NativeTelemetryClient);
  const readMemoryLevel =
    platform === "darwin" && Option.isSome(telemetry)
      ? telemetry.value.memoryPressureLevel.pipe(Effect.orElseSucceed(() => null))
      : Effect.succeed(null);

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
      ? Effect.gen(function* () {
          const agents = yield* readPressure(agentsPressurePath);
          if (agents !== null) return { kind: "agents_pressure", cpuPercent: agents };
          const cpuPercent = yield* readPressure("/proc/pressure/cpu");
          return {
            kind: "pressure",
            cpuPercent,
            ioPercent: yield* readPressure("/proc/pressure/io"),
          };
        })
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
    return {
      logicalCpus,
      load1,
      congestion: yield* readCongestion,
      ...(platform === "darwin" ? { memoryLevel: yield* readMemoryLevel } : {}),
    } satisfies HostLoadSample;
  });
});
