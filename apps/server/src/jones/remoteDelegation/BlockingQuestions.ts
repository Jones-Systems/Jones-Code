import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  RemoteBlockingQuestions,
  RemoteTaskAttention,
  RemoteTaskObservation,
} from "@t3tools/contracts/jones/remoteTaskObservation";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpRemoteWaitReason } from "@t3tools/contracts/orchestratorMcp";
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import * as Schema from "effect/Schema";

type Requests = RemoteBlockingQuestions["requests"];
type Request = Requests[number];
type GoalAttention = NonNullable<RemoteTaskAttention["goal"]>;

const TERMINAL_RUN_STATUSES = ["completed", "failed", "cancelled", "interrupted", "rolled_back"];
const REQUEST_LIMIT = 64;
const TOKEN_LIMIT = 16_384;
const isApproval = Schema.is(ProviderRequestKind);

export const runtimeRequestRun = (
  records: Pick<OrchestrationV2ThreadProjection, "nodes" | "runs">,
  request: OrchestrationV2ThreadProjection["runtimeRequests"][number],
) =>
  records.nodes?.find((node) => node.id === request.nodeId)?.runId ??
  records.runs.find((run) => run.rootNodeId === request.nodeId)?.id;

/**
 * A native goal that stopped and that nothing will start again. A goal paused to resume on its
 * next wake is still waiting, and a goal whose run is under way has not stopped yet.
 */
const stoppedGoal = (
  records: BlockingQuestionRecords,
  ownedRunIds: ReadonlySet<RunId> | undefined,
): GoalAttention | undefined => {
  const goal = records.providerThreads?.find(
    (provider) => provider.id === records.thread?.activeProviderThreadId,
  )?.goal;
  if (goal == null || goal.status === "active" || goal.status === "complete") return undefined;
  if (goal.status === "paused" && goal.resumeOnWake === true) return undefined;
  const runs = records.runs.filter((run) => ownedRunIds === undefined || ownedRunIds.has(run.id));
  if (runs.some((run) => !TERMINAL_RUN_STATUSES.includes(run.status))) return undefined;
  const last = runs.reduce<(typeof runs)[number] | undefined>(
    (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
    undefined,
  );
  return last === undefined ? undefined : { status: goal.status, runId: last.id };
};

export type BlockingQuestionRecords = Pick<
  OrchestrationV2ThreadProjection,
  "runtimeRequests" | "nodes" | "runs"
> & {
  readonly thread?: Pick<OrchestrationV2AppThread, "activeProviderThreadId">;
  readonly providerThreads?: ReadonlyArray<Pick<OrchestrationV2ProviderThread, "id" | "goal">>;
};

/**
 * Live user-input requests suspend a delegated task; foreign IDs stay remote. A question asked
 * without suspending the turn and a stopped goal do not suspend it, but leave it just as unable to
 * finish, so they travel beside the live requests as `attention`.
 */
export const blockingQuestions = (
  records: BlockingQuestionRecords,
  ownedRunIds?: ReadonlySet<RunId>,
): RemoteBlockingQuestions | undefined => {
  const requests: Array<Request> = [];
  const asked: Array<Request> = [];
  const approvals: Array<Request> = [];
  for (const request of records.runtimeRequests) {
    if (request.status !== "pending") continue;
    const mode = request.responseCapability.type;
    if (mode !== "live" && mode !== "message") continue;
    const runId = runtimeRequestRun(records, request);
    if (ownedRunIds !== undefined && (runId == null || !ownedRunIds.has(runId))) continue;
    if (request.kind !== "user_input") {
      if (
        mode === "live" &&
        isApproval(request.kind) &&
        runId != null &&
        records.runs.some((run) => run.id === runId && !TERMINAL_RUN_STATUSES.includes(run.status))
      )
        approvals.push({ requestId: request.id, runId });
      continue;
    }
    if (mode === "message") {
      // Attention is advisory. One it cannot attribute or fit is left out, never a failed read.
      if (runId != null && asked.length < REQUEST_LIMIT)
        asked.push({ requestId: request.id, runId });
      continue;
    }
    if (runId === undefined || requests.length >= REQUEST_LIMIT) return undefined;
    requests.push({ requestId: request.id, runId });
  }
  const byId = (a: Request, b: Request) => a.requestId.localeCompare(b.requestId);
  requests.sort(byId);
  asked.sort(byId);
  const permissionApproval = approvals.sort(byId)[0];
  const liveToken = JSON.stringify(requests);
  if (liveToken.length > TOKEN_LIMIT) return undefined;
  // Without message requests the token is the one earlier peers computed, so an upgrade on either
  // side of a wait changes nothing. A goal is left out: it is reported when a wait runs out.
  const askedToken = JSON.stringify({ requests, messageRequests: asked });
  const messageRequests = askedToken.length > TOKEN_LIMIT ? [] : asked;
  const goal = stoppedGoal(records, ownedRunIds);
  const baseToken = messageRequests.length === 0 ? liveToken : askedToken;
  const approvalToken = JSON.stringify({ baseToken, permissionApproval });
  return {
    resumeToken:
      permissionApproval !== undefined && approvalToken.length <= TOKEN_LIMIT
        ? approvalToken
        : baseToken,
    ...(permissionApproval === undefined ? {} : { permissionApproval }),
    requests,
    ...(messageRequests.length === 0 && goal === undefined
      ? {}
      : { attention: { messageRequests, ...(goal === undefined ? {} : { goal }) } }),
  };
};

/** Questions an observation holds, live or asked in passing. */
export const observedQuestionCount = (questions: RemoteBlockingQuestions | undefined) =>
  (questions?.requests.length ?? 0) + (questions?.attention?.messageRequests.length ?? 0);

export const questionsChanged = (
  questions: RemoteBlockingQuestions,
  resumeToken: string | undefined,
) =>
  resumeToken === undefined
    ? observedQuestionCount(questions) > 0 || questions.permissionApproval !== undefined
    : questions.resumeToken !== resumeToken;

export function observedWaitReason(
  observation: RemoteTaskObservation | undefined,
): OrchestratorMcpRemoteWaitReason | undefined {
  if (observation === undefined) return undefined;
  const { environmentId, threadId, blockingQuestions: questions } = observation;
  const question = questions.requests[0] ?? questions.attention?.messageRequests[0];
  if (question !== undefined)
    return { kind: "user_question", environmentId, threadId, ...question };
  if (questions.permissionApproval !== undefined)
    return {
      kind: "permission_approval",
      environmentId,
      threadId,
      ...questions.permissionApproval,
      action: "receiving_owner_must_approve",
    };
  return undefined;
}

export const GOAL_STOP: Record<GoalAttention["status"], string> = {
  paused: "is paused",
  blocked: "is blocked",
  usage_limited: "stopped at a usage limit",
  budget_limited: "stopped at its budget",
};

/** Appended to a result whose task ended with its goal stopped: the reply alone may not say so. */
export const goalStopNote = (questions: RemoteBlockingQuestions | undefined) => {
  const goal = questions?.attention?.goal;
  return goal === undefined
    ? ""
    : `\n\n(Its goal ${GOAL_STOP[goal.status]} in the linked environment, so it will not continue on its own.)`;
};
