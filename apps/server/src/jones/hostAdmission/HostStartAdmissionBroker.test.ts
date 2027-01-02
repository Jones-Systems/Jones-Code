import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { HostSystemProbes } from "../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../resourceTelemetry/NativeTelemetryClient.ts";
import * as HostLoad from "./HostLoad.ts";
import {
  HOST_ADMISSION_BATCH_COOLDOWN_MS,
  HOST_ADMISSION_LAPTOP_BATCH_CAP,
  HOST_ADMISSION_LINUX_BATCH_CAP,
  HOST_ADMISSION_MAC_MINI_BATCH_CAP,
  HOST_ADMISSION_MACOS_SWAP_HOLD_THRESHOLD_MIB_PER_SEC,
  HOST_ADMISSION_MACOS_SWAP_RECHECK_MS,
  HOST_ADMISSION_MACOS_SWAP_WINDOW_MS,
  HostStartAdmissionBroker,
  classifyStartEffect,
  computeMacosSwapRateMiBPerSec,
  layerWithOptions,
  parseMacosVmStat,
  readHostStartAdmission,
  resolveHostAdmissionPolicy,
  type HostStartAdmissionBrokerService,
} from "./HostStartAdmissionBroker.ts";

const makeRunRequest = (
  index: number,
  lane: "worker_launch" | "owner_input" | "control" | "scheduled_wake" = "worker_launch",
) => ({
  key: `run:r-${index}`,
  threadId: ThreadId.make(`thread:t-${index}`),
  runId: RunId.make(`run:r-${index}`),
  lane,
});

describe("HostStartAdmissionBroker policy and macOS vm_stat helpers", () => {
  it("resolves owner-approved per-host batch caps and swap-hold flags", () => {
    assert.deepEqual(resolveHostAdmissionPolicy({ os: "darwin", machineKind: "laptop" }), {
      profile: "macos_laptop",
      batchCap: HOST_ADMISSION_LAPTOP_BATCH_CAP,
      cooldownMs: HOST_ADMISSION_BATCH_COOLDOWN_MS,
      swapHoldEnabled: true,
      swapWindowMs: HOST_ADMISSION_MACOS_SWAP_WINDOW_MS,
      swapThresholdMiBPerSec: HOST_ADMISSION_MACOS_SWAP_HOLD_THRESHOLD_MIB_PER_SEC,
      swapRecheckMs: HOST_ADMISSION_MACOS_SWAP_RECHECK_MS,
      loadHoldMode: "enforce",
      loadSlowPercent: 80,
      loadHoldPercent: 100,
    });
    assert.deepEqual(resolveHostAdmissionPolicy({ os: "darwin", machineKind: "mac-mini" }), {
      profile: "macos_mini",
      batchCap: HOST_ADMISSION_MAC_MINI_BATCH_CAP,
      cooldownMs: HOST_ADMISSION_BATCH_COOLDOWN_MS,
      swapHoldEnabled: true,
      swapWindowMs: HOST_ADMISSION_MACOS_SWAP_WINDOW_MS,
      swapThresholdMiBPerSec: HOST_ADMISSION_MACOS_SWAP_HOLD_THRESHOLD_MIB_PER_SEC,
      swapRecheckMs: HOST_ADMISSION_MACOS_SWAP_RECHECK_MS,
      loadHoldMode: "enforce",
      loadSlowPercent: 150,
      loadHoldPercent: 200,
    });
    assert.deepEqual(resolveHostAdmissionPolicy({ os: "linux", machineKind: "cloud" }), {
      profile: "linux",
      batchCap: HOST_ADMISSION_LINUX_BATCH_CAP,
      cooldownMs: HOST_ADMISSION_BATCH_COOLDOWN_MS,
      swapHoldEnabled: false,
      swapWindowMs: HOST_ADMISSION_MACOS_SWAP_WINDOW_MS,
      swapThresholdMiBPerSec: HOST_ADMISSION_MACOS_SWAP_HOLD_THRESHOLD_MIB_PER_SEC,
      swapRecheckMs: HOST_ADMISSION_MACOS_SWAP_RECHECK_MS,
      loadHoldMode: "enforce",
      loadSlowPercent: 150,
      loadHoldPercent: 200,
    });
    assert.equal(
      resolveHostAdmissionPolicy({ os: "linux", profileOverride: "laptop" }).batchCap,
      4,
    );
    assert.equal(
      resolveHostAdmissionPolicy({
        os: "darwin",
        machineKind: "laptop",
        profileOverride: "mac-mini",
      }).batchCap,
      10,
    );
  });

  it("parses macOS vm_stat output and computes combined swap MiB/s", () => {
    const sampleA = parseMacosVmStat(`
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               10000.
Swapins:                                   1000.
Swapouts:                                  2000.
`);
    const sampleB = parseMacosVmStat(`
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                9000.
Swapins:                                  17384.
Swapouts:                                 18384.
`);
    assert.isNotNull(sampleA);
    assert.isNotNull(sampleB);
    // delta = (16384 + 16384) pages * 16384 bytes = 512 MiB over 2 seconds = 256 MiB/s
    const rate = computeMacosSwapRateMiBPerSec(sampleA!, sampleB!, 2_000);
    assert.equal(rate, 256);
    // Rejects counter regression or zero elapsed time
    assert.isNull(computeMacosSwapRateMiBPerSec(sampleB!, sampleA!, 2_000));
    assert.isNull(computeMacosSwapRateMiBPerSec(sampleA!, sampleB!, 0));
    assert.isNull(parseMacosVmStat("malformed output"));
  });
});

