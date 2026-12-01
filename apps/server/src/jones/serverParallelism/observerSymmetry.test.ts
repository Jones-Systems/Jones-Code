import { assert, it } from "@effect/vitest";
import { observerDuty, startPeriodicObserver } from "./observerSymmetry.ts";
import { processResourceSample } from "./resourceSamples.ts";

it("summarizes sampler duty per steady phase only", () => {
  assert.deepEqual(
    observerDuty([
      { at: 0, finishedAt: 5, phase: "fixture" },
      { at: 10, finishedAt: 14, phase: "steady-0" },
      { at: 20, finishedAt: 26, phase: "steady-0" },
      { at: 30, finishedAt: 30, phase: "steady-1" },
    ]),
    [
      { phase: "steady-0", samples: 2, busyMs: 10, spanMs: 16, duty: 10 / 16 },
      { phase: "steady-1", samples: 1, busyMs: 0, spanMs: 0, duty: null },
    ],
  );
});

it("records each sample with its phase and stops without waiting out the gap", async () => {
  let clock = 0;
  let stop: (() => Promise<unknown>) | undefined;
  const stopped = Promise.withResolvers<unknown>();
  const observer = startPeriodicObserver({
    gapMs: 60_000,
    pids: [process.pid],
    phase: () => "steady-0",
    now: () => (clock += 2),
    sample: async (pids) => {
      // Stop from inside the first sample: the pending gap must not hold the loop open.
      queueMicrotask(() => void stop!().then(stopped.resolve));
      return processResourceSample(pids, [], ["synthetic"]);
    },
  });
  stop = observer.stop;
  const summary = await stopped.promise;
  assert.deepEqual(summary, {
    gapMs: 60_000,
    samples: 1,
    incomplete: 1,
    duty: [{ phase: "steady-0", samples: 1, busyMs: 2, spanMs: 2, duty: 1 }],
  });
});
