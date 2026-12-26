import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
      const acquire = Effect.exit(engine.acquireDomainEvents);
      let domainEvents = yield* acquire;
      const recover = pools
        .recoverPools()
        .pipe(
          Effect.catchCause((cause) => Effect.logWarning("Slot pool recovery failed", { cause })),
        );
      yield* forkParked(
        Effect.gen(function* () {
          for (let attempt = 0; ; attempt++) {
            // At startup, recovery runs even if acquisition failed; that failure then ends the
            // stream below. Later on it finds the leaves that ended while no stream was running.
            if (attempt === 0 || Exit.isSuccess(domainEvents)) yield* recover;
            const exit = yield* Stream.runForEach(Stream.unwrap(domainEvents), (event) =>
              pools.handleDomainEvent(event).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Slot pool domain event reaction failed", {
                    eventType: event.type,
                    threadId: event.threadId,
                    cause,
                  }),
                ),
              ),
            ).pipe(Effect.exit);
            if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)) {
              return yield* Effect.interrupt;
            }
            const delayMs = Math.min(60_000, 1_000 * 2 ** attempt);
            yield* Effect.logWarning("Slot pool event stream stopped; starting it again", {
              delayMs,
              ...(Exit.isFailure(exit) ? { cause: exit.cause } : {}),
            });
            yield* Effect.sleep(delayMs);
            domainEvents = yield* acquire;
          }
        }),
      );
    },
  );

  return SlotPoolReconciler.of({ start });
});

export const layer = Layer.effect(SlotPoolReconciler, make);
