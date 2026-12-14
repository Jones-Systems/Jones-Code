import { sleepSilenceTick } from "../silenceSleepGuard.ts";
import { itemFingerprint, type SilenceObservation } from "./CodexSilenceRecovery.ts";
import { PROVIDER_RETRY_BUDGET_MS } from "@t3tools/provider-core/server/failure";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

/**
 * Ends a turn Codex acknowledged and then went silent on. Anything that can make Codex quiet for
 * a good reason suspends the budget: a request waiting on the user, and an item still open for
 * work Codex runs outside the model.
 */
export const CODEX_TURN_SILENT = "codex_turn_silent";

/** Matches the budget the Claude adapter gives an unanswered request, so providers fail alike. */
export const CODEX_TURN_SILENCE_BUDGET_MS = PROVIDER_RETRY_BUDGET_MS;

export function codexTurnSilenceMessage(
  silentMs: number,
  progressed = false,
  confirmed = false,
): string {
  const minutes = Math.max(1, Math.floor(silentMs / 60_000));
  const prefix = progressed
    ? "Codex stopped sending updates"
    : "Codex accepted this message and then sent nothing";
  const message = `${prefix} for ${minutes} minutes.`;
  return confirmed
    ? `${message} Codex confirmed the turn has stopped.`
    : `${message} The turn may still be running. Send the message again only after checking what finished and what is still running.`;
}

// Items the model produces stream deltas, and Codex's own stream watchdog reports a stalled one as
// a retry notice. Every other item, including a type this build does not know, is work Codex may
// run silently for as long as it needs, so it holds the budget until the item completes.
const MODEL_OUTPUT_ITEM_TYPES: ReadonlySet<string> = new Set([
  "userMessage",
  "hookPrompt",
  "agentMessage",
  "functionCallOutput",
  "plan",
  "reasoning",
  "imageView",
  "enteredReviewMode",
  "exitedReviewMode",
]);

// Waiting on a server request that names no thread cannot be tied to one turn, so it holds all.
const ANY_THREAD = "*";
const MAX_TRACKED_THREADS = 1_024;

interface ThreadActivity {
  lastActivityMs: number;
  revision: number;
  progressed: boolean;
  readonly items: Map<string, string>;
  wake?: { readonly turnId: string; used: boolean };
  readonly openWork: Map<string, string>;
}

export interface CodexTurnSilenceWatch {
  readonly runtimeGeneration: string;
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
  /** False once the turn settled or its runtime retired, which ends the watch. */
  readonly isCurrent: Effect.Effect<boolean>;
  /** True while another owner holds the turn's deadline, such as a provider retry or a stop. */
  readonly isSuppressed: Effect.Effect<boolean>;
  readonly onSilent: (
    silentMs: number,
    observation: SilenceObservation,
  ) => Effect.Effect<void | "rearm">;
}

