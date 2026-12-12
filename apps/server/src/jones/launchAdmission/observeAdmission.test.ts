import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId, type ExecutionEnvironmentPlatform } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";

import * as Config from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as HostResources from "../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../resourceTelemetry/NativeTelemetryClient.ts";
import * as Broker from "../hostAdmission/HostStartAdmissionBroker.ts";
import * as PressureReading from "./PressureReading.ts";
import { withLaunchAdmissionObservation } from "./observeAdmission.ts";

const laptop = { os: "darwin", arch: "arm64", machine: "laptop" } as const;

function setup(platform: ExecutionEnvironmentPlatform = laptop) {
  const rows: unknown[] = [];
  const environmentId = EnvironmentId.make("private-environment");
  let descriptorReads = 0;
  const layer = withLaunchAdmissionObservation(Broker.layer).pipe(
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(environmentId),
        getDescriptor: Effect.sync(() => {
          descriptorReads++;
          return {
            environmentId,
            platform,
            serverVersion: "test",
            label: "private-label",
            capabilities: { repositoryIdentity: false },
          };
        }),
      }),
    ),
    Layer.provideMerge(PressureReading.layer),
    Layer.provideMerge(
      Logger.layer([
        Logger.make(({ message }) => {
          if (Array.isArray(message) && message[0] === "launch-admission.laptop-shadow") {
            rows.push(message[1]);
          }
        }),
      ]),
    ),
  );
  return { rows, layer, descriptorReads: () => descriptorReads };
}

const worker = (key: string) => ({
  key,
  threadId: ThreadId.make("private-thread"),
  lane: "worker_launch" as const,
  trackInFlight: true,
});

it.effect(
  "pairs the existing Darwin pressure stream with a real broker read without holding starts",
  () => {
    const { rows, layer, descriptorReads } = setup();
    let probes = 0;
    const resources = HostResources.layer.pipe(
      Layer.provide(PressureReading.layer),
      Layer.provide(
        NativeTelemetryClient.layerTest({
          memoryPressureLevel: Effect.sync(() => {
            probes++;
            return 4;
          }),
        }),
      ),
      Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
      Layer.provide(Config.layerTest(process.cwd(), { prefix: "shadow-pressure-" })),
      Layer.provide(NodeServices.layer),
    );
    return Effect.gen(function* () {
      const broker = yield* Broker.HostStartAdmissionBroker;
      const host = yield* HostResources.HostResources;
      const pressure = yield* PressureReading.PressureReading;
      yield* host.readPressure;
      const initial = pressure.latest();
      expect(initial).toMatchObject({ darwinMemoryLevel: 4, cpuIdle: null });
      yield* broker.recordSwapSample(1.5);
      yield* broker.snapshot;
      expect(rows[0]).toMatchObject({
        memoryPressure: "critical",
        cpuUsedPct: null,
        wouldHold: null,
      });
      // Supply a deterministic second CPU interval at the same telemetry seam.
      yield* TestClock.adjust("5 seconds");
      pressure.record({
        sampledAtMs: yield* Clock.currentTimeMillis,
        cpuIdle: 0.75,
        coreCount: 8,
        darwinMemoryLevel: initial?.darwinMemoryLevel ?? null,
      });
      const first = yield* broker.tryAdmit(worker("first"));
      expect(first.admitted).toBe(true);
      if (first.admitted) yield* first.release;
      expect(rows).toHaveLength(1);
      const snapshot = yield* broker.snapshot;
      expect(snapshot).toMatchObject({ batchCap: 4, batchUsed: 1, activeStarts: 0, state: "open" });
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({
        cpuUsedPct: 25,
        oneCoreSharePct: 12.5,
        memoryPressure: "critical",
        swapAverageMiBPerSec: 1.5,
        batchUsed: 1,
        activeStarts: 0,
        liveRemaining: 3,
        shadowRemaining: 0,
        outcome: "shadow_stricter",
        wouldHold: true,
        reason: "memory_pressure_critical",
      });
      expect((yield* broker.tryAdmit(worker("second"))).admitted).toBe(true);
      expect(yield* broker.snapshot).toMatchObject({ state: "open", batchUsed: 2 });
      expect(rows).toHaveLength(2);
      expect(JSON.stringify(rows)).not.toContain("private-");
      expect(descriptorReads()).toBe(1);
      expect(probes).toBe(1);
    }).pipe(Effect.provide(Layer.merge(layer, resources)));
  },
);

