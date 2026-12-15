import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export interface Reading {
  readonly sampledAtMs: number;
  readonly cpuIdle: number | null;
  readonly coreCount: number | null;
  readonly darwinMemoryLevel: number | null;
}

// Per server, including when several runtimes share a process. Replace even a good
// reading on a failed probe so it cannot hide a gap until the freshness cutoff.
export class PressureReading extends Context.Service<
  PressureReading,
  {
    readonly record: (reading: Reading) => void;
    readonly latest: () => Reading | null;
  }
>()("t3/jones/launchAdmission/PressureReading") {}

export const layer = Layer.sync(PressureReading, () => {
  let latest: Reading | null = null;
  return PressureReading.of({
    record: (reading) => {
      latest = reading;
    },
    latest: () => latest,
  });
});
