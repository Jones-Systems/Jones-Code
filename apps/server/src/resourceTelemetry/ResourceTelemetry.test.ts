import type {
  ResourceMonitorEvent,
  ResourceMonitorProcessSample,
  ResourceMonitorSnapshotEvent,
  DesktopHostTelemetrySnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessAttribution from "../jones/resourceTelemetry/ProcessAttribution.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopTelemetryReceiver from "./DesktopTelemetryReceiver.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";
import * as ResourceAttribution from "./ResourceAttribution.ts";
import * as ResourceMonitorBinary from "./ResourceMonitorBinary.ts";
import * as ResourceTelemetry from "./ResourceTelemetry.ts";

// ResourceTelemetry classifies process.pid as the server, so fixture PIDs are
// offsets from it. Fixed PIDs collide whenever the test worker is assigned one.
const SERVER_PID = process.pid;
const CODEX_PID = SERVER_PID + 1;
const SHORT_LIVED_CHILD_PID = SERVER_PID + 2;

const ELECTRON_PID = SERVER_PID + 3;
const MONITOR_PID = SERVER_PID + 4;

function processSample(
  input: Partial<ResourceMonitorProcessSample> &
    Pick<ResourceMonitorProcessSample, "pid" | "ppid" | "startTimeMs">,
): ResourceMonitorProcessSample {
  return {
    runTimeMs: 1_000,
    name: `process-${input.pid}`,
    command: `process-${input.pid}`,
    status: "Running",
    cpuPercent: 0,
    cpuTimeMs: 0,
    residentBytes: 1_024,
    virtualBytes: 2_048,
    ioReadBytes: 0,
    ioWriteBytes: 0,
    ioSemantics: "storage",
    ...input,
  };
}

function nativeSnapshot(input: {
  readonly sequence: number;
  readonly sampledAtUnixMs: number;
  readonly childCpuTimeMs: number;
  readonly childWriteBytes: number;
  readonly externalProcesses?: ResourceMonitorSnapshotEvent["externalProcesses"];
}): ResourceMonitorSnapshotEvent {
  const processes = [
    processSample({
      pid: SERVER_PID,
      ppid: 1,
      startTimeMs: 100,
      cpuTimeMs: input.sequence * 10,
    }),
    processSample({
      pid: CODEX_PID,
      ppid: SERVER_PID,
      startTimeMs: 200,
      name: "codex",
      command: "codex app-server",
      cpuTimeMs: input.childCpuTimeMs,
      ioWriteBytes: input.childWriteBytes,
    }),
    processSample({
      pid: ELECTRON_PID,
      ppid: 1,
      startTimeMs: 300,
      name: "electron",
      command: "electron",
      cpuTimeMs: input.sequence * 20,
    }),
    processSample({
      pid: MONITOR_PID,
      ppid: SERVER_PID,
      startTimeMs: 400,
      name: "t3-resource-monitor",
      command: "t3-resource-monitor",
      cpuTimeMs: input.sequence * 5,
    }),
  ];
  return {
    version: 3,
    type: "snapshot",
    sequence: input.sequence,
    sampledAtUnixMs: input.sampledAtUnixMs,
    collectionDurationMicros: 300,
    scannedProcessCount: 80,
    retainedProcessCount: processes.length,
    inaccessibleProcessCount: 1,
    ...(input.externalProcesses === undefined
      ? {}
      : { externalProcesses: input.externalProcesses }),
    processes,
  };
}

const TEST_HELLO_EVENT: ResourceMonitorEvent = {
  version: 3,
  type: "hello",
  sidecarVersion: "0.1.0",
  sidecarPid: MONITOR_PID,
  platform: "darwin",
  arch: "arm64",
  capabilities: {
    cumulativeCpuTime: true,
    currentCpuPercent: true,
    residentMemory: true,
    virtualMemory: true,
    ioBytes: true,
    processStartTime: true,
    processTree: true,
  },
};

function nativeGeneration(
  snapshot: ResourceMonitorSnapshotEvent,
  generation: number,
): NativeTelemetryClient.NativeTelemetrySnapshot {
  return { generation, snapshot };
}

function desktopSnapshot(sampledAtUnixMs: number): DesktopHostTelemetrySnapshot {
  const sampledAt = DateTime.makeUnsafe(sampledAtUnixMs);
  return {
    version: 1,
    type: "desktopTelemetry",
    sequence: 1,
    sampledAtUnixMs,
    electronPid: ELECTRON_PID,
    power: {
      source: "electron-main",
      idle: "false",
      idleSeconds: 2,
      locked: "false",
      suspended: false,
      onBattery: "true",
      lowPowerMode: "unknown",
      thermalState: "fair",
      stale: false,
      updatedAt: sampledAt,
    },
    speedLimitPercent: Option.some(90),
    electronProcesses: [
      {
        pid: ELECTRON_PID,
        creationTimeMs: 300,
        type: "Browser",
        name: "electron",
        cpuPercent: 2,
        cumulativeCpuSeconds: 0.02,
        idleWakeupsPerSecond: 3,
        workingSetBytes: 4_096,
        peakWorkingSetBytes: 8_192,
      },
    ],
  };
}

describe("ResourceTelemetry", () => {
  it.effect("replays churning history and retains baselines for returning processes", () =>
    Effect.gen(function* () {
      const readAtMs = DateTime.toEpochMillis(yield* DateTime.now);
      const sampleCount = 100;
      const samples = Array.from({ length: sampleCount }, (_, index) => {
        const sample = nativeSnapshot({
          sequence: index + 1,
          sampledAtUnixMs: readAtMs - (sampleCount - index) * 1_000,
          childCpuTimeMs: index * 10,
          childWriteBytes: index * 100,
        });
        const processes = sample.processes
          .filter((entry) => entry.pid === SERVER_PID || entry.pid === CODEX_PID)
          .map((entry) =>
            entry.pid === CODEX_PID
              ? { ...entry, startTimeMs: index }
              : { ...entry, ioWriteBytes: index * 100 },
          );
        if (index === 0 || index === 2) {
          processes.push(
            processSample({
              pid: SHORT_LIVED_CHILD_PID,
              ppid: SERVER_PID,
              startTimeMs: 500,
              cpuTimeMs: index === 0 ? 100 : 350,
              ioWriteBytes: index === 0 ? 1_000 : 5_000,
            }),
          );
        }
        return { ...sample, processes };
      });
      const layerTelemetry = ResourceTelemetry.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NativeTelemetryClient.layerTest({ readHistory: () => Effect.succeed(samples) }),
            DesktopTelemetryReceiver.layerTest(),
            ProcessAttribution.layer,
            ResourceAttribution.layer,
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const telemetry = yield* ResourceTelemetry.ResourceTelemetry;
        const history = yield* telemetry.readHistory({
          windowMs: sampleCount * 1_000,
          bucketMs: 10_000,
        });

        expect(history.topProcesses).toHaveLength(sampleCount + 2);
        expect(
          history.topProcesses.find((entry) => entry.identity.pid === SERVER_PID),
        ).toMatchObject({
          sampleCount,
          cpuTimeMs: (sampleCount - 1) * 10,
          ioWriteBytes: (sampleCount - 1) * 100,
        });
        const children = history.topProcesses.filter((entry) => entry.identity.pid === CODEX_PID);
        expect(children).toHaveLength(sampleCount);
        for (const child of children) {
          expect(child).toMatchObject({ sampleCount: 1, cpuTimeMs: 0, ioWriteBytes: 0 });
        }
        expect(
          history.topProcesses.find((entry) => entry.identity.pid === SHORT_LIVED_CHILD_PID),
        ).toMatchObject({
          sampleCount: 2,
          cpuTimeMs: 250,
          ioWriteBytes: 4_000,
        });
        expect(Math.max(...history.buckets.map((bucket) => bucket.maxProcessCount))).toBe(3);
        expect(history.buckets.reduce((total, bucket) => total + bucket.ioWriteBytes, 0)).toBe(
          (sampleCount - 1) * 100 + 4_000,
        );
      }).pipe(Effect.provide(layerTelemetry));
    }),
  );

  it.effect(
    "attributes an initial Electron root from the identity recorded by the native snapshot",
    () =>
      Effect.gen(function* () {
        const sampledAtUnixMs = DateTime.toEpochMillis(yield* DateTime.now);
        const sample = nativeSnapshot({
          sequence: 1,
          sampledAtUnixMs,
          childCpuTimeMs: 100,
          childWriteBytes: 1_000,
          externalProcesses: [{ pid: ELECTRON_PID, startTimeMs: 300 }],
        });
        const desktop = {
          ...desktopSnapshot(sampledAtUnixMs),
          electronProcesses: [],
        };
        const layerNative = NativeTelemetryClient.layerTest({
          sampleNow: Effect.succeed(nativeGeneration(sample, 0)),
          health: Effect.succeed({
            status: "healthy",
            hello: Option.none(),
            lastSampleAt: Option.none(),
            lastError: Option.none(),
            restartCount: 0,
            sampleIntervalMs: 1_000,
          }),
        });
        const layerDesktop = DesktopTelemetryReceiver.layerTest({
          latest: Effect.succeedSome(desktop),
        });
        const layerTelemetry = ResourceTelemetry.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerNative,
              layerDesktop,
              ProcessAttribution.layer,
              ResourceAttribution.layer,
            ),
          ),
        );

        const snapshot = yield* Effect.gen(function* () {
          const telemetry = yield* ResourceTelemetry.ResourceTelemetry;
          return yield* telemetry.refresh;
        }).pipe(Effect.provide(layerTelemetry));

        expect(
          snapshot.processes.find((entry) => entry.identity.pid === ELECTRON_PID)?.category,
        ).toBe("electron-main");
        expect(snapshot.groups.electron.processStarts).toBe(1);
        expect(snapshot.groups.backend.processStarts).toBe(3);
      }),
  );

  it.effect("rejects buffered snapshots from an earlier sidecar generation", () =>
    Effect.gen(function* () {
      const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
      const stale = nativeSnapshot({
        sequence: 100,
        sampledAtUnixMs: startedAt + 1_000,
        childCpuTimeMs: 100,
        childWriteBytes: 1_000,
      });
      const current = nativeSnapshot({
        sequence: 1,
        sampledAtUnixMs: startedAt + 2_000,
        childCpuTimeMs: 200,
        childWriteBytes: 2_000,
      });
      const nativeSnapshots =
        yield* PubSub.unbounded<NativeTelemetryClient.NativeTelemetrySnapshot>();
      const layerNative = NativeTelemetryClient.layerTest({
        snapshots: Stream.fromPubSub(nativeSnapshots),
        sampleNow: Effect.never,
        health: Effect.succeed({
          status: "healthy",
          hello: Option.none(),
          lastSampleAt: Option.none(),
          lastError: Option.none(),
          restartCount: 1,
          sampleIntervalMs: 1_000,
        }),
      });
      const layerTelemetry = ResourceTelemetry.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerNative,
            DesktopTelemetryReceiver.layerTest(),
            ProcessAttribution.layer,
            ResourceAttribution.layer,
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const telemetry = yield* ResourceTelemetry.ResourceTelemetry;
        const subscription = yield* telemetry.subscribe;
        const nextSnapshot = yield* Stream.runHead(subscription.changes).pipe(Effect.forkChild);

        yield* PubSub.publish(nativeSnapshots, nativeGeneration(stale, 0));
        yield* Effect.yieldNow;
        expect((yield* telemetry.latest).health.scannedProcessCount).toBe(0);

        yield* PubSub.publish(nativeSnapshots, nativeGeneration(current, 1));
        const received = yield* Fiber.join(nextSnapshot);

        expect(Option.isSome(received)).toBe(true);
        expect(DateTime.toEpochMillis(Option.getOrThrow(received).readAt)).toBe(
          current.sampledAtUnixMs,
        );
      }).pipe(Effect.provide(layerTelemetry));
    }),
  );

  it.effect("atomically subscribes while a desktop update is being rebuilt", () =>
    Effect.gen(function* () {
      const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
      const nextDesktopSnapshot = desktopSnapshot(startedAt + 1_000);
      const desktopChanges = yield* PubSub.unbounded<DesktopHostTelemetrySnapshot>();
      const rebuildStarted = yield* Deferred.make<void>();
      const finishRebuild = yield* Deferred.make<void>();
      const attributionReads = yield* Ref.make(0);
      const layerAttribution = Layer.succeed(
        ResourceAttribution.ResourceAttribution,
        ResourceAttribution.ResourceAttribution.of({
          record: () => Effect.void,
          snapshot: Ref.updateAndGet(attributionReads, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.void
                : Deferred.succeed(rebuildStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(finishRebuild)),
                  ),
            ),
            Effect.andThen(
              Effect.succeed({
                readAt: DateTime.makeUnsafe(startedAt),
                entries: [],
              }),
            ),
          ),
        }),
      );
      const layerNative = NativeTelemetryClient.layerTest({
        sampleNow: Effect.never,
        health: Effect.succeed({
          status: "healthy",
          hello: Option.none(),
          lastSampleAt: Option.none(),
          lastError: Option.none(),
          restartCount: 0,
          sampleIntervalMs: 1_000,
        }),
      });
      const layerDesktop = DesktopTelemetryReceiver.layerTest({
        changes: Stream.fromPubSub(desktopChanges),
      });
      const layerTelemetry = ResourceTelemetry.layer.pipe(
        Layer.provide(
          Layer.mergeAll(layerNative, layerDesktop, ProcessAttribution.layer, layerAttribution),
        ),
      );

      yield* Effect.gen(function* () {
        const telemetry = yield* ResourceTelemetry.ResourceTelemetry;
        yield* Effect.yieldNow;
        yield* PubSub.publish(desktopChanges, nextDesktopSnapshot);
        yield* Deferred.await(rebuildStarted);

        const subscriptionFiber = yield* telemetry.subscribe.pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(finishRebuild, undefined);
        const subscription = yield* Fiber.join(subscriptionFiber);

        expect(DateTime.toEpochMillis(subscription.latest.readAt)).toBe(
          nextDesktopSnapshot.sampledAtUnixMs,
        );
        expect(subscription.latest.power).toEqual(nextDesktopSnapshot.power);
      }).pipe(Effect.provide(layerTelemetry));
    }),
  );

  const makeMockNativeTelemetryLayer = (
    prefix: string,
    onCommand: (command: Record<string, unknown>) => Effect.Effect<void>,
    resolve: Effect.Effect<string> = Effect.succeed("/fake/t3-resource-monitor"),
  ) =>
    Effect.gen(function* () {
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const stdoutQueue = yield* Queue.unbounded<Uint8Array>();
      const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const emit = (event: ResourceMonitorEvent) =>
        Queue.offer(stdoutQueue, encoder.encode(`${JSON.stringify(event)}\n`));

      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(MONITOR_PID),
            exitCode: Deferred.await(exitDeferred),
            exitStatus: Deferred.await(exitDeferred).pipe(
              Effect.map((code) => ({ _tag: "Exited" as const, code })),
            ),
            isRunning: Effect.succeed(true),
            kill: () =>
              Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
            unref: Effect.succeed(Effect.void),
            stdin: Sink.forEach((chunk: Uint8Array) =>
              Effect.gen(function* () {
                for (const line of decoder.decode(chunk).split("\n")) {
                  if (line.trim().length === 0) continue;
                  const parsed = JSON.parse(line) as Record<string, unknown>;
                  yield* onCommand(parsed);
                }
              }),
            ),
            stdout: Stream.fromQueue(stdoutQueue),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );

      let draw = 0;
      const layerClient = NativeTelemetryClient.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ResourceMonitorBinary.ResourceMonitorBinary, {
              resolve,
            }),
            ServerConfig.layerTest(process.cwd(), { prefix }),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Layer.succeed(
              SecureRandom.SecureRandom,
              SecureRandom.make((size) => new Uint8Array(size).fill(++draw)),
            ),
          ),
        ),
        Layer.provide(NodeServices.layer),
      );

      return { layerClient, emit };
    });

  it.effect(
    "serves contiguous streamed snapshots from NativeTelemetryClient cache without sidecar replays",
    () =>
      Effect.gen(function* () {
        const streamingEnabled = yield* Deferred.make<void>();
        const commands: Array<Record<string, unknown>> = [];
        const { layerClient, emit } = yield* makeMockNativeTelemetryLayer(
          "t3code-native-ring-",
          (parsed) =>
            Effect.gen(function* () {
              commands.push(parsed);
              if (parsed.type === "setStreaming" && parsed.enabled === true) {
                yield* Deferred.succeed(streamingEnabled, undefined).pipe(Effect.ignore);
              }
            }),
        );

        yield* TestClock.adjust("1 hour");
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const snap1 = nativeSnapshot({
          sequence: 1,
          sampledAtUnixMs: now - 10_000,
          childCpuTimeMs: 10,
          childWriteBytes: 100,
        });
        const snap2: ResourceMonitorSnapshotEvent = {
          ...nativeSnapshot({
            sequence: 2,
            sampledAtUnixMs: now - 2_000,
            childCpuTimeMs: 20,
            childWriteBytes: 200,
          }),
          requestId: "sample-now-1",
        };

        yield* Effect.gen(function* () {
          const client = yield* NativeTelemetryClient.NativeTelemetryClient;
          const healthSub = yield* client.subscribeHealth;
          yield* emit(TEST_HELLO_EVENT);
          yield* healthSub.changes.pipe(
            Stream.filter((health) => health.status === "healthy"),
            Stream.runHead,
          );

          const liveSub = yield* client.snapshots.pipe(
            Stream.take(2),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Deferred.await(streamingEnabled);
          yield* emit(snap1);
          yield* emit(snap2);
          yield* Fiber.join(liveSub);

          const full = yield* client.readHistory(60_000);
          const narrow = yield* client.readHistory(5_000);

          expect(full.map((snapshot) => snapshot.sequence)).toEqual([1, 2]);
          expect(full[1]?.requestId).toBeUndefined();
          expect(narrow.map((snapshot) => snapshot.sequence)).toEqual([2]);
          expect(commands.filter((command) => command.type === "readHistory")).toHaveLength(0);
          const setStreamingIdx = commands.findIndex(
            (command) => command.type === "setStreaming" && command.enabled === true,
          );
          const setIntervalIdx = commands.findIndex(
            (command) => command.type === "setSampleInterval",
          );
          expect(setStreamingIdx).toBeGreaterThanOrEqual(0);
          expect(setStreamingIdx).toBeLessThan(setIntervalIdx);
        }).pipe(Effect.scoped, Effect.provide(layerClient));
      }),
  );

  it.effect("reseeds the history ring with one shared sidecar read after a sequence gap", () =>
    Effect.gen(function* () {
      const streamingEnabled = yield* Deferred.make<void>();
      const requestedWindows: Array<unknown> = [];
      const historyRequest = yield* Deferred.make<string>();
      yield* TestClock.adjust("1 hour");
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const [snap1, snap2, snap3, snap4] = [600_000, 4_000, 2_000, 1_000].map((age, index) =>
        nativeSnapshot({
          sequence: index + 1,
          sampledAtUnixMs: now - age,
          childCpuTimeMs: (index + 1) * 10,
          childWriteBytes: (index + 1) * 100,
        }),
      );
      const { layerClient, emit } = yield* makeMockNativeTelemetryLayer(
        "t3code-native-gap-",
        (parsed): Effect.Effect<void> =>
          Effect.gen(function* () {
            if (parsed.type === "setStreaming" && parsed.enabled === true) {
              yield* Deferred.succeed(streamingEnabled, undefined).pipe(Effect.ignore);
            }
            if (parsed.type === "readHistory" && typeof parsed.requestId === "string") {
              requestedWindows.push(parsed.windowMs);
              // Hold the first response until both reads are underway; answer any extra at once.
              if (requestedWindows.length === 1) {
                yield* Deferred.succeed(historyRequest, parsed.requestId);
              } else {
                yield* emit({
                  version: 3,
                  type: "historyChunk",
                  requestId: parsed.requestId,
                  done: true,
                  snapshots: [snap1!, snap2!, snap3!],
                });
              }
            }
          }),
      );

      yield* Effect.gen(function* () {
        const client = yield* NativeTelemetryClient.NativeTelemetryClient;
        const healthSub = yield* client.subscribeHealth;
        yield* emit(TEST_HELLO_EVENT);
        yield* healthSub.changes.pipe(
          Stream.filter((health) => health.status === "healthy"),
          Stream.runHead,
        );

        const seen = yield* Queue.unbounded<number>();
        yield* client.snapshots.pipe(
          Stream.runForEach((snapshot) => Queue.offer(seen, snapshot.snapshot.sequence)),
          Effect.forkChild,
        );
        yield* Deferred.await(streamingEnabled);
        yield* emit(snap1!);
        yield* emit(snap3!);
        expect([yield* Queue.take(seen), yield* Queue.take(seen)]).toEqual([1, 3]);

        const reads = yield* Effect.all(
          [client.readHistory(60_000), client.readHistory(15 * 60_000)],
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild);
        const requestId = yield* Deferred.await(historyRequest);
        yield* Effect.yieldNow;
        yield* emit({
          version: 3,
          type: "historyChunk",
          requestId,
          done: true,
          snapshots: [snap1!, snap2!, snap3!],
        });
        const [narrow, wide] = yield* Fiber.join(reads);
        yield* emit(snap4!);
        expect(yield* Queue.take(seen)).toBe(4);
        const cached = yield* client.readHistory(60_000);

        expect(narrow.map((snapshot) => snapshot.sequence)).toEqual([2, 3]);
        expect(wide.map((snapshot) => snapshot.sequence)).toEqual([1, 2, 3]);
        expect(cached.map((snapshot) => snapshot.sequence)).toEqual([2, 3, 4]);
        expect(requestedWindows).toEqual([60 * 60_000]);
      }).pipe(Effect.scoped, Effect.provide(layerClient));
    }),
  );

  it.effect("restarts the monitor after an attempt inherits an interrupt, until shutdown", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const { layerClient, emit } = yield* makeMockNativeTelemetryLayer(
        "t3code-native-interrupt-",
        () => Effect.void,
        Effect.suspend(() =>
          ++attempts === 1 ? Effect.interrupt : Effect.succeed("/fake/t3-resource-monitor"),
        ),
      );
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(layerClient, scope);
      const client = Context.get(context, NativeTelemetryClient.NativeTelemetryClient);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const healthSub = yield* client.subscribeHealth;
          yield* TestClock.adjust("1 second");
          expect(attempts).toBe(2);
          yield* emit(TEST_HELLO_EVENT);
          yield* healthSub.changes.pipe(
            Stream.filter((health) => health.status === "healthy"),
            Stream.runHead,
          );
          // End attempt 2 so the supervisor enters restart backoff (would run attempt 3 if still alive).
          yield* emit({
            version: 3,
            type: "error",
            code: "test_exit",
            message: "forced failure",
            recoverable: false,
          });
          yield* healthSub.changes.pipe(
            Stream.filter((health) => health.status === "degraded" && health.restartCount === 2),
            Stream.runHead,
          );
          yield* Effect.yieldNow;
        }),
      );

      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust("1 minute");
      expect(attempts).toBe(2);
    }),
  );

  it.effect(
    "restarts desktop telemetry ingestion after an inherited interrupt, releases the initial subscription, catches power.stale transitions, and stops on shutdown",
    () =>
      Effect.gen(function* () {
        const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
        const snap0 = desktopSnapshot(startedAt);
        const staleSnap0: DesktopHostTelemetrySnapshot = {
          ...snap0,
          power: { ...snap0.power, stale: true },
        };
        const snap1 = desktopSnapshot(startedAt + 1_000);
        const snap2 = desktopSnapshot(startedAt + 2_000);
        const snap3 = desktopSnapshot(startedAt + 3_000);
        const desktopChanges = yield* PubSub.unbounded<DesktopHostTelemetrySnapshot>();
        let subscribeAttempts = 0;
        let releasedSubscriptions = 0;
        let attributionCalls = 0;
        const observedPowerStale: Array<boolean> = [];

        const layerAttribution = Layer.succeed(
          ResourceAttribution.ResourceAttribution,
          ResourceAttribution.ResourceAttribution.of({
            record: () => Effect.void,
            snapshot: Effect.suspend(() => {
              attributionCalls += 1;
              // Call 1 is initialSnapshot; call 2 is staleSnap0 catch-up; call 3 is snap1; call 4 is snap2 (inherits interrupt); call 5 is snap3.
              if (attributionCalls === 4) {
                return Effect.interrupt;
              }
              return Effect.succeed({
                readAt: DateTime.makeUnsafe(startedAt),
                entries: [],
              });
            }),
          }),
        );
        const layerNative = NativeTelemetryClient.layerTest({
          setHostPowerState: (power) =>
            Effect.sync(() => {
              observedPowerStale.push(power.stale);
            }),
        });
        const layerDesktop = DesktopTelemetryReceiver.layerTest({
          subscribe: Effect.acquireRelease(
            Effect.sync(() => {
              subscribeAttempts += 1;
              return {
                latest: Option.some(subscribeAttempts === 1 ? snap0 : staleSnap0),
                changes:
                  subscribeAttempts === 1
                    ? Stream.fromEffect(Effect.interrupt)
                    : Stream.fromPubSub(desktopChanges),
              };
            }),
            () =>
              Effect.sync(() => {
                releasedSubscriptions += 1;
              }),
          ),
        });
        const layerTelemetry = ResourceTelemetry.layer.pipe(
          Layer.provide(
            Layer.mergeAll(layerNative, layerDesktop, ProcessAttribution.layer, layerAttribution),
          ),
        );

        const scope = yield* Scope.make();
        const context = yield* Layer.buildWithScope(layerTelemetry, scope);
        const telemetry = Context.get(context, ResourceTelemetry.ResourceTelemetry);

        // First run hits Effect.interrupt; initial subscription must release before attempt 2 starts,
        // and attempt 2's catch-up must ingest staleSnap0 even though sampledAtUnixMs & sequence match snap0.
        yield* TestClock.adjust("1 second");
        expect(subscribeAttempts).toBe(2);
        expect(releasedSubscriptions).toBe(1);
        expect(observedPowerStale).toEqual([false, true]);

        yield* PubSub.publish(desktopChanges, snap1);
        yield* Effect.yieldNow;
        expect(DateTime.toEpochMillis((yield* telemetry.latest).readAt)).toBe(
          snap1.sampledAtUnixMs,
        );

        // Per-item ingestDesktop inheriting an interrupt must not kill the consumer.
        yield* PubSub.publish(desktopChanges, snap2);
        yield* Effect.yieldNow;
        yield* PubSub.publish(desktopChanges, snap3);
        yield* Effect.yieldNow;
        expect(DateTime.toEpochMillis((yield* telemetry.latest).readAt)).toBe(
          snap3.sampledAtUnixMs,
        );

        // Close scope while desktopChanges is still actively open (verifying non-hanging active-stream cancellation).
        yield* Scope.close(scope, Exit.void);
        expect(releasedSubscriptions).toBe(2);
        yield* TestClock.adjust("1 minute");
        expect(subscribeAttempts).toBe(2);
      }),
  );

  it.effect("restarts native health updates after an inherited interrupt, until shutdown", () =>
    Effect.gen(function* () {
      const initialHealth: NativeTelemetryClient.NativeTelemetryClientHealth = {
        status: "starting",
        hello: Option.none(),
        lastSampleAt: Option.none(),
        lastError: Option.none(),
        restartCount: 0,
        sampleIntervalMs: 1_000,
      };
      const healthyHealth: NativeTelemetryClient.NativeTelemetryClientHealth = {
        ...initialHealth,
        status: "healthy",
        restartCount: 1,
      };
      const degradedHealth: NativeTelemetryClient.NativeTelemetryClientHealth = {
        ...healthyHealth,
        status: "degraded",
        lastError: Option.some("transient"),
      };
      const healthRef = yield* Ref.make(initialHealth);
      const nativeHealthChanges =
        yield* PubSub.unbounded<NativeTelemetryClient.NativeTelemetryClientHealth>();
      let subscribeAttempts = 0;
      let releasedSubscriptions = 0;
      let interruptNextHealthRead = false;

      const layerNative = NativeTelemetryClient.layerTest({
        health: Effect.suspend(() => {
          if (interruptNextHealthRead) {
            interruptNextHealthRead = false;
            return Effect.interrupt;
          }
          return Ref.get(healthRef);
        }),
        subscribeHealth: Effect.acquireRelease(
          Ref.get(healthRef).pipe(
            Effect.map((latest) => {
              subscribeAttempts += 1;
              return {
                latest,
                changes:
                  subscribeAttempts === 1
                    ? Stream.fromEffect(Effect.interrupt)
                    : Stream.fromPubSub(nativeHealthChanges),
              };
            }),
          ),
          () =>
            Effect.sync(() => {
              releasedSubscriptions += 1;
            }),
        ),
      });
      const layerTelemetry = ResourceTelemetry.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerNative,
            DesktopTelemetryReceiver.layerTest(),
            ProcessAttribution.layer,
            ResourceAttribution.layer,
          ),
        ),
      );

      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(layerTelemetry, scope);
      const telemetry = Context.get(context, ResourceTelemetry.ResourceTelemetry);

      yield* TestClock.adjust("1 second");
      expect(subscribeAttempts).toBe(2);
      expect(releasedSubscriptions).toBe(1);

      yield* Ref.set(healthRef, healthyHealth);
      yield* PubSub.publish(nativeHealthChanges, healthyHealth);
      yield* Effect.yieldNow;
      expect((yield* telemetry.latest).health.native.status).toBe("healthy");
      expect((yield* telemetry.latest).health.restartCount).toBe(1);

      // Per-item refreshHealth inheriting an interrupt must not kill the consumer.
      interruptNextHealthRead = true;
      yield* PubSub.publish(nativeHealthChanges, degradedHealth);
      yield* Effect.yieldNow;
      yield* Ref.set(healthRef, degradedHealth);
      yield* PubSub.publish(nativeHealthChanges, degradedHealth);
      yield* Effect.yieldNow;
      expect((yield* telemetry.latest).health.native.status).toBe("degraded");

      yield* PubSub.shutdown(nativeHealthChanges);
      yield* Effect.yieldNow;
      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust("1 minute");
      expect(subscribeAttempts).toBe(2);
    }),
  );

  it.effect("restarts desktop health updates after an inherited interrupt, until shutdown", () =>
    Effect.gen(function* () {
      const initialHealth: DesktopTelemetryReceiver.DesktopTelemetryReceiverHealth = {
        status: "starting",
        lastSampleAt: Option.none(),
        lastError: Option.none(),
      };
      const healthyHealth: DesktopTelemetryReceiver.DesktopTelemetryReceiverHealth = {
        status: "healthy",
        lastSampleAt: Option.none(),
        lastError: Option.none(),
      };
      const degradedHealth: DesktopTelemetryReceiver.DesktopTelemetryReceiverHealth = {
        status: "degraded",
        lastSampleAt: Option.none(),
        lastError: Option.some("stale"),
      };
      const healthRef = yield* Ref.make(initialHealth);
      const desktopHealthChanges =
        yield* PubSub.unbounded<DesktopTelemetryReceiver.DesktopTelemetryReceiverHealth>();
      let subscribeAttempts = 0;
      let releasedSubscriptions = 0;
      let interruptNextHealthRead = false;

      const layerDesktop = DesktopTelemetryReceiver.layerTest({
        health: Effect.suspend(() => {
          if (interruptNextHealthRead) {
            interruptNextHealthRead = false;
            return Effect.interrupt;
          }
          return Ref.get(healthRef);
        }),
        subscribeHealth: Effect.acquireRelease(
          Ref.get(healthRef).pipe(
            Effect.map((latest) => {
              subscribeAttempts += 1;
              return {
                latest,
                changes:
                  subscribeAttempts === 1
                    ? Stream.fromEffect(Effect.interrupt)
                    : Stream.fromPubSub(desktopHealthChanges),
              };
            }),
          ),
          () =>
            Effect.sync(() => {
              releasedSubscriptions += 1;
            }),
        ),
      });
      const layerTelemetry = ResourceTelemetry.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NativeTelemetryClient.layerTest(),
            layerDesktop,
            ProcessAttribution.layer,
            ResourceAttribution.layer,
          ),
        ),
      );

      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(layerTelemetry, scope);
      const telemetry = Context.get(context, ResourceTelemetry.ResourceTelemetry);

      yield* TestClock.adjust("1 second");
      expect(subscribeAttempts).toBe(2);
      expect(releasedSubscriptions).toBe(1);

      yield* Ref.set(healthRef, healthyHealth);
      yield* PubSub.publish(desktopHealthChanges, healthyHealth);
      yield* Effect.yieldNow;
      expect((yield* telemetry.latest).health.desktop.status).toBe("healthy");

      // Per-item refreshHealth inheriting an interrupt must not kill the consumer.
      interruptNextHealthRead = true;
      yield* PubSub.publish(desktopHealthChanges, degradedHealth);
      yield* Effect.yieldNow;
      yield* Ref.set(healthRef, degradedHealth);
      yield* PubSub.publish(desktopHealthChanges, degradedHealth);
      yield* Effect.yieldNow;
      expect((yield* telemetry.latest).health.desktop.status).toBe("degraded");

      yield* PubSub.shutdown(desktopHealthChanges);
      yield* Effect.yieldNow;
      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust("1 minute");
      expect(subscribeAttempts).toBe(2);
    }),
  );

  it.effect(
    "restarts native snapshot ingestion after an inherited interrupt while live subscribers remain",
    () =>
      Effect.gen(function* () {
        const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
        const snap1 = nativeSnapshot({
          sequence: 1,
          sampledAtUnixMs: startedAt + 1_000,
          childCpuTimeMs: 100,
          childWriteBytes: 1_000,
        });
        const snap2 = nativeSnapshot({
          sequence: 2,
          sampledAtUnixMs: startedAt + 2_000,
          childCpuTimeMs: 200,
          childWriteBytes: 2_000,
        });
        const snap3 = nativeSnapshot({
          sequence: 3,
          sampledAtUnixMs: startedAt + 3_000,
          childCpuTimeMs: 300,
          childWriteBytes: 3_000,
        });
        const nativeSnapshots =
          yield* PubSub.unbounded<NativeTelemetryClient.NativeTelemetrySnapshot>();
        let snapshotSubscriptions = 0;
        let interruptNextAttribution = false;

        const layerAttribution = Layer.succeed(
          ResourceAttribution.ResourceAttribution,
          ResourceAttribution.ResourceAttribution.of({
            record: () => Effect.void,
            snapshot: Effect.suspend(() => {
              if (interruptNextAttribution) {
                interruptNextAttribution = false;
                return Effect.interrupt;
              }
              return Effect.succeed({
                readAt: DateTime.makeUnsafe(startedAt),
                entries: [],
              });
            }),
          }),
        );
        const layerNative = NativeTelemetryClient.layerTest({
          snapshots: Stream.suspend(() => {
            snapshotSubscriptions += 1;
            return snapshotSubscriptions === 1
              ? Stream.fromEffect(Effect.interrupt)
              : Stream.fromPubSub(nativeSnapshots);
          }),
          sampleNow: Effect.never,
          health: Effect.succeed({
            status: "healthy",
            hello: Option.none(),
            lastSampleAt: Option.none(),
            lastError: Option.none(),
            restartCount: 0,
            sampleIntervalMs: 1_000,
          }),
        });
        const layerTelemetry = ResourceTelemetry.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerNative,
              DesktopTelemetryReceiver.layerTest(),
              ProcessAttribution.layer,
              layerAttribution,
            ),
          ),
        );

        const telemetryScope = yield* Scope.make();
        const context = yield* Layer.buildWithScope(layerTelemetry, telemetryScope);
        const telemetry = Context.get(context, ResourceTelemetry.ResourceTelemetry);

        const liveScope = yield* Scope.make();
        const subscription = yield* telemetry.subscribe.pipe(Scope.provide(liveScope));

        // First native snapshot stream attempt interrupts; advancing TestClock restarts it.
        yield* TestClock.adjust("1 second");
        expect(snapshotSubscriptions).toBe(2);

        const nextSnapshot = yield* Stream.runHead(subscription.changes).pipe(Effect.forkChild);
        yield* PubSub.publish(nativeSnapshots, nativeGeneration(snap1, 0));
        const received = yield* Fiber.join(nextSnapshot);
        expect(Option.isSome(received)).toBe(true);
        expect(DateTime.toEpochMillis(Option.getOrThrow(received).readAt)).toBe(
          snap1.sampledAtUnixMs,
        );

        // Per-item ingestNative inheriting an interrupt must not kill the live stream.
        interruptNextAttribution = true;
        yield* PubSub.publish(nativeSnapshots, nativeGeneration(snap2, 0));
        yield* Effect.yieldNow;
        yield* PubSub.publish(nativeSnapshots, nativeGeneration(snap3, 0));
        yield* Effect.yieldNow;
        expect(DateTime.toEpochMillis((yield* telemetry.latest).readAt)).toBe(
          snap3.sampledAtUnixMs,
        );

        // Close liveScope while nativeSnapshots is still open (active-stream cancellation).
        yield* Scope.close(liveScope, Exit.void);
        yield* TestClock.adjust("1 minute");
        expect(snapshotSubscriptions).toBe(2);

        yield* Scope.close(telemetryScope, Exit.void);
      }),
  );

  it.effect("times out sampleNow when stdin write hangs under backpressure", () =>
    Effect.gen(function* () {
      const writeStarted = yield* Deferred.make<void>();
      let blockSampleNow = true;
      const { layerClient, emit } = yield* makeMockNativeTelemetryLayer(
        "t3code-native-sample-timeout-",
        (parsed): Effect.Effect<void> => {
          if (parsed.type === "sampleNow" && blockSampleNow) {
            return Deferred.succeed(writeStarted, undefined).pipe(Effect.andThen(Effect.never));
          }
          if (parsed.type === "sampleNow" && typeof parsed.requestId === "string") {
            return emit({
              ...nativeSnapshot({
                sequence: 1,
                sampledAtUnixMs: 1_000,
                childCpuTimeMs: 10,
                childWriteBytes: 100,
              }),
              requestId: parsed.requestId,
            }).pipe(Effect.asVoid);
          }
          return Effect.void;
        },
      );

      yield* Effect.gen(function* () {
        const client = yield* NativeTelemetryClient.NativeTelemetryClient;
        const healthSub = yield* client.subscribeHealth;
        yield* emit(TEST_HELLO_EVENT);
        yield* healthSub.changes.pipe(
          Stream.filter((health) => health.status === "healthy"),
          Stream.runHead,
        );

        const fiber = yield* client.sampleNow.pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(writeStarted);
        yield* TestClock.adjust("5 seconds");
        yield* Effect.yieldNow;

        const exit = fiber.pollUnsafe();
        if (exit === undefined) {
          yield* Fiber.interrupt(fiber);
        }
        expect(exit).toBeDefined();
        if (exit !== undefined) {
          expect(Exit.isSuccess(exit)).toBe(true);
          if (Exit.isSuccess(exit)) {
            expect(Result.isFailure(exit.value)).toBe(true);
            if (Result.isFailure(exit.value)) {
              expect(exit.value.failure._tag).toBe("NativeTelemetryRequestTimedOut");
              expect(exit.value.failure.message).toContain("'sampleNow'");
              expect(exit.value.failure.message).toContain("5000ms");
            }
          }
        }

        // Subsequent sampleNow succeeds once backpressure clears (mutex & pending map released).
        blockSampleNow = false;
        const recovered = yield* client.sampleNow;
        expect(recovered.snapshot.sequence).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(layerClient));
    }),
  );

  it.effect("times out readHistory when stdin write hangs under backpressure", () =>
    Effect.gen(function* () {
      const writeStarted = yield* Deferred.make<void>();
      let blockHistory = true;
      const { layerClient, emit } = yield* makeMockNativeTelemetryLayer(
        "t3code-native-history-timeout-",
        (parsed): Effect.Effect<void> => {
          if (parsed.type === "readHistory" && blockHistory) {
            return Deferred.succeed(writeStarted, undefined).pipe(Effect.andThen(Effect.never));
          }
          if (parsed.type === "readHistory" && typeof parsed.requestId === "string") {
            return emit({
              version: 3,
              type: "historyChunk",
              requestId: parsed.requestId,
              done: true,
              snapshots: [],
            }).pipe(Effect.asVoid);
          }
          return Effect.void;
        },
      );

      yield* Effect.gen(function* () {
        const client = yield* NativeTelemetryClient.NativeTelemetryClient;
        const healthSub = yield* client.subscribeHealth;
        yield* emit(TEST_HELLO_EVENT);
        yield* healthSub.changes.pipe(
          Stream.filter((health) => health.status === "healthy"),
          Stream.runHead,
        );

        // Trigger a sequence gap (0 -> 2) so readHistory takes the reseed path and writes to stdin.
        const gapSeen = yield* client.snapshots.pipe(Stream.runHead, Effect.forkChild);
        yield* Effect.yieldNow;
        yield* emit(
          nativeSnapshot({
            sequence: 2,
            sampledAtUnixMs: 2_000,
            childCpuTimeMs: 10,
            childWriteBytes: 100,
          }),
        );
        yield* Fiber.join(gapSeen);

        const leader = yield* client.readHistory(60_000).pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(writeStarted);
        // Fork follower 5s later so leader's timeout wakes follower via releaseReseed ahead of follower's own timer.
        yield* TestClock.adjust("5 seconds");
        const follower = yield* client.readHistory(60_000).pipe(Effect.result, Effect.forkChild);
        yield* Effect.yieldNow;

        yield* TestClock.adjust("10 seconds");
        yield* Effect.yieldNow;

        const exitLeader = leader.pollUnsafe();
        const exitFollower = follower.pollUnsafe();
        if (exitLeader === undefined) {
          yield* Fiber.interrupt(leader);
        }
        if (exitFollower === undefined) {
          yield* Fiber.interrupt(follower);
        }
        expect(exitLeader).toBeDefined();
        expect(exitFollower).toBeDefined();
        for (const exit of [exitLeader, exitFollower]) {
          if (exit !== undefined) {
            expect(Exit.isSuccess(exit)).toBe(true);
            if (Exit.isSuccess(exit)) {
              expect(Result.isFailure(exit.value)).toBe(true);
              if (Result.isFailure(exit.value)) {
                expect(exit.value.failure._tag).toBe("NativeTelemetryRequestTimedOut");
                expect(exit.value.failure.message).toContain("'readHistory'");
                expect(exit.value.failure.message).toContain("15000ms");
              }
            }
          }
        }

        // Reseed lock was released, so a subsequent readHistory succeeds once backpressure clears.
        blockHistory = false;
        const recovered = yield* client.readHistory(60_000);
        expect(recovered).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layerClient));
    }),
  );

  it.effect("times out processTable when stdin write hangs under backpressure", () =>
    Effect.gen(function* () {
      const writeStarted = yield* Deferred.make<void>();
      let blockProcessTable = true;
      const { layerClient, emit } = yield* makeMockNativeTelemetryLayer(
        "t3code-native-process-table-timeout-",
        (parsed): Effect.Effect<void> => {
          if (parsed.type === "processTable" && blockProcessTable) {
            return Deferred.succeed(writeStarted, undefined).pipe(Effect.andThen(Effect.never));
          }
          if (parsed.type === "processTable" && typeof parsed.requestId === "string") {
            return emit({
              version: 3,
              type: "processTable",
              requestId: parsed.requestId,
              processes: [],
            }).pipe(Effect.asVoid);
          }
          return Effect.void;
        },
      );

      yield* Effect.gen(function* () {
        const client = yield* NativeTelemetryClient.NativeTelemetryClient;
        const healthSub = yield* client.subscribeHealth;
        yield* emit(TEST_HELLO_EVENT);
        yield* healthSub.changes.pipe(
          Stream.filter((health) => health.status === "healthy"),
          Stream.runHead,
        );

        const fiber = yield* client.processTable.pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(writeStarted);
        yield* TestClock.adjust("5 seconds");
        yield* Effect.yieldNow;

        const exit = fiber.pollUnsafe();
        if (exit === undefined) {
          yield* Fiber.interrupt(fiber);
        }
        expect(exit).toBeDefined();
        if (exit !== undefined) {
          expect(Exit.isSuccess(exit)).toBe(true);
          if (Exit.isSuccess(exit)) {
            expect(Result.isFailure(exit.value)).toBe(true);
            if (Result.isFailure(exit.value)) {
              expect(exit.value.failure._tag).toBe("NativeTelemetryRequestTimedOut");
              expect(exit.value.failure.message).toContain("'processTable'");
              expect(exit.value.failure.message).toContain("5000ms");
            }
          }
        }

        blockProcessTable = false;
        const recovered = yield* client.processTable;
        expect(recovered).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layerClient));
    }),
  );
});
