import { assert, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";
import type * as SqlConnection from "effect/sql/SqlConnection";
import * as Statement from "effect/sql/Statement";
import { makeCheckpointReaderAdmission, makeReaderPool, type ReaderSlot } from "./admission.ts";
import type { SqliteReaderPoolOptions } from "../sqliteReaderContracts.ts";
import { findSqliteReaderAdmissionFailure } from "./admissionFailure.ts";

const options = (size: 2 | 3): SqliteReaderPoolOptions => ({
  size,
  interactiveQueueCapacity: 64,
  backgroundQueueCapacity: 64,
  interactiveQueueTimeoutMs: 10_000,
  backgroundQueueTimeoutMs: 30_000,
  leaseWatchdogMs: 60_000,
});
// Admission tests use deliberate lifecycle callbacks; connection integration lives in nodeSqliteClient.test.ts.
const slot = (): ReaderSlot => ({
  acquire: Effect.succeed({} as SqlConnection.Connection),
  generation: () => 1,
  retire: () => Effect.void,
  settled: Effect.succeed(true),
});
const acquire = (
  pool: Effect.Success<ReturnType<typeof makeReaderPool>>,
  priority: "interactive" | "background",
) => Effect.withFiber((fiber) => pool.acquire(priority, fiber));

it.effect.each([2, 3] as const)(
  "reserves interactive capacity and gives shared releases to background FIFO (size=%s)",
  (size) =>
    Effect.gen(function* () {
      const bridge = makeCheckpointReaderAdmission();
      const pool = yield* makeReaderPool(options(size), Array.from({ length: size }, slot), bridge);
      const releases = yield* Effect.forEach(Array.from({ length: size }), () =>
        Deferred.make<void>(),
      );
      const ready = yield* Effect.forEach(Array.from({ length: size }), () =>
        Deferred.make<void>(),
      );
      const order: Array<string> = [];
      const hold = (priority: "interactive" | "background", index: number) =>
        Effect.scoped(
          Effect.gen(function* () {
            const lease = yield* acquire(pool, priority);
            assert.equal(lease.slotId, index);
            yield* Deferred.succeed(ready[index]!, undefined);
            yield* Deferred.await(releases[index]!);
          }),
        );
      const holders = [];
      for (let index = 1; index < size; index++) {
        holders.push(
          yield* Effect.forkChild(hold("background", index), { startImmediately: true }),
        );
        yield* Deferred.await(ready[index]!);
      }
      holders.push(yield* Effect.forkChild(hold("interactive", 0), { startImmediately: true }));
      yield* Deferred.await(ready[0]!);
      const queued = (name: string, priority: "interactive" | "background") =>
        Effect.scoped(
          acquire(pool, priority).pipe(
            Effect.tap((lease) =>
              Effect.sync(() => {
                assert.notEqual(lease.slotId, 0);
                order.push(name);
              }),
            ),
          ),
        );
      const interactive = yield* Effect.forkChild(queued("interactive", "interactive"), {
        startImmediately: true,
      });
      const background1 = yield* Effect.forkChild(queued("background-1", "background"), {
        startImmediately: true,
      });
      const background2 = yield* Effect.forkChild(queued("background-2", "background"), {
        startImmediately: true,
      });
      yield* Deferred.succeed(releases[1]!, undefined);
      yield* Fiber.join(background1);
      yield* Fiber.join(background2);
      yield* Fiber.join(interactive);
      assert.deepEqual(order, ["background-1", "background-2", "interactive"]);
      for (const release of releases) yield* Deferred.succeed(release, undefined);
      for (const holder of holders) yield* Fiber.join(holder);
    }).pipe(Effect.scoped),
);

it.effect("unlinks one interrupted waiter and enforces the class queue bound", () =>
  Effect.gen(function* () {
    const bridge = makeCheckpointReaderAdmission();
    yield* bridge.update({ generation: 3, state: "pressure" });
    const pool = yield* makeReaderPool(
      { ...options(2), backgroundQueueCapacity: 1 },
      [slot(), slot()],
      bridge,
    );
    const cancelled = yield* Effect.forkChild(Effect.scoped(acquire(pool, "background")), {
      startImmediately: true,
    });
    const full = yield* Effect.scoped(acquire(pool, "background")).pipe(Effect.flip);
    assert.include(String(full.reason.cause), "queue-full");
    yield* Fiber.interrupt(cancelled);
    const next = yield* Effect.forkChild(Effect.scoped(acquire(pool, "background")), {
      startImmediately: true,
    });
    yield* bridge.update({ generation: 3, state: "open" });
    assert.equal((yield* Fiber.join(next)).slotId, 1);
  }).pipe(Effect.scoped),
);

it.effect("quarantines an unproved retirement without consuming the reserved reader", () =>
  Effect.gen(function* () {
    const bridge = makeCheckpointReaderAdmission();
    const pool = yield* makeReaderPool(
      { ...options(2), backgroundQueueCapacity: 1 },
      [slot(), { ...slot(), settled: Effect.succeed(false) }],
      bridge,
    );
    yield* Effect.scoped(acquire(pool, "background"));
    // A quarantined shared slot cannot serve: background reads fail now instead of queueing.
    const waiting = yield* Effect.scoped(acquire(pool, "background")).pipe(Effect.flip);
    assert.equal(findSqliteReaderAdmissionFailure(waiting)?.reason, "reader-unavailable");
    assert.equal((yield* Effect.scoped(acquire(pool, "interactive"))).slotId, 0);
  }).pipe(Effect.scoped),
);

it.effect("bounds checkpoint waiting by the original queue deadline", () =>
  Effect.gen(function* () {
    const bridge = makeCheckpointReaderAdmission();
    yield* bridge.update({ generation: 1, state: "pressure" });
    const pool = yield* makeReaderPool(
      { ...options(2), backgroundQueueTimeoutMs: 1 },
      [slot(), slot()],
      bridge,
    );
    let attempts = 0;
    bridge.onSnapshot(() => {
      attempts++;
      throw new Error("unavailable diagnostic");
    });
    const error = yield* Effect.scoped(acquire(pool, "background")).pipe(Effect.flip);
    assert.include(String(error.reason.cause), "checkpoint-held");
    assert.equal(findSqliteReaderAdmissionFailure(error)?.reason, "checkpoint-held");
    assert.equal(attempts, 1);
    yield* bridge.update({ generation: 1, state: "open" });
    assert.equal((yield* Effect.scoped(acquire(pool, "background"))).slotId, 1);
  }).pipe(
    Effect.scoped,
    Effect.provideService(Statement.SpanPropagationEnabled, true),
    Effect.withSpan("checkpoint failure"),
  ),
);

it.effect("records only bounded pool state on the expiring reader's span", () =>
  Effect.gen(function* () {
    const bridge = makeCheckpointReaderAdmission();
    const pool = yield* makeReaderPool(
      { ...options(2), backgroundQueueTimeoutMs: 10 },
      [slot(), slot()],
      bridge,
    );
    const span = yield* Effect.currentSpan;
    yield* acquire(pool, "background");
    assert.isFalse(span.attributes.has("db.reader.admission_timeout"));
    const failure = yield* Effect.scoped(acquire(pool, "background")).pipe(Effect.flip);
    assert.equal(findSqliteReaderAdmissionFailure(failure)?.reason, "queue-timeout");
    expect(span.attributes.get("db.reader.admission_timeout")).toEqual({
      reason: "queue-timeout",
      priority: "background",
      waitMs: expect.any(Number),
      checkpointHeldMs: 0,
      remainingInteractive: 0,
      remainingBackground: 0,
      checkpoint: { state: "open", generation: null, progress: null, ageMs: expect.any(Number) },
      slots: [
        {
          id: 0,
          generation: 1,
          occupied: false,
          available: true,
          phase: "idle",
          ageMs: expect.any(Number),
        },
        {
          id: 1,
          generation: 1,
          occupied: true,
          available: false,
          phase: "leased",
          ageMs: expect.any(Number),
        },
      ],
    });
    assert.equal((yield* Effect.scoped(acquire(pool, "interactive"))).slotId, 0);
  }).pipe(
    Effect.scoped,
    Effect.provideService(Statement.SpanPropagationEnabled, true),
    Effect.withSpan("reader queue"),
  ),
);

it.effect("lets pinned work drain while pressure blocks new leases", () =>
  Effect.gen(function* () {
    const bridge = makeCheckpointReaderAdmission();
    const pool = yield* makeReaderPool(options(2), [slot(), slot()], bridge);
    const held = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const owner = yield* Effect.forkChild(
      Effect.scoped(
        Effect.gen(function* () {
          yield* acquire(pool, "background");
          yield* Deferred.succeed(held, undefined);
          yield* Deferred.await(release);
        }),
      ),
      { startImmediately: true },
    );
    yield* Deferred.await(held);
    yield* bridge.update({ generation: 2, state: "truncate" });
    const next = yield* Effect.forkChild(Effect.scoped(acquire(pool, "interactive")), {
      startImmediately: true,
    });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(owner);
    assert.isUndefined(next.pollUnsafe());
    yield* bridge.update({ generation: 1, state: "open" });
    assert.isUndefined(next.pollUnsafe());
    yield* bridge.update({ generation: 2, state: "open" });
    assert.equal((yield* Fiber.join(next)).slotId, 0);
  }).pipe(Effect.scoped),
);

it.effect("keeps a watchdog's slot occupied until retirement proof completes", () =>
  Effect.gen(function* () {
    const bridge = makeCheckpointReaderAdmission();
    const retiring = yield* Deferred.make<void>();
    const exited = yield* Deferred.make<void>();
    let proved = false;
    const shared: ReaderSlot = {
      ...slot(),
      retire: () =>
        Deferred.succeed(retiring, undefined).pipe(
          Effect.andThen(Deferred.await(exited)),
          Effect.andThen(
            Effect.sync(() => {
              proved = true;
            }),
          ),
        ),
      settled: Effect.sync(() => proved),
    };
    const pool = yield* makeReaderPool(
      { ...options(2), leaseWatchdogMs: 1 },
      [slot(), shared],
      bridge,
    );
    const owner = yield* Effect.forkChild(
      Effect.scoped(acquire(pool, "background").pipe(Effect.andThen(Effect.never))),
      { startImmediately: true },
    );
    yield* Deferred.await(retiring);
    const next = yield* Effect.forkChild(Effect.scoped(acquire(pool, "background")), {
      startImmediately: true,
    });
    assert.isUndefined(owner.pollUnsafe());
    assert.isUndefined(next.pollUnsafe());
    yield* Deferred.succeed(exited, undefined);
    yield* Fiber.await(owner);
    assert.equal((yield* Fiber.join(next)).slotId, 1);
  }).pipe(Effect.scoped),
);

it.effect.each(["completed", "masked", "closing"] as const)(
  "recovers watchdog-retired capacity independently of a %s owner",
  (ownerState) =>
    Effect.gen(function* () {
      const bridge = makeCheckpointReaderAdmission();
      const retiring = yield* Deferred.make<void>();
      const exited = yield* Deferred.make<void>();
      const ownerHeld = yield* Deferred.make<void>();
      const ownerRelease = yield* Deferred.make<void>();
      const oldScope = yield* Scope.make();
      const newScope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(oldScope, Exit.void));
      yield* Effect.addFinalizer(() => Scope.close(newScope, Exit.void));
      let proved = false;
      let retirements = 0;
      const shared: ReaderSlot = {
        ...slot(),
        retire: () =>
          Effect.sync(() => {
            retirements++;
          }).pipe(
            // Native retirement can synchronously fail a query and close its borrower scope.
            Effect.andThen(
              ownerState === "closing"
                ? Effect.forkChild(Scope.close(oldScope, Exit.void), { startImmediately: true })
                : Effect.void,
            ),
            Effect.andThen(Deferred.succeed(retiring, undefined)),
            Effect.andThen(Deferred.await(exited)),
            Effect.andThen(
              Effect.sync(() => {
                proved = true;
              }),
            ),
          ),
        settled: Effect.sync(() => proved),
      };
      const pool = yield* makeReaderPool(
        { ...options(2), leaseWatchdogMs: 100, backgroundQueueTimeoutMs: 1_000 },
        [slot(), shared],
        bridge,
      );
      const acquisition = Scope.provide(acquire(pool, "background"), oldScope);
      const owner = yield* Effect.forkChild(
        ownerState !== "masked"
          ? acquisition
          : Effect.uninterruptible(
              acquisition.pipe(
                Effect.tap(() => Deferred.succeed(ownerHeld, undefined)),
                Effect.tap(() => Deferred.await(ownerRelease)),
              ),
            ),
        { startImmediately: true },
      );
      yield* Effect.addFinalizer(() => Deferred.succeed(ownerRelease, undefined));
      yield* Effect.addFinalizer(() => Deferred.succeed(exited, undefined));
      if (ownerState !== "masked") yield* Fiber.join(owner);
      else yield* Deferred.await(ownerHeld);
      yield* Deferred.await(retiring);
      const successor = yield* Effect.forkChild(
        Scope.provide(acquire(pool, "background"), newScope),
        { startImmediately: true },
      );
      assert.isUndefined(successor.pollUnsafe());
      yield* Deferred.succeed(exited, undefined);
      assert.equal((yield* Fiber.join(successor)).slotId, 1);
      yield* Scope.close(oldScope, Exit.void);
      // Closing the retired reservation must not release its replacement.
      const blocked = yield* Effect.forkChild(Effect.scoped(acquire(pool, "background")), {
        startImmediately: true,
      });
      assert.isUndefined(blocked.pollUnsafe());
      assert.equal(retirements, 1);
      yield* Scope.close(newScope, Exit.void);
      assert.equal((yield* Fiber.join(blocked)).slotId, 1);
      yield* Deferred.succeed(ownerRelease, undefined);
      yield* Fiber.await(owner);
    }).pipe(Effect.scoped),
);

