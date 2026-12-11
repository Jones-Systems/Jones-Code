import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../../serverActivation.ts";
import * as SlotPoolService from "./SlotPoolService.ts";
import { bootWorkerStarted } from "../composition/BootWorkers.ts";

export class SlotPoolReconciler extends Context.Service<
  SlotPoolReconciler,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/jones/slotPool/SlotPoolReconciler") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const pools = yield* SlotPoolService.SlotPoolService;

  const start: SlotPoolReconciler["Service"]["start"] = Effect.fn("SlotPoolReconciler.start")(
    function* () {
      yield* bootWorkerStarted("slot-pool-reconciler");
      // Take the event cursor before recovery inspects any slot, as the dependency reactor does.
      // A leaf that settles after its inspection is then replayed rather than lost. Replaying an
      // outcome recovery already applied changes nothing: the emptied slot no longer names its leaf.
      const domainEvents = yield* Effect.exit(engine.acquireDomainEvents);
      yield* forkParked(
        Effect.gen(function* () {
          yield* pools
            .recoverPools()
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Slot pool initial recovery failed", { cause }),
              ),
            );
          // Recovery runs even if acquisition failed; that failure then ends the stream below.
          yield* Stream.runForEach(Stream.unwrap(domainEvents), (event) =>
            pools.handleDomainEvent(event).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Slot pool domain event reaction failed", {
                  eventType: event.type,
                  threadId: event.threadId,
                  cause,
                }),
              ),
            ),
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Slot pool reconciler stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return SlotPoolReconciler.of({ start });
});

export const layer = Layer.effect(SlotPoolReconciler, make);
