import {
  CommandId,
  MessageId,
  type NodeId,
  RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  RemoteBlockingQuestions,
  RemoteTaskObservation,
} from "@t3tools/contracts/jones/remoteTaskObservation";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { GOAL_STOP } from "./BlockingQuestions.ts";
import { isTerminalStatus, terminalRetentionCutoffMillis } from "./shared.ts";

type Questions = RemoteBlockingQuestions["requests"];
export const questionNoticePrefix = (
  parentThreadId: ThreadId,
  taskId: NodeId,
  child: Pick<RemoteTaskObservation, "environmentId" | "threadId">,
) =>
  [parentThreadId, taskId, child.environmentId, child.threadId].map(encodeURIComponent).join(":") +
  ":";

export const questionNoticeKey = (
  parentThreadId: ThreadId,
  taskId: NodeId,
  observation: RemoteTaskObservation,
  requestId: Questions[number]["requestId"],
) => questionNoticePrefix(parentThreadId, taskId, observation) + encodeURIComponent(requestId);

/** One thing a remote task needs from its delegating thread, and the wake that says so. */
export type RemoteNotice = Questions[number] &
  (
    | { readonly kind: "live" | "message" }
    | {
        readonly kind: "goal";
        readonly status: NonNullable<
          NonNullable<RemoteBlockingQuestions["attention"]>["goal"]
        >["status"];
      }
  );

/**
 * Every notice an observation owes. A stopped goal is reported only when no question is open: an
 * open question already explains why the task stopped. Its notice is keyed by the goal's last run,
 * so a goal that is resumed and stops again is reported again.
 */
export const remoteNotices = (
  observation: RemoteTaskObservation | undefined,
): ReadonlyArray<RemoteNotice> => {
  if (observation === undefined) return [];
  const { requests, attention } = observation.blockingQuestions;
  const questions: Array<RemoteNotice> = [
    ...requests.map((request) => ({ ...request, kind: "live" as const })),
    ...(attention?.messageRequests ?? []).map((request) => ({
      ...request,
      kind: "message" as const,
    })),
  ];
  const goal = attention?.goal;
  if (goal === undefined || questions.length > 0) return questions;
  return [
    {
      requestId: RuntimeRequestId.make(`goal:${goal.status}:${goal.runId}`),
      runId: goal.runId,
      kind: "goal",
      status: goal.status,
    },
  ];
};

const noticeText = (taskId: NodeId, observation: RemoteTaskObservation, notice: RemoteNotice) => {
  const where = `environmentId ${observation.environmentId}, threadId ${observation.threadId}`;
  if (notice.kind === "goal")
    return {
      text: `Delegated task ${taskId} stopped in linked environment ${observation.environmentId}: its goal ${GOAL_STOP[notice.status]}, and it will not continue on its own. Read its thread with t3_thread_read using ${where} to see what it needs. Then send it that with t3_thread_send, or tell the user what blocks it. Do not wait for it to finish by itself.`,
      summary: `Remote delegated task's goal ${GOAL_STOP[notice.status]}`,
    };
  const situation =
    notice.kind === "message"
      ? `Delegated task ${taskId} asked a question in linked environment ${observation.environmentId}. The task can finish before you answer. Answering can start a follow-up task.`
      : `Delegated task ${taskId} is blocked on a question in linked environment ${observation.environmentId}.`;
  return {
    text: `${situation} Read it with t3_pending_request action read using ${where}, requestId ${notice.requestId}. Answer through t3_pending_request action respond with those same IDs when the answer follows from the task or the user's instructions; otherwise ask the user. If it is no longer pending, it was answered or dismissed.`,
    summary: "Remote delegated task has a question",
  };
};

