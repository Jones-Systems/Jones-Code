import type { ProviderTurnId } from "@t3tools/contracts/baseSchemas";
import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderAdapterError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import {
  atClaudeEntry,
  claudeStartCancelled,
  CurrentPromptStop,
  type ClaudeStart,
} from "./StartAdmission.ts";
import { offerWithinClaudeBudget } from "./claudeSilenceWatch.ts";

// The stream reader can outlive startTurn. Keep entry evidence on the exact
// turn, including while its terminal event is queued for ingestion.
export interface ClaudePromptOffer {
  readonly start: ClaudeStart | undefined;
  entered: boolean;
  stopped: boolean;
}

interface PromptContext {
  readonly providerTurnId: ProviderTurnId;
  readonly promptOffer?: ClaudePromptOffer;
  readonly promptOfferCommitted?: true;
  readonly promptOfferAbandoned?: true;
  readonly nativeWakeStarted: boolean;
  promptNeverOffered?: true;
}

export function beforeClaudeOffer(context: PromptContext) {
  return (
    context.promptOffer?.entered === false &&
    !context.promptOfferCommitted &&
    !context.promptOfferAbandoned &&
    !context.nativeWakeStarted
  );
}

// A result belongs at most to the prompt already offered when it arrived.
// The SDK runner observes queue insertion synchronously. For opaque runners
// the offer itself can deliver before its acknowledgement comes back.
export function makeClaudeResultOrder(active: () => PromptContext | null) {
  const decoded = new WeakMap<SDKResultMessage, ClaudePromptOffer | null>();
  const arrivals = new WeakMap<SDKResultMessage, ClaudePromptOffer | null>();
  return {
    decoded(message: SDKResultMessage) {
      const turn = active();
      decoded.set(message, turn?.promptOfferCommitted ? (turn.promptOffer ?? null) : null);
    },
    received(message: SDKResultMessage) {
      const offer = active()?.promptOffer;
      const original = decoded.get(message);
      decoded.delete(message);
      arrivals.set(message, original !== undefined ? original : offer?.entered ? offer : null);
    },
    predates(
      message: SDKResultMessage,
      turn: PromptContext & { readonly input: { readonly resume?: boolean } },
    ) {
      return (
        !turn.input.resume &&
        turn.promptOffer !== undefined &&
        arrivals.get(message) !== turn.promptOffer
      );
    },
  };
}

// A pending Stop must resolve before a concurrent failure picks the terminal
// status. Losing the launch claim alone is not proof of a committed Stop.
export const settleClaudeRefusal = Effect.fnUntraced(function* (context: PromptContext) {
  const offer = context.promptOffer;
  if (!offer || !beforeClaudeOffer(context)) return;
  while (offer.start?.writingStop) yield* Deferred.await(offer.start.writingStop);
  const stopped = offer.stopped || offer.start?.stopped === true;
  if (stopped) context.promptNeverOffered = true;
  return {
    status: stopped ? ("interrupted" as const) : ("failed" as const),
    evidenceKind: "local_failure" as const,
    promptDropped: true as const,
  };
});

export const offerClaudePrompt = Effect.fnUntraced(function* <E>(input: {
  readonly context: PromptContext;
  readonly offer: ClaudePromptOffer;
  readonly revalidate: Effect.Effect<void, ProviderAdapterError>;
  readonly checkAuto: Effect.Effect<void, E>;
  readonly attached: () => boolean;
  readonly cancelled: () => E;
  readonly send: (canQueue: () => boolean) => Effect.Effect<void, E>;
  readonly commit: () => void;
}) {
  const { context, offer, attached, revalidate, checkAuto, commit } = input;
  const { start } = offer;

  // A read can mask interruption. Bound its join and request cancellation
  // without waiting for cleanup. Only the waiting fiber can offer the prompt.
  const read = <A>(checks: Effect.Effect<A, E | ProviderAdapterError>) =>
    Effect.acquireUseRelease(
      Effect.forkDetach(checks, { startImmediately: true }),
      Fiber.join,
      (fiber) => Effect.sync(() => fiber.interruptUnsafe()),
    );
  const checks = Effect.gen(function* () {
    yield* revalidate;
    const stopped = yield* CurrentPromptStop;
    if (stopped && (yield* stopped(context.providerTurnId))) return false;
    yield* checkAuto;
    return true;
  });

  // Entry into an opaque offer can mean delivery, even on failure. Only an
  // explicit rejection at the synchronous queue boundary rules that out.
  const send = atClaudeEntry(start, read(Effect.andThen(revalidate, checkAuto)), (allowed) => {
    const canQueue = () => {
      if (context.promptOfferCommitted) return false;
      offer.entered = allowed() && attached();
      return offer.entered;
    };
    return Effect.suspend(() =>
      canQueue() ? input.send(canQueue) : Effect.fail(input.cancelled()),
    );
  });
  const checkedSend = Effect.gen(function* () {
    if (yield* read(checks)) yield* send;
    else offer.stopped = true;
  });
  const hung = yield* Effect.uninterruptibleMask((restore) =>
    restore(offerWithinClaudeBudget(checkedSend)).pipe(
      Effect.tap((abandoned) => (abandoned || offer.stopped ? Effect.void : Effect.sync(commit))),
      Effect.catchIf(
        () => beforeClaudeOffer(context) && claudeStartCancelled(start),
        () => Effect.succeed(false),
      ),
    ),
  );
  // Expiry before entry is a local refusal. Only a possibly delivered offer
  // needs to retire the query, which may still own earlier background work.
  if (hung && !beforeClaudeOffer(context)) return "hung" as const;
  return context.promptOfferCommitted ? ("sent" as const) : ("stopped" as const);
});
