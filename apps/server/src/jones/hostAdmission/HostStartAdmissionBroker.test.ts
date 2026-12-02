import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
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
  resolveHostAdmissionPolicy,
} from "./HostStartAdmissionBroker.ts";

const makeRunRequest = (
  index: number,
  lane: "worker_launch" | "owner_input" | "control" = "worker_launch",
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
    });
    assert.deepEqual(resolveHostAdmissionPolicy({ os: "darwin", machineKind: "mac-mini" }), {
      profile: "macos_mini",
      batchCap: HOST_ADMISSION_MAC_MINI_BATCH_CAP,
      cooldownMs: HOST_ADMISSION_BATCH_COOLDOWN_MS,
      swapHoldEnabled: true,
      swapWindowMs: HOST_ADMISSION_MACOS_SWAP_WINDOW_MS,
      swapThresholdMiBPerSec: HOST_ADMISSION_MACOS_SWAP_HOLD_THRESHOLD_MIB_PER_SEC,
      swapRecheckMs: HOST_ADMISSION_MACOS_SWAP_RECHECK_MS,
    });
    assert.deepEqual(resolveHostAdmissionPolicy({ os: "linux", machineKind: "cloud" }), {
      profile: "linux",
      batchCap: HOST_ADMISSION_LINUX_BATCH_CAP,
      cooldownMs: HOST_ADMISSION_BATCH_COOLDOWN_MS,
      swapHoldEnabled: false,
      swapWindowMs: HOST_ADMISSION_MACOS_SWAP_WINDOW_MS,
      swapThresholdMiBPerSec: HOST_ADMISSION_MACOS_SWAP_HOLD_THRESHOLD_MIB_PER_SEC,
      swapRecheckMs: HOST_ADMISSION_MACOS_SWAP_RECHECK_MS,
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
        yield* outbox.notifyAvailable(2);

        const priorityStarted = [yield* Queue.take(started), yield* Queue.take(started)].toSorted();
        assert.deepEqual(priorityStarted, ["owner-input", "stop-control"]);

        // Release owner input, stop, and the first 4 worker starts (completing batch 1 of 4)
        yield* Deferred.succeed(gate("owner-input"), undefined);
        yield* Deferred.succeed(gate("stop-control"), undefined);
        for (const id of firstTwo) yield* Deferred.succeed(gate(id), undefined);

        yield* TestClock.adjust("300 millis");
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

  it.effect(
    "classifies owner messages as owner_input and agent/delegated/scheduled as worker_launch",
    () =>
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
          lane: "worker_launch",
        });
      }),
  );
});
