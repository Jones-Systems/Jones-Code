import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";

/** Private account/config replies never belong in the persisted failure. */
export class CodexAccountVerificationError extends Schema.TaggedError<CodexAccountVerificationError>()(
  "CodexAccountVerificationError",
  {
    stage: Schema.Literals(["login", "configuration", "usage"]),
    reason: Schema.Literals([
      "timeout",
      "overloaded",
      "process_exit",
      "unavailable",
      "unverified",
      "mismatch",
    ]),
  },
) {
  override get message(): string {
    if (this.reason === "mismatch")
      return "The running Codex account differs from the subscription selected by Auto. Restore the original login before retrying.";
    if (this.reason === "timeout")
      return `Codex Auto timed out checking the subscription's ${this.stage}. Retry when the provider responds.`;
    if (this.reason === "overloaded" || this.reason === "process_exit")
      return `Codex Auto ${this.reason === "overloaded" ? "was overloaded" : "lost the provider process"} while checking the subscription's ${this.stage}. Retry when the provider responds.`;
    if (this.reason === "unavailable")
      return `Codex Auto could not read the subscription's ${this.stage}. Check the provider connection and retry.`;
    return `Codex Auto could not verify the subscription's ${this.stage}. Check the selected login and provider settings.`;
  }
}

export class CodexPreDispatchError extends Schema.TaggedError<CodexPreDispatchError>()(
  "CodexPreDispatchError",
  {
    stage: Schema.Literals([
      "lifecycle admission",
      "producer preparation",
      "context preparation",
      "configuration",
      "prior turn completion",
      "account verification",
      "outgoing queue",
    ]),
    reason: Schema.Literals(["deadline", "process_exit"]),
  },
) {
  override get message(): string {
    const reason =
      this.reason === "deadline"
        ? "the pre-dispatch deadline expired"
        : "the provider process exited";
    return `Codex stopped during ${this.stage} because ${reason}. The prompt was not sent. Check the provider and retry.`;
  }
}

const isVerificationError = Schema.is(CodexAccountVerificationError);
const isCodexPreDispatchError = Schema.is(CodexPreDispatchError);

// Reconstruct from closed fields. A provider-supplied message may contain private configuration.
export function codexRefusalMessage(error: unknown): string {
  if (isVerificationError(error))
    return new CodexAccountVerificationError({ stage: error.stage, reason: error.reason }).message;
  if (isCodexPreDispatchError(error))
    return new CodexPreDispatchError({ stage: error.stage, reason: error.reason }).message;
  return "Codex could not prepare this turn. The prompt was not sent. Check the provider and retry.";
}

// Older adapters pass an opaque billing diagnostic. Never render provider text.
export function claudeAutoAllowanceMessage(reason: unknown): string {
  switch (reason) {
    case "usage_access":
      return "Claude Auto needs Usage access to check this subscription. The prompt was not sent.";
    case "exhausted":
      return "The selected Claude subscription has reached a usage limit for this model. The prompt was not sent. Retry after the limit resets or start a new Auto session.";
    case "limits_unavailable":
      return "Claude Auto could not verify the current subscription limits. The prompt was not sent. Try again later.";
    case "paid_on":
      return "Claude reports paid extra usage on for this subscription, so Claude Auto held this turn. The prompt was not sent. Start a new thread on a specific Claude account.";
    default:
      return "Claude Auto could not read whether paid extra usage is off for this subscription. The prompt was not sent. Retry the turn, or start a new thread on a specific Claude account.";
  }
}

const ACCOUNT_CHECK_LATE =
  "This environment's computer was too busy to confirm this thread's Claude subscription in time.";
const RETRY_WITHOUT_SIGN_IN = "Retry the turn; nobody needs to sign in.";

/**
 * Why an Auto thread's account check stopped a turn. Only closed reasons are named: anything else
 * can hold provider text.
 */
