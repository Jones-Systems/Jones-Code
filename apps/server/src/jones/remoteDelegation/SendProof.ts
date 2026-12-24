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

export interface LinkedDelegatedSend {
  readonly messageId: MessageId;
  readonly origin: NonNullable<ReturnType<typeof delegatedPeerOrigin>>;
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
  return result.outcome === "accepted" && result.sent.runId === runId ? result.sent : undefined;
});

export function attributedTaskSend(
  origin: NonNullable<ReturnType<typeof delegatedPeerOrigin>>,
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

interface NamedTaskState {
  readonly resultRun?: OrchestrationV2Run | undefined;
  readonly acceptedSend?: LinkedDelegatedSendResult | undefined;
  readonly questions?: RemoteBlockingQuestions | undefined;
}

/**
 * Reads a linked task's named run, and ends the task when its run has no answer left to give:
 * someone else restarted the run in place, or the thread was settled while work was still due.
 */
export const readNamedTask = Effect.fn("RemoteDelegation.readNamedTask")(function* <E>(
  ports: {
    readonly state: (send: LinkedDelegatedSend | undefined) => Effect.Effect<NamedTaskState, E>;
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
  const answered = yield* ports.state(send);
  if (!ended || answered.acceptedSend !== undefined) return answered;
  // A send that no longer answers for the run reads nothing at all.
  const state =
    send !== undefined && answered.questions === undefined
      ? yield* ports.state(undefined)
      : answered;
  const resultRun = state.resultRun ?? (yield* abandonedResult(ports.read, run));
  if (resultRun === undefined) return state;

  const { thread, attempts, messages, turnItems } = yield* ports.read(
    ["attempts", "messages", "turnItems"],
    {
      attemptRunIds: [run.id],
      messageRunIds: [run.id],
      messageRoles: ["user"],
      turnItemRunIds: [resultRun.id],
      turnItemTypes: ["assistant_message", "error"],
    },
  );
  const restarted = Math.max(
    0,
    ...attempts.flatMap((attempt) =>
      attempt.reason === "steering_restart" ? [attempt.attemptOrdinal] : [],
    ),
  );
  const parent = send?.origin ?? thread.delegatedFrom;
  const currentRoots = new Set(
    attempts.flatMap((attempt) =>
      attempt.attemptOrdinal >= restarted ? [attempt.rootNodeId] : [],
    ),
  );
  // The delegating thread owns the work it restarted, and work it joined after a restart.
  const owned =
    restarted === 0 ||
    (parent !== undefined &&
      messages.some(
        ({ nodeId, linkedSender }) =>
          nodeId !== null &&
          currentRoots.has(nodeId) &&
          linkedSender?.environmentId === parent.environmentId &&
          linkedSender.threadId === parent.threadId,
      ));
  const result = {
    ...state,
    resultRun:
      owned || resultRun.status !== "completed"
        ? resultRun
        : { ...resultRun, status: "interrupted" as const },
  };
  if (send === undefined) return result;
  const reply = (type: "assistant_message" | "error") =>
    turnItems.findLast((item) => item.type === type && item.nodeId === resultRun.rootNodeId);
  const answer =
    (resultRun.status === "failed" ? reply("error") : undefined) ?? reply("assistant_message");
  return {
    ...result,
    acceptedSend: {
      messageId: send.messageId,
      replyItemId: owned ? (answer?.id ?? null) : null,
      model: resultRun.modelSelection.model,
      executedModel: null,
    },
  };
});

const abandonedResult = Effect.fnUntraced(function* <E>(
  read: <K extends ProjectionRecordField>(
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, E>,
  run: OrchestrationV2Run,
) {
  if ((yield* read([])).thread.settledOverride !== "settled") return undefined;
  const child = yield* read(["runs", "messages", "subagents", "providerThreads"], {
    messageRoles: ["user"],
  });
  if (!delegatedChildAbandoned(child.thread, delegatedTaskProgress(child))) return undefined;
  return delegatedTaskResultRun(
    linkedDelegatedRuns(child, run.id).filter(({ status }) => status !== "queued"),
    child.messages,
  );
});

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
  // Without one the task still ends with its own run; `readNamedTask` says whose answer it is.
  // Other replacements have no authority to supply this task's answer.
  const excludedRunIds = new Set(
    child.attempts
      .filter(
        (attempt) =>
          attempt.reason === "steering_restart" &&
          (attempt.runId !== originalRunId ||
            (sent !== undefined &&
              (sent.attempt?.reason !== "steering_restart" ||
                attempt.attemptOrdinal > sent.attempt.attemptOrdinal))),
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
