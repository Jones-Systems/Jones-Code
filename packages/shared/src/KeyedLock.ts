import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FiberSet from "effect/FiberSet";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { Quiescence } from "./Quiescence.ts";

export interface KeyedLock<Key> {
  readonly withLock: <A, E, R>(key: Key, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** Runs only if the key has no holder or waiter; otherwise returns None without running `effect`. */
  readonly tryWithLock: <A, E, R>(
    key: Key,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly activeKeys: Effect.Effect<ReadonlyArray<Key>>;
}

interface LockEntry {
  readonly semaphore: Semaphore.Semaphore;
  readonly users: number;
}

/**
 * Not reentrant: taking a key while already holding it deadlocks.
 */
export const make = Effect.fn("KeyedLock.make")(function* <Key>(): Effect.fn.Return<
  KeyedLock<Key>
> {
  const locks = yield* Effect.sync(() => new Map<Key, LockEntry>());

  const acquire = (key: Key) =>
    Effect.flatMap(Semaphore.make(1), (candidate) =>
      Effect.sync(() => {
        const existing = locks.get(key);
        const semaphore = existing?.semaphore ?? candidate;
        locks.set(key, { semaphore, users: (existing?.users ?? 0) + 1 });
        return semaphore;
      }),
    );

  const release = (key: Key) =>
    Effect.sync(() => {
      const existing = locks.get(key);
      if (existing === undefined) return;
      if (existing.users === 1) {
        locks.delete(key);
      } else {
        locks.set(key, { ...existing, users: existing.users - 1 });
      }
    });

  return {
    withLock: (key, effect) =>
      Effect.acquireUseRelease(
        acquire(key),
        (semaphore) => semaphore.withPermit(effect),
        () => release(key),
      ),
    tryWithLock: <A, E, R>(
      key: Key,
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<Option.Option<A>, E, R> =>
      Effect.acquireUseRelease(
        Effect.flatMap(Semaphore.make(1), (semaphore) =>
          Effect.sync(() => {
            // Reserving the key also respects waiters whose permit has not been handed over yet.
            if (locks.has(key)) return Option.none<Semaphore.Semaphore>();
            locks.set(key, { semaphore, users: 1 });
            return Option.some(semaphore);
          }),
        ),
        (reserved): Effect.Effect<Option.Option<A>, E, R> =>
          Option.isSome(reserved)
            ? reserved.value.withPermitsIfAvailable(1)(effect)
            : Effect.succeed(Option.none<A>()),
        (reserved) => (Option.isSome(reserved) ? release(key) : Effect.void),
      ),
    activeKeys: Effect.sync(() => Array.from(locks.keys())),
  } satisfies KeyedLock<Key>;
});

export interface KeyedRunner<Key> {
  /** Forks `effect` to run once every effect passed earlier for `key` has finished. */
  readonly run: <R>(
    key: Key,
    effect: Effect.Effect<void, never, R>,
  ) => Effect.Effect<void, never, R>;
}

/**
 * For a stream consumer whose handler waits on a per-key lock: a busy key delays only its own
 * later effects. The forked fiber starts immediately, so it queues on the key's FIFO semaphore
 * before `run` returns; that keeps each key's effects in `run` order.
 */
export const makeRunner = Effect.fn("KeyedLock.makeRunner")(function* <Key>(): Effect.fn.Return<
  KeyedRunner<Key>,
  never,
  Scope.Scope
> {
  const lock = yield* make<Key>();
  const fibers = yield* FiberSet.make<void, never>();
  const quiescence = yield* Quiescence;
  return {
    run: (key, effect) =>
      Effect.suspend(() => {
        const release = quiescence.enqueue();
        return FiberSet.run(
          fibers,
          quiescence
            .busy(Effect.sync(release).pipe(Effect.andThen(lock.withLock(key, effect))))
            .pipe(Effect.ensuring(Effect.sync(release))),
          { startImmediately: true },
        ).pipe(
          Effect.onInterrupt(() => Effect.sync(release)),
          Effect.asVoid,
        );
      }),
  } satisfies KeyedRunner<Key>;
});
