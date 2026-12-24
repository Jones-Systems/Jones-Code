import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

/** Tracks every reader of one runtime's events, including readers its release already failed. */
export function makeRuntimeIngestion() {
  const readers = new WeakMap<object, Set<Deferred.Deferred<void>>>();
  return {
    /** Counts one subscription from its creation until the returned finalizer runs. */
    subscribed: (runtime: object, settled: Deferred.Deferred<void>): Effect.Effect<void> => {
      const open = readers.get(runtime) ?? new Set<Deferred.Deferred<void>>();
      open.add(settled);
      readers.set(runtime, open);
      return Effect.sync(() => {
        open.delete(settled);
      });
    },
    /** A slow write can keep a reader open long after its session was released. */
    awaitReaders: (runtime: object): Effect.Effect<void> =>
      Effect.suspend(() =>
        Effect.forEach([...(readers.get(runtime) ?? [])], (settled) => Deferred.await(settled), {
          discard: true,
        }),
      ),
  };
}
