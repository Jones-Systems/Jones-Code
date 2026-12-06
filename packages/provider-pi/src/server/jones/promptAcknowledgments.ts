import type {
  MessageId,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { piRecordField, piRecordNumber, piRecordString, type PiRpcRecord } from "../rpc.ts";

type TurnId = OrchestrationV2ProviderTurn["id"];

export interface PiPromptSend {
  readonly providerTurnId: TurnId;
  readonly kind: "turn_start" | "steer";
  readonly record: PiRpcRecord;
  readonly messageId?: MessageId;
  readonly onNativeSteerOutcome?: ProviderAdapter.ProviderAdapterV2SteerOutcomeCallback;
}

type PendingPrompt = PiPromptSend & { readonly id: string };

interface TrackedPrompt {
  readonly prompt: PendingPrompt;
  /** Pi started a run or read a user message after this offer was sent. */
  reachedNative: boolean;
  /** When reconciliation first saw this offer unacknowledged; null restarts its window. */
  reconcilingSince: number | null;
}

export const PI_PROMPT_ACK_SETTLEMENT_GRACE = Duration.seconds(1);
/** Pi reports idle while an offer runs its async `input` hook, which can take seconds. */
const PI_PROMPT_ACK_DEADLINE_SECONDS = 30;
const PI_PROMPT_ACK_DEADLINE_MILLIS = PI_PROMPT_ACK_DEADLINE_SECONDS * 1_000;

type Reconciliation =
  /** The retired offers' native work ran and settled. */
  | { readonly _tag: "settle" }
  /** Probe again after `delay`; `confirm` marks the final check after native work settled. */
  | { readonly _tag: "probe_again"; readonly confirm: boolean; readonly delay: Duration.Duration }
  /** A native run is active; its agent_settled starts the next probe. */
  | { readonly _tag: "await_native_settle" }
  /** The offers were retired without evidence that Pi ran them. */
  | { readonly _tag: "fail"; readonly failure: OrchestrationV2ProviderFailure };

// The adapter holds its session event permit while changing ACK ownership.
export function makePiPromptAcknowledgments() {
  let pending: Array<TrackedPrompt> = [];
  let drained: Deferred.Deferred<void, ProviderAdapter.ProviderAdapterProtocolError> | null = null;
  let requireResponseId = false;
  let nativeRunActive = false;
  const offersFor = (providerTurnId: TurnId) =>
    pending.filter(({ prompt }) => prompt.providerTurnId === providerTurnId);
  const hasPending = (providerTurnId: TurnId, kind?: PiPromptSend["kind"]) =>
    pending.some(
      ({ prompt }) =>
        prompt.providerTurnId === providerTurnId && (kind === undefined || prompt.kind === kind),
    );

  const releaseIfDrained = Effect.fnUntraced(function* () {
    if (pending.length !== 0 || drained === null) return;
    const barrier = drained;
    drained = null;
    yield* Deferred.succeed(barrier, undefined);
  });

  // Retired offers are never resent. A late reply must then carry its ID to be ignored safely.
  const retire = Effect.fnUntraced(function* (providerTurnId: TurnId, reason: string) {
    requireResponseId = true;
    const previousCount = pending.length;
    pending = pending.filter(({ prompt }) => prompt.providerTurnId !== providerTurnId);
    yield* releaseIfDrained();
    yield* Effect.logWarning("Pi settled with missing prompt acknowledgments.", {
      count: previousCount - pending.length,
      reason,
    });
  });

  return {
    get drainBarrier() {
      return drained;
    },
    track: Effect.fnUntraced(function* (prompt: PendingPrompt) {
      drained ??= yield* Deferred.make<void, ProviderAdapter.ProviderAdapterProtocolError>();
      pending.push({ prompt, reachedNative: false, reconcilingSince: null });
    }),
    take: Effect.fnUntraced(function* (id: string | undefined) {
      const index =
        id === undefined
          ? requireResponseId
            ? -1
            : 0
          : pending.findIndex(({ prompt }) => prompt.id === id);
      if (index < 0) return undefined;
      const [response] = pending.splice(index, 1);
      yield* releaseIfDrained();
      return response?.prompt;
    }),
    hasPending,
    /** Records live native lifecycle evidence; replayed wake events do not pass through here. */
    observeNativeEvent: (event: PiRpcRecord) => {
      const type = event["type"];
      if (type === "agent_settled") nativeRunActive = false;
      if (type === "agent_start") nativeRunActive = true;
      const readUserMessage =
        type === "message_start" && piRecordString(event["message"], "role") === "user";
      if (type !== "agent_start" && !readUserMessage) return;
      for (const tracked of pending) tracked.reachedNative = true;
    },
    /** A resolved dialog shows the offer's input hook is still progressing. */
    restartReconciliation: (providerTurnId: TurnId) => {
      for (const tracked of offersFor(providerTurnId)) tracked.reconcilingSince = null;
    },
    reconcile: Effect.fnUntraced(function* (
      providerTurnId: TurnId,
      state: unknown,
      confirmed: boolean,
    ): Effect.fn.Return<Reconciliation> {
      const offers = offersFor(providerTurnId);
      const idle =
        piRecordField(state, "isStreaming") === false &&
        piRecordField(state, "isCompacting") !== true &&
        (piRecordNumber(state, "pendingMessageCount") ?? 0) === 0;
      if (!idle && nativeRunActive) {
        // A run can outlast the window; offers it did not read get a fresh one after it settles.
        for (const tracked of offers) tracked.reconcilingSince = null;
        return { _tag: "await_native_settle" };
      }
      if (idle && offers.every((tracked) => tracked.reachedNative)) {
        if (!confirmed)
          return {
            _tag: "probe_again",
            confirm: true,
            delay: PI_PROMPT_ACK_SETTLEMENT_GRACE,
          };
        yield* retire(providerTurnId, "native_work_settled");
        return { _tag: "settle" };
      }
      const now = yield* Clock.currentTimeMillis;
      let windowStart = 0;
      for (const tracked of offers) {
        tracked.reconcilingSince ??= now;
        windowStart = Math.max(windowStart, tracked.reconcilingSince);
      }
      const remaining = windowStart + PI_PROMPT_ACK_DEADLINE_MILLIS - now;
      if (remaining > 0) {
        // Idle Pi reports progress through events; a busy Pi without a run is rechecked.
        const delay = idle
          ? remaining
          : Math.min(remaining, Duration.toMillis(PI_PROMPT_ACK_SETTLEMENT_GRACE));
        return {
          _tag: "probe_again",
          confirm: false,
          delay: Duration.millis(delay),
        };
      }
      yield* retire(providerTurnId, idle ? "never_started" : "busy_without_run");
      return {
        _tag: "fail",
        failure: makeProviderFailure({
          message: `Pi did not acknowledge or start the message within ${PI_PROMPT_ACK_DEADLINE_SECONDS} seconds. It was not resent.`,
          class: "provider_error",
          retryable: false,
        }),
      };
    }),
    /** State probes kept failing while an acknowledgment was the remaining obstacle. */
    retireUnreachable: Effect.fnUntraced(function* (providerTurnId: TurnId) {
      yield* retire(providerTurnId, "state_unavailable");
      return makeProviderFailure({
        message: "Pi stopped answering state checks while a message was unacknowledged.",
        class: "transport_error",
        retryable: false,
      });
    }),
  };
}
