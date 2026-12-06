import type { MessageId, OrchestrationV2ProviderTurn } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import type { PiRpcRecord } from "../rpc.ts";

type TurnId = OrchestrationV2ProviderTurn["id"];

export interface PiPromptSend {
  readonly providerTurnId: TurnId;
  readonly kind: "turn_start" | "steer";
  readonly record: PiRpcRecord;
  readonly messageId?: MessageId;
  readonly onNativeSteerOutcome?: ProviderAdapter.ProviderAdapterV2SteerOutcomeCallback;
}

type PendingPrompt = PiPromptSend & { readonly id: string };

export const PI_PROMPT_ACK_SETTLEMENT_GRACE = "1 second";

// The adapter holds its session event permit while changing ACK ownership.
export function makePiPromptAcknowledgments() {
  let pending: Array<PendingPrompt> = [];
  let drained: Deferred.Deferred<void, ProviderAdapter.ProviderAdapterProtocolError> | null = null;
  let requireResponseId = false;
  const hasPending = (providerTurnId: TurnId, kind?: PiPromptSend["kind"]) =>
    pending.some(
      (prompt) =>
        prompt.providerTurnId === providerTurnId && (kind === undefined || prompt.kind === kind),
    );

  const releaseIfDrained = Effect.fnUntraced(function* () {
    if (pending.length !== 0 || drained === null) return;
    const barrier = drained;
    drained = null;
    yield* Deferred.succeed(barrier, undefined);
  });

  return {
    get drainBarrier() {
      return drained;
    },
    track: Effect.fnUntraced(function* (prompt: PendingPrompt) {
      drained ??= yield* Deferred.make<void, ProviderAdapter.ProviderAdapterProtocolError>();
      pending.push(prompt);
    }),
    take: Effect.fnUntraced(function* (id: string | undefined) {
      const index =
        id === undefined
          ? requireResponseId
            ? -1
            : 0
          : pending.findIndex((prompt) => prompt.id === id);
      if (index < 0) return undefined;
      const response = pending.splice(index, 1)[0];
      yield* releaseIfDrained();
      return response;
    }),
    hasPending,
    reconcileIdle: Effect.fnUntraced(function* (
      providerTurnId: TurnId,
      confirmedAfterGrace: boolean,
    ) {
      if (!hasPending(providerTurnId)) return "settle" as const;
      if (!confirmedAfterGrace) return "confirm_after_grace" as const;

      // An untagged late reply is ambiguous once a newer offer can be in flight.
      requireResponseId = true;
      const previousCount = pending.length;
      pending = pending.filter((prompt) => prompt.providerTurnId !== providerTurnId);
      yield* releaseIfDrained();
      yield* Effect.logWarning("Pi settled with missing prompt acknowledgments.", {
        count: previousCount - pending.length,
      });
      return "settle" as const;
    }),
  };
}
