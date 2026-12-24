import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { createEnvironmentSubscriptionAtomFamily } from "../state/runtime.ts";
import {
  createLiveEnvironmentSubscriptionAtomFamily,
  latestLiveSubscriptionValue,
  toLiveSubscriptionState,
  type LiveSubscriptionState,
} from "./liveSubscription.ts";

const environmentId = EnvironmentId.make("live-subscription-environment");

// The registry hands the stream through unchanged, so it stays open exactly as the source does.
const runtime = Atom.runtime(
  Layer.succeed(
    EnvironmentRegistry.EnvironmentRegistry,
    EnvironmentRegistry.EnvironmentRegistry.of({
      followStream: (_environmentId: EnvironmentId, source: Stream.Stream<unknown>) => source,
    } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
  ),
);

/** Mounts an atom and resolves once a published value matches. */
const observe = <A>(registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<A>) =>
  Effect.gen(function* () {
    const waiters = new Set<{ match: (value: A) => boolean; done: Deferred.Deferred<A> }>();
    const release = registry.subscribe(
      atom,
      (value) => {
        for (const waiter of waiters) {
          if (waiter.match(value)) {
            waiters.delete(waiter);
            Deferred.doneUnsafe(waiter.done, Exit.succeed(value));
          }
        }
      },
      { immediate: true },
    );
    yield* Effect.addFinalizer(() => Effect.sync(release));
    return (match: (value: A) => boolean) =>
      Effect.gen(function* () {
        const current = registry.get(atom);
        if (match(current)) return current;
        const done = yield* Deferred.make<A>();
        waiters.add({ match, done });
        return yield* Deferred.await(done);
      });
  });

const withRegistry = <A, E, R>(
  body: (registry: AtomRegistry.AtomRegistry) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    return yield* body(registry);
  });

describe("live subscription state", () => {
  it.effect(
    "reports a value from a still-open stream as live, where AsyncResult says waiting",
    () =>
      withRegistry((registry) =>
        Effect.gen(function* () {
          const source = () => Stream.concat(Stream.succeed({ slot: 7 }), Stream.never);
          const raw = createEnvironmentSubscriptionAtomFamily(runtime, {
            label: "test.open-raw",
            subscribe: source,
            idleTtlMs: 0,
          })({ environmentId, input: "raw" });
          const live = createLiveEnvironmentSubscriptionAtomFamily(runtime, {
            label: "test.open-live",
            subscribe: source,
            idleTtlMs: 0,
          })({ environmentId, input: "live" });

          const rawResult = yield* (yield* observe(registry, raw))(AsyncResult.isSuccess);
          assert.isTrue(rawResult.waiting, "an open stream's value stays waiting on AsyncResult");
          const state = yield* (yield* observe(registry, live))(
            (next) => next.status !== "connecting",
          );
          assert.deepStrictEqual(state, { status: "live", value: { slot: 7 } });
          assert.notProperty(state, "waiting");
        }),
      ),
  );

  it.effect("connects, fails with the previous value, retries, and recovers", () =>
    withRegistry((registry) =>
      Effect.gen(function* () {
        const firstValue = yield* Deferred.make<void>();
        const secondFailure = yield* Deferred.make<void>();
        const recovered = yield* Deferred.make<void>();
        let subscription = 0;
        const family = createLiveEnvironmentSubscriptionAtomFamily(runtime, {
          label: "test.lifecycle",
          idleTtlMs: 0,
          subscribe: () => {
            subscription += 1;
            if (subscription === 1) {
              return Stream.fromEffect(Deferred.await(firstValue).pipe(Effect.as(1))).pipe(
                Stream.concat(
                  Stream.fromEffect(
                    Deferred.await(secondFailure).pipe(Effect.andThen(Effect.fail("lost"))),
                  ),
                ),
              );
            }
            return Stream.fromEffect(Deferred.await(recovered).pipe(Effect.as(2))).pipe(
              Stream.concat(Stream.never),
            );
          },
        });
        const atom = family({ environmentId, input: null });
        const next = yield* observe(registry, atom);

        assert.deepStrictEqual(registry.get(atom), { status: "connecting" });
        yield* Deferred.succeed(firstValue, undefined);
        assert.deepStrictEqual(yield* next((state) => state.status === "live"), {
          status: "live",
          value: 1,
        });

        yield* Deferred.succeed(secondFailure, undefined);
        const failed = yield* next((state) => state.status === "failed");
        assert.strictEqual(failed.status, "failed");
        if (failed.status !== "failed") return;
        assert.deepStrictEqual(failed.previous, Option.some(1));
        assert.isFalse(failed.retrying);
        assert.deepStrictEqual(Cause.squash(failed.cause), "lost");
        assert.deepStrictEqual(latestLiveSubscriptionValue(failed), Option.some(1));

        registry.refresh(atom);
        const retrying = yield* next((state) => state.status === "failed" && state.retrying);
        assert.deepStrictEqual(latestLiveSubscriptionValue(retrying), Option.some(1));
        yield* Deferred.succeed(recovered, undefined);
        assert.deepStrictEqual(yield* next((state) => state.status === "live"), {
          status: "live",
          value: 2,
        });
        assert.strictEqual(subscription, 2);
      }),
    ),
  );

  it("maps every AsyncResult shape without a waiting field", () => {
    const states: Array<LiveSubscriptionState<number, string>> = [
      toLiveSubscriptionState(AsyncResult.initial(true)),
      toLiveSubscriptionState(AsyncResult.success(3, { waiting: true })),
      toLiveSubscriptionState(AsyncResult.success(3)),
      toLiveSubscriptionState(
        AsyncResult.failure(Cause.fail("down"), {
          previousSuccess: Option.some(AsyncResult.success(3)),
        }),
      ),
    ];
    assert.deepStrictEqual(
      states.map((state) => state.status),
      ["connecting", "live", "live", "failed"],
    );
    for (const state of states) assert.notProperty(state, "waiting");
    assert.deepStrictEqual(latestLiveSubscriptionValue(states[0]!), Option.none());
    assert.deepStrictEqual(latestLiveSubscriptionValue(states[3]!), Option.some(3));
  });
});
