// Jones-owned policy for how long an ACP prompt may stay silent. The shared adapter calls
// these pure functions; its watchdog and the runtime teardown stay in the adapter.
import * as Duration from "effect/Duration";

/**
 * Applies to every ACP flavor that sets no `promptInactivityTimeout` of its own, so a prompt
 * its agent never answers or updates cannot hold a turn open for as long as the process lives.
 * Longer than Antigravity's 15 minutes because these flavors have no recorded wedge to tune to.
 */
export const DEFAULT_ACP_PROMPT_INACTIVITY_TIMEOUT_MILLIS = Duration.toMillis(Duration.minutes(30));

/**
 * While a foreground tool or subagent is marked active, the quiet window re-arms. With no
 * update at all from the agent, that stops after this long, so a wedged agent that never
 * reports its tool ending still times out. Real long tools and subagents report progress,
 * which starts the count again.
 */
export const ACP_PROMPT_SILENT_ACTIVE_WORK_CAP_MILLIS = Duration.toMillis(Duration.hours(4));

/** A flavor's own value wins, stricter or looser; only an unset flavor takes the default. */
export function resolvePromptInactivityTimeoutMillis(
  configured: Duration.Input | undefined,
): number {
  return configured === undefined
    ? DEFAULT_ACP_PROMPT_INACTIVITY_TIMEOUT_MILLIS
    : Duration.toMillis(configured);
}

/** The cap never undercuts a flavor's own quiet window. */
export function resolveSilentActiveWorkCapMillis(timeoutMillis: number): number {
  return Math.max(ACP_PROMPT_SILENT_ACTIVE_WORK_CAP_MILLIS, timeoutMillis);
}

/**
 * Why a quiet prompt is not yet failed. `awaiting_response` holds the agent's own requests
 * and approvals the user may take any time to answer; it is never capped. `active_work` is a
 * tool or subagent the agent reports as running and has not ended.
 */
export type PromptPauseReason = "awaiting_response" | "active_work";

/** One stretch of agent silence across consecutive `active_work` re-arms. */
export interface SilentActiveWork {
  /** The last progress before the stretch began. */
  readonly startedAt: number;
  /** The clock time the watchdog last re-armed, which the next progress would postdate. */
  readonly rearmedAt: number;
}

export type PromptPauseVerdict =
  | { readonly retire: false; readonly silentActiveWork: SilentActiveWork | undefined }
  | { readonly retire: true; readonly silentMillis: number };

/**
 * Called when the quiet window has run out while something still holds the prompt. A re-arm
 * keeps the stretch, and the prompt retires once the stretch reaches the cap.
 */
export function judgePromptPause(input: {
  readonly reason: PromptPauseReason;
  readonly now: number;
  readonly lastProgressAt: number;
  readonly silentActiveWork: SilentActiveWork | undefined;
  readonly capMillis: number;
}): PromptPauseVerdict {
  if (input.reason === "awaiting_response") return { retire: false, silentActiveWork: undefined };
  const prior = input.silentActiveWork;
  // Progress after the previous re-arm, or host sleep that moved the deadline, starts anew.
  const stretch =
    prior !== undefined && input.lastProgressAt <= prior.rearmedAt
      ? prior
      : { startedAt: input.lastProgressAt, rearmedAt: input.now };
  const silentMillis = input.now - stretch.startedAt;
  if (silentMillis >= input.capMillis) return { retire: true, silentMillis };
  return {
    retire: false,
    silentActiveWork: { startedAt: stretch.startedAt, rearmedAt: input.now },
  };
}

/** The failure a retired prompt shows; the quiet wording is the one users already see. */
export function inactivePromptMessage(input: {
  readonly harness: string;
  readonly timeoutMillis: number;
  readonly silentActiveWorkMillis: number | undefined;
}): string {
  if (input.silentActiveWorkMillis === undefined) {
    const minutes = Math.max(1, Math.round(input.timeoutMillis / 60_000));
    return `${input.harness} sent nothing for ${minutes} ${minutes === 1 ? "minute" : "minutes"}, so T3 Code stopped the turn and restarted the agent. Send a message to continue.`;
  }
  const hours = Math.max(1, Math.round(input.silentActiveWorkMillis / 3_600_000));
  return `${input.harness} reported a running tool or subagent but sent no update for ${hours} ${hours === 1 ? "hour" : "hours"}, so T3 Code stopped the turn and restarted the agent. Send a message to continue.`;
}
