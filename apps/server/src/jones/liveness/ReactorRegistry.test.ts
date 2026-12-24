import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { forkParked, ServerActivation } from "../../serverActivation.ts";
import { keepRunning } from "./keepRunning.ts";
import {
  LIVENESS_RECOVERY_CODE,
  RESTART_BACKOFF_CAP_MS,
  ReactorId,
  ReactorRegistrationError,
  ReactorRegistry,
  layer,
  layerWith,
  make,
  reactorRequirements,
  restartDelayMs,
  type ReactorForker,
  type ReactorSpec,
} from "./ReactorRegistry.ts";

// Forks in the caller's scope at once: no activation gate, so TestClock alone drives time.
const forkNow: ReactorForker = (supervisor) => Effect.forkScoped(supervisor).pipe(Effect.asVoid);
const makeRegistry = ReactorRegistry.pipe(Effect.provide(layerWith({ fork: forkNow })));

const BEAT_MS = 1_000;
const spec = (id: string, overrides: Partial<ReactorSpec> = {}): ReactorSpec => ({
  id: ReactorId.make(id),
  serves: ["delegated_task"],
  mode: "event",
  beatEveryMs: BEAT_MS,
  restart: "supervised",
  ...overrides,
});

// Lets forked supervisors run until they suspend.
const settle = Effect.gen(function* () {
  for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
});

const healthOf = (registry: Effect.Success<typeof makeRegistry>, id: string) =>
  registry.health().pipe(Effect.map((all) => all.find((reactor) => reactor.id === id)!));

describe("ReactorRegistry.assertBooted", () => {
  it.effect("reports a required reactor nothing forked as RC-16 and its kinds unknown", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      yield* registry.fork(spec("dependency-reactor"), Effect.never);
      yield* settle;
      const assertion = yield* registry.assertBooted([
        { reactorId: ReactorId.make("dependency-reactor"), kinds: ["delegated_task"] },
        { reactorId: ReactorId.make("ci-watch"), kinds: ["pr_merge", "pr_checks"] },
      ]);
      assert.deepStrictEqual(assertion, {
        booted: false,
        findings: [
          {
            recoveryCode: "RC-16",
            reactorId: ReactorId.make("ci-watch"),
            reason: "not_forked",
            kinds: ["pr_checks", "pr_merge"],
          },
        ],
        unknownKinds: ["pr_checks", "pr_merge"],
      });
      // Every later sweep keeps checking the requirement.
      const sweep = yield* registry.sweep();
      assert.isTrue(sweep.bootAsserted);
      assert.deepStrictEqual(
        sweep.findings.map((finding) => [finding.reactorId, finding.reason]),
        [["ci-watch", "not_forked"]],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("reports a reactor parked behind activation as not started until it runs", () =>
    Effect.gen(function* () {
      const activation = yield* Deferred.make<void>();
      // The production layer forks with forkParked, which waits for ServerActivation.
      const registry = yield* ReactorRegistry.pipe(Effect.provide(layer));
      yield* registry
        .fork(spec("parked", { serves: ["owner_question"] }), Effect.never)
        .pipe(Effect.provideService(ServerActivation, Deferred.await(activation)));
      yield* settle;
      const required = [{ reactorId: ReactorId.make("parked"), kinds: ["guard_hold" as const] }];
      const before = yield* registry.assertBooted(required);
      assert.isFalse(before.booted);
      assert.deepStrictEqual(before.findings, [
        {
          recoveryCode: "RC-16",
          reactorId: ReactorId.make("parked"),
          reason: "not_started",
          kinds: ["owner_question", "guard_hold"],
        },
      ]);
      assert.strictEqual((yield* healthOf(registry, "parked")).state, "unstarted");

      yield* Deferred.succeed(activation, undefined);
      yield* settle;
      assert.deepStrictEqual(yield* registry.assertBooted(required), {
        booted: true,
        findings: [],
        unknownKinds: [],
      });
      assert.strictEqual((yield* healthOf(registry, "parked")).state, "running");
    }).pipe(Effect.scoped),
  );

  it.effect("clears a sweep's boot finding once the missing reactor is registered", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      yield* registry.assertBooted([{ reactorId: ReactorId.make("late"), kinds: ["goal"] }]);
      assert.lengthOf((yield* registry.sweep()).findings, 1);
      yield* registry.fork(spec("late"), Effect.never);
      yield* settle;
      assert.deepStrictEqual((yield* registry.sweep()).findings, []);
    }).pipe(Effect.scoped),
  );

  it.effect("has not asserted boot until asked, and passes with no requirements", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      assert.isFalse((yield* registry.sweep()).bootAsserted);
      assert.deepStrictEqual(yield* registry.assertBooted([]), {
        booted: true,
        findings: [],
        unknownKinds: [],
      });
    }),
  );

  it("merges the reactors obligation sources name into one requirement each", () => {
    assert.deepStrictEqual(
      reactorRequirements([
        { kinds: ["pr_merge", "pr_checks"], reactors: [ReactorId.make("watch")] },
        { kinds: ["delegated_task"], reactors: [ReactorId.make("tasks"), ReactorId.make("watch")] },
        { kinds: ["pr_checks"], reactors: [] },
      ]),
      [
        { reactorId: ReactorId.make("tasks"), kinds: ["delegated_task"] },
        { reactorId: ReactorId.make("watch"), kinds: ["delegated_task", "pr_checks", "pr_merge"] },
      ],
    );
  });
});