it.effect("quarantines a watchdog retirement without termination proof", () =>
  Effect.gen(function* () {
    const bridge = makeCheckpointReaderAdmission();
    const retired = yield* Deferred.make<void>();
    const reservation = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(reservation, Exit.void));
    const pool = yield* makeReaderPool(
      { ...options(2), leaseWatchdogMs: 1 },
      [
        slot(),
        {
          ...slot(),
          retire: () => Deferred.succeed(retired, undefined).pipe(Effect.asVoid),
          settled: Effect.succeed(false),
        },
      ],
      bridge,
    );
    yield* Fiber.join(
      yield* Effect.forkChild(Scope.provide(acquire(pool, "background"), reservation)),
    );
    yield* Deferred.await(retired);
    // Waiting out the queue deadline would only delay the same answer.
    const error = yield* Effect.scoped(acquire(pool, "background")).pipe(Effect.flip);
    assert.equal(findSqliteReaderAdmissionFailure(error)?.reason, "reader-unavailable");
    assert.equal((yield* Effect.scoped(acquire(pool, "interactive"))).slotId, 0);
  }).pipe(Effect.scoped),
);

it.effect("closes admission and fails queued leases on database scope shutdown", () =>
  Effect.gen(function* () {
    const databaseScope = yield* Scope.make();
    const bridge = makeCheckpointReaderAdmission();
    yield* bridge.update({ generation: 1, state: "uncertain" });
    const pool = yield* Scope.provide(
      makeReaderPool(options(2), [slot(), slot()], bridge),
      databaseScope,
    );
    const queued = yield* Effect.forkChild(
      Effect.scoped(acquire(pool, "interactive").pipe(Effect.flip)),
      { startImmediately: true },
    );
    yield* Scope.close(databaseScope, Exit.void);
    assert.include(String((yield* Fiber.join(queued)).reason.cause), "reader-unavailable");
    const closed = yield* Effect.scoped(acquire(pool, "background")).pipe(Effect.flip);
    assert.include(String(closed.reason.cause), "reader-unavailable");
  }),
);