export function claudeAccountCheckFailure(reason: unknown): {
  readonly message: string;
  readonly retryable: boolean | null;
} {
  const retry = (why: string, advice = RETRY_WITHOUT_SIGN_IN) => ({
    message: `${why} The prompt was not sent. ${advice}`,
    retryable: true,
  });
  switch (reason) {
    case "timeout":
      return retry(ACCOUNT_CHECK_LATE);
    case "unanswered":
      return retry(
        "Claude did not say which subscription it is using.",
        "Retry the turn; if it keeps failing, check that this account still works.",
      );
    case "busy":
      return retry(
        "Claude is still finishing earlier work in this thread, so its subscription could not be checked.",
        "Retry the turn once that work finishes; nobody needs to sign in.",
      );
    case CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL:
      return retry("Claude's process ended while its subscription was being checked.");
    case "usage_access":
      return { message: claudeAutoAllowanceMessage(reason), retryable: null };
    case "record_unreadable":
      return retry(
        "This computer's record of the Claude account could not be read.",
        "Retry the turn; if it keeps failing, start a new thread on a specific Claude account.",
      );
    case "record_changed":
      return {
        message:
          "This computer's record of the Claude account is gone, or no longer names this thread's subscription. The prompt was not sent. Start a new thread; nobody needs to sign in.",
        retryable: false,
      };
    default:
      return {
        message:
          "T3 Code could not verify this thread's Claude subscription. Check the selected login and try again.",
        retryable: null,
      };
  }
}

/** Claude's query exited before the turn attached, so the prompt was never offered. */
export const CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL =
  "Claude provider query ended before the turn could start.";
/** Sticky after Claude could not confirm a query process stopped; every later open refuses. */
export const CLAUDE_QUERY_BINDING_UNCONFIRMED_DETAIL =
  "The previous query binding or retirement is unconfirmed; it must not be replayed.";

const CLAUDE_DRIVER = "claudeAgent";
const RETRY_ADVICE = "Retry the turn; if it keeps failing, check the server logs.";

export type StartRefusalKind =
  | "account_check_timeout"
  | "busy_session"
  | "output_before_init"
  | "session_mismatch"
  | "continuation_unconfirmed"
  | "query_ended"
  | "live_setting_rejected"
  | "process_stop_unconfirmed";

export interface StartRefusal {
  readonly kind: StartRefusalKind;
  /** The adapter proved no part of the turn reached the agent. */
  readonly prePrompt: boolean;
  /** Another start of the same attempt can plausibly succeed within seconds. */
  readonly transient: boolean;
  /** A retry would run in a new Claude process, which a guarded continuation must not do. */
  readonly needsNewProcess: boolean;
  readonly retryable: boolean;
  readonly message: string;
}

const LIVE_SETTINGS: Readonly<Record<string, string>> = {
  setModel: "model",
  applyFlagSettings: "settings",
  setPermissionMode: "permission mode",
};

