import { HistoryNotApplied } from "./HistoryDeliveryOutcome.ts";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ContextHandoffBudgetError } from "@t3tools/provider-core/server/failure";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { deliverContextHandoffs } from "../../../orchestration-v2/ContextHandoffDelivery.ts";

const isContextHandoffBudgetError = Schema.is(ContextHandoffBudgetError);

// Only the local budget failure can trigger compaction. Delivery restores this
// invocation's proved-unsent records without admitting another native operation.
export const deliverWithHandoffRecovery = <
  InjectError = never,
  PersistError = never,
  BudgetError = never,
>(
  delivery: Parameters<typeof deliverContextHandoffs<InjectError, PersistError, BudgetError>>[0],
  recovery: {
    readonly input: ProviderAdapter.ProviderAdapterTurnInput;
    readonly compact?: ProviderAdapter.ProviderAdapterSessionRuntime["compactForContextHandoff"];
    readonly revalidate: Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
    readonly budgetAfter: (
      usage: NonNullable<OrchestrationV2ProviderThread["contextUsage"]>,
    ) => number;
    readonly reclaimableBudget: number;
  },
) => {
  let deliveryEffectsStarted = false;
  const markDelivery = Effect.sync(() => {
    deliveryEffectsStarted = true;
  });
  const deliver = (budget: typeof delivery.budget) =>
    recovery.revalidate.pipe(
      Effect.andThen(
        deliverContextHandoffs({
          ...delivery,
          budget,
          // Metadata restoration must not re-open native start admission.
          restore: delivery.restore ?? delivery.persist,
          persist: (handoff) =>
            // A provider may settle before returning its start acknowledgment. Recording
            // delivery after that acknowledgment must not require the run to still be active.
            handoff.delivery?.status === "inline"
              ? delivery.persist(handoff)
              : recovery.revalidate.pipe(
                  Effect.andThen(markDelivery),
                  Effect.andThen(delivery.persist(handoff)),
                ),
          ...(delivery.inject === undefined
            ? {}
            : {
                inject: (history: ProviderAdapter.ProviderAdapterHistoricalContext) =>
                  recovery.revalidate.pipe(
                    Effect.mapError((cause) => new HistoryNotApplied({ cause })),
                    Effect.andThen(markDelivery),
                    Effect.andThen(delivery.inject!(history)),
                  ),
              }),
        }),
      ),
    );
  return deliver(delivery.budget).pipe(
    Effect.catchIf(
      (error): error is ContextHandoffBudgetError =>
        !deliveryEffectsStarted && isContextHandoffBudgetError(error),
      (error) => {
        return Effect.gen(function* () {
          const nativeId = delivery.providerThread.nativeThreadRef?.nativeId;
          if (
            delivery.deferInline ||
            !recovery.compact ||
            !nativeId ||
            delivery.handoffs.some(
              (handoff) =>
                handoff.delivery?.nativeThreadId === nativeId &&
                handoff.delivery.status === "pending",
            )
          )
            return yield* error;
          // A pure preview proves that the intact request plus reserves can fit
          // after reclaiming history. Zero occupancy is a capacity bound, not telemetry.
          yield* deliverContextHandoffs({
            handoffs: delivery.handoffs,
            providerThread: delivery.providerThread,
            alreadyDeliveredItemIds: delivery.alreadyDeliveredItemIds,
            budget: recovery.reclaimableBudget,
            persist: () => Effect.void,
          });
          yield* recovery.revalidate;
          const usage = yield* recovery.compact({
            ...recovery.input,
            revalidateStartAdmission: recovery.revalidate,
          });
          yield* recovery.revalidate;
          return yield* deliver(recovery.budgetAfter(usage));
        });
      },
    ),
  );
};