it.effect("allows opportunistic shared borrowing while the reserved slot is cooling down", () =>
  Effect.gen(function* () {
    const bridge = makeCheckpointReaderAdmission();
    const pool = yield* makeReaderPool(
      options(2),
      [{ ...slot(), available: () => false }, slot()],
      bridge,
    );
    assert.equal((yield* Effect.scoped(acquire(pool, "interactive"))).slotId, 1);
    assert.equal((yield* Effect.scoped(acquire(pool, "background"))).slotId, 1);
  }).pipe(Effect.scoped),
);

it.effect.each(["undefined", "defect", "interruption"] as const)(
  "releases a %s startup failure before its reservation scope closes",
  (failure) =>
    Effect.gen(function* () {
      const leaseScope = yield* Scope.make();
      yield* Effect.addFinalizer((exit) => Scope.close(leaseScope, exit));
      let scopeClosed = false;
      yield* Scope.addFinalizer(
        leaseScope,
        Effect.sync(() => {
          scopeClosed = true;
        }),
      );
      let attempts = 0;
      let drains = 0;
      const shared: ReaderSlot = {
        ...slot(),
        acquire: Effect.suspend(() => {
          if (++attempts !== 1) return slot().acquire;
          if (failure === "defect") return Effect.die("startup failed");
          if (failure === "interruption") return Effect.interrupt;
          return Effect.undefined;
        }),
        settled: Effect.sync(() => {
          drains++;
          return true;
        }),
      };
      const pool = yield* makeReaderPool(
        { ...options(2), backgroundQueueTimeoutMs: 1_000 },
        [slot(), shared],
        makeCheckpointReaderAdmission(),
      );
      const first = yield* Effect.forkChild(
        Scope.provide(acquire(pool, "background"), leaseScope),
        { startImmediately: true },
      );
      assert.isTrue(Exit.isFailure(yield* Fiber.await(first)));
      assert.equal(drains, 1);
      assert.isFalse(scopeClosed);
      assert.equal((yield* Scope.provide(acquire(pool, "background"), leaseScope)).slotId, 1);
      assert.equal(attempts, 2);
      assert.isFalse(scopeClosed);
      yield* Scope.close(leaseScope, Exit.void);
      assert.equal(drains, 2, "the failed acquisition finalizer must not release twice");
    }).pipe(Effect.scoped),
);

