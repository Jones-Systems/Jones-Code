import * as Schema from "effect/Schema";
import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "../baseSchemas.ts";

export const REMOTE_TASK_NAMED_SETTLEMENT_VERSION = "t3.remote-task-named-settlement/v1";

export const REMOTE_TASK_SEND_SETTLEMENT_VERSION = "jones.remote-task-send-settlement/v1";

export const RemoteTaskSendProof = Schema.Struct({
  clientRequestId: Schema.NonEmptyString,
  requestDigest: Schema.NonEmptyString,
  threadCreatedAt: Schema.NonEmptyString,
});
export type RemoteTaskSendProof = typeof RemoteTaskSendProof.Type;

/**
 * Why a linked task's Stop is not confirmed yet. An open string: peers on other versions send
 * codes this one may not know, and older ones send none.
 */
export const DelegatedTaskStopUnconfirmed = Schema.Struct({ reason: Schema.String });
export type DelegatedTaskStopUnconfirmed = typeof DelegatedTaskStopUnconfirmed.Type;

const RemoteQuestionRequest = Schema.Struct({ requestId: RuntimeRequestId, runId: RunId });
const RemoteQuestionRequests = Schema.Array(RemoteQuestionRequest).check(Schema.isMaxLength(64));

/**
 * What a remote task needs from its delegating thread besides answers to live questions. A peer
 * that predates this field omits it, and one that predates it ignores it on decode.
 */
export const RemoteTaskAttention = Schema.Struct({
  /** Pending questions the task asked without suspending its turn. */
  messageRequests: RemoteQuestionRequests,
  /** A native goal that stopped and will not continue on its own; `runId` is its last run. */
  goal: Schema.optional(
    Schema.Struct({
      status: Schema.Literals(["paused", "blocked", "usage_limited", "budget_limited"]),
      runId: RunId,
    }),
  ),
});
export type RemoteTaskAttention = typeof RemoteTaskAttention.Type;

export const RemoteBlockingQuestions = Schema.Struct({
  resumeToken: Schema.String.check(Schema.isMaxLength(16_384)),
  requests: RemoteQuestionRequests,
  permissionApproval: Schema.optionalKey(RemoteQuestionRequest),
  attention: Schema.optional(RemoteTaskAttention),
});
export type RemoteBlockingQuestions = typeof RemoteBlockingQuestions.Type;

export const RemoteChildProgress = Schema.Struct({
  hasPendingChildRuns: Schema.Boolean,
  latestTerminalRunId: Schema.NullOr(RunId),
  latestTerminalStatus: Schema.NullOr(
    Schema.Literals(["completed", "failed", "cancelled", "interrupted"]),
  ),
}).check(
  Schema.makeFilter(
    (progress) =>
      (progress.latestTerminalRunId === null) === (progress.latestTerminalStatus === null),
  ),
);
export type RemoteChildProgress = typeof RemoteChildProgress.Type;

export const RemoteTaskObservation = Schema.Struct({
  schemaVersion: Schema.Literal("t3.remote-task-observation/v1"),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  originalRunId: RunId,
  blockingQuestions: RemoteBlockingQuestions,
  childProgress: Schema.optional(RemoteChildProgress),
});
export type RemoteTaskObservation = typeof RemoteTaskObservation.Type;

export const LinkedMessagePolicy = Schema.Struct({
  schemaVersion: Schema.Literal("t3.linked-message-policy/v1"),
  authenticatedOrigin: Schema.Literal(true),
  incomingAcceptance: Schema.Literal(true),
  maxThreadIdLength: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});