interface Row {
  readonly observation_json: string;
  readonly notices_json: string;
  readonly signal_pending: number;
}
export interface ObservationInput {
  readonly parentThreadId: ThreadId;
  readonly taskId: NodeId;
  readonly observation: RemoteTaskObservation;
}
export interface ObservationPorts {
  readonly recoverRemoteTaskQuestions?: Effect.Effect<void, OrchestratorMcpFailure>;
  readonly observeRemoteTask?: (
    input: ObservationInput,
  ) => Effect.Effect<void, OrchestratorMcpFailure>;
  readonly readRemoteTaskObservation?: (
    parentThreadId: ThreadId,
    taskId: NodeId,
  ) => Effect.Effect<RemoteTaskObservation | undefined, OrchestratorMcpFailure>;
  readonly reconcileRemoteTaskQuestions?: (
    parentThreadId: ThreadId,
    taskId: NodeId,
  ) => Effect.Effect<void, OrchestratorMcpFailure>;
}
const decodeObservation = Schema.decodeUnknownEffect(Schema.fromJsonString(RemoteTaskObservation));
const decodeNotices = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RemoteBlockingQuestions.fields.requests),
);
const encodeNotices = Schema.encodeEffect(
  Schema.fromJsonString(RemoteBlockingQuestions.fields.requests),
);
const isOpen = (task: OrchestrationV2Subagent) =>
  task.result === null &&
  task.completionDelivery?.state !== "disposed" &&
  !isTerminalStatus(task.status);
const endedBefore = (task: OrchestrationV2Subagent, cutoffMillis: number) =>
  DateTime.toEpochMillis(task.updatedAt) < cutoffMillis &&
  (task.completedAt === null || DateTime.toEpochMillis(task.completedAt) < cutoffMillis);
const matches = (task: OrchestrationV2Subagent, observation: RemoteTaskObservation) =>
  task.remoteChild?.environmentId === observation.environmentId &&
  task.remoteChild.threadId === observation.threadId &&
  task.remoteChild.runId === observation.originalRunId;
const failed = (_cause: unknown) =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Remote task observation could not be reconciled.",
  });
const encodeRemoteTaskObservationJson = Schema.encodeEffect(
  Schema.fromJsonString(RemoteTaskObservation),
);