it.effect.each(["checkpoint", "slot"] as const)(
  "closing a queued caller scope removes its waiter before %s admission reopens",
  (blocker) =>
    Effect.gen(function* () {
      const leaseScope = yield* Scope.make();
      const holderScope = yield* Scope.make();
      yield* Effect.addFinalizer((exit) => Scope.close(leaseScope, exit));
      yield* Effect.addFinalizer((exit) => Scope.close(holderScope, exit));
      const bridge = makeCheckpointReaderAdmission();
      if (blocker === "checkpoint") yield* bridge.update({ generation: 1, state: "pressure" });
      let starts = 0;
      const shared = {
        ...slot(),
        acquire: Effect.sync(() => {
          starts++;
          return {} as SqlConnection.Connection;
        }),
      };
      const pool = yield* makeReaderPool(
        { ...options(2), backgroundQueueCapacity: 1 },
        [slot(), shared],
        bridge,
      );
      if (blocker === "slot") yield* Scope.provide(acquire(pool, "background"), holderScope);
      const before = starts;
      const queued = yield* Effect.forkChild(
        Scope.provide(acquire(pool, "background"), leaseScope),
        { startImmediately: true },
      );
      yield* Scope.close(leaseScope, Exit.void);
      yield* Scope.close(holderScope, Exit.void);
      yield* bridge.update({ generation: 1, state: "open" });
      assert.isTrue(Exit.isFailure(yield* Fiber.await(queued)));
      assert.equal(starts, before, "a closed lease scope must never start its queued worker");
      assert.equal((yield* Effect.scoped(acquire(pool, "background"))).slotId, 1);
      assert.equal(starts, before + 1);
      assert.isTrue(
        Exit.isFailure(
          yield* Scope.provide(acquire(pool, "background"), leaseScope).pipe(Effect.exit),
        ),
      );
      assert.equal(starts, before + 1, "an already closed scope must not start a worker either");
    }).pipe(Effect.scoped),
);

it.effect("caller scope closure at election cannot orphan capacity or start its worker", () =>
  Effect.gen(function* () {
    const leaseScope = yield* Scope.make();
    yield* Effect.addFinalizer((exit) => Scope.close(leaseScope, exit));
    let closing: Fiber.Fiber<void> | undefined;
    let close!: () => void;
    // Resume a test-owned fiber synchronously at election, before native startup can begin.
    const closer = yield* Effect.forkChild(
      Effect.callback<void>((resume) => {
        close = () => resume(Scope.close(leaseScope, Exit.void));
      }),
      { startImmediately: true },
    );
    let starts = 0;
    const shared = {
      ...slot(),
      acquire: Effect.sync(() => {
        starts++;
        return {} as SqlConnection.Connection;
      }),
    };
    const pool = yield* makeReaderPool(
      {
        ...options(2),
        backgroundQueueTimeoutMs: 1_000,
        observe: (event) => {
          if (event.phase === "queue" && event.outcome === "ok" && closing === undefined) {
            closing = closer;
            close();
          }
        },
      },
      [slot(), shared],
      makeCheckpointReaderAdmission(),
    );
    yield* Scope.provide(acquire(pool, "background"), leaseScope).pipe(Effect.flip);
    assert.isDefined(closing);
    yield* Fiber.join(closing!);
    assert.equal(starts, 0);
    assert.equal((yield* Effect.scoped(acquire(pool, "background"))).slotId, 1);
    assert.equal(starts, 1);
  }).pipe(Effect.scoped),
);