describe("ReactorRegistry heartbeats", () => {
  it.effect("is stale one millisecond after three missed beats, and a beat clears it", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      yield* registry.fork(spec("beating", { serves: ["pr_checks"] }), Effect.never);
      yield* settle;
      yield* TestClock.adjust(3 * BEAT_MS);
      assert.deepInclude(yield* healthOf(registry, "beating"), {
        state: "running",
        missedBeats: 3,
        recoveryCode: null,
      });
      assert.deepStrictEqual((yield* registry.sweep()).findings, []);

      yield* TestClock.adjust(1);
      assert.deepInclude(yield* healthOf(registry, "beating"), {
        state: "stale",
        missedBeats: 3,
        recoveryCode: LIVENESS_RECOVERY_CODE,
      });
      assert.deepStrictEqual((yield* registry.sweep()).findings, [
        {
          recoveryCode: "RC-16",
          reactorId: ReactorId.make("beating"),
          reason: "missed_beats",
          kinds: ["pr_checks"],
        },
      ]);

      assert.strictEqual(yield* registry.beat(ReactorId.make("beating"), 5), "accepted");
      assert.deepInclude(yield* healthOf(registry, "beating"), {
        state: "running",
        missedBeats: 0,
        lastBeatAt: 3 * BEAT_MS + 1,
        processedCount: 5,
        recoveryCode: null,
      });
      yield* registry.beat(ReactorId.make("beating"));
      yield* registry.beat(ReactorId.make("beating"), 2);
      assert.strictEqual((yield* healthOf(registry, "beating")).processedCount, 7);
    }).pipe(Effect.scoped),
  );

  it.effect("reads a clock earlier than the last sign of life as stale", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      yield* TestClock.setTime(10_000);
      yield* registry.fork(spec("skewed"), Effect.never);
      yield* settle;
      const [health] = yield* registry.health(9_999);
      assert.deepInclude(health, { state: "stale", missedBeats: 0, recoveryCode: "RC-16" });
      assert.strictEqual((yield* registry.sweep(Number.NaN)).findings[0]?.reason, "clock_anomaly");
      assert.strictEqual((yield* healthOf(registry, "skewed")).state, "running");
    }).pipe(Effect.scoped),
  );

  it.effect("accepts only beats from a running reactor with a whole, non-negative count", () =>
    Effect.gen(function* () {
      const activation = yield* Deferred.make<void>();
      const registry = yield* makeRegistry;
      yield* registry.fork(spec("running"), Effect.never);
      // Never starts: its forker waits on an activation that does not come.
      const parked = yield* make({
        fork: (supervisor) =>
          Effect.forkScoped(Deferred.await(activation).pipe(Effect.andThen(supervisor))).pipe(
            Effect.asVoid,
          ),
      });
      yield* parked.fork(spec("parked"), Effect.never);
      yield* settle;
      const running = ReactorId.make("running");
      for (const progress of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.strictEqual(yield* registry.beat(running, progress), "invalid_progress");
      }
      assert.strictEqual(yield* registry.beat(ReactorId.make("nobody")), "unknown_reactor");
      assert.strictEqual(yield* parked.beat(ReactorId.make("parked")), "not_running");
      assert.deepInclude(yield* healthOf(registry, "running"), {
        lastBeatAt: null,
        processedCount: 0,
      });
      assert.deepInclude(yield* healthOf(parked, "parked"), {
        state: "unstarted",
        lastBeatAt: null,
      });
      // A count past the safe range saturates instead of losing precision.
      yield* registry.beat(running, Number.MAX_SAFE_INTEGER);
      yield* registry.beat(running, 1);
      assert.strictEqual(
        (yield* healthOf(registry, "running")).processedCount,
        Number.MAX_SAFE_INTEGER,
      );
    }).pipe(Effect.scoped),
  );
});