export interface CodexTurnSilenceGuard {
  /** Sees every incoming frame on the reader, including those the schema later rejects. */
  readonly observeFrame: (runtimeGeneration: string, frame: unknown) => void;
  /** Holds the budget while Codex waits on this request's handler, such as an approval prompt. */
  readonly holdWhileHandling: <A, E, R>(
    runtimeGeneration: string,
    params: unknown,
    handling: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly watch: (watch: CodexTurnSilenceWatch) => Effect.Effect<void>;
}

const keyOf = (runtimeGeneration: string, nativeThreadId: string) =>
  `${runtimeGeneration}\n${nativeThreadId}`;

const nativeThreadOf = (params: unknown): string | undefined => {
  if (!Predicate.isObject(params)) return undefined;
  // Legacy approval requests name the thread conversationId.
  const id = typeof params.threadId === "string" ? params.threadId : params.conversationId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
};

export const makeCodexTurnSilenceGuard = Effect.fnUntraced(function* (
  options: { readonly budgetMs?: number } = {},
) {
  const budgetMs = options.budgetMs ?? CODEX_TURN_SILENCE_BUDGET_MS;
  const clock = yield* Clock.Clock;
  const nowMs = () => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);
  const threads = new Map<string, ThreadActivity>();
  const pendingRequests = new Map<string, number>();

  // Frames can precede the acknowledgement that starts a watch, so every thread is tracked.
  const activityOf = (key: string): ThreadActivity => {
    let activity = threads.get(key);
    if (activity === undefined) {
      if (threads.size >= MAX_TRACKED_THREADS) {
        const oldest = threads.keys().next();
        if (!oldest.done) threads.delete(oldest.value);
      }
      activity = {
        lastActivityMs: nowMs(),
        openWork: new Map(),
        revision: 0,
        progressed: false,
        items: new Map(),
      };
      threads.set(key, activity);
    }
    return activity;
  };

  const observeFrame: CodexTurnSilenceGuard["observeFrame"] = (runtimeGeneration, frame) => {
    // A reply to our own request only proves the process is alive, not that the turn is.
    if (!Predicate.isObject(frame) || typeof frame.method !== "string") return;
    const nativeThreadId = nativeThreadOf(frame.params);
    if (nativeThreadId === undefined) return;
    const key = keyOf(runtimeGeneration, nativeThreadId);
    if (frame.method === "thread/closed" || frame.method === "thread/archived") {
      threads.delete(key);
      return;
    }
    // Repeated bookkeeping does not make a silent turn productive.
    if (frame.method === "thread/status/changed" || frame.method === "thread/tokenUsage/updated")
      return;
    const activity = activityOf(key);
    activity.lastActivityMs = nowMs();
    activity.revision++;
    const params = frame.params as Record<string, unknown>;
    if (frame.method === "turn/started" || frame.method === "turn/completed") {
      activity.openWork.clear();
      activity.progressed = false;
      activity.items.clear();
      return;
    }
    if (frame.method.startsWith("item/") || frame.method.startsWith("turn/"))
      activity.progressed = true;
    if (
      activity.wake &&
      params.turnId === activity.wake.turnId &&
      (frame.method === "item/agentMessage/delta" ||
        frame.method === "item/reasoning/textDelta" ||
        frame.method === "item/reasoning/summaryTextDelta") &&
      typeof params.delta === "string" &&
      params.delta.length > 0
    )
      activity.wake.used = false;
    const item = params.item;
    if (!Predicate.isObject(item) || typeof item.id !== "string") return;
    if (frame.method === "item/started" || frame.method === "item/completed") {
      const fingerprint = itemFingerprint(item);
      if (
        activity.wake &&
        params.turnId === activity.wake.turnId &&
        item.type === "agentMessage" &&
        typeof item.text === "string" &&
        item.text.length > 0 &&
        activity.items.get(item.id) !== fingerprint
      )
        activity.wake.used = false;
      activity.items.set(item.id, fingerprint);
    }
    if (frame.method === "item/started") {
      if (typeof item.type === "string" && !MODEL_OUTPUT_ITEM_TYPES.has(item.type))
        activity.openWork.set(item.id, item.type);
    } else if (frame.method === "item/completed") {
      activity.openWork.delete(item.id);
    }
  };

  const holdWhileHandling: CodexTurnSilenceGuard["holdWhileHandling"] = (
    runtimeGeneration,
    params,
    handling,
  ) =>
    Effect.suspend(() => {
      const nativeThreadId = nativeThreadOf(params);
      const key = keyOf(runtimeGeneration, nativeThreadId ?? ANY_THREAD);
      pendingRequests.set(key, (pendingRequests.get(key) ?? 0) + 1);
      return handling.pipe(
        // The answer, or Codex resolving the request itself, restarts the silence window.
        Effect.ensuring(
          Effect.sync(() => {
            const remaining = (pendingRequests.get(key) ?? 1) - 1;
            if (remaining > 0) pendingRequests.set(key, remaining);
            else pendingRequests.delete(key);
            const releasedAtMs = nowMs();
            if (nativeThreadId !== undefined) {
              const activity = activityOf(key);
              activity.revision++;
              activity.lastActivityMs = releasedAtMs;
              return;
            }
            // A request that named no thread held every thread of its generation.
            const prefix = `${runtimeGeneration}\n`;
            for (const [key, activity] of threads)
              if (key.startsWith(prefix)) {
                activity.revision++;
                activity.lastActivityMs = releasedAtMs;
              }
          }),
        ),
      );
    });

  const isHeld = (runtimeGeneration: string, nativeThreadId: string) =>
    (pendingRequests.get(keyOf(runtimeGeneration, nativeThreadId)) ?? 0) > 0 ||
    (pendingRequests.get(keyOf(runtimeGeneration, ANY_THREAD)) ?? 0) > 0 ||
    (threads.get(keyOf(runtimeGeneration, nativeThreadId))?.openWork.size ?? 0) > 0;

  const watch: CodexTurnSilenceGuard["watch"] = Effect.fn("CodexTurnSilence.watch")(function* (
    turn: CodexTurnSilenceWatch,
  ) {
    const key = keyOf(turn.runtimeGeneration, turn.nativeThreadId);
    // The window starts at the acknowledgement, even when earlier frames ran ahead of it.
    activityOf(key).lastActivityMs = nowMs();
    const wake = { turnId: turn.nativeTurnId, used: false };
    activityOf(key).wake = wake;
    while (yield* turn.isCurrent) {
      const suppressed = yield* turn.isSuppressed;
      const held = suppressed || isHeld(turn.runtimeGeneration, turn.nativeThreadId);
      const silentMs = nowMs() - activityOf(key).lastActivityMs;
      // A hold ends with a frame or a handler's release, either of which restarts the window.
      const remainingMs = held ? budgetMs : budgetMs - silentMs;
      if (remainingMs > 0) {
        if (yield* sleepSilenceTick(remainingMs, wake)) activityOf(key).lastActivityMs = nowMs();
        continue;
      }
      const activity = activityOf(key);
      const revision = activity.revision;
      const outcome = yield* turn.onSilent(silentMs, {
        progressed: activity.progressed,
        items: activity.items,
        progress: () => {
          wake.used = false;
        },
        unchanged: () =>
          threads.get(key) === activity &&
          revision === activity.revision &&
          !isHeld(turn.runtimeGeneration, turn.nativeThreadId),
      });
      if (outcome === "rearm") {
        activityOf(key).lastActivityMs = nowMs();
        if (activity.items.size > 0) activity.progressed = true;
        continue;
      }
      return;
    }
  });

  return { observeFrame, holdWhileHandling, watch } satisfies CodexTurnSilenceGuard;
});