describe("HostStartAdmissionBroker batching, cooldown, and swap hold", () => {
  it.effect(
    "enforces 4 starts/batch + 10s cooldown on Laptop across independent coordinators and exposes clear hold status",
    () =>
      Effect.gen(function* () {
        const broker = yield* HostStartAdmissionBroker;

        // Coordinator A submits 2, Coordinator B submits 2 -> fills batch 1 (4/4)
        for (let i = 1; i <= 4; i++) {
          const decision = yield* broker.tryAdmit(makeRunRequest(i));
          assert.isTrue(decision.admitted);
        }

        // Starts 5..9 are held with batch_cooldown and accurate wave-adjusted nextEligibleAt
        const held5 = yield* broker.tryAdmit(makeRunRequest(5));
        assert.isFalse(held5.admitted);
        if (!held5.admitted) {
          assert.equal(held5.status.state, "held");
          assert.equal(held5.status.reason, "batch_cooldown");
          assert.equal(held5.status.queuePosition, 1);
          assert.equal(held5.status.queueDepth, 1);
          assert.equal(held5.status.batchCap, 4);
          assert.equal(held5.status.cooldownMs, 10_000);
          assert.include(held5.status.detail, "4/batch");
        }

        for (let i = 6; i <= 9; i++) {
          const decision = yield* broker.tryAdmit(makeRunRequest(i));
          assert.isFalse(decision.admitted);
        }

        const status5 = yield* broker.getHoldStatus({
          threadId: ThreadId.make("thread:t-5"),
          runId: RunId.make("run:r-5"),
        });
        const status9 = yield* broker.getHoldStatus({
          threadId: ThreadId.make("thread:t-9"),
          runId: RunId.make("run:r-9"),
        });
        assert.isDefined(status5);
        assert.isDefined(status9);
        assert.equal(status5!.queuePosition, 1);
        assert.equal(status9!.queuePosition, 5);
        assert.equal(
          DateTime.toEpochMillis(DateTime.makeUnsafe(status9!.nextEligibleAt)) -
            DateTime.toEpochMillis(DateTime.makeUnsafe(status5!.nextEligibleAt)),
          10_000,
        );

        const snap = yield* broker.snapshot;
        assert.isDefined(snap);
        assert.equal(snap!.profile, "macos_laptop");
        assert.equal(snap!.state, "held");
        assert.equal(snap!.holdReason, "batch_cooldown");
        assert.equal(snap!.batchUsed, 4);
        assert.equal(snap!.queueDepth, 5);

        // Control and owner_input bypass immediately even during cooldown
        const stopDecision = yield* broker.tryAdmit(makeRunRequest(100, "control"));
        const ownerDecision = yield* broker.tryAdmit(makeRunRequest(101, "owner_input"));
        assert.isTrue(stopDecision.admitted);
        assert.isTrue(ownerDecision.admitted);

        // Before 10s, still held
        yield* TestClock.adjust("9999 millis");
        assert.isFalse((yield* broker.tryAdmit(makeRunRequest(5))).admitted);

        // At 10s, batch 2 (4 starts) admits cleanly
        yield* TestClock.adjust("1 millis");
        for (let i = 5; i <= 8; i++) {
          assert.isTrue((yield* broker.tryAdmit(makeRunRequest(i))).admitted);
        }
        // 9th start hits batch 2 cooldown
        assert.isFalse((yield* broker.tryAdmit(makeRunRequest(9))).admitted);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerWithOptions({
            policy: resolveHostAdmissionPolicy({ os: "darwin", machineKind: "laptop" }),
          }).pipe(Layer.provideMerge(TestClock.layer())),
        ),
      ),
  );

  it.effect("enforces 10 starts/batch + 10s cooldown on Mac mini and Linux", () =>
    Effect.gen(function* () {
      const broker = yield* HostStartAdmissionBroker;
      for (let i = 1; i <= 10; i++) {
        assert.isTrue((yield* broker.tryAdmit(makeRunRequest(i))).admitted);
      }
      const eleventh = yield* broker.tryAdmit(makeRunRequest(11));
      assert.isFalse(eleventh.admitted);
      if (!eleventh.admitted) {
        assert.equal(eleventh.status.reason, "batch_cooldown");
        assert.equal(eleventh.status.batchCap, 10);
      }
      yield* TestClock.adjust("10 seconds");
      assert.isTrue((yield* broker.tryAdmit(makeRunRequest(11))).admitted);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerWithOptions({
          policy: resolveHostAdmissionPolicy({ os: "linux", machineKind: "cloud" }),
        }).pipe(Layer.provideMerge(TestClock.layer())),
      ),
    ),
  );

  it.effect(
    "holds new macOS batches when 20s rolling swap avg > 150 MiB/s with 30s recheck and admits at <= 150 MiB/s",
    () =>
      Effect.gen(function* () {
        const broker = yield* HostStartAdmissionBroker;

        // 20s rolling avg: (100 + 200) / 2 = 150.0 MiB/s -> at threshold (not > 150), admits normally!
        yield* broker.recordSwapSample(100);
        yield* TestClock.adjust("5 seconds");
        yield* broker.recordSwapSample(200);
        assert.isTrue((yield* broker.tryAdmit(makeRunRequest(1))).admitted);

        // Push average above 150 MiB/s: (100 + 200 + 210) / 3 = 170 MiB/s -> holds for 30s recheck
        yield* TestClock.adjust("5 seconds");
        yield* broker.recordSwapSample(210);
        const held = yield* broker.tryAdmit(makeRunRequest(2));
        assert.isFalse(held.admitted);
        if (!held.admitted) {
          assert.equal(held.status.reason, "macos_swap_hold");
          assert.equal(held.status.swapThresholdMiBPerSec, 150);
          assert.equal(held.status.swapAverageMiBPerSec, 170);
          assert.include(held.status.detail, "170.0 MiB/s");
        }

        // Owner input still bypasses macOS swap hold
        assert.isTrue((yield* broker.tryAdmit(makeRunRequest(99, "owner_input"))).admitted);

        // Even if swap drops at +15s, recheck waits the full 30 seconds before admitting
        yield* TestClock.adjust("15 seconds");
        yield* broker.recordSwapSample(10);
        assert.isFalse((yield* broker.tryAdmit(makeRunRequest(2))).admitted);

        // At +30s from hold start, old 20s samples (>20s ago) have aged out; only 10 MiB/s remains -> admits!
        yield* TestClock.adjust("15 seconds");
        const admittedAfterRecheck = yield* broker.tryAdmit(makeRunRequest(2));
        assert.isTrue(admittedAfterRecheck.admitted);
        assert.isUndefined(
          yield* broker.getHoldStatus({
            threadId: ThreadId.make("thread:t-2"),
            runId: RunId.make("run:r-2"),
          }),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerWithOptions({
            policy: resolveHostAdmissionPolicy({ os: "darwin", machineKind: "mac-mini" }),
          }).pipe(Layer.provideMerge(TestClock.layer())),
        ),
      ),
  );

  it.effect(
    "re-extends macOS swap hold by another 30s if 20s avg is still > 150 MiB/s on recheck",
    () =>
      Effect.gen(function* () {
        const currentSwap = yield* Ref.make(220);
        const brokerLayer = layerWithOptions({
          policy: resolveHostAdmissionPolicy({ os: "darwin", machineKind: "laptop" }),
          sampleSwapMiBPerSec: Ref.get(currentSwap),
          swapSampleIntervalMs: 5_000,
        });
        yield* Effect.gen(function* () {
          const broker = yield* HostStartAdmissionBroker;
          yield* TestClock.adjust("0 millis");
          const firstHold = yield* broker.tryAdmit(makeRunRequest(1));
          assert.isFalse(firstHold.admitted);

          // Keep swap high through the 30s recheck -> extends another 30s
          yield* TestClock.adjust("30 seconds");
          const secondHold = yield* broker.tryAdmit(makeRunRequest(1));
          assert.isFalse(secondHold.admitted);
          if (!secondHold.admitted) {
            assert.equal(secondHold.status.reason, "macos_swap_hold");
          }

          // Drop swap to 40 MiB/s and let the 20s rolling window clear before the next 30s recheck
          yield* Ref.set(currentSwap, 40);
          yield* TestClock.adjust("30 seconds");
          assert.isTrue((yield* broker.tryAdmit(makeRunRequest(1))).admitted);
        }).pipe(Effect.provide(brokerLayer));
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "does not double-charge a run admitted in preparation when EffectWorker starts it",
    () =>
      Effect.gen(function* () {
        const broker = yield* HostStartAdmissionBroker;
        const req = makeRunRequest(1);

        const prep = yield* broker.tryAdmit(req);
        assert.isTrue(prep.admitted);
        if (prep.admitted) assert.isFalse(prep.alreadyAdmitted);

        // Re-admitting the same key (e.g. EffectWorker after ThreadLaunchService prep) is idempotent
        const worker = yield* broker.tryAdmit({ ...req, trackInFlight: true });
        assert.isTrue(worker.admitted);
        if (worker.admitted) {
          assert.isTrue(worker.alreadyAdmitted);
          yield* worker.release;
        }

        const snap = yield* broker.snapshot;
        assert.equal(snap!.batchUsed, 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerWithOptions({
            policy: resolveHostAdmissionPolicy({ os: "darwin", machineKind: "laptop" }),
          }).pipe(Layer.provideMerge(TestClock.layer())),
        ),
      ),
  );

  it.effect(
    "wakes a pre-admitted waiter on release without double charging or waiting for the clock",
    () =>
      Effect.gen(function* () {
        const broker = yield* HostStartAdmissionBroker;
        const first = yield* broker.tryAdmit({ ...makeRunRequest(1), trackInFlight: true });
        if (!first.admitted) return assert.fail("Expected a worker slot");
        const second = makeRunRequest(2);
        assert.isTrue((yield* broker.tryAdmit(second)).admitted);
        const waiter = yield* broker
          .awaitAdmit({
            ...second,
            maxConcurrentWorkerStarts: 1,
            trackInFlight: true,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        assert.equal((yield* broker.snapshot)?.holdReason, "reserved_capacity");
        yield* first.release;
        const release = yield* Fiber.join(waiter);
        const after = yield* broker.snapshot;
        assert.equal(after?.activeStarts, 1);
        assert.equal(after?.batchUsed, 2);
        assert.equal(after?.queueDepth, 0);
        assert.equal(after?.state, "open");
        yield* release;
      }).pipe(
        Effect.provide(layerWithOptions({ policy: resolveHostAdmissionPolicy({ os: "linux" }) })),
      ),
  );

  it.effect("removes cancelled/interrupted awaits from the held queue immediately", () =>
    Effect.gen(function* () {
      const broker = yield* HostStartAdmissionBroker;
      for (let i = 1; i <= 4; i++) {
        assert.isTrue((yield* broker.tryAdmit(makeRunRequest(i))).admitted);
      }

      const waiter = yield* broker.awaitAdmit(makeRunRequest(5)).pipe(Effect.forkScoped);
      yield* TestClock.adjust("0 millis");
      assert.isDefined(
        yield* broker.getHoldStatus({
          threadId: ThreadId.make("thread:t-5"),
          runId: RunId.make("run:r-5"),
        }),
      );

      yield* Fiber.interrupt(waiter);
      assert.isUndefined(
        yield* broker.getHoldStatus({
          threadId: ThreadId.make("thread:t-5"),
          runId: RunId.make("run:r-5"),
        }),
      );
      assert.equal((yield* broker.snapshot)!.queueDepth, 0);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerWithOptions({
          policy: resolveHostAdmissionPolicy({ os: "darwin", machineKind: "laptop" }),
        }).pipe(Layer.provideMerge(TestClock.layer())),
      ),
    ),
  );
});

describe("EffectWorker integration with HostStartAdmissionBroker", () => {
  const layerOutbox = Layer.fresh(
    EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
  );

  const pendingStart = (id: string, threadId = ThreadId.make(`thread:${id}`)) => ({
    id,
    commandId: CommandId.make(`command:${id}`),
    threadId,
    request: { type: "provider-turn.start" as const, runId: RunId.make(`run:${id}`) },
  });

  const pendingStop = (id: string, threadId = ThreadId.make(`thread:${id}`)) => ({
    id,
    commandId: CommandId.make(`command:${id}`),
    threadId,
    request: {
      type: "provider-turn.interrupt" as const,
      providerSessionId: ProviderSessionId.make(`session:${id}`),
      providerThreadId: ProviderThreadId.make(`provider-thread:${id}`),
      providerTurnId: ProviderTurnId.make(`turn:${id}`),
    },
  });

  const capacityFixture = Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const broker = yield* HostStartAdmissionBroker;
    const started: string[] = [];
    const holder = yield* broker.tryAdmit({
      ...makeRunRequest(0),
      trackInFlight: true,
      maxConcurrentWorkerStarts: 1,
    });
    if (!holder.admitted) return assert.fail("Expected an available worker slot");
    const makeWorker = (beforeDefer = Effect.void) =>
      EffectWorker.OrchestrationEffectWorkerV2.pipe(
        Effect.provide(
          EffectWorker.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(EffectOutbox.EffectOutboxV2, {
                  ...outbox,
                  deferForAdmission: (input) =>
                    beforeDefer.pipe(Effect.andThen(outbox.deferForAdmission!(input))),
                }),
                Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
                  execute: (effect) =>
                    Effect.sync(() => {
                      started.push(effect.id);
                    }),
                }),
                Layer.succeed(HostStartAdmissionBroker, broker),
              ),
            ),
          ),
        ),
      );
    return { outbox, broker, started, release: holder.release, makeWorker };
  });
  const capacityLayer = Layer.mergeAll(
    layerOutbox,
    layerWithOptions({ policy: resolveHostAdmissionPolicy({ os: "linux" }) }),
  ).pipe(Layer.provideMerge(TestClock.layer()));
  const limits = { maxConcurrentWorkerStarts: 1 };

  it.effect("keeps capacity holds quiet across probes and resumes in queue order at release", () =>
    Effect.gen(function* () {
      const { outbox, broker, started, release, makeWorker } = yield* capacityFixture;
      const worker = yield* makeWorker();
      yield* outbox.enqueue([pendingStart("a"), pendingStart("b")]);
      assert.isTrue(yield* worker.runOnce(limits));
      assert.isTrue(yield* worker.runOnce(limits));
      const pending = Option.getOrThrow(yield* outbox.get("a"));
      assert.equal(pending.attemptCount, 0);
      const sql = yield* SqlClient.SqlClient;
      const changes = sql<{ readonly count: number }>`SELECT total_changes() AS count`.pipe(
        Effect.map((rows) => rows[0]!.count),
      );
      const before = yield* changes;
      for (let tick = 0; tick < 20; tick++) {
        yield* TestClock.adjust("250 millis");
        assert.isFalse(yield* worker.runActionOnce(limits));
        assert.isFalse(yield* worker.runOnce(limits));
      }
      assert.equal(yield* changes, before);
      assert.deepEqual(Option.getOrThrow(yield* outbox.get("a")), pending);
      const deadline = Option.getOrThrow(yield* worker.nextClaimableAt());
      assert.isAbove(DateTime.toEpochMillis(deadline), 5_000);
      assert.isAtMost(DateTime.toEpochMillis(deadline), 30_000);
      yield* release;
      yield* worker.awaitWork("turns");
      assert.isTrue(yield* worker.runOnce(limits));
      assert.isTrue(yield* worker.runOnce(limits));
      assert.deepEqual(started, ["a", "b"]);
      assert.equal((yield* broker.snapshot)?.activeStarts, 0);
    }).pipe(Effect.provide(capacityLayer)),
  );

  it.effect("recovers at the scheduled deadline if another lane consumes the release wake", () =>
    Effect.gen(function* () {
      const { outbox, started, release, makeWorker } = yield* capacityFixture;
      const worker = yield* makeWorker();
      yield* outbox.enqueue([pendingStart("missed")]);
      assert.isTrue(yield* worker.runOnce(limits));
      const deadline = Option.getOrThrow(yield* worker.nextClaimableAt());
      assert.equal(DateTime.toEpochMillis(deadline), 30_000);
      const sleeping = yield* Deferred.make<void>();
      yield* EffectWorker.runDaemonWithOptions({
        concurrency: 1,
        livenessPollIntervalMs: 60_000,
      }).pipe(
        Effect.provideService(EffectWorker.OrchestrationEffectWorkerV2, {
          ...worker,
          // Jones: upstream lanes each await their own wake; only the turns lane holds the start.
          awaitWork: (lane) =>
            lane === "turns"
              ? Deferred.succeed(sleeping, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.never,
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(sleeping);
      yield* release;
      yield* outbox.awaitAvailable("turns");
      yield* TestClock.adjust("29999 millis");
      assert.deepEqual(started, []);
      yield* TestClock.adjust("1 millis");
      assert.deepEqual(started, ["missed"]);
    }).pipe(Effect.provide(capacityLayer)),
  );

  it.effect("does not lose a release between the admission decision and the pending write", () =>
    Effect.gen(function* () {
      const { outbox, started, release, makeWorker } = yield* capacityFixture;
      // Simulate a different lane taking the wake before deferForAdmission has committed.
      const worker = yield* makeWorker(
        release.pipe(Effect.andThen(outbox.awaitAvailable("turns"))),
      );
      yield* outbox.enqueue([pendingStart("gap")]);
      assert.isTrue(yield* worker.runOnce(limits));
      yield* worker.awaitWork("turns");
      assert.isTrue(yield* worker.runOnce(limits));
      assert.deepEqual(started, ["gap"]);
      assert.equal(Option.getOrThrow(yield* outbox.get("gap")).attemptCount, 1);
    }).pipe(Effect.provide(capacityLayer)),
  );

  it.effect(
    "rechecks at the safety deadline without spending retries and forgets cancelled starts",
    () =>
      Effect.gen(function* () {
        const { outbox, broker, started, release, makeWorker } = yield* capacityFixture;
        const worker = yield* makeWorker();
        const start = pendingStart("cancel");
        yield* outbox.enqueue([start]);
        assert.isTrue(yield* worker.runOnce(limits));
        const held = Option.getOrThrow(yield* outbox.get(start.id));
        assert.equal(held.availableAt, held.createdAt);
        yield* TestClock.adjust("30 seconds");
        assert.isTrue(yield* worker.runOnce(limits));
        assert.isFalse(yield* worker.runOnce(limits));
        assert.equal(Option.getOrThrow(yield* outbox.get(start.id)).attemptCount, 0);
        const cancelled = yield* outbox.cancelUnsettled({
          threadId: start.threadId,
          effectTypes: ["provider-turn.start"],
          reason: "stopped",
        });
        yield* outbox.signalCancellations(cancelled);
        assert.equal((yield* broker.snapshot)?.queueDepth, 0);
        assert.isTrue(Option.isNone(yield* worker.nextClaimableAt()));
        yield* release;
        assert.isFalse(yield* worker.runOnce(limits));
        assert.deepEqual(started, []);
      }).pipe(Effect.provide(capacityLayer)),
  );

  it.effect("leaves process-bound starts under normal recovery after losing the local queue", () =>
    Effect.gen(function* () {
      const { outbox, makeWorker } = yield* capacityFixture;
      const worker = yield* makeWorker();
      yield* outbox.enqueue([pendingStart("recovery")]);
      assert.isTrue(yield* worker.runOnce(limits));
      assert.isFalse(yield* worker.runOnce(limits));

      // Reopen just the outbox over the same database, with no in-memory hold or release signal.
      const reopened = yield* EffectOutbox.EffectOutboxV2.pipe(
        Effect.provide(Layer.fresh(EffectOutbox.layer)),
      );
      const next = Option.getOrThrow(yield* reopened.nextClaimableAt());
      assert.equal(DateTime.toEpochMillis(next), DateTime.toEpochMillis(yield* DateTime.now));
      assert.deepEqual(yield* reopened.reconcileAfterProcessLoss, { cancelled: 1, requeued: 0 });
      assert.isTrue(Option.isNone(yield* reopened.claimNext({ workerId: "replacement" })));
      assert.equal(Option.getOrThrow(yield* reopened.get("recovery")).status, "cancelled");
    }).pipe(Effect.provide(capacityLayer)),
  );

  it.effect(
    "defers held worker starts without burning attempts and keeps Stop + owner input unstarved",
    () =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const broker = yield* HostStartAdmissionBroker;
        const started = yield* Queue.unbounded<string>();
        const gates = new Map<string, Deferred.Deferred<void>>();
        const gate = (id: string) => {
          const existing = gates.get(id);
          if (existing !== undefined) return existing;
          const created = Deferred.makeUnsafe<void>();
          gates.set(id, created);
          return created;
        };

        const ownerThread = ThreadId.make("thread:owner-input");
        const ownerMsg = MessageId.make("msg:owner-input");

        const fakeProjection = {
          findThread: (threadId: ThreadId) =>
            Effect.succeed({
              id: threadId,
              createdBy: threadId === ownerThread ? "user" : "agent",
            } as unknown as OrchestrationV2AppThread),
          getRun: (threadId: ThreadId, runId: RunId) =>
            Effect.succeed({
              id: runId,
              threadId,
              userMessageId: threadId === ownerThread ? ownerMsg : MessageId.make(`msg:${runId}`),
              ...(threadId === ownerThread ? {} : { delegatedTaskId: "node:task" }),
            } as unknown as OrchestrationV2Run),
          getMessagesById: (_threadId: ThreadId, messageIds: ReadonlyArray<MessageId>) =>
            Effect.succeed(
              new Map(
                messageIds.map((id) => [
                  id,
                  {
                    id,
                    createdBy: id === ownerMsg ? "user" : "agent",
                  } as unknown as OrchestrationV2ConversationMessage,
                ]),
              ),
            ),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"];

        const executor = EffectWorker.OrchestrationEffectExecutorV2.of({
          execute: (effect) =>
            Queue.offer(started, effect.id).pipe(Effect.andThen(Deferred.await(gate(effect.id)))),
        });

        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
          Effect.provide(
            EffectWorker.layerWithOptions({ workerId: "host-admission-test" }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
                  Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, executor),
                  Layer.succeed(ProjectionStore.ProjectionStoreV2, fakeProjection),
                  Layer.succeed(HostStartAdmissionBroker, broker),
                ),
              ),
            ),
          ),
        );

        // Enqueue 6 worker starts on Laptop (cap 4/batch, concurrency 4 -> max 2 in-flight worker starts)
        const workers = Array.from({ length: 6 }, (_, i) => pendingStart(`worker-${i + 1}`));
        yield* outbox.enqueue(workers);
        yield* EffectWorker.runDaemonWithOptions({
          concurrency: 4,
          livenessPollIntervalMs: 30_000,
        }).pipe(
          Effect.provideService(EffectWorker.OrchestrationEffectWorkerV2, worker),
          Effect.forkScoped,
        );

        // First 2 worker starts run concurrently while keeping 2 lanes free (1 urgent Stop + 1 owner input)
        const firstTwo = [yield* Queue.take(started), yield* Queue.take(started)];
        assert.equal(firstTwo.length, 2);

        // While worker-1 and worker-2 are still running and workers 3..6 are queued,
        // both Stop AND owner input execute IMMEDIATELY!
        const ownerStart = pendingStart("owner-input", ownerThread);
        const stopEffect = pendingStop("stop-control");
        yield* outbox.enqueue([ownerStart, stopEffect]);
        yield* outbox.notifyAvailable(["control", "turns"]);

        const priorityStarted = [yield* Queue.take(started), yield* Queue.take(started)].toSorted();
        assert.deepEqual(priorityStarted, ["owner-input", "stop-control"]);

        // Release owner input, stop, and the first 4 worker starts (completing batch 1 of 4)
        yield* Deferred.succeed(gate("owner-input"), undefined);
        yield* Deferred.succeed(gate("stop-control"), undefined);
        for (const id of firstTwo) yield* Deferred.succeed(gate(id), undefined);

        // Neither the capacity fallback nor the daemon liveness timer should be needed.
        const nextTwo = [yield* Queue.take(started), yield* Queue.take(started)];
        assert.equal(nextTwo.length, 2);
        for (const id of nextTwo) yield* Deferred.succeed(gate(id), undefined);

        // Remaining 2 worker starts are held by the 10s batch cooldown with attemptCount preserved at 0!
        yield* TestClock.adjust("5 seconds");
        const remainingIds = workers
          .map((w) => w.id)
          .filter((id) => !firstTwo.includes(id) && !nextTwo.includes(id));
        assert.equal(remainingIds.length, 2);
        for (const id of remainingIds) {
          const row = Option.getOrThrow(yield* outbox.get(id));
          assert.equal(row.status, "pending");
          assert.equal(row.attemptCount, 0);
        }

        // After the 10s cooldown elapses, the remaining 2 worker starts wake up and run automatically!
        yield* TestClock.adjust("6 seconds");
        const batchTwo = [yield* Queue.take(started), yield* Queue.take(started)];
        assert.deepEqual(batchTwo.toSorted(), remainingIds.toSorted());
        for (const id of batchTwo) yield* Deferred.succeed(gate(id), undefined);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            layerOutbox,
            layerWithOptions({
              policy: resolveHostAdmissionPolicy({ os: "darwin", machineKind: "laptop" }),
            }),
          ).pipe(Layer.provideMerge(TestClock.layer())),
        ),
      ),
  );

  it.effect("classifies owner messages as owner_input and scheduled wakes as scheduled_wake", () =>
    Effect.gen(function* () {
      const ownerThread = ThreadId.make("thread:human");
      const ownerRun = RunId.make("run:human");
      const ownerMsg = MessageId.make("msg:human");
      const scheduledRun = RunId.make("run:sched");
      const scheduledMsg = MessageId.make("msg:sched");

      const fakeProjection = {
        findThread: (threadId: ThreadId) =>
          Effect.succeed({
            id: threadId,
            createdBy: "user",
          } as unknown as OrchestrationV2AppThread),
        getRun: (_threadId: ThreadId, runId: RunId) =>
          Effect.succeed({
            id: runId,
            threadId: ownerThread,
            userMessageId: runId === ownerRun ? ownerMsg : scheduledMsg,
          } as unknown as OrchestrationV2Run),
        getMessagesById: (_threadId: ThreadId, messageIds: ReadonlyArray<MessageId>) =>
          Effect.succeed(
            new Map(
              messageIds.map((id) => [
                id,
                {
                  id,
                  createdBy: id === ownerMsg ? "user" : "agent",
                  ...(id === scheduledMsg ? { scheduledTaskId: "sched:1" } : {}),
                } as unknown as OrchestrationV2ConversationMessage,
              ]),
            ),
          ),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"];

      const baseEffect = (runId: RunId): EffectOutbox.OrchestrationEffectV2 => ({
        id: `eff:${runId}`,
        commandId: CommandId.make(`cmd:${runId}`),
        threadId: ownerThread,
        request: { type: "provider-turn.start", runId },
        status: "running",
        attemptCount: 1,
        availableAt: "2026-12-02T00:00:00.000Z",
        leaseOwner: "worker",
        createdAt: "2026-12-02T00:00:00.000Z",
        updatedAt: "2026-12-02T00:00:00.000Z",
        completedAt: null,
        lastError: null,
      });

      const ownerClass = yield* classifyStartEffect(baseEffect(ownerRun), fakeProjection);
      assert.deepEqual(ownerClass, {
        kind: "check",
        key: `run:${ownerRun}`,
        runId: ownerRun,
        lane: "owner_input",
      });

      const schedClass = yield* classifyStartEffect(baseEffect(scheduledRun), fakeProjection);
      assert.deepEqual(schedClass, {
        kind: "check",
        key: `run:${scheduledRun}`,
        runId: scheduledRun,
        lane: "scheduled_wake",
      });
    }),
  );

  it.effect("treats only a delegated thread's first turn as a new worker", () =>
    Effect.gen(function* () {
      const classify = (
        ordinal: number,
        type: "provider-turn.start" | "provider-turn.restart" = "provider-turn.start",
      ) =>
        classifyStartEffect(
          {
            ...pendingStart("classify"),
            request: { type, runId: RunId.make("run:child") },
          } as unknown as EffectOutbox.OrchestrationEffectV2,
          {
            findThread: () => Effect.succeed({ createdBy: "agent" }),
            getRun: (_threadId: ThreadId, id: RunId) =>
              Effect.succeed({ id, ordinal, delegatedTaskId: "node:task" }),
          } as unknown as ProjectionStore.ProjectionStoreV2["Service"],
        );
      assert.notProperty(yield* classify(1), "continuesWork");
      assert.propertyVal(yield* classify(2), "continuesWork", true);
      assert.propertyVal(yield* classify(1, "provider-turn.restart"), "continuesWork", true);
    }),
  );
});

