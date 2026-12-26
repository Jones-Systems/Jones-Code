import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2LimitRecovery } from "@t3tools/contracts/orchestrationV2";

/** What the usage-limited child's published result depends on. */
export interface LimitedChildResultFacts {
  /** The result text the provider failure produced. */
  readonly text: string;
  readonly failure:
    | {
        readonly class: string;
        readonly message: string;
        readonly resetAt?: string | null | undefined;
      }
    | null
    | undefined;
  readonly runId: RunId;
  /** When the limited run ended; a reset at or before it is never armed. */
  readonly runEndedAtMs: number;
  /** The server's `autoResumeLimitedThreads` preference. */
  readonly autoResumeEnabled: boolean;
  readonly childArchived: boolean;
  readonly childSettled: boolean;
  /** The child's saved provider instance and the limited run's; a resume needs them to match. */
  readonly childProviderInstanceId: string;
  readonly runProviderInstanceId: string;
  /** The sweep abandons a subagent whose parent is settled, archived or deleted. */
  readonly parentAbandoned: boolean;
  /** A request still pending in the child; the recovery sweep skips the child until it is closed. */
  readonly hasPendingRequest: boolean;
  readonly recovery: OrchestrationV2LimitRecovery | null | undefined;
}

// Provider messages tell a person to send the message again; that sentence is the only part of
// the failure this decorator replaces. Only whole sentences that begin with the instruction.
const RESEND_INSTRUCTION =
  /(^|[.!?]\s+)(?:please\s+)?(?:send the message again|resend|try again|retry(?!-))\b[^.!?\n]*[.!?]?/gi;

/**
 * Whether the server resumes the child by itself: the conditions under which the recovery sweep
 * arms it and the resume is not declined for good (instance still matches). A pending request only
 * delays that, so the note names it instead.
 */
function resumesAutomatically(facts: LimitedChildResultFacts, resetAt: string): boolean {
  if (!facts.autoResumeEnabled || facts.childArchived || facts.childSettled) return false;
  if (facts.parentAbandoned || facts.childProviderInstanceId !== facts.runProviderInstanceId)
    return false;
  const resetMs = Date.parse(resetAt);
  if (!Number.isFinite(resetMs) || resetMs <= facts.runEndedAtMs) return false;
  const { recovery } = facts;
  // A recorded choice or earlier decline for this very limit is final.
  return !(recovery?.runId === facts.runId && recovery.resetAt === resetAt && !recovery.autoResume);
}

/**
 * Replaces the provider's "send the message again" instruction with the scheduled resume, or with
 * the request that holds it, when the server will resume the limited child itself, so its parent
 * does not re-delegate the same work.
 * The failure fact is kept.
 */
export function limitedChildResultText(facts: LimitedChildResultFacts): string {
  const { failure } = facts;
  const resetAt = failure?.resetAt;
  if (
    failure?.class !== "usage_limit" ||
    typeof resetAt !== "string" ||
    !resumesAutomatically(facts, resetAt)
  )
    return facts.text;
  const at = facts.text.indexOf(failure.message);
  if (at < 0) return facts.text;
  const fact = failure.message.replace(RESEND_INSTRUCTION, "$1").trim();
  const note = facts.hasPendingRequest
    ? `This task does not resume by itself yet: a request in its thread is still waiting for an answer. Once that is answered, it can continue after ${resetAt}. Get the request answered; do not re-send or re-delegate.`
    : `This task resumes automatically after ${resetAt} and will report again; do not re-send or re-delegate.`;
  return (
    facts.text.slice(0, at) +
    (fact.length === 0 ? note : `${fact}\n\n${note}`) +
    facts.text.slice(at + failure.message.length)
  );
}
