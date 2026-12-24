import type { CommandId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2LimitRecovery } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";

/**
 * What the decider saw when it declined a scheduled usage-limit resume. Plain values keep the
 * decision pure; the orchestrator reads them from its projection.
 */
export interface DeclinedLimitResumeFacts {
  readonly recovery: OrchestrationV2LimitRecovery | null | undefined;
  /** Id of the declined `message.dispatch`; recorded as the disarming request. */
  readonly declinedCommandId: CommandId;
  readonly sourceRunId: RunId;
  /** The arming the declined command was built from. */
  readonly sourceRequestId: CommandId | undefined;
  /** The run that currently blocks the thread on a usage limit, if any. */
  readonly blockedRunId: RunId | undefined;
  readonly blockedRunProviderInstanceId: string | undefined;
  readonly failureClass: string | undefined;
  readonly failureResetAt: string | null | undefined;
  readonly threadErrorClass: string | null | undefined;
  readonly threadProviderInstanceId: string;
}

/**
 * The recovery to record when a declined resume can never qualify again, else `undefined`.
 * Disarming removes the thread from the sweep and the false promise; transient refusals keep
 * the arming, and an arming newer than the declined command's is never touched. The thread keeps
 * showing the limit, and a manual resume does not depend on `autoResume`.
 */
export function disarmDeclinedLimitResume(
  facts: DeclinedLimitResumeFacts,
): OrchestrationV2LimitRecovery | undefined {
  const { recovery } = facts;
  if (
    !recovery?.autoResume ||
    recovery.runId !== facts.sourceRunId ||
    recovery.requestId !== facts.sourceRequestId
  )
    return undefined;
  const permanent =
    facts.blockedRunId !== facts.sourceRunId ||
    facts.failureClass !== "usage_limit" ||
    facts.threadErrorClass !== "usage_limit" ||
    facts.failureResetAt !== recovery.resetAt ||
    facts.blockedRunProviderInstanceId !== facts.threadProviderInstanceId;
  return permanent
    ? { ...recovery, autoResume: false, requestId: facts.declinedCommandId }
    : undefined;
}

/** The part of a dispatch result the recovery sweep needs to judge a resume attempt. */
export interface LimitResumeDispatchOutcome {
  readonly replayed?: true;
  readonly storedEvents: ReadonlyArray<{ readonly event: { readonly type: string } }>;
}

/**
 * Whether a resume dispatch started work. A replayed command, or one that committed nothing but
 * a metadata update, was declined; the sweep must not treat it as progress that needs another
 * look on the next tick.
 */
export function limitResumeStartedWork(outcome: LimitResumeDispatchOutcome): boolean {
  return (
    outcome.replayed !== true &&
    outcome.storedEvents.some((stored) => stored.event.type === "run.created")
  );
}

/**
 * Whether a failed arm or resume was a decider refusal, which repeating the same command cannot
 * change. Decider refusals carry a user-facing string `cause`; the dispatch path also wraps
 * transient failures (storage busy, capability reads) in the same error with an object cause,
 * and those are retried on the next tick.
 */
export function limitRecoveryRefused(cause: Cause.Cause<unknown>): boolean {
  const error = Cause.findErrorOption(cause);
  return (
    Option.isSome(error) &&
    typeof error.value === "object" &&
    error.value !== null &&
    "_tag" in error.value &&
    error.value._tag === "OrchestratorDispatchError" &&
    "cause" in error.value &&
    typeof error.value.cause === "string"
  );
}