/** Uses the parent's command lock; dispatch skips reacquiring that same lock. */
export const make = Effect.fn("RemoteTaskObservation.make")(function* <E>(
  dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, E>,
) {
  const sql = yield* SqlClient.SqlClient;
  const tables = makeJonesTablePresence(sql);
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const readRow = Effect.fn("RemoteTaskObservation.readRow")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
  ) {
    if (!(yield* tables("jones_remote_task_observations"))) return undefined;
    return (yield* sql<Row>`SELECT observation_json, notices_json, signal_pending FROM jones_remote_task_observations WHERE parent_thread_id = ${parentThreadId} AND task_id = ${taskId}`)[0];
  });
  const remoteTask = (tasks: ReadonlyArray<OrchestrationV2Subagent>, taskId: NodeId) =>
    tasks.find(
      (candidate) =>
        candidate.id === taskId &&
        candidate.origin === "app_owned" &&
        candidate.driver === "remote",
    );
  // Reading a stored observation needs the exact task binding, not parent run history.
  const readTask = (parentThreadId: ThreadId, taskId: NodeId) =>
    projections.getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] }).pipe(
      Effect.map((parent) => ({ parent, task: remoteTask(parent.subagents, taskId) })),
      Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.void }),
    );
  // Question reconciliation keeps its task and queue/active-run snapshot in one transaction.
  const readQuestionTask = (parentThreadId: ThreadId, taskId: NodeId) =>
    projections
      .getThreadRecords(parentThreadId, ["subagents", "runs"], { subagentIds: [taskId] })
      .pipe(
        Effect.map((parent) => ({ parent, task: remoteTask(parent.subagents, taskId) })),
        Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.void }),
      );
  const readRemoteTaskObservation = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    { requireOpen = false }: { readonly requireOpen?: boolean } = {},
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const task = (yield* readTask(parentThreadId, taskId))?.task;
          if (task === undefined) return undefined;
          const open = isOpen(task);
          if (requireOpen && !open) return undefined;
          const row = yield* readRow(parentThreadId, taskId);
          if (row === undefined) return undefined;
          const observation = yield* decodeObservation(row.observation_json);
          if (!matches(task, observation)) return undefined;
          if (open) return observation;
          if (observation.childProgress === undefined) return undefined;
          return { ...observation, blockingQuestions: { resumeToken: "[]", requests: [] } };
        }),
      )
      .pipe(Effect.mapError(failed));
  const signalObservation = Effect.fn("RemoteTaskObservation.signal")(function* (
    parentThreadId: ThreadId,
    task: OrchestrationV2Subagent,
  ) {
    yield* sink.write({
      events: [
        {
          id: yield* ids.allocate.event({}),
          type: "subagent.updated",
          threadId: parentThreadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          driver: task.driver,
          occurredAt: yield* DateTime.now,
          payload: task,
        },
      ],
    });
    yield* sql`UPDATE jones_remote_task_observations SET signal_pending = 0 WHERE parent_thread_id = ${parentThreadId} AND task_id = ${task.id}`;
  });
  const observeRemoteTask = (input: ObservationInput) =>
    executor
      .withLock(
        input.parentThreadId,
        Effect.gen(function* () {
          const task = yield* sql.withTransaction(
            Effect.gen(function* () {
              const current = yield* readTask(input.parentThreadId, input.taskId);
              if (current === undefined) return undefined;
              const { parent, task } = current;
              if (
                task === undefined ||
                !isOpen(task) ||
                !matches(task, input.observation) ||
                parent.thread.deletedAt !== null ||
                parent.thread.archivedAt !== null
              )
                return undefined;
              if (!(yield* tables("jones_remote_task_observations")))
                return yield* failed(undefined);
              const previous = yield* readRow(input.parentThreadId, input.taskId);
              const json = yield* encodeRemoteTaskObservationJson(input.observation);
              if (previous?.observation_json === json && previous.signal_pending === 0)
                return undefined;
              yield* sql`INSERT INTO jones_remote_task_observations (parent_thread_id, task_id, observation_json, signal_pending)
        VALUES (${input.parentThreadId}, ${input.taskId}, ${json}, 1)
        ON CONFLICT(parent_thread_id, task_id) DO UPDATE SET observation_json = excluded.observation_json, signal_pending = 1`;
              return task;
            }),
          );
          if (task === undefined) return;
          // Commit the sparse observation first. A crash before signaling retains signal_pending for retry.
          yield* signalObservation(input.parentThreadId, task);
        }),
      )
      .pipe(Effect.mapError(failed));

  const reconcileRemoteTaskQuestions = (parentThreadId: ThreadId, taskId: NodeId) =>
    executor
      .withLock(
        parentThreadId,
        Effect.gen(function* () {
          const current = yield* readQuestionTask(parentThreadId, taskId);
          if (current === undefined) return;
          const { parent, task } = current;
          const row = yield* readRow(parentThreadId, taskId);
          if (row === undefined || task === undefined) return;
          const observation = yield* decodeObservation(row.observation_json);
          if (!matches(task, observation)) return;
          const open =
            isOpen(task) && parent.thread.deletedAt === null && parent.thread.archivedAt === null;
          if (open && row.signal_pending === 1) yield* signalObservation(parentThreadId, task);
          const questions = open ? remoteNotices(observation) : [];
          const notices = [...(yield* decodeNotices(row.notices_json))];
          const saveNotices = () =>
            sql.withTransaction(
              Effect.gen(function* () {
                const current = yield* readTask(parentThreadId, taskId);
                if (current?.task === undefined) return;
                yield* sql`UPDATE jones_remote_task_observations SET notices_json = ${yield* encodeNotices(notices)} WHERE parent_thread_id = ${parentThreadId} AND task_id = ${taskId}`;
              }),
            );
          for (const notice of notices.slice()) {
            if (questions.some((request) => request.requestId === notice.requestId)) continue;
            const key = questionNoticeKey(parentThreadId, taskId, observation, notice.requestId);
            const queued = parent.runs.find(
              (run) =>
                run.status === "queued" && run.userMessageId === `message:remote-question:${key}`,
            );
            if (queued !== undefined)
              yield* dispatch({
                type: "queued-run.cancel",
                commandId: CommandId.make(`server:remote-question-cancel:${key}`),
                threadId: parentThreadId,
                runId: queued.id,
              });
            notices.splice(
              notices.findIndex((request) => request.requestId === notice.requestId),
              1,
            );
            yield* saveNotices();
          }
          if (
            !open ||
            (task.completionWake === "settled_only" &&
              parent.runs.some(
                (run) =>
                  run.id === task.runId &&
                  ["preparing", "starting", "running"].includes(run.status),
              ))
          )
            return;
          for (const request of questions) {
            const key = questionNoticeKey(parentThreadId, taskId, observation, request.requestId);
            // Record notice intent before dispatch; stable command IDs make crash recovery idempotent.
            if (!notices.some((notice) => notice.requestId === request.requestId)) {
              notices.push({ requestId: request.requestId, runId: request.runId });
              yield* saveNotices();
            }
            const { text, summary } = noticeText(taskId, observation, request);
            yield* dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`server:remote-question:${key}`),
              threadId: parentThreadId,
              messageId: MessageId.make(`message:remote-question:${key}`),
              text,
              notification: {
                source: { kind: "delegated_task", taskIds: [taskId] },
                // As upstream's notice does: the wake belongs to the run that owns the task.
                ...(task.runId === null ? {} : { sourceRunId: task.runId }),
                outcome: "updated",
                summary,
                threads: [
                  {
                    environmentId: observation.environmentId,
                    threadId: observation.threadId,
                    ...(task.remoteChild?.title === undefined
                      ? {}
                      : { title: task.remoteChild.title }),
                  },
                ],
              },
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
            });
          }
        }),
      )
      .pipe(Effect.mapError(failed));
  /**
   * Startup recovery touches only rows that can still do work: an owed signal or notice, or a
   * task that has not ended. A drained row whose task ended before the retention cutoff is
   * deleted. An absent task proves nothing, since a projection rebuild also removes it.
   */
  const recoverRemoteTaskQuestions = Effect.gen(function* () {
    if (!(yield* tables("jones_remote_task_observations"))) return;
    const cutoff = yield* terminalRetentionCutoffMillis;
    const rows = yield* sql<{
      parent_thread_id: ThreadId;
      task_id: NodeId;
      signal_pending: number;
      owed: number;
    }>`SELECT parent_thread_id, task_id, signal_pending,
        notices_json != '[]' AS owed
      FROM jones_remote_task_observations ORDER BY parent_thread_id, task_id`;
    // One read per parent, however many of its tasks have rows.
    const tasksOf = new Map<ThreadId, ReadonlyArray<OrchestrationV2Subagent>>();
    let firstFailure: OrchestratorMcpFailure | undefined;
    for (const row of rows) {
      if (row.signal_pending !== 1 && row.owed !== 1) {
        if (!tasksOf.has(row.parent_thread_id))
          tasksOf.set(
            row.parent_thread_id,
            yield* projections.getThreadRecords(row.parent_thread_id, ["subagents"]).pipe(
              Effect.map((parent) => parent.subagents),
              // A parent that is gone has no tasks to find.
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () =>
                  Effect.succeed<ReadonlyArray<OrchestrationV2Subagent>>([]),
              }),
            ),
          );
        const task = tasksOf
          .get(row.parent_thread_id)
          ?.find((candidate) => candidate.id === row.task_id);
        if (task === undefined) continue;
        if (!isOpen(task)) {
          if (endedBefore(task, cutoff))
            yield* sql`DELETE FROM jones_remote_task_observations WHERE parent_thread_id = ${row.parent_thread_id} AND task_id = ${row.task_id} AND signal_pending = 0 AND notices_json = '[]'`.pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Unable to prune a finished remote task observation.", {
                  cause,
                }),
              ),
            );
          continue;
        }
      }
      yield* reconcileRemoteTaskQuestions(row.parent_thread_id, row.task_id).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            firstFailure ??= error;
          }),
        ),
      );
    }
    if (firstFailure !== undefined) return yield* firstFailure;
  }).pipe(Effect.mapError(failed));
  return {
    observeRemoteTask,
    readRemoteTaskObservation,
    reconcileRemoteTaskQuestions,
    recoverRemoteTaskQuestions,
  } satisfies Required<ObservationPorts>;
});
