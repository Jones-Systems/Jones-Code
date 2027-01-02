import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { piRecordField, piRecordNumber, piRecordString, type PiRpcRecord } from "../rpc.ts";

type TurnId = OrchestrationV2ProviderTurn["id"];

export interface PiPromptSend {
  readonly providerTurnId: TurnId;
  readonly kind: "turn_start" | "steer";
  readonly record: PiRpcRecord;
  readonly inlineContextLength?: number;
  readonly steer?: ProviderAdapter.ProviderAdapterTurnMessage;
  readonly onNativeSteerOutcome?: ProviderAdapter.ProviderAdapterSteerOutcomeCallback;
  readonly onUnconfirmed?: ProviderAdapter.ProviderAdapterSteerInput["onUnconfirmed"];
}

/**
 * A steer held during a compaction already shows as `pending`, which otherwise proves Pi has not
 * read it. Save that its read is unknown before offering it, so a lost reply cannot send it twice.
 * False means the save did not finish: keep the steer unsent, and the end of the turn requeues it.
 */
export const mayReleaseHeldPrompt = (held: PiPromptSend) =>
  held.onUnconfirmed === undefined
    ? Effect.succeed(true)
    : held.onUnconfirmed.pipe(Effect.timeoutOption("2 seconds"), Effect.map(Option.isSome));

type PendingPrompt = PiPromptSend & { readonly id: string };

interface TrackedPrompt {
  readonly prompt: PendingPrompt;
  readonly text: string | undefined;
  /** Pi read a user message attributed to this offer. */
  read: boolean;
  /** Start of this offer's deadline window; null starts a fresh one at the next reconciliation. */
  reconcilingSince: number | null;
}

/** An acknowledged offer whose user message Pi has yet to read. */
interface OwedRead {
  readonly providerTurnId: TurnId;
  readonly text: string | undefined;
}

export const PI_PROMPT_ACK_SETTLEMENT_GRACE = Duration.seconds(1);
/** Pi reports idle while an offer runs its async `input` hook, which can take seconds. */
const PI_PROMPT_ACK_DEADLINE_SECONDS = 30;
const PI_PROMPT_ACK_DEADLINE_MILLIS = PI_PROMPT_ACK_DEADLINE_SECONDS * 1_000;
export const PI_PROMPT_ACK_DEADLINE = Duration.seconds(PI_PROMPT_ACK_DEADLINE_SECONDS);

type Reconciliation =
  /** Pi read every unacknowledged offer, and its native work settled. */
  | { readonly _tag: "settle" }
  /** Probe again after `delay`; `confirm` marks the final check after native work settled. */
  | { readonly _tag: "probe_again"; readonly confirm: boolean; readonly delay: Duration.Duration }
  /** A native run is active; its agent_settled starts the next probe. */
  | { readonly _tag: "await_native_settle" }
  /** The window lapsed without evidence that Pi read every offer. */
  | { readonly _tag: "fail"; readonly failure: OrchestrationV2ProviderFailure };

function userMessageText(message: unknown): string {
  const content = piRecordField(message, "content");
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      piRecordField(block, "type") === "text" ? (piRecordString(block, "text") ?? "") : "",
    )
    .join("");
}