describe("HostStartAdmissionBroker scheduled wakes", () => {
  it.effect(
    "admits a scheduled wake through a worker batch cooldown without charging the batch",
    () =>
      Effect.gen(function* () {
        const broker = yield* HostStartAdmissionBroker;
        for (let i = 1; i <= 4; i++) {
          assert.isTrue((yield* broker.tryAdmit(makeRunRequest(i))).admitted);
        }
        assert.isFalse((yield* broker.tryAdmit(makeRunRequest(5))).admitted);

        const wake = yield* broker.tryAdmit(makeRunRequest(50, "scheduled_wake"));
        assert.isTrue(wake.admitted);
        const snap = yield* broker.snapshot;
        assert.equal(snap!.batchUsed, 4);
        assert.equal(snap!.queueDepth, 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerWithOptions({
            policy: resolveHostAdmissionPolicy({ os: "darwin", machineKind: "laptop" }),
          }).pipe(Layer.provideMerge(TestClock.layer())),
        ),
      ),
  );

  it.effect("does not let scheduled wakes fill the batch cap and start a cooldown", () =>
    Effect.gen(function* () {
      const broker = yield* HostStartAdmissionBroker;
      for (let i = 1; i <= 8; i++) {
        assert.isTrue((yield* broker.tryAdmit(makeRunRequest(i, "scheduled_wake"))).admitted);
      }
      assert.equal((yield* broker.snapshot)!.batchUsed, 0);
      for (let i = 11; i <= 14; i++) {
        assert.isTrue((yield* broker.tryAdmit(makeRunRequest(i))).admitted);
      }
      assert.isFalse((yield* broker.tryAdmit(makeRunRequest(15))).admitted);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerWithOptions({
          policy: resolveHostAdmissionPolicy({ os: "darwin", machineKind: "laptop" }),
        }).pipe(Layer.provideMerge(TestClock.layer())),
      ),
    ),
  );

  it.effect("ignores reserved worker capacity but still tracks the wake in flight", () =>
    Effect.gen(function* () {
      const broker = yield* HostStartAdmissionBroker;
      const worker = yield* broker.tryAdmit({
        ...makeRunRequest(1),
        trackInFlight: true,
        maxConcurrentWorkerStarts: 1,
      });
      assert.isTrue(worker.admitted);

      const second = yield* broker.tryAdmit({
        ...makeRunRequest(2),
        trackInFlight: true,
        maxConcurrentWorkerStarts: 1,
      });
      assert.isFalse(second.admitted);
      if (!second.admitted) {
        assert.equal(second.status.reason, "reserved_capacity");
        const snapshot = yield* broker.snapshot;
        assert.equal(snapshot?.state, "held");
        assert.equal(snapshot?.holdReason, second.status.reason);
        assert.equal(snapshot?.nextEligibleAt, second.status.nextEligibleAt);
        assert.equal(snapshot?.queueDepth, 1);
      }

      const wake = yield* broker.tryAdmit({
        ...makeRunRequest(3, "scheduled_wake"),
        trackInFlight: true,
        maxConcurrentWorkerStarts: 1,
      });
      assert.isTrue(wake.admitted);
      assert.equal((yield* broker.snapshot)!.activeStarts, 2);
      if (wake.admitted) yield* wake.release;
      assert.equal((yield* broker.snapshot)!.activeStarts, 1);
      assert.equal((yield* broker.snapshot)?.holdReason, "reserved_capacity");
      if (worker.admitted) yield* worker.release;
      assert.equal((yield* broker.snapshot)?.state, "open");
      assert.isUndefined(yield* broker.getHoldStatus(makeRunRequest(2)));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerWithOptions({
          policy: resolveHostAdmissionPolicy({ os: "linux", machineKind: "cloud" }),
        }).pipe(Layer.provideMerge(TestClock.layer())),
      ),
    ),
  );

  it.effect("holds a scheduled wake for a macOS swap hold and logs how long it waited", () => {
    const logged: Array<{ message: string; fields: Record<string, unknown> }> = [];
    return Effect.gen(function* () {
      const broker = yield* HostStartAdmissionBroker;
      yield* broker.recordSwapSample(200);
      const held = yield* broker.tryAdmit(makeRunRequest(1, "scheduled_wake"));
      assert.isFalse(held.admitted);
      if (!held.admitted) assert.equal(held.status.reason, "macos_swap_hold");

      // A second look while still held does not repeat the held log.
      yield* TestClock.adjust("10 seconds");
      assert.isFalse((yield* broker.tryAdmit(makeRunRequest(1, "scheduled_wake"))).admitted);

      yield* TestClock.adjust("20 seconds");
      assert.isTrue((yield* broker.tryAdmit(makeRunRequest(1, "scheduled_wake"))).admitted);

      assert.deepEqual(
        logged.map(({ message, fields }) => [message, fields.reason ?? fields.waitedMs]),
        [
          ["scheduled-task.host-admission-held", "macos_swap_hold"],
          ["scheduled-task.host-admission-admitted", 30_000],
        ],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerWithOptions({
          policy: resolveHostAdmissionPolicy({ os: "darwin", machineKind: "mac-mini" }),
        }).pipe(
          Layer.provideMerge(TestClock.layer()),
          Layer.provideMerge(
            Logger.layer([
              Logger.make(({ message }) => {
                if (
                  Array.isArray(message) &&
                  typeof message[0] === "string" &&
                  message[0].startsWith("scheduled-task.host-admission-")
                ) {
                  logged.push({
                    message: message[0],
                    fields: message[1] as Record<string, unknown>,
                  });
                }
              }),
            ]),
          ),
        ),
      ),
    );
  });
});

describe("HostStartAdmissionBroker load hold", () => {
  /** 16 CPUs, so 24 is 150%, 32 is 200% and 40 is 250%. */
  const loadSample = (load1: number, cpuPercent: number | null = 40, ioPercent = 0) => ({
    logicalCpus: 16,
    load1,
    congestion: { kind: "pressure" as const, cpuPercent, ioPercent },
  });
  const withLoad = <A, E>(
    initial: HostLoad.HostLoadSample | null,
    body: (
      broker: HostStartAdmissionBrokerService,
      setLoad: (sample: HostLoad.HostLoadSample | null) => Effect.Effect<void>,
    ) => Effect.Effect<A, E>,
    policy = resolveHostAdmissionPolicy({ os: "linux" }),
  ) =>
    Effect.gen(function* () {
      const load = yield* Ref.make(initial);
      return yield* Effect.flatMap(HostStartAdmissionBroker, (broker) =>
        body(broker, (sample) => Ref.set(load, sample)),
      ).pipe(
        Effect.provide(
          layerWithOptions({
            policy,
            sampleHostLoad: Ref.get(load),
            sampleSwapMiBPerSec: Effect.succeed(0),
          }),
        ),
      );
    });

  it.effect("holds only new agents from 200%, says why, and resumes at 150%", () =>
    withLoad(loadSample(32), (broker, setLoad) =>
      Effect.gen(function* () {
        const held = yield* broker.tryAdmit(makeRunRequest(1));
        assert.isFalse(held.admitted);
        if (!held.admitted) {
          // Released clients reject an unknown reason, so the wire keeps a known one.
          assert.equal(held.status.reason, "batch_cooldown");
          assert.deepEqual(held.status.hostLoad, {
            mode: "enforce",
            held: true,
            slowPercent: 150,
            holdPercent: 200,
            loadPercent: 200,
            logicalCpus: 16,
            cpuPressurePercent: 40,
            ioPressurePercent: 0,
          });
          assert.include(held.status.detail, "200% of 16 CPUs");
          assert.include(held.status.detail, held.status.nextEligibleAt);
        }
        const snapshot = yield* broker.snapshot;
        assert.equal(snapshot?.state, "held");
        assert.isTrue(snapshot?.hostLoad?.held);
        assert.equal(snapshot?.queueDepth, 1);

        for (const lane of ["owner_input", "control", "scheduled_wake"] as const) {
          assert.isTrue((yield* broker.tryAdmit(makeRunRequest(50, lane))).admitted);
        }
        assert.isTrue(
          (yield* broker.tryAdmit({ ...makeRunRequest(51), continuesWork: true })).admitted,
        );

        // Below 200% but above 150%: still held, however long it lasts. Its status keeps up.
        yield* setLoad(loadSample(25));
        for (let minute = 0; minute < 30; minute++) {
          yield* TestClock.adjust("30 seconds");
          assert.isFalse((yield* broker.tryAdmit(makeRunRequest(1))).admitted);
        }
        yield* setLoad(loadSample(28));
        yield* TestClock.adjust("5 seconds");
        const status = yield* broker.getHoldStatus(makeRunRequest(1));
        assert.equal(status?.hostLoad?.loadPercent, 175);

        yield* setLoad(loadSample(24));
        const waiter = yield* broker
          .awaitAdmit(makeRunRequest(1))
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("15 seconds");
        yield* yield* Fiber.join(waiter);
        assert.equal((yield* broker.snapshot)?.queueDepth, 0);
      }),
    ),
  );

  it.effect("holds from 100% on a laptop while its CPUs are busy, and slows from 80%", () => {
    const mac = (load1: number, cpuPercent: number | null) => ({
      logicalCpus: 10,
      load1,
      congestion: { kind: "cpu_busy" as const, cpuPercent },
    });
    return withLoad(
      mac(10, 95),
      (broker, setLoad) =>
        Effect.gen(function* () {
          const held = yield* broker.tryAdmit(makeRunRequest(1));
          assert.isFalse(held.admitted);
          if (!held.admitted) assert.equal(held.status.hostLoad?.cpuBusyPercent, 95);

          // Load from swapping, with idle CPUs, is not CPU demand.
          yield* setLoad(mac(12, 15));
          yield* TestClock.adjust("10 seconds");
          assert.isTrue((yield* broker.tryAdmit(makeRunRequest(1))).admitted);

          yield* setLoad(mac(8, 95));
          yield* TestClock.adjust("70 seconds");
          assert.isTrue((yield* broker.tryAdmit(makeRunRequest(2))).admitted);
          assert.isFalse((yield* broker.tryAdmit(makeRunRequest(3))).admitted);
        }),
      resolveHostAdmissionPolicy({ os: "darwin", machineKind: "laptop" }),
    );
  });

  it.effect("starts one agent every 15 seconds between the slow and hold lines, in order", () =>
    withLoad(loadSample(25), (broker) =>
      Effect.gen(function* () {
        const order: Array<number> = [];
        const waiters = [];
        for (let i = 1; i <= 4; i++) {
          waiters.push(
            yield* broker.awaitAdmit(makeRunRequest(i)).pipe(
              Effect.tap(() => Effect.sync(() => order.push(i))),
              Effect.forkChild({ startImmediately: true }),
            ),
          );
        }
        assert.deepEqual(order, [1]);
        yield* TestClock.adjust("14 seconds");
        assert.deepEqual(order, [1]);
        yield* TestClock.adjust("1 second");
        assert.deepEqual(order, [1, 2]);
        // A newcomer cannot take the turn of an agent that waited longer.
        const newcomer = yield* broker.tryAdmit(makeRunRequest(9));
        assert.isFalse(newcomer.admitted);
        if (!newcomer.admitted) assert.include(newcomer.status.detail, "at most one every 15s");
        yield* TestClock.adjust("60 seconds");
        assert.deepEqual(order, [1, 2, 3, 4]);
        yield* Effect.forEach(waiters, Fiber.join, { discard: true });
      }),
    ),
  );

  it.effect("releases a queue one agent every 15 seconds, and stops when the load returns", () =>
    withLoad(loadSample(32), (broker, setLoad) =>
      Effect.gen(function* () {
        const attempt = Effect.fnUntraced(function* (ids: ReadonlyArray<number>) {
          const admitted: Array<number> = [];
          for (const id of ids) {
            const decision = yield* broker.tryAdmit(makeRunRequest(id));
            if (decision.admitted && !decision.alreadyAdmitted) admitted.push(id);
          }
          return admitted;
        });
        const all = Array.from({ length: 30 }, (_, index) => index + 1);
        assert.deepEqual(yield* attempt(all), []);

        // Even a quiet host releases one at a time, longest wait first. Asking last first changes nothing.
        yield* setLoad(loadSample(2));
        yield* TestClock.adjust("30 seconds");
        assert.deepEqual(yield* attempt([99, ...all.toReversed()]), [1]);
        const held = yield* broker.tryAdmit(makeRunRequest(30));
        if (!held.admitted) assert.include(held.status.detail, "at most one every 15s");
        yield* TestClock.adjust("10 seconds");
        assert.deepEqual(yield* attempt(all), []);
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* attempt(all), [2]);

        // Those two turned out heavy: the full hold returns instead of releasing more.
        yield* setLoad(loadSample(34));
        yield* TestClock.adjust("30 seconds");
        assert.deepEqual(yield* attempt(all), []);
        assert.include((yield* broker.snapshot)?.detail ?? "", "overloaded");
      }),
    ),
  );

  it.effect("holds on a Mac until memory pressure has been normal for 60 seconds", () => {
    const mac = (memoryLevel: number | null) => ({
      logicalCpus: 10,
      load1: 2,
      congestion: { kind: "cpu_busy" as const, cpuPercent: 20 },
      memoryLevel,
    });
    return withLoad(
      mac(2),
      (broker, setLoad) =>
        Effect.gen(function* () {
          const held = yield* broker.tryAdmit(makeRunRequest(1));
          assert.isFalse(held.admitted);
          if (!held.admitted) {
            assert.isTrue(held.status.hostLoad?.memoryHeld);
            assert.equal(held.status.hostLoad?.memoryPressureLevel, 2);
            assert.include(held.status.detail, "memory pressure");
          }

          // Normal, then critical again: the 60 seconds start over. A failed read ends nothing early.
          yield* setLoad(mac(1));
          yield* TestClock.adjust("50 seconds");
          assert.isFalse((yield* broker.tryAdmit(makeRunRequest(1))).admitted);
          yield* setLoad(mac(4));
          yield* TestClock.adjust("5 seconds");
          assert.isFalse((yield* broker.tryAdmit(makeRunRequest(1))).admitted);
          yield* setLoad(mac(null));
          yield* TestClock.adjust("55 seconds");
          assert.isFalse((yield* broker.tryAdmit(makeRunRequest(1))).admitted);
          yield* TestClock.adjust("5 seconds");
          assert.isTrue((yield* broker.tryAdmit(makeRunRequest(1))).admitted);
        }),
      resolveHostAdmissionPolicy({ os: "darwin", machineKind: "mac-mini" }),
    );
  });

  it.effect("starts work when load is unreadable", () =>
    withLoad(null, (broker) =>
      Effect.gen(function* () {
        assert.isTrue((yield* broker.tryAdmit(makeRunRequest(1))).admitted);
        assert.isNull((yield* broker.snapshot)?.hostLoad?.loadPercent);
      }),
    ),
  );

  it.effect("only logs in record mode, and reads no load when off", () => {
    const messages: Array<string> = [];
    const logger = Logger.make<unknown, void>(({ message }) => {
      messages.push(String(Array.isArray(message) ? message[0] : message));
    });
    const wouldHold = () =>
      messages.filter((message) => message === "host-start-admission.load-would-hold").length;
    return withLoad(loadSample(40), (broker) =>
      Effect.gen(function* () {
        const waiter = yield* broker
          .awaitAdmit(makeRunRequest(1))
          .pipe(Effect.forkChild({ startImmediately: true }));
        assert.equal(wouldHold(), 0);

        // The change wakes the held agent at once.
        const record = yield* broker.setMode({
          mode: "custom",
          custom: { loadHoldMode: "record" },
        });
        assert.equal(record.state, "open");
        assert.isFalse(record.hostLoad?.held);
        assert.equal(record.hostLoad?.loadPercent, 250);
        yield* yield* Fiber.join(waiter);
        assert.isTrue((yield* broker.tryAdmit(makeRunRequest(2))).admitted);
        assert.equal(wouldHold(), 2);

        const off = yield* broker.setMode({ mode: "custom", custom: { loadHoldMode: "off" } });
        assert.isNull(off.hostLoad?.loadPercent);
        assert.isTrue((yield* broker.tryAdmit(makeRunRequest(3))).admitted);
        assert.equal(wouldHold(), 2);
      }),
    ).pipe(Effect.provide(Logger.layer([logger])));
  });

  it.effect("judges waiting agents by new limits at once, and refuses a slow line above hold", () =>
    withLoad(loadSample(33), (broker) =>
      Effect.gen(function* () {
        const waiter = yield* broker
          .awaitAdmit(makeRunRequest(1))
          .pipe(Effect.forkChild({ startImmediately: true }));
        const raised = yield* broker.setMode({ mode: "custom", custom: { loadHoldPercent: 240 } });
        assert.equal(raised.hostLoad?.holdPercent, 240);
        yield* yield* Fiber.join(waiter);

        const lowered = yield* broker.setMode({ mode: "custom", custom: { loadHoldPercent: 120 } });
        assert.equal(lowered.hostLoad?.slowPercent, 120);

        for (const custom of [
          { loadHoldPercent: 20 },
          { loadSlowPercent: 210 },
          { loadSlowPercent: 130, loadHoldPercent: 120 },
        ]) {
          const error = yield* broker.setMode({ mode: "custom", custom }).pipe(Effect.flip);
          assert.equal(error._tag, "HostStartAdmissionConfigError");
        }
      }),
    ),
  );
});

describe("HostStartAdmissionBroker live mode switching", () => {
  it.effect(
    "starts in standard mode, switches live to fast/custom without restart, and wakes held starts",
    () =>
      Effect.gen(function* () {
        const broker = yield* HostStartAdmissionBroker;

        const initial = yield* broker.snapshot;
        assert.isDefined(initial);
        assert.equal(initial!.mode, "standard");
        assert.equal(initial!.profile, "linux");
        assert.equal(initial!.batchCap, 10);
        assert.equal(initial!.cooldownMs, 10_000);
        assert.equal(initial!.defaultBatchCap, 10);
        assert.equal(initial!.defaultCooldownMs, 10_000);
        assert.equal(initial!.fastBatchCap, 20);
        assert.equal(initial!.fastCooldownMs, 5_000);

        // Fill standard batch (10/10) so the 11th worker start enters cooldown.
        for (let i = 1; i <= 10; i++) {
          const decision = yield* broker.tryAdmit({
            key: `run:std-${i}`,
            threadId: `thread:std-${i}` as ThreadId,
            runId: `run:std-${i}` as RunId,
            lane: "worker_launch",
          });
          assert.isTrue(decision.admitted);
        }

        const held11 = yield* broker.tryAdmit({
          key: "run:std-11",
          threadId: "thread:std-11" as ThreadId,
          runId: "run:std-11" as RunId,
          lane: "worker_launch",
        });
        assert.isFalse(held11.admitted);
        if (!held11.admitted) {
          assert.equal(held11.status.mode, "standard");
          assert.equal(held11.status.reason, "batch_cooldown");
        }

        // Start a fiber awaiting admission during cooldown.
        const woke = yield* Deferred.make<boolean>();
        yield* broker
          .awaitAdmit({
            key: "run:std-11",
            threadId: "thread:std-11" as ThreadId,
            runId: "run:std-11" as RunId,
            lane: "worker_launch",
          })
          .pipe(Effect.andThen(Deferred.succeed(woke, true)), Effect.forkScoped);
        yield* Effect.yieldNow;

        // Switching to fast mode live doubles batchCap to 20 and halves cooldownMs to 5000,
        // immediately clearing cooldown and waking the waiting fiber without advancing the clock!
        const fastSnap = yield* broker.setMode({ mode: "fast" });
        assert.equal(fastSnap.mode, "fast");
        assert.equal(fastSnap.batchCap, 20);
        assert.equal(fastSnap.cooldownMs, 5_000);
        assert.equal(fastSnap.state, "open");

        const didWake = yield* Deferred.await(woke);
        assert.isTrue(didWake);

        // Switch to custom mode with 30/batch and 2000ms cooldown.
        const customSnap = yield* broker.setMode({
          mode: "custom",
          custom: { batchCap: 30, cooldownMs: 2_000 },
        });
        assert.equal(customSnap.mode, "custom");
        assert.equal(customSnap.batchCap, 30);
        assert.equal(customSnap.cooldownMs, 2_000);
        assert.deepEqual(customSnap.custom, { batchCap: 30, cooldownMs: 2_000 });

        // Rejects custom payload when mode is not custom, and rejects out-of-range values.
        const mismatchErr = yield* broker
          .setMode({ mode: "fast", custom: { batchCap: 25 } })
          .pipe(Effect.flip);
        assert.equal(mismatchErr._tag, "HostStartAdmissionConfigError");

        const boundsErr = yield* broker
          .setMode({ mode: "custom", custom: { batchCap: 500 } })
          .pipe(Effect.flip);
        assert.equal(boundsErr._tag, "HostStartAdmissionConfigError");

        // Switching back to standard restores defaults (10/batch, 10s cooldown).
        const backToStandard = yield* broker.setMode({ mode: "standard" });
        assert.equal(backToStandard.mode, "standard");
        assert.equal(backToStandard.batchCap, 10);
        assert.equal(backToStandard.cooldownMs, 10_000);
        assert.isNull(backToStandard.custom);
      }).pipe(
        Effect.provide(
          layerWithOptions({
            policy: resolveHostAdmissionPolicy({ os: "linux" }),
          }),
        ),
      ),
  );
});

describe("HostStartAdmissionBroker swap sampler", () => {
  it.effect("keeps sampling after a sample inherits an interrupt, until shutdown", () =>
    Effect.gen(function* () {
      let samples = 0;
      const brokerLayer = layerWithOptions({
        policy: resolveHostAdmissionPolicy({ os: "darwin", machineKind: "mac-mini" }),
        sampleSwapMiBPerSec: Effect.suspend(() =>
          ++samples === 1
            ? Effect.interrupt
            : Effect.succeed(HOST_ADMISSION_MACOS_SWAP_HOLD_THRESHOLD_MIB_PER_SEC * 2),
        ),
        swapSampleIntervalMs: 5_000,
      });
      yield* Effect.gen(function* () {
        const broker = yield* HostStartAdmissionBroker;
        yield* TestClock.adjust("0 millis");
        assert.equal(samples, 1);
        yield* TestClock.adjust("5 seconds");
        assert.equal(samples, 2);
        assert.isFalse((yield* broker.tryAdmit(makeRunRequest(1))).admitted);
      }).pipe(Effect.provide(brokerLayer));
      const stopped = samples;
      yield* TestClock.adjust("10 minutes");
      assert.equal(samples, stopped);
    }),
  );
});

describe("HostLoad", () => {
  const shared = { loadSlowPercent: 150, loadHoldPercent: 200 };

  const sample = (percent: number, congestion: HostLoad.CongestionEvidence) => ({
    logicalCpus: 16,
    load1: (percent * 16) / 100,
    congestion,
  });
  const pressure = (
    cpuPercent: number | null,
    ioPercent: number | null,
  ): HostLoad.CongestionEvidence => ({
    kind: "pressure",
    cpuPercent,
    ioPercent,
  });

  describe("loadBand", () => {
    const band = (
      percent: number,
      evidence: HostLoad.CongestionEvidence,
      previous: HostLoad.LoadBand = "open",
    ) => HostLoad.loadBand(sample(percent, evidence), previous, shared);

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

    it("does not hold agents for a CI burst until 250%", () => {
      const agents = (cpuPercent: number) => ({ kind: "agents_pressure" as const, cpuPercent });
      assert.equal(band(249, agents(5)), "open");
      assert.equal(band(200, agents(40)), "held");
      assert.equal(band(250, agents(0)), "held");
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
        HostLoad.hasRoomForStart({
          sample: { logicalCpus: 1, load1: 0.5, congestion: pressure(40, 0) },
          band: "open",
          limits: { loadSlowPercent: 80, loadHoldPercent: 100 },
          recentStartAgesMs,
          ahead: 0,
          waiting: false,
        });
      assert.isTrue(room([]));
      assert.isFalse(room([0]));
      assert.isTrue(room([60_000]));
    });

    it("keeps starts below the 250% ceiling when nothing is congested", () => {
      const room = (percent: number) =>
        HostLoad.hasRoomForStart({
          sample: sample(percent, pressure(0, 0)),
          band: "open",
          limits: shared,
          recentStartAgesMs: [0],
          ahead: 0,
          waiting: false,
        });
      assert.isTrue(room(230));
      assert.isFalse(room(245));
    });
  });

  describe("makeSampler", () => {
    const cpu = (idle: number, user: number) => ({
      times: { user, nice: 0, sys: 0, idle, irq: 0 },
    });

    it.effect("pairs Mac load with how busy the CPUs were since the last reading", () => {
      let ticks = { idle: 0, user: 0 };
      let cpuReads = 0;
      return Effect.gen(function* () {
        const read = yield* HostLoad.makeSampler("darwin");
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
          memoryLevel: 2,
        });
        assert.equal(cpuReads, 2);

        ticks = { idle: 85, user: 115 };
        yield* TestClock.adjust("10 seconds");
        const second = yield* read!;
        assert.deepEqual(second?.congestion, { kind: "cpu_busy", cpuPercent: 90 });
        assert.equal(cpuReads, 3);
      }).pipe(
        Effect.provide(NativeTelemetryClient.layerTest({ memoryPressureLevel: Effect.succeed(2) })),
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

    it.effect("reads the agents' own pressure where that cgroup exists, else the host's", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = `${yield* fs.makeTempDirectoryScoped()}/cpu.pressure`;
        const read = yield* HostLoad.makeSampler("linux", path);
        assert.equal((yield* read!)?.congestion.kind, "pressure");
        yield* fs.writeFileString(path, "some avg10=9.00 avg60=31.50 avg300=2.00 total=1\n");
        assert.deepEqual((yield* read!)?.congestion, {
          kind: "agents_pressure",
          cpuPercent: 31.5,
        });
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.effect("has no reading on Windows, which reports a zero load average", () =>
      Effect.gen(function* () {
        assert.isUndefined(yield* HostLoad.makeSampler("win32"));
      }),
    );
  });
});

describe("HostStartAdmissionBroker holds across a clock change", () => {
  const HOUR_MS = 60 * 60_000;
  const mac = (memoryLevel: number) => ({
    logicalCpus: 10,
    load1: 2,
    congestion: { kind: "cpu_busy" as const, cpuPercent: 20 },
    memoryLevel,
  });
  const withMemoryLevel = <A, E>(
    body: (
      broker: HostStartAdmissionBrokerService,
      setMemoryLevel: (level: number) => Effect.Effect<void>,
    ) => Effect.Effect<A, E>,
  ) =>
    Effect.suspend(() => {
      let sample = mac(1);
      return Effect.flatMap(HostStartAdmissionBroker, (broker) =>
        body(broker, (level) => Effect.sync(() => void (sample = mac(level)))),
      ).pipe(
        Effect.provide(
          layerWithOptions({
            policy: resolveHostAdmissionPolicy({ os: "darwin", machineKind: "mac-mini" }),
            sampleHostLoad: Effect.sync(() => sample),
            sampleSwapMiBPerSec: Effect.succeed(0),
          }),
        ),
      );
    });
  /** Moves the wall clock only. Going back leaves the test clock's monotonic time alone. */
  const setWallClockBack = TestClock.adjust(-HOUR_MS);

  it.effect("ends a memory hold 60 seconds after pressure when the clock is set back", () =>
    withMemoryLevel((broker, setMemoryLevel) =>
      Effect.gen(function* () {
        yield* setMemoryLevel(2);
        assert.isFalse((yield* broker.tryAdmit(makeRunRequest(1))).admitted);

        yield* setMemoryLevel(1);
        yield* setWallClockBack;
        yield* TestClock.adjust("50 seconds");
        const held = yield* broker.tryAdmit(makeRunRequest(1));
        assert.isFalse(held.admitted);
        if (!held.admitted) {
          // Callers compare the next check with the wall clock as it is now.
          const nextCheck = DateTime.add(yield* DateTime.now, { seconds: 15 });
          assert.equal(held.wakeAtMs, DateTime.toEpochMillis(nextCheck));
          assert.equal(held.status.nextEligibleAt, DateTime.formatIso(nextCheck));
        }
        yield* TestClock.adjust("10 seconds");
        assert.isTrue((yield* broker.tryAdmit(makeRunRequest(1))).admitted);
      }),
    ),
  );

  it.effect("ends a batch cooldown on time after the clock is set back", () =>
    withMemoryLevel((broker) =>
      Effect.gen(function* () {
        for (let index = 1; index <= HOST_ADMISSION_MAC_MINI_BATCH_CAP; index += 1) {
          assert.isTrue(
            (yield* broker.tryAdmit({ ...makeRunRequest(index), continuesWork: true })).admitted,
          );
        }
        const next = { ...makeRunRequest(99), continuesWork: true };
        assert.isFalse((yield* broker.tryAdmit(next)).admitted);
        yield* setWallClockBack;
        yield* TestClock.adjust(HOST_ADMISSION_BATCH_COOLDOWN_MS);
        assert.isTrue((yield* broker.tryAdmit(next)).admitted);
      }),
    ),
  );

  it.effect("names the hold only for the run that is held, until it starts or is stopped", () =>
    withMemoryLevel((broker, setMemoryLevel) =>
      Effect.gen(function* () {
        const held = makeRunRequest(1);
        const stopped = makeRunRequest(2);
        const running = { ...makeRunRequest(3), continuesWork: true };
        // Another run of the held thread, such as the one that replaced it.
        const replacement = RunId.make("run:r-1-replacement");
        yield* setMemoryLevel(2);
        assert.isFalse((yield* broker.tryAdmit(held)).admitted);
        assert.isFalse((yield* broker.tryAdmit(stopped)).admitted);
        // A hold that names no run, such as an agent pool's, belongs to no run.
        assert.isFalse(
          (yield* broker.tryAdmit({
            key: "pool:slot-1",
            threadId: running.threadId,
            lane: "worker_launch",
          })).admitted,
        );
        assert.isTrue((yield* broker.tryAdmit(running)).admitted);

        assert.isTrue((yield* broker.heldRunStatus(held.runId))?.hostLoad?.memoryHeld);
        assert.isUndefined(yield* broker.heldRunStatus(running.runId));
        assert.isUndefined(yield* broker.heldRunStatus(replacement));

        yield* broker.cancelHeld({ runId: stopped.runId });
        assert.isUndefined(yield* broker.heldRunStatus(stopped.runId));
        assert.isDefined(yield* broker.heldRunStatus(held.runId));

        yield* setMemoryLevel(1);
        yield* TestClock.adjust("60 seconds");
        assert.isTrue((yield* broker.tryAdmit(held)).admitted);
        assert.isUndefined(yield* broker.heldRunStatus(held.runId));
      }),
    ),
  );

  it.effect("adds the run's hold to the host state only when a client asks about a run", () =>
    withMemoryLevel((broker, setMemoryLevel) =>
      Effect.gen(function* () {
        const held = makeRunRequest(1);
        yield* setMemoryLevel(2);
        assert.isFalse((yield* broker.tryAdmit(held)).admitted);

        const parked = RunId.make("run:parked");
        const startHold = { blocker: "subagents", waits: true };
        const readStartHold = (runId: RunId) =>
          Effect.succeed(runId === parked ? startHold : undefined);
        const answerFor = (runId: RunId) =>
          readHostStartAdmission(broker, { runId }, readStartHold);
        assert.deepEqual((yield* answerFor(parked))?.runHold?.startHold, startHold);
        assert.isTrue((yield* answerFor(held.runId))?.runHold?.hostLoad?.memoryHeld);
        // The host is held for this run too, but the run itself is not waiting.
        const other = yield* answerFor(RunId.make("run:r-2"));
        assert.equal(other?.state, "held");
        assert.isNull(other?.runHold);
        assert.notProperty(yield* readHostStartAdmission(broker, {}, readStartHold), "runHold");
      }),
    ),
  );
});
