import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

/** Due tasks dispatched at once. A stalled dispatch holds one permit, never the whole scan. */
export const DUE_DISPATCH_CONCURRENCY = 4;

/**
 * Typed receipts for tests: the scan returns before its dispatches finish, so a test that
 * drives a scan needs to know when the work it claimed has settled. Production runs without one.
 */
export class DueDispatchProbe extends Context.Reference<
  | {
      readonly claimed: (keys: ReadonlyArray<string>) => Effect.Effect<void>;
      readonly settled: (key: string) => Effect.Effect<void>;
    }
  | undefined
>("t3/jones/scheduledTasks/DueDispatchProbe", { defaultValue: () => undefined }) {}

/** Runs a scan and waits until every dispatch it claimed has settled. */
export const scanAndSettle = Effect.fn("JonesScheduledTasks.scanAndSettle")(function* <E, R>(
  scan: Effect.Effect<void, E, R>,
) {
  const settled = yield* Queue.unbounded<string>();
  const claims = yield* Ref.make(0);
  yield* scan.pipe(
    Effect.provideService(DueDispatchProbe, {
      claimed: (keys) => Ref.update(claims, (count) => count + keys.length),
      settled: (key) => Queue.offer(settled, key).pipe(Effect.asVoid),
    }),
  );
  const count = yield* Ref.get(claims);
  yield* Effect.forEach(Array.from({ length: count }), () => Queue.take(settled), {
    discard: true,
  });
});

export interface DueDispatcher<A> {
  /**
   * Claims each item not already claimed and returns at once; claimed items run in the
   * dispatcher's scope behind a bounded permit. An item still queued or running is skipped
   * (single-flight). Returns the keys this call claimed.
   */
  readonly submit: (items: ReadonlyArray<A>) => Effect.Effect<ReadonlyArray<string>>;
}

/**
 * Bounded concurrent dispatch of due work for the scheduler's scan. Must be built in the scope
 * that should own the dispatch fibers (the service scope): closing it interrupts them.
 */
export const makeDueDispatcher = Effect.fn("JonesScheduledTasks.makeDueDispatcher")(function* <
  A,
>(options: {
  readonly concurrency: number;
  readonly keyOf: (item: A) => string;
  /** Must handle its own failures; a defect here is logged by the fiber boundary only. */
  readonly run: (item: A) => Effect.Effect<void>;
}) {
  const scope = yield* Effect.scope;
  const permits = yield* Semaphore.make(options.concurrency);
  const claimed = new Set<string>();

  const submit: DueDispatcher<A>["submit"] = Effect.fnUntraced(function* (items) {
    const probe = yield* DueDispatchProbe;
    // Claimed in one synchronous pass: a concurrent scan cannot interleave with it.
    const fresh: Array<{ readonly key: string; readonly item: A }> = [];
    for (const item of items) {
      const key = options.keyOf(item);
      if (claimed.has(key)) continue;
      claimed.add(key);
      fresh.push({ key, item });
    }
    const keys = fresh.map(({ key }) => key);
    yield* probe?.claimed(keys) ?? Effect.void;
    yield* Effect.forEach(
      fresh,
      ({ key, item }) =>
        permits
          .withPermits(1)(options.run(item))
          .pipe(
            Effect.ensuring(
              Effect.suspend(() => {
                claimed.delete(key);
                return probe?.settled(key) ?? Effect.void;
              }),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("Due task dispatch failed outside its run", { key, cause }),
            ),
            // Starts running before the scan returns, so how late a run began measures the
            // dispatcher's queueing and never the scheduler's own fiber hand-off.
            Effect.forkIn(scope, { startImmediately: true }),
          ),
      { discard: true },
    );
    return keys;
  });

  return { submit } satisfies DueDispatcher<A>;
});
