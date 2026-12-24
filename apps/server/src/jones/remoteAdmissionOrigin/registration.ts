import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as Bindings from "./OriginPeerBindings.ts";
import * as Delivery from "./OriginDelivery.ts";
import * as Coordinator from "./OriginCoordinator.ts";
import * as Signals from "./OriginSignals.ts";
import { bootWorkerStarted } from "../composition/BootWorkers.ts";

/** Reuse this exact layer reference for Forwarding and the coordinator. */
export const servicesLayer = Delivery.layer.pipe(
  Layer.provideMerge(Bindings.layer),
  Layer.provideMerge(Signals.layer),
);

// names omits expired links. Only the error edge matters: successful calls keep
// updating lastReachedAt, which must not wake another round of peer calls.
type Snapshot = Map<EnvironmentId, { generation: string; failed: boolean }>;
const linkSnapshot = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const snapshot: Snapshot = new Map();
  if (!(yield* links.enabled)) return snapshot;
  for (const { environmentId } of yield* links.names) {
    const generation = yield* links.currentGeneration(environmentId);
    if (Option.isNone(generation)) continue;
    const link = yield* links.get(environmentId);
    if (Option.isSome(link)) {
      snapshot.set(environmentId, {
        generation: generation.value,
        failed: link.value.lastError !== null,
      });
    }
  }
  return snapshot;
});

export const start = Effect.gen(function* () {
  yield* bootWorkerStarted("remote-admission-origin");
  const coordinator = yield* Coordinator.OriginCoordinator;
  const signals = yield* Signals.OriginSignals;
  let previous: Snapshot = new Map();
  let lastReconcile = -Infinity;
  // This effect and every coordinator child inherit the server layer's Scope,
  // independently of the request that prepared an observation.
  yield* Effect.gen(function* () {
    while (true) {
      const snapshot = yield* linkSnapshot.pipe(Effect.orElseSucceed(() => undefined));
      const clock = DateTime.toEpochMillis(yield* DateTime.now);
      const full = clock - lastReconcile >= Coordinator.FALLBACK_MS;
      const changes = new Map<EnvironmentId, string | null>();
      if (snapshot) {
        for (const [id, link] of snapshot) {
          const old = previous.get(id);
          if (full || old?.generation !== link.generation || old.failed !== link.failed)
            changes.set(id, link.generation);
        }
        for (const id of previous.keys()) {
          if (!snapshot.has(id)) changes.set(id, null);
        }
      }
      if (full || changes.size > 0) {
        // A failed metadata read must neither retire followers nor prevent local delivery.
        const result = yield* Effect.result(coordinator.reconcile(changes));
        if (result._tag === "Failure") {
          yield* Effect.logWarning(
            "Origin launch reconciliation is unavailable; retained intent will be revisited.",
          );
        } else if (snapshot) {
          previous = snapshot;
          if (full) lastReconcile = clock;
        }
      }
      const intentChanged = yield* Effect.race(
        signals.take.pipe(Effect.as(true)),
        Effect.sleep(1_000).pipe(Effect.as(false)),
      );
      if (intentChanged) lastReconcile = -Infinity;
    }
  }).pipe(Effect.forkScoped);
});
export const workerLayer = Layer.effectDiscard(start).pipe(Layer.provide(Coordinator.layer));
