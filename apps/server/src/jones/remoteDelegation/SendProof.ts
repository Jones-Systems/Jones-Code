import type { MessageId, NodeId, TurnItemId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  RemoteBlockingQuestions,
  RemoteTaskSendProof,
} from "@t3tools/contracts/jones/remoteTaskObservation";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { delegatedTaskProgress } from "@t3tools/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRecords,
} from "../../orchestration-v2/ProjectionStore.ts";
import {
  delegatedTaskResultRun,
  linkedDelegatedRuns,
} from "../../orchestration-v2/RestartBackgroundNote.ts";
import { delegatedChildAbandoned } from "../orchestration/AbandonedDelegatedChild.ts";
import { makeRemoteSendReceiptStore } from "../orchestration/RemoteSendReceiptStore.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { runtimeRequestRun } from "./BlockingQuestions.ts";
import { delegatedPeerOrigin } from "./LaunchFences.ts";

type SendOrigin = Pick<
  NonNullable<ReturnType<typeof delegatedPeerOrigin>>,
  "environmentId" | "threadId"
>;

export interface LinkedDelegatedSend {
  readonly messageId: MessageId;
  readonly origin: SendOrigin;
}

export interface LinkedDelegatedSendResult {
  readonly messageId: MessageId;
  readonly replyItemId: TurnItemId | null;
  readonly model: string;
  readonly executedModel: string | null;
}

export const readTaskSendReceipt = Effect.fn("RemoteDelegation.readTaskSendReceipt")(function* (
  sql: SqlClient.SqlClient,
  scope: McpInvocationScope,
  thread: OrchestrationV2ThreadProjection["thread"],
  runId: RunId,
  proof: RemoteTaskSendProof,
) {
  const origin = delegatedPeerOrigin(scope);
  if (
    origin === undefined ||
    thread.linkOrigin?.sessionId !== origin.sessionId ||
    DateTime.formatIso(thread.createdAt) !== proof.threadCreatedAt
  )
    return undefined;
  const store = makeRemoteSendReceiptStore(sql, makeJonesTablePresence(sql));
  const result = yield* store.lookup({
    originNamespace: scope.requestNamespace,
    linkSessionId: origin.sessionId,
    threadId: thread.id,
    clientRequestId: proof.clientRequestId,
    requestDigest: proof.requestDigest,
    expectedThreadCreatedAt: proof.threadCreatedAt,
  });
  return result.outcome === "accepted" &&
    result.sent.runId === runId &&
    result.sent.delivery !== "steered"
    ? result.sent
    : undefined;
});

export function attributedTaskSend(
  origin: SendOrigin,
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages" | "attempts">,
  runId: RunId,
  messageId: string,
) {
  const run = projection.runs.find(({ id }) => id === runId);
  const message = projection.messages.find(
    (message) =>
      message.id === messageId &&
      message.role === "user" &&
      message.runId === runId &&
      message.linkedSender?.environmentId === origin.environmentId &&
      message.linkedSender.threadId === origin.threadId,
  );
  if (run === undefined || message === undefined) return undefined;
  const attempt = projection.attempts.find(
    (candidate) => candidate.runId === run.id && candidate.rootNodeId === message.nodeId,
  );
  return { run, message, attempt };
}

/**
 * The run that answers a linked task whose queued message Send now moved to `taker`. A turn the
 * message restarted answers through its own attempt. Undefined when the turn was restarted for
 * another message, so its answer is not this task's.
 */
export function movedTaskRun(
  { attempts, messages }: Pick<OrchestrationV2ThreadProjection, "attempts" | "messages">,
  taker: OrchestrationV2Run,
  messageId: MessageId,
): { readonly runId: RunId; readonly send?: LinkedDelegatedSend } | undefined {
  const restarted = attempts.some(
    ({ runId, reason }) => runId === taker.id && reason === "steering_restart",
  );
  if (!restarted) return { runId: taker.id };
  const origin = messages.find(({ id }) => id === messageId)?.linkedSender;
  return origin === undefined || taker.userMessageId !== messageId
    ? undefined
    : { runId: taker.id, send: { messageId, origin } };
}

type TaskResultProjection = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "attempts"
  | "runs"
  | "nodes"
  | "subagents"
  | "messages"
  | "providerThreads"
  | "runtimeRequests"
>;

