import {
  CommandId,
  RuntimeRequestId,
  type RunAttemptId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2StoredEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as EventSink from "../../orchestration-v2/EventSink.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type { QueueHoldIntent } from "../orchestration/QueueHoldStore.ts";

/**
 * An automatic wake whose checkout is missing waits in the queue for the owner's recovery choice.
 * A child's result, a pull request watch or another thread's message has nobody to send it again,
 * so its run is put back, held, and the choice (or a later completed run) releases that same run.
 */

type Question = Extract<
  OrchestrationV2RuntimeRequest["responseCapability"],
  { readonly type: "message" }
>["checkoutRecovery"];
type Checkout = Pick<OrchestrationV2AppThread, "worktreePath" | "branch">;
type DraftEvent = Omit<OrchestrationV2DomainEvent, "id">;

/**
 * Whether a missing checkout leaves this message waiting instead of failing it. Subagent threads
 * keep failing: their parent hears of it and decides. Buffered provider output needs the session
 * that produced it, and a scheduled task has its own next run, so neither waits.
 */
export function waitsForCheckout(
  message: Pick<
    OrchestrationV2ConversationMessage,
    | "createdBy"
    | "creationSource"
    | "scheduledTaskId"
    | "idleCompaction"
    | "notification"
    | "delegatedCompletion"
    | "senderThreadId"
    | "linkedSender"
  >,
  thread: Pick<OrchestrationV2AppThread, "lineage">,
): boolean {
  return (
    message.createdBy !== "user" &&
    message.creationSource !== "provider" &&
    message.scheduledTaskId === undefined &&
    message.idleCompaction === undefined &&
    (message.delegatedCompletion !== undefined ||
      message.notification !== undefined ||
      message.senderThreadId !== undefined ||
      message.linkedSender !== undefined) &&
    thread.lineage.relationshipToParent !== "subagent"
  );
}

const questionOf = (request: OrchestrationV2RuntimeRequest): Question =>
  request.responseCapability.type === "message"
    ? request.responseCapability.checkoutRecovery
    : undefined;

const asksAbout = (question: Question, checkout: Checkout) =>
  question !== undefined &&
  question.worktreePath === checkout.worktreePath &&
  question.branch === checkout.branch;

/** The recovery question the owner can still answer for the thread's current checkout. */
export const openQuestion = (
  requests: ReadonlyArray<OrchestrationV2RuntimeRequest>,
  checkout: Checkout,
) =>
  requests.find(
    (request) => request.status === "pending" && asksAbout(questionOf(request), checkout),
  );

/** A recorded choice only fits while the checkout it was made for is still the missing one. */
export const choiceStillFits = (question: Question, checkout: Checkout, missing: boolean) =>
  missing && asksAbout(question, checkout);

const requestIdOf = (runId: RunId) => `checkout-recovery:${runId}`;
const askedFor = (request: Pick<OrchestrationV2RuntimeRequest, "id">, runId: RunId) =>
  request.id === requestIdOf(runId) || request.id.startsWith(`${requestIdOf(runId)}:`);

/** A waiting run can be asked about again, after a failed choice or a dismissal, under a new id. */
export function nextQuestionId(
  runId: RunId,
  requests: ReadonlyArray<Pick<OrchestrationV2RuntimeRequest, "id">>,
): RuntimeRequestId {
  const asked = requests.filter((request) => askedFor(request, runId)).length;
  return RuntimeRequestId.make(
    asked === 0 ? requestIdOf(runId) : `${requestIdOf(runId)}:${asked + 1}`,
  );
}

/** What sets a repeated question's records apart; empty for the first, whose IDs are released. */
export const askSuffix = (runId: RunId, questionId: RuntimeRequestId) =>
  questionId.slice(requestIdOf(runId).length);

const ACTIVE: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);
const PARK_COMMAND_PREFIX = "command:checkout-wait:";

/** A run that just went back to the queue to wait for its checkout. */
export const isParked = (stored: OrchestrationV2StoredEvent) =>
  stored.event.type === "run.updated" &&
  stored.event.payload.status === "queued" &&
  String(stored.commandId).startsWith(PARK_COMMAND_PREFIX);

export const checkoutQueueHold = (runIds: ReadonlyArray<RunId>): QueueHoldIntent => ({
  reason: "checkout",
  runIds,
});

export interface ParkQuestion {
  readonly node: OrchestrationV2ExecutionNode;
  readonly item: OrchestrationV2TurnItem;
  readonly request: OrchestrationV2RuntimeRequest;
}

/**
 * Puts a starting run back in the queue, held, with the question to ask unless one is already
 * open. False when a Stop or another writer reached the run first; nothing is written then.
 */