it.effect.each([true, false])(
  "caller scope closure drains elected startup and native cleanup before re-election (masked=%s)",
  (masked) =>
    Effect.gen(function* () {
      const leaseScope = yield* Scope.make();
      yield* Effect.addFinalizer((exit) => Scope.close(leaseScope, exit));
      const started = yield* Deferred.make<void>();
      const startupDone = yield* Deferred.make<void>();
      const draining = yield* Deferred.make<void>();
      const nativeDone = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() =>
        Deferred.succeed(startupDone, undefined).pipe(
          Effect.andThen(Deferred.succeed(nativeDone, undefined)),
        ),
      );
      let starts = 0;
      const shared: ReaderSlot = {
        ...slot(),
        acquire: Effect.suspend(() => {
          if (++starts !== 1) return slot().acquire;
          const startup = Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(startupDone)),
            Effect.as({} as SqlConnection.Connection),
          );
          return (masked ? Effect.uninterruptible(startup) : startup).pipe(
            Effect.ensuring(
              Deferred.succeed(draining, undefined).pipe(
                Effect.andThen(Deferred.await(nativeDone)),
              ),
            ),
          );
        }),
      };
      const pool = yield* makeReaderPool(
        options(2),
        [slot(), shared],
        makeCheckpointReaderAdmission(),
      );
      const first = yield* Effect.forkChild(
        Scope.provide(acquire(pool, "background"), leaseScope),
        { startImmediately: true },
      );
      yield* Deferred.await(started);
      const closing = yield* Effect.forkChild(Scope.close(leaseScope, Exit.void), {
        startImmediately: true,
      });
      const next = yield* Effect.forkChild(Effect.scoped(acquire(pool, "background")), {
        startImmediately: true,
      });
      assert.isUndefined(closing.pollUnsafe());
      assert.isUndefined(next.pollUnsafe());
      assert.equal(starts, 1);
      yield* Deferred.succeed(startupDone, undefined);
      yield* Deferred.await(draining);
      assert.isUndefined(closing.pollUnsafe());
      assert.isUndefined(next.pollUnsafe());
      assert.equal(starts, 1);
      yield* Deferred.succeed(nativeDone, undefined);
      yield* Fiber.join(closing);
      assert.isTrue(Exit.isFailure(yield* Fiber.await(first)));
      assert.equal((yield* Fiber.join(next)).slotId, 1);
      assert.equal(starts, 2);
    }).pipe(Effect.scoped),
);

it.effect(
  "settles immediate startup cancellation once even when acquisition failure re-enters cleanup",
  () =>
    Effect.gen(function* () {
      const leaseScope = yield* Scope.make();
      yield* Effect.addFinalizer((exit) => Scope.close(leaseScope, exit));
      const started = yield* Deferred.make<void>();
      let starts = 0;
      let drains = 0;
      const shared: ReaderSlot = {
        ...slot(),
        acquire: Effect.suspend(() =>
          ++starts === 1
            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
            : slot().acquire,
        ),
        settled: Effect.sync(() => {
          drains++;
          return true;
        }),
      };
      const pool = yield* makeReaderPool(
        options(2),
        [slot(), shared],
        makeCheckpointReaderAdmission(),
      );
      const first = yield* Effect.forkChild(
        Scope.provide(acquire(pool, "background"), leaseScope),
        { startImmediately: true },
      );
      yield* Deferred.await(started);
      yield* Scope.close(leaseScope, Exit.void);
      assert.isTrue(Exit.isFailure(yield* Fiber.await(first)));
      assert.equal(drains, 1);
      assert.equal((yield* Effect.scoped(acquire(pool, "background"))).slotId, 1);
      assert.equal(starts, 2);
      assert.equal(drains, 2);
    }).pipe(Effect.scoped),
);

it.effect("a failed acquisition's stale finalizer cannot release a newer lease", () =>
  Effect.gen(function* () {
    const failedScope = yield* Scope.make();
    const newerScope = yield* Scope.make();
    yield* Effect.addFinalizer((exit) => Scope.close(failedScope, exit));
    yield* Effect.addFinalizer((exit) => Scope.close(newerScope, exit));
    let starts = 0;
    let drains = 0;
    const shared: ReaderSlot = {
      ...slot(),
      acquire: Effect.sync(() => (++starts === 1 ? undefined : ({} as SqlConnection.Connection))),
      settled: Effect.sync(() => {
        drains++;
        return true;
      }),
    };
    const pool = yield* makeReaderPool(
      { ...options(2), backgroundQueueTimeoutMs: 1_000 },
      [slot(), shared],
      makeCheckpointReaderAdmission(),
    );
    yield* Scope.provide(acquire(pool, "background"), failedScope).pipe(Effect.flip);
    yield* Scope.provide(acquire(pool, "background"), newerScope);
    yield* Scope.close(failedScope, Exit.void);
    assert.equal(drains, 1);
    const next = yield* Effect.forkChild(Effect.scoped(acquire(pool, "background")), {
      startImmediately: true,
    });
    assert.isUndefined(next.pollUnsafe());
    assert.equal(starts, 2);
    yield* Scope.close(newerScope, Exit.void);
    assert.equal((yield* Fiber.join(next)).slotId, 1);
    assert.equal(starts, 3);
  }).pipe(Effect.scoped),
);