it.effect("keeps missing, stale, invalid and rounded threshold evidence out of hold counts", () => {
  const { rows, layer } = setup();
  return Effect.gen(function* () {
    const broker = yield* Broker.HostStartAdmissionBroker;
    const pressure = yield* PressureReading.PressureReading;
    yield* broker.snapshot;
    yield* TestClock.adjust("5 seconds");
    const reading = {
      sampledAtMs: yield* Clock.currentTimeMillis,
      cpuIdle: 0.02,
      coreCount: 8,
      darwinMemoryLevel: 1,
    };
    pressure.record(reading);
    yield* broker.snapshot;
    yield* broker.recordSwapSample(0);
    yield* TestClock.adjust("6 seconds");
    yield* broker.snapshot;
    yield* TestClock.adjust("5 seconds");
    pressure.record({
      ...reading,
      sampledAtMs: yield* Clock.currentTimeMillis,
      darwinMemoryLevel: 3,
    });
    yield* broker.snapshot;
    yield* TestClock.adjust("5 seconds");
    pressure.record({ ...reading, sampledAtMs: yield* Clock.currentTimeMillis });
    yield* broker.recordSwapSample(300);
    yield* broker.snapshot;
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row).toMatchObject({ outcome: "unknown", shadowRemaining: null, wouldHold: null });
    }
    expect(rows[1]).toMatchObject({ swapAverageMiBPerSec: null });
    expect(rows[2]).toMatchObject({ stale: true });
    expect(rows[3]).toMatchObject({ memoryPressure: null });
    expect(rows[4]).toMatchObject({ ambiguousSwap: true });
  }).pipe(Effect.provide(layer));
});

it.effect("compares both ceilings against batch usage and distinguishes an existing hold", () => {
  const { rows, layer } = setup();
  return Effect.gen(function* () {
    const broker = yield* Broker.HostStartAdmissionBroker;
    const pressure = yield* PressureReading.PressureReading;
    yield* broker.recordSwapSample(0);
    for (const key of ["one", "two"]) yield* broker.tryAdmit(worker(key));
    pressure.record({
      sampledAtMs: yield* Clock.currentTimeMillis,
      cpuIdle: 0.08,
      coreCount: 8,
      darwinMemoryLevel: 2,
    });
    yield* broker.snapshot;
    expect(rows[0]).toMatchObject({
      liveRemaining: 2,
      shadowRemaining: 0,
      wouldHold: true,
      reason: "admitted_cpu_ceiling",
    });
    for (const key of ["three", "four"]) yield* broker.tryAdmit(worker(key));
    yield* TestClock.adjust("5 seconds");
    yield* broker.snapshot;
    expect(rows[1]).toMatchObject({
      liveRemaining: 0,
      shadowRemaining: 0,
      wouldHold: false,
      holdReason: "batch_cooldown",
    });
    expect((yield* broker.tryAdmit({ ...worker("human"), lane: "owner_input" })).admitted).toBe(
      true,
    );
  }).pipe(Effect.provide(layer));
});

it.effect("measures a stricter swap hold against the actual custom cap without changing it", () => {
  const { rows, layer } = setup();
  return Effect.gen(function* () {
    const broker = yield* Broker.HostStartAdmissionBroker;
    const pressure = yield* PressureReading.PressureReading;
    yield* broker.setMode({ mode: "custom", custom: { batchCap: 6, swapThresholdMiBPerSec: 250 } });
    yield* broker.recordSwapSample(172);
    pressure.record({
      sampledAtMs: yield* Clock.currentTimeMillis,
      cpuIdle: 0.8,
      coreCount: 8,
      darwinMemoryLevel: 1,
    });
    expect(yield* broker.snapshot).toMatchObject({ batchCap: 6, state: "open" });
    expect(rows[0]).toMatchObject({
      liveRemaining: 6,
      shadowRemaining: 0,
      wouldHold: true,
      reason: "swap_rate_hold",
    });
    expect((yield* broker.tryAdmit(worker("launch"))).admitted).toBe(true);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "does not treat an unidentified Mac with the broker's laptop fallback as a MacBook",
  () => {
    const { rows, layer } = setup({ os: "darwin", arch: "arm64" });
    return Effect.gen(function* () {
      const broker = yield* Broker.HostStartAdmissionBroker;
      expect(yield* broker.snapshot).toMatchObject({ profile: "macos_laptop" });
      expect(rows).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  },
);
