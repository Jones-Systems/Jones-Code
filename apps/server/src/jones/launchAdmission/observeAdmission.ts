import type { HostStartAdmissionSnapshot } from "@t3tools/contracts/jones/hostStartAdmission";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as Broker from "../hostAdmission/HostStartAdmissionBroker.ts";
import { compareShadowVerdict, evaluateLaunchAdmission } from "./launchAdmission.ts";
import { DEFAULT_LAUNCH_ADMISSION_POLICY } from "./policy.ts";
import * as PressureReading from "./PressureReading.ts";

// No faster than the existing pressure stream, even with many readers.
const MIN_OBSERVATION_INTERVAL_MS = 5_000;

function measure(
  snapshot: HostStartAdmissionSnapshot,
  reading: PressureReading.Reading | null,
  nowMs: number,
) {
  const level = reading?.darwinMemoryLevel;
  const memoryPressure =
    level === 1 ? "normal" : level === 2 ? "warning" : level === 4 ? "critical" : null;
  const swapAverage = snapshot.swapHoldEnabled ? (snapshot.swapAverageMiBPerSec ?? null) : null;
  // The live snapshot rounds its trailing average to tenths. At the exact threshold
  // either side is possible, so that reading cannot support a comparison.
  const ambiguousSwap = swapAverage === DEFAULT_LAUNCH_ADMISSION_POLICY.swapHoldAboveMiBPerSec;
  const verdict = evaluateLaunchAdmission({
    hostRole: "laptop",
    workload: "agent_batch",
    nowMs,
    sample:
      reading === null || reading.cpuIdle === null || reading.coreCount === null
        ? null
        : {
            sampledAtMs: reading.sampledAtMs,
            cpuUsedPct: (1 - reading.cpuIdle) * 100,
            coreCount: reading.coreCount,
            availableRamGiB: null,
            memoryPressure,
            swapRateMiBPerSec: ambiguousSwap ? null : swapAverage,
          },
  });

  // Compare additional worker starts in the same partially used batch. A live
  // hold still applies. Neither side estimates provider concurrency or sessions.
  const remaining = (cap: number) =>
    snapshot.state === "held" ? 0 : Math.max(0, cap - snapshot.batchUsed);
  const liveRemaining = remaining(snapshot.batchCap);
  const comparison = verdict.reasonCode.startsWith("fail_closed_")
    ? null
    : compareShadowVerdict({
        verdict: { ...verdict, allowedStarts: remaining(verdict.allowedStarts) },
        baseline: {
          hostRole: "laptop",
          workload: "agent_batch",
          observedAtMs: nowMs,
          allowedStarts: liveRemaining,
          cpuUsedPct: null,
        },
      });
  const paired = comparison?.outcome === "unpaired" ? null : comparison;
  return {
    observedAtMs: nowMs,
    pressureSampledAtMs: reading?.sampledAtMs ?? null,
    cpuUsedPct: verdict.sampledCpuPct,
    oneCoreSharePct: verdict.oneCoreSharePct,
    memoryPressure,
    swapAverageMiBPerSec: swapAverage,
    swapWindowMs: snapshot.swapWindowMs ?? null,
    ambiguousSwap,
    batchCap: snapshot.batchCap,
    batchUsed: snapshot.batchUsed,
    activeStarts: snapshot.activeStarts ?? null,
    queueDepth: snapshot.queueDepth,
    holdReason: snapshot.holdReason,
    liveRemaining,
    shadowBatchCap: paired === null ? null : verdict.allowedStarts,
    shadowRemaining: paired?.shadowAllowedStarts ?? null,
    outcome: paired?.outcome ?? "unknown",
    wouldHold: paired === null ? null : liveRemaining > 0 && paired.shadowAllowedStarts === 0,
    reason: verdict.reasonCode,
    stale: verdict.stale,
    policyDigest: verdict.policyDigest,
  };
}

// Tap only the descriptor the broker already requests at startup and snapshots
// already requested by Settings or MCP. Another snapshot can advance broker state.
// A profile alone is insufficient: it can be overridden or defaulted on unknown Macs.
export function withLaunchAdmissionObservation(brokerLayer: typeof Broker.layer) {
  return Layer.unwrap(
    Effect.gen(function* () {
      const pressure = yield* PressureReading.PressureReading;
      const environment = yield* ServerEnvironment.ServerEnvironment;
      let laptop = false;
      let lastObservedAt: number | null = null;
      const observedEnvironment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
        ...environment,
        getDescriptor: environment.getDescriptor.pipe(
          Effect.tap(({ platform }) =>
            Effect.sync(() => {
              laptop = platform.os === "darwin" && platform.machine === "laptop";
            }),
          ),
        ),
      });
      // Untraced on the existing snapshot read. Observation failures cannot fail that read.
      const observe = Effect.fnUntraced(function* (
        snapshot: HostStartAdmissionSnapshot | undefined,
      ) {
        if (!laptop || snapshot?.profile !== "macos_laptop") return;
        const nowMs = yield* Clock.currentTimeMillis;
        if (lastObservedAt !== null && nowMs - lastObservedAt < MIN_OBSERVATION_INTERVAL_MS) return;
        lastObservedAt = nowMs;
        yield* Effect.logInfo(
          "launch-admission.laptop-shadow",
          measure(snapshot, pressure.latest(), nowMs),
        );
      }, Effect.ignoreCause());
      return Layer.effect(
        Broker.HostStartAdmissionBroker,
        Effect.gen(function* () {
          const broker = yield* Broker.HostStartAdmissionBroker;
          return { ...broker, snapshot: broker.snapshot.pipe(Effect.tap(observe)) };
        }),
      ).pipe(Layer.provide(brokerLayer.pipe(Layer.provide(observedEnvironment))));
    }),
  );
}