export const park = Effect.fn("WaitingWake.park")(function* <
  E = EventSink.EventSinkV2Error,
>(input: {
  readonly eventSink: {
    readonly writeIfRunCurrent: (
      write: Parameters<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>[0],
    ) => Effect.Effect<{ readonly committed: boolean }, E>;
  };
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly run: OrchestrationV2Run;
  readonly attemptId: RunAttemptId;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly now: DateTime.Utc;
  readonly question?: ParkQuestion;
  /** For a run that waits for something other than its checkout. */
  readonly hold?: { readonly reason: QueueHoldIntent["reason"]; readonly commandPrefix: string };
}) {
  const { run, now, question, idAllocator } = input;
  const base = {
    threadId: run.threadId,
    runId: run.id,
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
  };
  const root = run.rootNodeId === null ? {} : { nodeId: run.rootNodeId };
  const drafts: ReadonlyArray<DraftEvent> = [
    {
      ...base,
      ...root,
      type: "run.updated",
      payload: {
        ...run,
        status: "queued",
        queueHeld: true,
        // Back at the head: work queued behind it was sent later.
        queuePosition: 1,
        startedAt: null,
        completedAt: null,
      },
    },
    // The queue shows the message while it waits, so the transcript does not show it as sent.
    ...input.turnItems.flatMap((item): ReadonlyArray<DraftEvent> =>
      item.type === "user_message" && item.runId === run.id && item.messageId === run.userMessageId
        ? [
            {
              ...base,
              ...root,
              type: "turn-item.updated",
              payload: {
                ...item,
                inputIntent: "queued_turn",
                status: "pending",
                startedAt: null,
                completedAt: null,
                updatedAt: now,
              },
            },
          ]
        : [],
    ),
    ...(question === undefined
      ? []
      : ([
          { ...base, nodeId: question.node.id, type: "node.updated", payload: question.node },
          { ...base, nodeId: question.node.id, type: "turn-item.updated", payload: question.item },
          {
            ...base,
            nodeId: question.node.id,
            type: "runtime-request.updated",
            payload: question.request,
          },
        ] satisfies ReadonlyArray<DraftEvent>)),
  ];
  const events = yield* Effect.forEach(drafts, (draft) =>
    idAllocator.allocate
      .event({ threadId: run.threadId })
      .pipe(Effect.map((id) => ({ ...draft, id }) as OrchestrationV2DomainEvent)),
  );
  const stopRequest = {
    requestId: idAllocator.derive.runSignalTurnItem({ runId: run.id, signal: "interrupt-request" }),
    resultId: idAllocator.derive.runSignalTurnItem({ runId: run.id, signal: "interrupt-result" }),
  };
  const written = yield* input.eventSink.writeIfRunCurrent({
    commandId: CommandId.make(`${input.hold?.commandPrefix ?? PARK_COMMAND_PREFIX}${run.id}`),
    threadId: run.threadId,
    runId: run.id,
    activeAttemptId: input.attemptId,
    expectedStatus: "starting",
    unlessInterruptRequested: stopRequest,
    queueHold: { reason: input.hold?.reason ?? "checkout", runIds: [run.id] },
    events,
  });
  return written.committed;
});

/** The open question a waiting run asked, if any. */
const questionAskedBy = (runId: RunId, requests: ReadonlyArray<OrchestrationV2RuntimeRequest>) =>
  requests.find(
    (request) =>
      request.status === "pending" && questionOf(request) !== undefined && askedFor(request, runId),
  );

/** Closes the open question of a queued run that starts, fails or is cancelled without its answer. */
export const withdrawal = Effect.fn("WaitingWake.withdrawal")(function* (
  projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getThreadRecords" | "getRuntimeResponseContext"
  >,
  run: Pick<OrchestrationV2Run, "id" | "threadId">,
  now: DateTime.Utc,
) {
  const { runtimeRequests } = yield* projections.getThreadRecords(
    run.threadId,
    ["runtimeRequests"],
    { runtimeRequestStatuses: ["pending"] },
  );
  const asked = questionAskedBy(run.id, runtimeRequests);
  if (asked === undefined) return [];
  const { node, item } = yield* projections.getRuntimeResponseContext(run.threadId, asked.id);
  const base = {
    threadId: run.threadId,
    runId: run.id,
    nodeId: asked.nodeId,
    occurredAt: now,
  };
  const events: ReadonlyArray<DraftEvent> = [
    {
      ...base,
      type: "runtime-request.updated",
      payload: { ...asked, status: "cancelled", resolvedAt: now },
    },
    ...(node === undefined
      ? []
      : [
          {
            ...base,
            type: "node.updated" as const,
            payload: { ...node, status: "cancelled" as const, completedAt: now },
          },
        ]),
    ...(item === undefined
      ? []
      : [
          {
            ...base,
            type: "turn-item.updated" as const,
            payload: { ...item, status: "cancelled" as const, completedAt: now, updatedAt: now },
          },
        ]),
  ];
  return events;
});

/** Records the owner's choice on the waiting message and releases its run to start with it. */
export const answered = (
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage,
  answer: NonNullable<
    NonNullable<OrchestrationV2ConversationMessage["context"]>["checkoutRecovery"]
  >,
  now: DateTime.Utc,
): ReadonlyArray<DraftEvent> => {
  const base = {
    threadId: run.threadId,
    runId: run.id,
    ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
  };
  return [
    {
      ...base,
      type: "message.updated",
      payload: {
        ...message,
        context: { version: 1, records: [], ...message.context, checkoutRecovery: answer },
        updatedAt: now,
      },
    },
    { ...base, type: "run.updated", payload: { ...run, queueHeld: false } },
  ];
};

/** The waiting run an accepted answer released, from the events its command stored. */
export const answeredRunId = (events: ReadonlyArray<OrchestrationV2StoredEvent>) =>
  events.flatMap(({ event }) =>
    event.type === "run.updated" &&
    event.payload.status === "queued" &&
    event.payload.queueHeld === false
      ? [event.payload.id]
      : [],
  )[0];

/**
 * Queued runs to hold with a wake that waits for its checkout: they would lose the same checkout.
 * None once the question is answered or withdrawn, or while another run is active.
 */
export const runsBehind = (projection: {
  readonly thread: Checkout;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
}): ReadonlyArray<OrchestrationV2Run> =>
  openQuestion(projection.runtimeRequests, projection.thread) === undefined ||
  projection.runs.some((run) => ACTIVE.has(run.status))
    ? []
    : projection.runs.filter((run) => run.status === "queued" && run.queueHeld !== true);
