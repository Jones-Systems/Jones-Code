import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import {
  DUE_DISPATCH_CONCURRENCY,
  DueDispatchProbe,
  makeDueDispatcher,
  scanAndSettle,
} from "./dueDispatch.ts";

interface Item {
  readonly key: string;
}

/** A scan's receipts: the keys it claimed and, as each settles, its key. */
const observed = Effect.gen(function* () {
  const settled = yield* Queue.unbounded<string>();
  const claims = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([]);
  return {
    settled,
    claims,
    probe: {
      claimed: (keys: ReadonlyArray<string>) => Ref.update(claims, (all) => [...all, keys]),
      settled: (key: string) => Queue.offer(settled, key).pipe(Effect.asVoid),
    },
  };
});

it.effect("returns before the claimed work finishes, so a stalled item never holds the scan", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const gates = new Map<string, Deferred.Deferred<void>>();
      const gate = (key: string) => {
        const existing = gates.get(key);
        if (existing !== undefined) return existing;
        const created = Deferred.makeUnsafe<void>();
        gates.set(key, created);
        return created;
      };
      const dispatcher = yield* makeDueDispatcher<Item>({
        concurrency: DUE_DISPATCH_CONCURRENCY,
        keyOf: (item) => item.key,
        run: (item) => Deferred.await(gate(item.key)),
      });
      const { settled, probe } = yield* observed;
      const claimed = yield* dispatcher
        .submit([{ key: "stalled" }, { key: "ready" }])
        .pipe(Effect.provideService(DueDispatchProbe, probe));
      assert.deepEqual(claimed, ["stalled", "ready"]);

      // The scan returned with the stalled item still in flight; the other one is not blocked.
      yield* Deferred.succeed(gate("ready"), undefined);
      assert.equal(yield* Queue.take(settled), "ready");
      assert.equal(yield* Queue.size(settled), 0);

      yield* Deferred.succeed(gate("stalled"), undefined);
      assert.equal(yield* Queue.take(settled), "stalled");
    }),
  ),
);

it.effect("keeps one item single-flight across scans and claims it again once it settles", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const runs = yield* Ref.make(0);
      const dispatcher = yield* makeDueDispatcher<Item>({
        concurrency: DUE_DISPATCH_CONCURRENCY,
        keyOf: (item) => item.key,
        run: () => Ref.update(runs, (n) => n + 1).pipe(Effect.andThen(Deferred.await(release))),
      });
      const { settled, probe } = yield* observed;
      const submit = (items: ReadonlyArray<Item>) =>
        dispatcher.submit(items).pipe(Effect.provideService(DueDispatchProbe, probe));

      assert.deepEqual(yield* submit([{ key: "a" }]), ["a"]);
      // A later scan finds "a" due again while its dispatch is still running.
      assert.deepEqual(yield* submit([{ key: "a" }, { key: "b" }]), ["b"]);
      assert.deepEqual(yield* submit([{ key: "a" }, { key: "a" }]), []);

      yield* Deferred.succeed(release, undefined);
      yield* Queue.take(settled);
      yield* Queue.take(settled);
      assert.equal(yield* Ref.get(runs), 2);

      assert.deepEqual(yield* submit([{ key: "a" }]), ["a"]);
      yield* Queue.take(settled);
      assert.equal(yield* Ref.get(runs), 3);
    }),
  ),
);

it.effect("runs at most `concurrency` items at once and starts the next as a permit frees", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* Queue.unbounded<string>();
      const gates = new Map<string, Deferred.Deferred<void>>();
      const gate = (key: string) => {
        const existing = gates.get(key);
        if (existing !== undefined) return existing;
        const created = Deferred.makeUnsafe<void>();
        gates.set(key, created);
        return created;
      };
      const dispatcher = yield* makeDueDispatcher<Item>({
        concurrency: 2,
        keyOf: (item) => item.key,
        run: (item) =>
          Queue.offer(started, item.key).pipe(Effect.andThen(Deferred.await(gate(item.key)))),
      });
      const { settled, probe } = yield* observed;
      yield* dispatcher
        .submit(["a", "b", "c"].map((key) => ({ key })))
        .pipe(Effect.provideService(DueDispatchProbe, probe));

      assert.deepEqual([yield* Queue.take(started), yield* Queue.take(started)], ["a", "b"]);
      assert.equal(yield* Queue.size(started), 0);

      yield* Deferred.succeed(gate("a"), undefined);
      assert.equal(yield* Queue.take(started), "c");
      for (const key of ["b", "c"]) yield* Deferred.succeed(gate(key), undefined);
      const done = [
        yield* Queue.take(settled),
        yield* Queue.take(settled),
        yield* Queue.take(settled),
      ];
      assert.deepEqual(done.toSorted(), ["a", "b", "c"]);
    }),
  ),
);

it.effect("releases the claim when a run fails, defects or is interrupted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const dispatcher = yield* makeDueDispatcher<Item>({
        concurrency: DUE_DISPATCH_CONCURRENCY,
        keyOf: (item) => item.key,
        run: (item) => (item.key === "defect" ? Effect.die("fixture defect") : Effect.never),
      });
      const { settled, probe } = yield* observed;
      yield* dispatcher
        .submit([{ key: "defect" }])
        .pipe(Effect.provideService(DueDispatchProbe, probe));
      assert.equal(yield* Queue.take(settled), "defect");
      // The failed item is claimable again on the next scan.
      assert.deepEqual(
        yield* dispatcher
          .submit([{ key: "defect" }])
          .pipe(Effect.provideService(DueDispatchProbe, probe)),
        ["defect"],
      );
      assert.equal(yield* Queue.take(settled), "defect");
    }),
  ),
);

it.effect("interrupts in-flight dispatches when the owning scope closes", () =>
  Effect.gen(function* () {
    const interrupted = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    yield* Effect.scoped(
      Effect.gen(function* () {
        const dispatcher = yield* makeDueDispatcher<Item>({
          concurrency: DUE_DISPATCH_CONCURRENCY,
          keyOf: (item) => item.key,
          run: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            ),
        });
        yield* dispatcher.submit([{ key: "a" }]);
        yield* Deferred.await(started);
      }),
    );
    yield* Deferred.await(interrupted);
  }),
);

it.effect("scanAndSettle waits for every dispatch the scan claimed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const finished = yield* Ref.make<ReadonlyArray<string>>([]);
      const dispatcher = yield* makeDueDispatcher<Item>({
        concurrency: DUE_DISPATCH_CONCURRENCY,
        keyOf: (item) => item.key,
        run: (item) =>
          Effect.yieldNow.pipe(Effect.andThen(Ref.update(finished, (all) => [...all, item.key]))),
      });
      yield* scanAndSettle(dispatcher.submit([{ key: "a" }, { key: "b" }]).pipe(Effect.asVoid));
      assert.deepEqual((yield* Ref.get(finished)).toSorted(), ["a", "b"]);
    }),
  ),
);

it.effect("does not leave a forked scan fiber behind when submit is interrupted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const dispatcher = yield* makeDueDispatcher<Item>({
        concurrency: DUE_DISPATCH_CONCURRENCY,
        keyOf: (item) => item.key,
        run: () => Effect.never,
      });
      const fiber = yield* dispatcher.submit([{ key: "a" }]).pipe(Effect.forkChild);
      yield* Fiber.join(fiber);
      // The dispatch belongs to the scope, not to the submitting fiber.
      assert.deepEqual(yield* dispatcher.submit([{ key: "a" }]), []);
    }),
  ),
);