export function selectNamedTaskScope(
  child: TaskResultProjection,
  originalRunId: RunId,
  sent: ReturnType<typeof attributedTaskSend>,
) {
  // A separately accepted SEND can own an in-place replacement while it is current.
  // Other replacements have no authority to supply this task's answer.
  const excludedRunIds = new Set(
    child.attempts
      .filter(
        (attempt) =>
          attempt.reason === "steering_restart" &&
          (sent?.attempt?.reason !== "steering_restart" ||
            attempt.runId !== originalRunId ||
            attempt.attemptOrdinal > sent.attempt.attemptOrdinal),
      )
      .map((attempt) => attempt.runId),
  );
  const inPlace = sent?.attempt?.reason === "steering_restart" ? sent.attempt : undefined;
  const nodeRoots = new Map(child.nodes.map(({ id, rootNodeId }) => [id, rootNodeId]));
  const ownsNode = (nodeId: NodeId) => (nodeRoots.get(nodeId) ?? nodeId) === inPlace?.rootNodeId;
  const tasks =
    inPlace === undefined
      ? child.subagents
      : child.subagents.filter(
          (task) => task.runId !== originalRunId || ownsNode(task.parentNodeId),
        );
  const ownedTasks = new Set(tasks.map(({ id }) => id));
  const ownedProjection =
    inPlace === undefined
      ? child
      : {
          ...child,
          subagents: tasks,
          messages: child.messages.filter(
            ({ delegatedCompletion }) =>
              delegatedCompletion?.parentRunId !== originalRunId ||
              delegatedCompletion.taskIds.every((id) => ownedTasks.has(id)),
          ),
          providerThreads: child.providerThreads.map((thread) => ({
            ...thread,
            ...(thread.pendingBackgroundTasks === undefined
              ? {}
              : {
                  pendingBackgroundTasks: thread.pendingBackgroundTasks.filter(
                    (task) =>
                      task.runId !== originalRunId ||
                      task.attemptId == null ||
                      task.attemptId === inPlace.id,
                  ),
                }),
          })),
          runtimeRequests: child.runtimeRequests.filter(
            (request) =>
              runtimeRequestRun(child, request) !== originalRunId ||
              request.nodeId == null ||
              ownsNode(request.nodeId),
          ),
        };
  return { ownedProjection, excludedRunIds };
}

interface NamedTaskState {
  readonly resultRun?: OrchestrationV2Run | undefined;
  readonly acceptedSend?: LinkedDelegatedSendResult | undefined;
  readonly questions?: RemoteBlockingQuestions | undefined;
}

/**
 * Reads a linked task's named run, and ends the task when no answer of its own can still come:
 * its attempt was replaced, or its thread was settled while work was still due.
 */
export const readNamedTask = Effect.fn("RemoteDelegation.readNamedTask")(function* <E>(
  ports: {
    readonly state: Effect.Effect<NamedTaskState, E>;
    readonly read: <K extends ProjectionRecordField>(
      fields: ReadonlyArray<K>,
      filter?: ProjectionRecordFilter,
    ) => Effect.Effect<ProjectionRecords<K>, E>;
  },
  input: {
    readonly run: OrchestrationV2Run;
    /** The run and its restarts ended, and the caller wants the result. */
    readonly ended: boolean;
    readonly send: LinkedDelegatedSend | undefined;
  },
): Effect.fn.Return<NamedTaskState, E> {
  const { run, ended, send } = input;
  const state = yield* ports.state;
  if (!ended || state.resultRun !== undefined) return state;
  const { thread, attempts } = yield* ports.read(["attempts"], { attemptRunIds: [run.id] });
  const replacements = attempts.filter(({ reason }) => reason === "steering_restart");
  if (replacements.length === 0 && thread.settledOverride !== "settled") return state;

  const child = yield* ports.read(
    [
      "runs",
      "attempts",
      "nodes",
      "messages",
      "subagents",
      "providerThreads",
      "runtimeRequests",
      "turnItems",
    ],
    { messageRoles: ["user"], turnItemTypes: ["assistant_message", "error"] },
  );
  const sent =
    send === undefined ? undefined : attributedTaskSend(send.origin, child, run.id, send.messageId);
  if (send !== undefined && sent === undefined) return state;
  // The task owns the attempt that took its message, and no later one.
  const accepted = sent?.attempt?.attemptOrdinal ?? 0;
  if (replacements.some(({ attemptOrdinal }) => attemptOrdinal > accepted))
    return {
      ...state,
      resultRun: { ...run, status: "interrupted" },
      acceptedSend: {
        messageId: send?.messageId ?? run.userMessageId,
        // Names no reply, so the replacement's answer is never read as this task's.
        replyItemId: null,
        model: run.modelSelection.model,
        executedModel: null,
      },
    };

  if (!delegatedChildAbandoned(child.thread, delegatedTaskProgress(child))) return state;
  const { ownedProjection, excludedRunIds } = selectNamedTaskScope(child, run.id, sent);
  const resultRun = delegatedTaskResultRun(
    linkedDelegatedRuns(ownedProjection, run.id, { excludedRunIds }).filter(
      ({ status }) => status !== "queued",
    ),
    child.messages,
    // This abandoned task has already excluded every queued run.
    new Set(),
  );
  if (resultRun === undefined || send === undefined) return { ...state, resultRun };
  const reply = (type: "assistant_message" | "error") =>
    child.turnItems.findLast(
      (item) =>
        item.type === type && item.runId === resultRun.id && item.nodeId === resultRun.rootNodeId,
    );
  const answer =
    (resultRun.status === "failed" ? reply("error") : undefined) ?? reply("assistant_message");
  return {
    ...state,
    resultRun,
    acceptedSend: {
      messageId: send.messageId,
      replyItemId: answer?.id ?? null,
      model: resultRun.modelSelection.model,
      executedModel: null,
    },
  };
});
