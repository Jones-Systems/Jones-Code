import { ProviderAdapterProtocolError, type ProviderAdapterError } from "../ProviderAdapter.ts";
import type { ProviderTurnId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const CurrentRevalidation = Context.Reference<
  Effect.Effect<void, ProviderAdapterError> | undefined
>("jones/provider/CurrentStartRevalidation", { defaultValue: () => undefined });

// After a running turn is published, Stop can target that turn without
// cancelling its start claim. Only the owner of this turn can check that intent.
export const CurrentPromptStop = Context.Reference<
  ((providerTurnId: ProviderTurnId) => Effect.Effect<boolean, ProviderAdapterError>) | undefined
>("jones/provider/CurrentPromptStop", { defaultValue: () => undefined });

type Check = Effect.Effect<void, ProviderAdapterError>;

// The owning event sink holds entry while a matching Stop is committing.
// A rolled-back Stop requires fresh checks. Never retry the native operation.
export const CurrentEntry = Context.Reference<
  ((checks: Check, turnId?: ProviderTurnId) => Check) | undefined
>("jones/provider/CurrentStartEntry", { defaultValue: () => undefined });

export const beforeNativeStart = Effect.gen(function* () {
  const check = yield* CurrentRevalidation;
  if (!check) return;
  const enter = yield* CurrentEntry;
  yield* enter ? enter(check) : check;
});

// Only this local refusal proves the reserved producer was never opened.
// A failure returned by the native operation itself can have an unknown outcome.
class UnopenedProducer extends Schema.TaggedError<UnopenedProducer>()("UnopenedProducer", {
  cause: Schema.Defect(),
}) {}

export const isUnopenedProducer = Schema.is(UnopenedProducer);

export const beforeProducerOpen = beforeNativeStart.pipe(
  Effect.mapError((cause) => new UnopenedProducer({ cause })),
);

export const beforePrompt = Effect.fnUntraced(function* (
  driver: ProviderAdapterError["driver"],
  turnId: ProviderTurnId,
  revalidate?: Check,
) {
  const check = revalidate ?? (yield* CurrentRevalidation);
  const stopped = yield* CurrentPromptStop;
  const enter = yield* CurrentEntry;
  const checks = Effect.gen(function* () {
    yield* check ?? Effect.void;
    if (stopped && (yield* stopped(turnId)))
      return yield* new ProviderAdapterProtocolError({
        driver,
        detail: "The turn was stopped before prompt delivery",
      });
  });
  yield* enter ? enter(checks, turnId) : checks;
});