it.effect("retains an unsuccessful acquisition's slot when native retirement is unproved", () =>
  Effect.gen(function* () {
    let starts = 0;
    const shared: ReaderSlot = {
      ...slot(),
      acquire: Effect.sync(() => {
        starts++;
        return undefined;
      }),
      settled: Effect.succeed(false),
    };
    const pool = yield* makeReaderPool(
      options(2),
      [slot(), shared],
      makeCheckpointReaderAdmission(),
    );
    yield* Effect.scoped(acquire(pool, "background")).pipe(Effect.flip);
    const next = yield* Effect.scoped(acquire(pool, "background")).pipe(Effect.flip);
    assert.equal(findSqliteReaderAdmissionFailure(next)?.reason, "reader-unavailable");
    assert.equal(starts, 1);
    assert.equal((yield* Effect.scoped(acquire(pool, "interactive"))).slotId, 0);
  }).pipe(Effect.scoped),
);

it.effect(
  "reuses a ready generation while retaining exclusive leases and stale-connection fences",
  () =>
    Effect.gen(function* () {
      let starts = 0;
      let warm = false;
      let generation = 1;
      const connection = yield* slot().acquire;
      const shared: ReaderSlot = {
        ...slot(),
        generation: () => generation,
        readyConnection: () => (warm ? connection : undefined),
        acquire: Effect.sync(() => {
          starts++;
          warm = true;
          return connection;
        }),
      };
      const pool = yield* makeReaderPool(
        options(2),
        [slot(), shared],
        makeCheckpointReaderAdmission(),
      );
      const first = yield* Effect.scoped(acquire(pool, "background"));
      assert.equal(starts, 1);
      const expired = yield* first.connection.execute("SELECT 1", [], undefined).pipe(Effect.flip);
      assert.include(String(expired.reason.cause), "generation-retired");
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
      const second = yield* Scope.provide(acquire(pool, "background"), scope);
      const queued = yield* Effect.forkChild(Effect.scoped(acquire(pool, "background")), {
        startImmediately: true,
      });
      assert.isUndefined(queued.pollUnsafe());
      assert.equal(starts, 1);
      generation++;
      const stale = yield* second.connection.execute("SELECT 1", [], undefined).pipe(Effect.flip);
      assert.include(String(stale.reason.cause), "generation-retired");
      yield* Scope.close(scope, Exit.void);
      const next = yield* Fiber.join(queued);
      assert.equal(next.slotId, 1);
      assert.equal(next.generation, 2);
      assert.equal(starts, 1);
    }).pipe(Effect.scoped),
);

it.effect("a ready connection cannot bypass unproved retirement or take reserved capacity", () =>
  Effect.gen(function* () {
    let starts = 0;
    const connection = yield* slot().acquire;
    const pool = yield* makeReaderPool(
      options(2),
      [
        slot(),
        {
          ...slot(),
          readyConnection: () => connection,
          acquire: Effect.sync(() => {
            starts++;
            return connection;
          }),
          settled: Effect.succeed(false),
        },
      ],
      makeCheckpointReaderAdmission(),
    );
    yield* Effect.scoped(acquire(pool, "background"));
    const queued = yield* Effect.scoped(acquire(pool, "background")).pipe(Effect.flip);
    assert.equal(findSqliteReaderAdmissionFailure(queued)?.reason, "reader-unavailable");
    assert.equal((yield* Effect.scoped(acquire(pool, "interactive"))).slotId, 0);
    assert.equal(starts, 0);
  }).pipe(Effect.scoped),
);

it.effect("pressure keeps interactive reads moving on the reserved slot only", () =>
  Effect.gen(function* () {
    const bridge = makeCheckpointReaderAdmission();
    const pool = yield* makeReaderPool(options(3), [slot(), slot(), slot()], bridge);
    yield* bridge.update({ generation: 1, state: "pressure" });
    const held = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const first = yield* Effect.forkChild(
      Effect.scoped(
        Effect.gen(function* () {
          const lease = yield* acquire(pool, "interactive");
          yield* Deferred.succeed(held, undefined);
          yield* Deferred.await(release);
          return lease.slotId;
        }),
      ),
      { startImmediately: true },
    );
    yield* Deferred.await(held);
    const second = yield* Effect.forkChild(Effect.scoped(acquire(pool, "interactive")), {
      startImmediately: true,
    });
    const background = yield* Effect.forkChild(Effect.scoped(acquire(pool, "background")), {
      startImmediately: true,
    });
    assert.isUndefined(second.pollUnsafe(), "shared slots stay closed under pressure");
    assert.isUndefined(background.pollUnsafe(), "background reads stay held under pressure");
    yield* Deferred.succeed(release, undefined);
    assert.equal(yield* Fiber.join(first), 0);
    assert.equal((yield* Fiber.join(second)).slotId, 0);
    assert.isUndefined(background.pollUnsafe());
    yield* bridge.update({ generation: 1, state: "open" });
    assert.equal((yield* Fiber.join(background)).slotId, 1);
  }).pipe(Effect.scoped),
);

