import * as Clock from "effect/Clock";
import { sleepSilenceTick, type WakeBudget } from "./silenceSleepGuard.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { PROVIDER_RETRY_BUDGET_MS } from "@t3tools/provider-core/server/failure";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/**
 * Bounds a whole pre-progress phase, so frames that keep restarting the silence budget (hooks,
 * repeated requests) cannot hold a turn open forever. Real progress ends the phase.
 */
export const CLAUDE_PRE_PROGRESS_CEILING_MS = 3 * PROVIDER_RETRY_BUDGET_MS;

/** What a root frame says about a turn that is waiting for Claude to answer. */
export type ClaudeSilenceFrameClass =
  // A request went out or the prompt started, so a fresh budget begins.
  | "request_sent"
  // The CLI is alive (hooks, init, the prompt echoed back) but nothing answered; no budget ends.
  | "pre_progress"
  // Claude, a tool, a retry or a compaction produced something; another budget owns what follows.
  | "progress"
  // Not this turn's root: a subagent, or a background task of an earlier turn.
  | "ignored";

function hasToolResult(message: SDKMessage): boolean {
  if (message.type !== "user") return false;
  const content = message.message.content;
  return typeof content !== "string" && content.some((block) => block.type === "tool_result");
}

/**
 * A `user` frame that only echoes the prompt back. The CLI sends it before any hook that runs on
 * prompt submission, so it proves the prompt arrived, not that anything answered it.
 */
function isPromptEchoFrame(message: SDKMessage, promptUuid: string | null): boolean {
  if (message.type !== "user" || hasToolResult(message)) return false;
  return (
    Reflect.get(message, "isReplay") === true ||
    (promptUuid !== null && Reflect.get(message, "uuid") === promptUuid)
  );
}

export function classifyClaudeSilenceFrame(input: {
  readonly message: SDKMessage;
  readonly promptUuid: string | null;
  /** The CLI's lifecycle frame says it started this turn's own prompt. */
  readonly ownPromptStarted: boolean;
}): ClaudeSilenceFrameClass {
  const { message } = input;
  if (input.ownPromptStarted) return "request_sent";
  if (message.type === "system" && message.subtype === "status") {
    // A compaction request can stay silent for as long as its summary takes, so it is not watched.
    if (message.status === "requesting") return "request_sent";
    return message.status === "compacting" || message.compact_result !== undefined
      ? "progress"
      : "pre_progress";
  }
  // Background tasks from earlier turns keep streaming while the root request hangs. Only the root
  // starts depth-1 tasks, so such a start (a forked skill) is this turn's.
  if (Reflect.get(message, "parent_tool_use_id") != null) return "ignored";
  if (
    message.type === "system" &&
    message.subtype.startsWith("task_") &&
    !(message.subtype === "task_started" && (message.spawn_depth ?? 1) <= 1)
  ) {
    return "ignored";
  }
  switch (message.type) {
    case "assistant":
    case "stream_event":
    case "result":
      return "progress";
    case "user":
      return isPromptEchoFrame(message, input.promptUuid) ? "pre_progress" : "progress";
    case "system":
      // A retry means a request already went out, and its own budget takes over from here.
      // A forked skill's task start is the turn working, not waiting.
      return message.subtype === "api_retry" || message.subtype === "task_started"
        ? "progress"
        : "pre_progress";
    default:
      return "pre_progress";
  }
}

export interface ClaudeSilenceDeadline {
  /** When this pre-progress phase began; every restart inside the phase keeps it. */
  readonly phaseStartedAtMs: number;
  readonly delayMs: number;
  /** The deadline is the phase ceiling, not a single silent budget. */
  readonly ceilingBound: boolean;
}