// The adapter holds its session event permit while changing ACK ownership.
export function makePiPromptAcknowledgments() {
  let pending: Array<TrackedPrompt> = [];
  let owedReads: Array<OwedRead> = [];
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
  const forgetOwedReads = (providerTurnId: TurnId) => {
    owedReads = owedReads.filter((owed) => owed.providerTurnId !== providerTurnId);
  };

  const releaseIfDrained = Effect.fnUntraced(function* (
    failure?: ProviderAdapter.ProviderAdapterProtocolError,
  ) {
    if (pending.length !== 0 || drained === null) return;
    const barrier = drained;
    drained = null;
    if (failure === undefined) yield* Deferred.succeed(barrier, undefined);
    else yield* Deferred.fail(barrier, failure);
  });

  // Pi reads queued user messages in order. Acknowledged offers it still owes are matched
  // first, so an earlier steer's read never stands in for one still in its input hook.
  const attributeUserRead = (text: string) => {
    const owedMatch = owedReads.findIndex((owed) => owed.text === text);
    if (owedMatch >= 0) {
      owedReads.splice(owedMatch, 1);
      return;
    }
    const offerMatch = pending.find((tracked) => !tracked.read && tracked.text === text);
    if (offerMatch !== undefined) {
      offerMatch.read = true;
      return;
    }
    // Input hooks and templates can rewrite text; fall back to queue order.
    if (owedReads.length > 0) {
      owedReads.shift();
      return;
    }
    const oldestUnread = pending.find((tracked) => !tracked.read);
    if (oldestUnread !== undefined) oldestUnread.read = true;
  };

  return {
    get drainBarrier() {
      return drained;
    },
    get nativeRunActive() {
      return nativeRunActive;
    },
    track: Effect.fnUntraced(function* (prompt: PendingPrompt) {
      drained ??= yield* Deferred.make<void, ProviderAdapter.ProviderAdapterProtocolError>();
      pending.push({
        prompt,
        text: piRecordString(prompt.record, "message"),
        read: false,
        reconcilingSince: yield* Clock.currentTimeMillis,
      });
    }),
    take: Effect.fnUntraced(function* (
      id: string | undefined,
      response: PiRpcRecord,
      activeTurnId: TurnId | undefined,
    ) {
      const index =
        id === undefined
          ? requireResponseId
            ? -1
            : 0
          : pending.findIndex(({ prompt }) => prompt.id === id);
      if (index < 0) return undefined;
      const [taken] = pending.splice(index, 1);
      // A late ACK drains the ended turn's barrier without leaving a read for the next turn.
      if (
        taken !== undefined &&
        taken.prompt.providerTurnId === activeTurnId &&
        !taken.read &&
        response["success"] === true &&
        piRecordString(response["data"], "disposition") !== "handled"
      ) {
        owedReads.push({ providerTurnId: taken.prompt.providerTurnId, text: taken.text });
      }
      yield* releaseIfDrained();
      return taken?.prompt;
    }),
    hasPending,
    isPending: (id: string) => pending.some(({ prompt }) => prompt.id === id),
    /** Records live native lifecycle evidence; replayed wake events do not pass through here. */
    observeNativeEvent: (event: PiRpcRecord) => {
      const type = event["type"];
      if (type === "agent_settled") nativeRunActive = false;
      if (type === "agent_start") {
        nativeRunActive = true;
        // Offers this run does not read get a fresh window once it settles.
        for (const tracked of pending) tracked.reconcilingSince = null;
      }
      if (type === "message_start" && piRecordString(event["message"], "role") === "user") {
        attributeUserRead(userMessageText(event["message"]));
      }
    },
    /** A resolved dialog shows the offer's input hook is still progressing. */
    restartReconciliation: Effect.fnUntraced(function* (providerTurnId: TurnId) {
      const now = yield* Clock.currentTimeMillis;
      for (const tracked of offersFor(providerTurnId)) tracked.reconcilingSince = now;
    }),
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
      if (idle && offers.every((tracked) => tracked.read)) {
        if (!confirmed)
          return {
            _tag: "probe_again",
            confirm: true,
            delay: PI_PROMPT_ACK_SETTLEMENT_GRACE,
          };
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
      return {
        _tag: "fail",
        failure: makeProviderFailure({
          message: `Pi did not acknowledge or start the message within ${PI_PROMPT_ACK_DEADLINE_SECONDS} seconds. It was not resent.`,
          class: "provider_error",
          retryable: false,
        }),
      };
    }),
    forgetOwedReads,
    /** Retired offers are never resent. Unread offers can still start from their input hooks. */
    retireTurn: Effect.fnUntraced(function* (
      providerTurnId: TurnId,
      failure?: ProviderAdapter.ProviderAdapterProtocolError,
    ) {
      forgetOwedReads(providerTurnId);
      const offers = offersFor(providerTurnId);
      if (offers.length === 0) return 0;
      requireResponseId = true;
      pending = pending.filter(({ prompt }) => prompt.providerTurnId !== providerTurnId);
      yield* releaseIfDrained(failure);
      const unread = offers.filter((tracked) => !tracked.read).length;
      yield* Effect.logWarning("Pi turn ended with missing prompt acknowledgments.", {
        count: offers.length,
        unread,
      });
      return unread;
    }),
  };
}

/** State probes kept failing while an acknowledgment was the remaining obstacle. */
export const piPromptAckUnreachableFailure = () =>
  makeProviderFailure({
    message: "Pi stopped answering state checks while a message was unacknowledged.",
    class: "transport_error",
    retryable: false,
  });
