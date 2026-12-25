import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { HostSystemProbes } from "../../resourceTelemetry/HostResources.ts";
import {
  type CongestionEvidence,
  hasRoomForStart,
  type LoadBand,
  loadBand,
  makeSampler,
} from "./HostLoad.ts";

const shared = { loadSlowPercent: 150, loadHoldPercent: 200 };

const sample = (percent: number, congestion: CongestionEvidence) => ({
  logicalCpus: 16,
  load1: (percent * 16) / 100,
  congestion,
});
const pressure = (cpuPercent: number | null, ioPercent: number | null): CongestionEvidence => ({
  kind: "pressure",
  cpuPercent,
  ioPercent,
});

describe("loadBand", () => {
  const band = (percent: number, evidence: CongestionEvidence, previous: LoadBand = "open") =>
    loadBand(sample(percent, evidence), previous, shared);

  it("slows from the slow line, holds at the hold line, and resumes at the slow line", () => {
    const busy = pressure(40, 0);
    assert.equal(band(149, busy), "open");
    assert.equal(band(150, busy), "slow");
    assert.equal(band(199, busy), "slow");
    assert.equal(band(200, busy), "held");
    assert.equal(band(151, busy, "held"), "held");
    assert.equal(band(150, busy, "held"), "slow");
  });

  it("accepts either CPU or disk pressure as congestion", () => {
    assert.equal(band(220, pressure(5, 60)), "held");
    assert.equal(band(220, pressure(60, 5)), "held");
    assert.equal(band(220, pressure(5, 5)), "open");
    // A hold ends only once both are clearly back down.
    assert.equal(band(220, pressure(5, 15), "held"), "held");
    assert.equal(band(220, pressure(5, 5), "held"), "open");
  });

  it("holds from 250% whatever the evidence says", () => {
    assert.equal(band(249, pressure(0, 0)), "open");
    assert.equal(band(250, pressure(0, 0)), "held");
    assert.equal(band(250, { kind: "cpu_busy", cpuPercent: 0 }), "held");
  });

  it("does not read missing evidence as calm", () => {
    assert.equal(band(200, pressure(null, null)), "held");
    assert.equal(band(200, pressure(5, null)), "held");
    assert.equal(band(200, pressure(null, 5)), "held");
    assert.equal(band(200, { kind: "cpu_busy", cpuPercent: null }), "held");
    assert.equal(band(149, pressure(null, null)), "open");
  });
});

describe("hasRoomForStart", () => {
  it("lets one start through on a tiny host, then waits for its load to show", () => {
    const room = (recentStartAgesMs: ReadonlyArray<number>) =>
      hasRoomForStart({
        sample: { logicalCpus: 1, load1: 0.5, congestion: pressure(40, 0) },
        band: "open",
        limits: { loadSlowPercent: 80, loadHoldPercent: 100 },
        recentStartAgesMs,
        ahead: 0,
      });
    assert.isTrue(room([]));
    assert.isFalse(room([0]));
    assert.isTrue(room([60_000]));
  });

  it("keeps starts below the 250% ceiling when nothing is congested", () => {
    const room = (percent: number) =>
      hasRoomForStart({
        sample: sample(percent, pressure(0, 0)),
        band: "open",
        limits: shared,
        recentStartAgesMs: [0],
        ahead: 0,
      });
    assert.isTrue(room(230));
    assert.isFalse(room(245));
  });
});

describe("makeSampler", () => {
  const cpu = (idle: number, user: number) => ({ times: { user, nice: 0, sys: 0, idle, irq: 0 } });

  it.effect("pairs Mac load with how busy the CPUs were since the last reading", () => {
    let ticks = { idle: 0, user: 0 };
    let cpuReads = 0;
    return Effect.gen(function* () {
      const read = yield* makeSampler("darwin");
      assert.isDefined(read);
      cpuReads = 0;

      // The first reading has nothing to compare with, so it takes a second look.
      const first = yield* read!.pipe(Effect.forkChild({ startImmediately: true }));
      ticks = { idle: 75, user: 25 };
      yield* TestClock.adjust("200 millis");
      assert.deepEqual(yield* Fiber.join(first), {
        logicalCpus: 2,
        load1: 9.6,
        congestion: { kind: "cpu_busy", cpuPercent: 25 },
      });
      assert.equal(cpuReads, 2);

      ticks = { idle: 85, user: 115 };
      yield* TestClock.adjust("10 seconds");
      const second = yield* read!;
      assert.deepEqual(second?.congestion, { kind: "cpu_busy", cpuPercent: 90 });
      assert.equal(cpuReads, 3);
    }).pipe(
      Effect.provideService(HostSystemProbes, {
        ...HostSystemProbes.defaultValue(),
        loadavg: () => [9.6, 0, 0],
        cpus: () => {
          cpuReads += 1;
          return [cpu(ticks.idle, ticks.user), cpu(ticks.idle, ticks.user)];
        },
      }),
    );
  });

  it.effect("has no reading on Windows, which reports a zero load average", () =>
    Effect.gen(function* () {
      assert.isUndefined(yield* makeSampler("win32"));
    }),
  );
});