describe("ReactorRegistry supervision", () => {
  it.effect("restarts a supervised reactor with doubling backoff capped at one minute", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const starts = yield* Ref.make(0);
      const failingRuns = 9;
      // Fails at once for its first runs, then runs until its scope closes.
      const loop = Ref.updateAndGet(starts, (n) => n + 1).pipe(
        Effect.flatMap((n) => (n <= failingRuns ? Effect.fail(`boom ${n}`) : Effect.never)),
      );
      yield* registry.fork(spec("supervised"), loop);
      yield* settle;
      for (let failures = 1; failures <= failingRuns; failures++) {
        const delay = restartDelayMs(failures);
        assert.strictEqual(delay, Math.min(1_000 * 2 ** (failures - 1), RESTART_BACKOFF_CAP_MS));
        assert.deepInclude(yield* healthOf(registry, "supervised"), {
          state: "restarting",
          restartCount: failures - 1,
        });
        assert.include((yield* healthOf(registry, "supervised")).lastError, `boom ${failures}`);
        yield* TestClock.adjust(delay - 1);
        assert.strictEqual(yield* Ref.get(starts), failures, "restarted before its backoff");
        yield* TestClock.adjust(1);
        yield* settle;
        assert.strictEqual(yield* Ref.get(starts), failures + 1);
      }
      assert.deepInclude(yield* healthOf(registry, "supervised"), {
        state: "running",
        restartCount: failingRuns,
        recoveryCode: null,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("restarts after a loop returns or dies, and resets backoff after a long run", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const starts = yield* Ref.make(0);
      const loop = Ref.updateAndGet(starts, (n) => n + 1).pipe(
        Effect.flatMap((n) =>
          n === 1
            ? Effect.void
            : n === 2
              ? Effect.die(new Error("defect"))
              : n === 3
                ? Effect.sleep(RESTART_BACKOFF_CAP_MS).pipe(Effect.andThen(Effect.fail("late")))
                : Effect.never,
        ),
      );
      yield* registry.fork(spec("ending"), loop);
      yield* settle;
      assert.strictEqual((yield* healthOf(registry, "ending")).lastError, "Reactor loop returned");
      yield* TestClock.adjust(restartDelayMs(1));
      yield* settle;
      assert.include((yield* healthOf(registry, "ending")).lastError, "defect");
      yield* TestClock.adjust(restartDelayMs(2));
      yield* settle;
      assert.strictEqual(yield* Ref.get(starts), 3);
      yield* TestClock.adjust(RESTART_BACKOFF_CAP_MS);
      yield* settle;
      // The third run lasted a full cap, so its failure waits the base delay again.
      yield* TestClock.adjust(restartDelayMs(1));
      yield* settle;
      assert.strictEqual(yield* Ref.get(starts), 4);
      assert.deepInclude(yield* healthOf(registry, "ending"), {
        state: "running",
        restartCount: 3,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("reports a dead process reactor as failed with RC-16 and never restarts it", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const starts = yield* Ref.make(0);
      yield* registry.fork(
        spec("process", { restart: "process", serves: ["active_run", "queued_run"] }),
        Ref.update(starts, (n) => n + 1).pipe(Effect.andThen(Effect.fail("fatal"))),
      );
      yield* settle;
      yield* TestClock.adjust(60 * 60 * 1_000);
      yield* settle;
      assert.strictEqual(yield* Ref.get(starts), 1);
      const health = yield* healthOf(registry, "process");
      assert.deepInclude(health, { state: "failed", restartCount: 0, recoveryCode: "RC-16" });
      assert.include(health.lastError, "fatal");
      // A late beat does not revive it.
      assert.strictEqual(yield* registry.beat(ReactorId.make("process")), "not_running");
      assert.deepStrictEqual((yield* registry.sweep()).findings, [
        {
          recoveryCode: "RC-16",
          reactorId: ReactorId.make("process"),
          reason: "loop_terminated",
          kinds: ["active_run", "queued_run"],
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("replaces a hung loop on request without waiting for it, and only while it runs", () =>
    Effect.gen(function* () {
      const starts = yield* Ref.make(0);
      // Neither its replacement nor the closing scope can wait for a run like this one.
      const loop = Ref.updateAndGet(starts, (n) => n + 1).pipe(
        Effect.flatMap((n) => (n === 1 ? Effect.uninterruptible(Effect.never) : Effect.never)),
      );
      const registry = yield* makeRegistry;
      const id = ReactorId.make("hung");
      assert.isFalse(yield* registry.restart(id, "not registered"));
      yield* registry.fork(spec("hung"), loop);
      yield* settle;
      assert.isTrue(yield* registry.restart(id, "no sweep completed"));
      yield* settle;
      assert.strictEqual(yield* Ref.get(starts), 2, "restarts without a backoff");
      assert.deepInclude(yield* healthOf(registry, "hung"), {
        state: "running",
        restartCount: 1,
        lastError: "no sweep completed",
      });

      yield* registry.fork(spec("process", { restart: "process" }), Effect.never);
      yield* settle;
      assert.isFalse(yield* registry.restart(ReactorId.make("process"), "not supervised"));
    }).pipe(Effect.scoped),
  );

  it.effect("records no failure or restart when the reactor's scope closes", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const starts = yield* Ref.make(0);
      const scope = yield* Scope.make();
      yield* registry
        .fork(spec("scoped"), Ref.update(starts, (n) => n + 1).pipe(Effect.andThen(Effect.never)))
        .pipe(Scope.provide(scope));
      yield* settle;
      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust(RESTART_BACKOFF_CAP_MS);
      yield* settle;
      assert.strictEqual(yield* Ref.get(starts), 1);
      assert.deepInclude(yield* healthOf(registry, "scoped"), {
        restartCount: 0,
        lastError: null,
      });
    }),
  );
});

describe("ReactorRegistry.fork", () => {
  it.effect("fails closed on a duplicate id and leaves the first reactor alone", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const second = yield* Ref.make(0);
      yield* registry.fork(spec("same", { serves: ["goal"] }), Effect.never);
      const error = yield* registry
        .fork(spec("same", { serves: ["pr_checks"], restart: "process" }), Ref.set(second, 1))
        .pipe(Effect.flip);
      assert.instanceOf(error, ReactorRegistrationError);
      assert.deepInclude(error, { reactorId: "same", reason: "duplicate" });
      yield* settle;
      assert.strictEqual(yield* Ref.get(second), 0, "the rejected loop must not start");
      const all = yield* registry.health();
      assert.lengthOf(all, 1);
      assert.deepInclude(all[0], { serves: ["goal"], restart: "supervised", state: "running" });
    }).pipe(Effect.scoped),
  );

  it.effect("rejects a spec it could not evaluate and registers nothing", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const invalid: ReadonlyArray<ReactorSpec> = [
        spec("zero", { beatEveryMs: 0 }),
        spec("fraction", { beatEveryMs: 1.5 }),
        spec("nan", { beatEveryMs: Number.NaN }),
        spec("huge", { beatEveryMs: Number.MAX_SAFE_INTEGER }),
        spec("unknown-kind", { serves: ["not_a_kind" as never] }),
        spec("twice", { serves: ["goal", "goal"] }),
        spec("mode", { mode: "poll" as never }),
        spec("restart", { restart: "never" as never }),
        { ...spec("blank"), id: " " as ReactorId },
      ];
      for (const candidate of invalid) {
        const error = yield* registry.fork(candidate, Effect.never).pipe(Effect.flip);
        assert.strictEqual(error.reason, "invalid_spec", candidate.id);
      }
      assert.deepStrictEqual(yield* registry.health(), []);
    }).pipe(Effect.scoped),
  );

  it.effect("lists reactors by id with kinds in contract order", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      yield* registry.fork(spec("b", { serves: ["pr_merge", "delegated_task"] }), Effect.never);
      yield* registry.fork(spec("a", { mode: "event+sweep" }), Effect.never);
      yield* settle;
      const all = yield* registry.health();
      assert.deepStrictEqual(
        all.map(({ id, serves, mode }) => ({ id: String(id), serves, mode })),
        [
          { id: "a", serves: ["delegated_task"], mode: "event+sweep" },
          { id: "b", serves: ["delegated_task", "pr_merge"], mode: "event" },
        ],
      );
    }).pipe(Effect.scoped),
  );
});

describe("keepRunning", () => {
  it.effect("runs a loop again after an inherited interrupt, a failure or a plain end", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const ends = [Effect.interrupt, Effect.fail("broken"), Effect.void, Effect.never];
      let runs = 0;
      let stopped = 0;
      yield* keepRunning(
        "loop",
        Effect.suspend(() => ends[runs++]!).pipe(
          Effect.onInterrupt(() => Effect.sync(() => stopped++)),
        ),
      ).pipe(Scope.provide(scope));
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(runs, ends.length);

      const before = stopped;
      yield* Scope.close(scope, Exit.void);
      assert.strictEqual(stopped, before + 1);
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual(runs, ends.length);
    }),
  );

  it.effect("holds a parked loop until the server activates", () =>
    Effect.gen(function* () {
      const activation = yield* Deferred.make<void>();
      let runs = 0;
      yield* keepRunning(
        "parked",
        Effect.sync(() => runs++).pipe(Effect.andThen(Effect.never)),
        forkParked,
      ).pipe(Effect.provideService(ServerActivation, Deferred.await(activation)));
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(runs, 0);
      yield* Deferred.succeed(activation, undefined);
      yield* TestClock.adjust("1 second");
      assert.strictEqual(runs, 1);
    }).pipe(Effect.scoped),
  );
});