it.effect("holds every read once a reset was attempted, so reads cannot starve it", () =>
  Effect.gen(function* () {
    const bridge = makeCheckpointReaderAdmission();
    const pool = yield* makeReaderPool(options(2), [slot(), slot()], bridge);
    yield* bridge.update({ generation: 1, state: "pressure" });
    yield* bridge.update({ generation: 2, state: "truncate" });
    // A busy reset falls back to pressure; reads must not slip in before the next attempt.
    yield* bridge.update({ generation: 3, state: "pressure" });
    const next = yield* Effect.forkChild(Effect.scoped(acquire(pool, "interactive")), {
      startImmediately: true,
    });
    assert.isUndefined(next.pollUnsafe());
    yield* bridge.update({ generation: 4, state: "open" });
    assert.equal((yield* Fiber.join(next)).slotId, 0);
    // A new episode reopens the pressure lane.
    yield* bridge.update({ generation: 5, state: "pressure" });
    assert.equal((yield* Effect.scoped(acquire(pool, "interactive"))).slotId, 0);
  }).pipe(Effect.scoped),
);

it.effect("records each held episode once, with its phases, and batches short ones", () =>
  Effect.gen(function* () {
    const records: Array<{ level: string; text: string }> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      const text = JSON.stringify(message);
      if (text.includes("held for a checkpoint")) records.push({ level: logLevel, text });
    });
    yield* Effect.gen(function* () {
      const bridge = makeCheckpointReaderAdmission();
      yield* makeReaderPool(options(2), [slot(), slot()], bridge);
      // Short episode: counted, not logged on its own.
      yield* bridge.update({ generation: 1, state: "pressure" });
      yield* TestClock.adjust("20 millis");
      yield* bridge.update({ generation: 2, state: "open" });
      assert.lengthOf(records, 0);
      // Long episode: pressure, a reset attempt, then reopen.
      yield* bridge.update({ generation: 3, state: "pressure" });
      yield* TestClock.adjust("900 millis");
      yield* bridge.update({ generation: 4, state: "truncate" });
      yield* TestClock.adjust("300 millis");
      yield* bridge.update({ generation: 5, state: "open" });
      yield* Effect.yieldNow;
    }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
    assert.lengthOf(records, 1);
    const [record] = records;
    assert.equal(record!.level, "Warn");
    for (const field of [
      '"durationMs":1200',
      '"pressureMs":900',
      '"truncateMs":300',
      '"truncateAttempts":1',
      '"shortEpisodesSinceLastReport":1',
    ]) {
      assert.include(record!.text, field);
    }
  }),
);

const progress = (overrides: { checkpointedFrames?: number; truncatePending?: boolean }) => ({
  logFrames: 100,
  checkpointedFrames: overrides.checkpointedFrames ?? 10,
  frameLimitReached: true,
  lastWriterSizeLimitExceeded: false,
  checkPending: false,
  truncatePending: overrides.truncatePending ?? false,
  truncateAcknowledged: false,
});

it.effect("a reset attempt masked by an uncertain state still closes the pressure lane", () =>
  Effect.gen(function* () {
    const bridge = makeCheckpointReaderAdmission();
    let truncatePending = true;
    bridge.onSnapshot(() => progress({ truncatePending }));
    const pool = yield* makeReaderPool(options(2), [slot(), slot()], bridge);
    // The publisher reports "uncertain" ahead of a pending reset; the reset then returns busy.
    yield* bridge.update({ generation: 1, state: "uncertain" });
    truncatePending = false;
    yield* bridge.update({ generation: 2, state: "pressure" });
    assert.isTrue(bridge.resetAttempted());
    const next = yield* Effect.forkChild(Effect.scoped(acquire(pool, "interactive")), {
      startImmediately: true,
    });
    assert.isUndefined(next.pollUnsafe());
    yield* bridge.update({ generation: 3, state: "open" });
    assert.isFalse(bridge.resetAttempted());
    assert.equal((yield* Fiber.join(next)).slotId, 0);
  }).pipe(Effect.scoped),
);

it.effect("closes the pressure lane for the episode once copying stops progressing", () =>
  Effect.gen(function* () {
    const bridge = makeCheckpointReaderAdmission();
    bridge.onSnapshot(() => progress({ checkpointedFrames: 10 }));
    const pool = yield* makeReaderPool(options(2), [slot(), slot()], bridge);
    yield* bridge.update({ generation: 1, state: "pressure" });
    assert.equal((yield* Effect.scoped(acquire(pool, "interactive"))).slotId, 0);
    yield* TestClock.adjust("2100 millis");
    yield* bridge.update({ generation: 2, state: "pressure" });
    const next = yield* Effect.forkChild(Effect.scoped(acquire(pool, "interactive")), {
      startImmediately: true,
    });
    assert.isUndefined(next.pollUnsafe(), "a stalled copy must close the lane");
    yield* bridge.update({ generation: 3, state: "open" });
    assert.equal((yield* Fiber.join(next)).slotId, 0);
  }).pipe(Effect.scoped),
);

/** A slot whose retirement stays unproved until the test proves it, like a late worker exit. */
const lateProof = () => {
  let proved = false;
  const listeners = new Set<() => void>();
  const reader: ReaderSlot = {
    ...slot(),
    settled: Effect.sync(() => proved),
    onRecovered: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isRetirementProved: () => proved,
  };
  return {
    reader,
    listeners,
    prove: () => {
      proved = true;
      for (const listener of listeners) listener();
    },
  };
};