function field(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

// Bounded walk of the direct cause chain, squashing nested Effect causes.
function causeChain(input: unknown): ReadonlyArray<object> {
  const chain: Array<object> = [];
  const seen = new Set<unknown>();
  let current = input;
  for (let depth = 0; depth < 32 && current != null && !seen.has(current); depth++) {
    seen.add(current);
    try {
      if (Cause.isCause(current)) {
        current = Cause.squash(current);
        continue;
      }
    } catch {
      break;
    }
    if (typeof current !== "object") break;
    chain.push(current);
    current = field(current, "cause");
  }
  return chain;
}

function stopUnconfirmedMessage(driver: unknown, operation: unknown): string {
  const provider = driver === CLAUDE_DRIVER ? "Claude" : "The provider";
  return operation === "interrupt"
    ? `${provider} could not confirm that interrupted work stopped, so this provider session starts no new work until it does. Retrying fails the same way; restart the provider session.`
    : `${provider} could not confirm that its previous process stopped, so this provider session starts no new process until it does. Retrying fails the same way; restart the provider session.`;
}

interface Classified extends Omit<StartRefusal, "prePrompt" | "message"> {
  readonly text: string;
  readonly advice: string;
}

function classify(node: object): Classified | undefined {
  switch (field(node, "_tag")) {
    case "NativeSessionIdentityRejected": {
      const reason = field(node, "reason");
      if (reason === "unobserved_live_query") {
        return {
          kind: "busy_session",
          needsNewProcess: false,
          transient: true,
          retryable: true,
          text: "Claude could not confirm the continued session: its existing process was still busy, for example with a background task, and had not reported its session yet.",
          advice: "Retry the turn once that work finishes.",
        };
      }
      if (reason === "output_before_init") {
        return {
          kind: "output_before_init",
          needsNewProcess: true,
          transient: true,
          retryable: true,
          text: "Claude produced output before confirming the continued session, so the session could not be verified.",
          advice: RETRY_ADVICE,
        };
      }
      return {
        kind: "session_mismatch",
        needsNewProcess: false,
        transient: false,
        retryable: false,
        text: "Claude's session does not match the session this task continues.",
        advice: "Retrying fails the same way; inspect the continued task's native session.",
      };
    }
    case "TaskContinuationError": {
      const reason = field(node, "reason");
      const label =
        typeof reason === "string" && /^[a-z_]{1,40}$/u.test(reason) ? ` (${reason})` : "";
      return {
        kind: "continuation_unconfirmed",
        needsNewProcess: false,
        transient: false,
        retryable: false,
        text: `The continued Claude session could not be confirmed${label}.`,
        advice: "Inspect the continued task; do not start a replacement conversation.",
      };
    }
    case "ClaudeAgentSdkQueryRunnerError": {
      const method = field(node, "method");
      if (
        method === "verifyAutoAccount" &&
        field(node, "cause") === "timeout" &&
        field(node, "nativeOutcome") !== "unknown"
      )
        return {
          kind: "account_check_timeout",
          needsNewProcess: true,
          transient: true,
          retryable: true,
          text: ACCOUNT_CHECK_LATE,
          advice: RETRY_WITHOUT_SIGN_IN,
        };
      const setting = typeof method === "string" ? LIVE_SETTINGS[method] : undefined;
      if (setting === undefined || field(node, "nativeOutcome") === "unknown") return undefined;
      return {
        kind: "live_setting_rejected",
        needsNewProcess: false,
        transient: true,
        retryable: true,
        text: `Claude did not accept the ${setting} change before the turn started.`,
        advice: RETRY_ADVICE,
      };
    }
    case "ProviderAdapterProtocolError":
      if (field(node, "driver") !== CLAUDE_DRIVER) return undefined;
      if (field(node, "detail") === CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL) {
        return {
          kind: "query_ended",
          needsNewProcess: true,
          transient: true,
          retryable: true,
          text: "Claude's process ended before the turn could start.",
          advice: RETRY_ADVICE,
        };
      }
      return undefined;
    default:
      return undefined;
  }
}

/**
 * Classifies a turn-start failure whose cause T3 can name. Only the adapter's
 * `refusedBeforePrompt` mark proves nothing reached the agent; the cause alone
 * does not, since some of these errors can also end a turn already under way.
 */
export function classifyStartRefusal(cause: unknown): StartRefusal | undefined {
  const chain = causeChain(cause);
  const prePrompt = chain.some(
    (node) =>
      field(node, "_tag") === "ProviderAdapterTurnStartError" &&
      field(node, "refusedBeforePrompt") === true,
  );
  const sent = prePrompt ? " Nothing was sent to Claude." : "";
  for (const node of chain) {
    const tag = field(node, "_tag");
    if (tag === "ProviderControlOutcomeUnknown") {
      return {
        kind: "process_stop_unconfirmed",
        needsNewProcess: false,
        prePrompt,
        transient: false,
        retryable: false,
        message: stopUnconfirmedMessage(field(node, "driver"), field(node, "operation")),
      };
    }
    if (
      tag === "ProviderAdapterProtocolError" &&
      field(node, "driver") === CLAUDE_DRIVER &&
      field(node, "detail") === CLAUDE_QUERY_BINDING_UNCONFIRMED_DETAIL
    ) {
      return {
        kind: "process_stop_unconfirmed",
        needsNewProcess: false,
        prePrompt,
        transient: false,
        retryable: false,
        message: stopUnconfirmedMessage(CLAUDE_DRIVER, "retire"),
      };
    }
  }
  for (const node of chain) {
    const found = classify(node);
    if (found === undefined) continue;
    const { text, advice, ...refusal } = found;
    return { ...refusal, prePrompt, message: `${text}${sent} ${advice}` };
  }
  return undefined;
}

/**
 * A refusal that one more start of the same attempt may safely clear. A guarded continuation
 * (a required native session) has a per-attempt witness bound to one Claude process, so it
 * retries only refusals that keep the live process.
 */
export function isTransientPrePromptStartRefusal(
  cause: unknown,
  options?: { readonly guarded?: boolean },
): boolean {
  const refusal = classifyStartRefusal(cause);
  return (
    refusal !== undefined &&
    refusal.prePrompt &&
    refusal.transient &&
    !(options?.guarded === true && refusal.needsNewProcess)
  );
}
