import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as Coordinator from "./OriginCoordinator.ts";
import * as Signals from "./OriginSignals.ts";
import { start } from "./registration.ts";

const unused = () => Effect.die("Unexpected peer mutation or token resolution");
const emptyLinks = PeerLinks.PeerLinks.of({
  enabled: Effect.succeed(true),
  list: Effect.succeed([]),
  names: Effect.succeed([]),
  currentGeneration: unused,
  link: unused,
  linkUnlessLinked: unused,
  describe: unused,
  get: unused,
  unlink: unused,
  resolve: unused,
  recordOutcome: unused,
  recordExpiry: unused,
});
const links = Layer.succeed(PeerLinks.PeerLinks, emptyLinks);

it.effect(
  "server-owned worker starts once, survives a request Scope and reconciles durable intent plus ten-minute cadence",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const count = yield* Ref.make(0);
        const first = yield* Deferred.make<void>();
        const second = yield* Deferred.make<void>();
        const third = yield* Deferred.make<void>();
        const coordinator = Coordinator.OriginCoordinator.of({
          reconcile: () =>
            Effect.gen(function* () {
              const value = yield* Ref.updateAndGet(count, (n) => n + 1);
              yield* Deferred.succeed(
                value === 1 ? first : value === 2 ? second : third,
                undefined,
              );
            }),
        });
        yield* start.pipe(Effect.provideService(Coordinator.OriginCoordinator, coordinator));
        yield* Deferred.await(first);
        // A request can end without cancelling the server-owned follower.
        yield* Effect.scoped(Effect.void);
        const signals = yield* Signals.OriginSignals;
        yield* signals.changed;
        yield* Deferred.await(second);
        expect(yield* Ref.get(count)).toBe(2);
        yield* TestClock.adjust(Coordinator.FALLBACK_MS);
        yield* Deferred.await(third);
        expect(yield* Ref.get(count)).toBe(3);
      }),
    ).pipe(Effect.provide(Layer.merge(Signals.layer, links))),
);

it.effect("idle ticks stay local and wake only on membership, generation or health changes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("receiver");
      let generation = "first";
      let active = true;
      let failed = false;
      let probes = 0;
      let samples = 0;
      const changes: Array<ReadonlyMap<EnvironmentId, string | null>> = [];
      const first = yield* Deferred.make<void>();
      const tick = TestClock.adjust(1_000);
      const local = Layer.succeed(PeerLinks.PeerLinks, {
        ...emptyLinks,
        list: Effect.sync(() => {
          probes++;
          return [];
        }),
        names: Effect.sync(() => {
          samples++;
          return active ? [{ environmentId, label: "receiver" }] : [];
        }),
        currentGeneration: () => Effect.sync(() => Option.some(generation)),
        get: () =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            return Option.some({
              environmentId,
              label: "receiver",
              urls: [],
              access: "read-only" as const,
              linkedAt: DateTime.makeUnsafe(0),
              expiresAt: DateTime.makeUnsafe(100_000),
              lastReachedAt: now,
              lastError: failed ? "offline" : null,
            });
          }),
      });
      yield* start.pipe(
        Effect.provideService(Coordinator.OriginCoordinator, {
          reconcile: (delta) =>
            Effect.gen(function* () {
              changes.push(delta);
              yield* Deferred.succeed(first, undefined);
            }),
        }),
        Effect.provide(local),
      );
      yield* Deferred.await(first);
      yield* TestClock.adjust(5_000);
      expect(probes).toBe(0);
      expect(samples).toBe(6);
      expect(changes).toHaveLength(1);
      failed = true;
      yield* tick;
      failed = false;
      yield* tick;
      expect(changes).toHaveLength(3);
      generation = "replacement";
      yield* tick;
      expect(changes).toHaveLength(4);
      // names omits expired or removed links, even if the stored generation remains.
      active = false;
      yield* tick;
      expect(changes).toHaveLength(5);
      active = true;
      yield* tick;
      expect(changes.map((delta) => delta.get(environmentId))).toEqual([
        "first",
        "first",
        "first",
        "replacement",
        null,
        "replacement",
      ]);
      expect(probes).toBe(0);
    }),
  ).pipe(Effect.provide(Signals.layer)),
);
