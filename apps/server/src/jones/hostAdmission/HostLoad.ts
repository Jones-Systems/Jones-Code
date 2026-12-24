// oxlint-disable-next-line effecttsgo/node-builtin-import -- one small procfs read, as in HostResources
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";

/** The 1-minute load average trails real demand by about this long. */
export const LOAD_LAG_MS = 60_000;
/**
 * Load counts tasks waiting on disk as well as on a CPU, so a hold also needs CPU pressure (PSI
 * `some avg60`, percent). At 150% load both 16-CPU hosts read 24-35 while CPU-bound.
 */
export const CPU_PRESSURE_HOLD_PERCENT = 20;
export const CPU_PRESSURE_RESUME_PERCENT = 10;
/** 150% holds and 120% resumes. One setting moves both. */
const RESUME_SHARE_OF_THRESHOLD = 0.8;

export interface HostLoadSample {
  /** CPUs this process may run on, not the host's total. */
  readonly usableCpus: number;
  readonly load1: number;
  /** Null when the kernel has no PSI. Load then decides alone. */
  readonly cpuPressurePercent: number | null;
}

export const resumePercent = (thresholdPercent: number) =>
  Math.round(thresholdPercent * RESUME_SHARE_OF_THRESHOLD);

export const loadPercent = (sample: HostLoadSample) => (sample.load1 / sample.usableCpus) * 100;

export function parseCpuPressure(text: string): number | null {
  const value = Number(/^some .*\bavg60=(\d+(?:\.\d+)?)/m.exec(text)?.[1] ?? Number.NaN);
  return Number.isFinite(value) ? value : null;
}

/** Holds above the threshold with CPU pressure, then until either one is clearly back down. */
export function isOverloaded(
  sample: HostLoadSample,
  wasOverloaded: boolean,
  thresholdPercent: number,
): boolean {
  const loadLimit = wasOverloaded ? resumePercent(thresholdPercent) : thresholdPercent;
  const pressureLimit = wasOverloaded ? CPU_PRESSURE_RESUME_PERCENT : CPU_PRESSURE_HOLD_PERCENT;
  return (
    loadPercent(sample) > loadLimit &&
    (sample.cpuPressurePercent === null || sample.cpuPressurePercent > pressureLimit)
  );
}

/**
 * Whether one more worker still fits under the threshold, counting each recent start as one busy
 * CPU that fades out while the load average catches up with it. The first start always fits, so a
 * small host keeps making progress.
 */
export function hasRoomForStart(
  sample: HostLoadSample,
  recentStartAgesMs: ReadonlyArray<number>,
  thresholdPercent: number,
): boolean {
  let unseen = 0;
  for (const ageMs of recentStartAgesMs) {
    if (ageMs >= 0 && ageMs < LOAD_LAG_MS) unseen += 1 - ageMs / LOAD_LAG_MS;
  }
  if (unseen === 0) return true;
  // Without CPU pressure the CPUs are at most fully used, however many tasks wait on disk.
  const demand =
    sample.cpuPressurePercent !== null && sample.cpuPressurePercent <= CPU_PRESSURE_HOLD_PERCENT
      ? Math.min(sample.load1, sample.usableCpus)
      : sample.load1;
  return ((demand + unseen + 1) / sample.usableCpus) * 100 <= thresholdPercent;
}

/** `availableParallelism` follows the process's CPU affinity, which cpusets and CPUAffinity set. */
export const sampleLinuxHostLoad: Effect.Effect<HostLoadSample | null> = Effect.gen(function* () {
  const load1 = NodeOS.loadavg()[0];
  const usableCpus = NodeOS.availableParallelism();
  if (load1 === undefined || !Number.isFinite(load1) || usableCpus < 1) return null;
  const pressure = yield* Effect.tryPromise(() =>
    NodeFSP.readFile("/proc/pressure/cpu", "utf8"),
  ).pipe(Effect.orElseSucceed(() => ""));
  return { usableCpus, load1, cpuPressurePercent: parseCpuPressure(pressure) };
});