/** The next deadline for a watch armed at `nowMs`, inside a phase that began at `phaseStartedAtMs`. */
export function nextClaudeSilenceDeadline(input: {
  readonly nowMs: number;
  readonly phaseStartedAtMs: number | undefined;
  readonly budgetMs?: number;
  readonly ceilingMs?: number;
}): ClaudeSilenceDeadline {
  const budgetMs = input.budgetMs ?? PROVIDER_RETRY_BUDGET_MS;
  const ceilingMs = input.ceilingMs ?? CLAUDE_PRE_PROGRESS_CEILING_MS;
  const phaseStartedAtMs = Math.min(input.phaseStartedAtMs ?? input.nowMs, input.nowMs);
  const ceilingRemainingMs = Math.max(0, phaseStartedAtMs + ceilingMs - input.nowMs);
  return {
    phaseStartedAtMs,
    delayMs: Math.min(budgetMs, ceilingRemainingMs),
    ceilingBound: ceilingRemainingMs < budgetMs,
  };
}

export function claudeSilenceFailureMessage(ceilingBound: boolean): string {
  return ceilingBound
    ? `Claude made no progress for ${CLAUDE_PRE_PROGRESS_CEILING_MS / 60_000} minutes, though startup or request frames kept arriving. The API or a gateway in front of it is not responding.`
    : `Claude sent nothing for ${PROVIDER_RETRY_BUDGET_MS / 60_000} minutes. The API or a gateway in front of it is not responding.`;
}

export const CLAUDE_OFFER_UNANSWERED_MESSAGE = `Claude did not accept the message within ${PROVIDER_RETRY_BUDGET_MS / 60_000} minutes. The Claude Code process is not responding.`;

/**
 * Runs the prompt offer inside the pre-start budget. A write to a wedged CLI never returns, and
 * without a deadline the turn would wait on it forever; `true` means the offer was abandoned.
 */
export const offerWithinClaudeBudget = <E, R>(
  offer: Effect.Effect<void, E, R>,
  budgetMs: number = PROVIDER_RETRY_BUDGET_MS,
): Effect.Effect<boolean, E, R> =>
  offer.pipe(Effect.timeoutOption(budgetMs), Effect.map(Option.isNone));

export const silenceNowMs = Clock.monotonicTimeNanos.pipe(
  Effect.map((now) => Number(now / 1_000_000n)),
);

// Preserve the elapsed pre-progress phase on wake. A nearly exhausted ceiling
// still gets one tick for the reader to deliver a buffered answer.
export const waitForClaudeSilence = Effect.fn("ClaudeSilenceWatch.wait")(function* (
  deadline: ClaudeSilenceDeadline,
  wake: WakeBudget,
  movePhase: (startedAt: number) => void,
  sleep?: (ms: number) => Effect.Effect<void>,
) {
  let now = yield* silenceNowMs;
  let end = now + deadline.delayMs;
  let ceilingBound = deadline.ceilingBound;
  while (end > now) {
    const woke = yield* sleepSilenceTick(end - now, wake, sleep);
    const after = yield* silenceNowMs;
    if (woke) {
      const startedAt = Math.max(
        deadline.phaseStartedAtMs + after - now,
        after - CLAUDE_PRE_PROGRESS_CEILING_MS + 30_000,
      );
      movePhase(startedAt);
      const resumed = nextClaudeSilenceDeadline({ nowMs: after, phaseStartedAtMs: startedAt });
      end = after + resumed.delayMs;
      ceilingBound = resumed.ceilingBound;
    }
    now = after;
  }
  return ceilingBound;
});

// Query close includes SDK close, observed child exit, reader/terminal drain and
// binding retirement. An abandoned join can never upgrade a local failure later.
export const retireSilentClaudeQuery = Effect.fn("ClaudeSilenceWatch.retire")(function* <E>(
  close: Effect.Effect<void, E>,
  deadlineMs: number,
  stillStalled: Effect.Effect<boolean>,
  userStopped: Effect.Effect<boolean>,
  confirmable: boolean,
) {
  const retired = yield* close.pipe(Effect.timeout(deadlineMs), Effect.isSuccess);
  const stalled = yield* stillStalled;
  const stopped = yield* userStopped;
  return {
    stalled,
    stopped,
    retired,
    confirmedSilence: confirmable && stalled && retired && !stopped,
  };
});