it.effect("keeps checkpoint-held precedence while admission is closed, then fails fast", () =>
  Effect.gen(function* () {
    const bridge = makeCheckpointReaderAdmission();
    const pool = yield* makeReaderPool(
      options(2),
      [slot(), { ...slot(), settled: Effect.succeed(false) }],
      bridge,
    );
    yield* Effect.scoped(acquire(pool, "background"));
    yield* bridge.update({ generation: 1, state: "pressure" });
    // While the checkpoint holds admission, a waiter queues as before; it is not failed for the slot.
    const held = yield* Effect.forkChild(
      Effect.scoped(acquire(pool, "background")).pipe(Effect.flip),
      {
        startImmediately: true,
      },
    );
    assert.isUndefined(held.pollUnsafe());
    yield* bridge.update({ generation: 1, state: "open" });
    assert.equal(
      findSqliteReaderAdmissionFailure(yield* Fiber.join(held))?.reason,
      "reader-unavailable",
    );

    const timed = makeCheckpointReaderAdmission();
    const short = yield* makeReaderPool(
      { ...options(2), backgroundQueueTimeoutMs: 1 },
      [slot(), { ...slot(), settled: Effect.succeed(false) }],
      timed,
    );
    yield* Effect.scoped(acquire(short, "background"));
    yield* timed.update({ generation: 1, state: "pressure" });
    const expired = yield* Effect.scoped(acquire(short, "background")).pipe(Effect.flip);
    assert.equal(findSqliteReaderAdmissionFailure(expired)?.reason, "checkpoint-held");
    yield* timed.update({ generation: 1, state: "open" });
    const reopened = yield* Effect.scoped(acquire(short, "background")).pipe(Effect.flip);
    assert.equal(findSqliteReaderAdmissionFailure(reopened)?.reason, "reader-unavailable");
  }).pipe(Effect.scoped),
);

it.effect("returns a quarantined slot to service once late termination proof arrives", () =>
  Effect.gen(function* () {
    const records: Array<string> = [];
    const logger = Logger.make(({ message }) => {
      records.push(JSON.stringify(message));
    });
    const events: Array<{ phase: string; outcome: string }> = [];
    const late = lateProof();
    yield* Effect.gen(function* () {
      const poolScope = yield* Scope.make();
      const bridge = makeCheckpointReaderAdmission();
      let releases = 0;
      bridge.onReaderReleased(() => {
        releases++;
      });
      const pool = yield* Scope.provide(
        makeReaderPool(
          {
            ...options(2),
            observe: (event) => events.push({ phase: event.phase, outcome: event.outcome }),
          },
          [slot(), late.reader],
          bridge,
        ),
        poolScope,
      );
      assert.equal(late.listeners.size, 1);
      yield* Effect.scoped(acquire(pool, "background"));
      assert.equal(releases, 1);
      assert.isTrue(records.some((text) => text.includes("quarantined after unproved retirement")));
      const failed = yield* Effect.scoped(acquire(pool, "background")).pipe(Effect.flip);
      assert.equal(findSqliteReaderAdmissionFailure(failed)?.reason, "reader-unavailable");
      assert.isTrue(
        events.some((event) => event.phase === "queue" && event.outcome === "unavailable"),
      );
      late.prove();
      assert.equal(releases, 2);
      assert.isTrue(records.some((text) => text.includes("recovered after late retirement proof")));
      assert.equal((yield* Effect.scoped(acquire(pool, "background"))).slotId, 1);
      // A repeated notification after recovery changes nothing.
      const before = releases;
      late.prove();
      assert.equal(releases, before);
      yield* Scope.close(poolScope, Exit.void);
      assert.equal(late.listeners.size, 0);
    }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
  }).pipe(Effect.scoped),
);

it.effect("recovers at once when proof lands between settlement and quarantine", () =>
  Effect.gen(function* () {
    const bridge = makeCheckpointReaderAdmission();
    let releases = 0;
    bridge.onReaderReleased(() => {
      releases++;
    });
    // `settled` saw no proof, but the exit was proved before the pool published quarantine.
    const pool = yield* makeReaderPool(
      options(2),
      [slot(), { ...slot(), settled: Effect.succeed(false), isRetirementProved: () => true }],
      bridge,
    );
    yield* Effect.scoped(acquire(pool, "background"));
    assert.equal(releases, 1);
    assert.equal((yield* Effect.scoped(acquire(pool, "background"))).slotId, 1);
  }).pipe(Effect.scoped),
);

it.effect("serves background reads on any healthy shared slot and fails fast when none is", () =>
  Effect.gen(function* () {
    const pool = yield* makeReaderPool(
      options(3),
      [
        slot(),
        { ...slot(), settled: Effect.succeed(false) },
        { ...slot(), settled: Effect.succeed(false) },
      ],
      makeCheckpointReaderAdmission(),
    );
    assert.equal((yield* Effect.scoped(acquire(pool, "background"))).slotId, 1);
    // Slot 1 is quarantined; slot 2 still serves.
    assert.equal((yield* Effect.scoped(acquire(pool, "background"))).slotId, 2);
    const failed = yield* Effect.scoped(acquire(pool, "background")).pipe(Effect.flip);
    assert.equal(findSqliteReaderAdmissionFailure(failed)?.reason, "reader-unavailable");
    assert.equal((yield* Effect.scoped(acquire(pool, "interactive"))).slotId, 0);
    assert.equal((yield* Effect.scoped(acquire(pool, "interactive"))).slotId, 0);
  }).pipe(Effect.scoped),
);
