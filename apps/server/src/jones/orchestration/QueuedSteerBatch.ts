import type { TurnItemId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadProjection,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import {
  blocksQueuedSteerIntoRun,
  isQueuedSteerControlMessage,
  planQueuedSteerBatch,
} from "@t3tools/shared/jones/queuedSteerBatch";
import { queuedRunsInDeliveryOrder } from "../../orchestration-v2/QueuedRunOrder.ts";

export type QueuedSteerBatchCommand = Extract<
  OrchestrationV2Command,
  { type: "queued-message.promote-batch-to-steer" }
>;
type Projection = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "nodes"
  | "attempts"
  | "providerThreads"
  | "providerSessions"
  | "providerTurns"
  | "runtimeRequests"
>;

export function queuedSelectionMatchesActive(
  queued: OrchestrationV2Run,
  active: OrchestrationV2Run,
  allowInheritedSelection: boolean,
) {
  return (
    queued.providerThreadId === active.providerThreadId &&
    queued.providerInstanceId === active.providerInstanceId &&
    (modelSelectionsEqual(queued.modelSelection, active.modelSelection) ||
      (allowInheritedSelection &&
        queued.modelSelection.instanceId === active.modelSelection.instanceId &&
        queued.queuedToolBoundaryFollowUpOfRunId === active.id))
  );
}

export function queuedSteerBatchPredecessors(
  projection: Pick<Projection, "runs" | "messages">,
  selected: ReadonlyArray<{ readonly run: OrchestrationV2Run }>,
) {
  const queue = queuedRunsInDeliveryOrder(projection).map((run) => run.userMessageId);
  return selected.map(({ run }) => queue.slice(0, queue.indexOf(run.userMessageId)));
}

// Manual steering uses the active turn. Automatic delivery honors a captured
// selection unless the message was queued as an inherited follow-up to that run.
export function queuedSteerBatchCandidates(
  projection: Projection,
  targetRunId: QueuedSteerBatchCommand["targetRunId"],
  automaticDelivery = false,
) {
  const target = projection.runs.find((run) => run.id === targetRunId);
  return queuedRunsInDeliveryOrder(projection).flatMap((run) => {
    if (automaticDelivery && run.queueHeld === true) return [];
    const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
    if (message?.delegatedCompletion !== undefined || message?.notification !== undefined)
      return [];
    const root = projection.nodes.find((node) => node.id === run.rootNodeId);
    const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
    return [
      {
        run,
        message,
        root,
        attempt,
        eligible:
          target !== undefined &&
          message !== undefined &&
          root !== undefined &&
          attempt !== undefined &&
          run.freshContext !== true &&
          run.outputSchema === undefined &&
          run.sourcePlanRef === undefined &&
          run.restartContinuationOfRunId === undefined &&
          (!automaticDelivery ||
            (run.queuedToolBoundaryEligible === true &&
              queuedSelectionMatchesActive(run, target, true))) &&
          !isQueuedSteerControlMessage(message),
      },
    ];
  });
}

export function validateQueuedSteerBatch(
  projection: Projection,
  command: QueuedSteerBatchCommand,
  automaticDelivery = false,
) {
  if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null)
    return { error: "Thread is not active." } as const;
  const target = projection.runs.find((run) => run.id === command.targetRunId);
  const provider = projection.providerThreads.find((row) => row.id === target?.providerThreadId);
  const session = projection.providerSessions.find((row) => row.id === provider?.providerSessionId);
  const turn = projection.providerTurns.find(
    (row) => row.runAttemptId === target?.activeAttemptId && row.status === "running",
  );
  if (
    target?.status !== "running" ||
    target.rootNodeId === null ||
    provider === undefined ||
    session === undefined ||
    turn === undefined ||
    turn.providerThreadId !== provider.id ||
    projection.thread.activeProviderThreadId !== provider.id ||
    projection.thread.providerInstanceId !== target.providerInstanceId ||
    projection.thread.modelSelection.instanceId !== target.modelSelection.instanceId ||
    !["codex", "claudeAgent"].includes(session.driver) ||
    session.capabilities.turns.supportsActiveSteering !== true ||
    !["ready", "running"].includes(session.status)
  )
    return { error: "Batch steering requires an unchanged active Codex or Claude turn." } as const;
  const activeMessage = projection.messages.find((message) => message.id === target.userMessageId);
  if (activeMessage !== undefined && blocksQueuedSteerIntoRun(activeMessage))
    return { error: "Wait for the active command to finish." } as const;
  if (projection.runtimeRequests.some((request) => request.status === "pending"))
    return { error: "Resolve the pending request before steering queued messages." } as const;
  if (command.items.length === 0)
    return { error: "Select the queue's leading messages before batch steering." } as const;
  const candidates = queuedSteerBatchCandidates(projection, target.id, automaticDelivery);
  const selected = candidates.slice(0, command.items.length);
  if (
    selected.length !== command.items.length ||
    new Set(command.items.map((item) => item.queuedRunId)).size !== command.items.length ||
    selected.some(
      (entry, index) =>
        entry.run.id !== command.items[index]!.queuedRunId ||
        entry.message?.id !== command.items[index]!.messageId ||
        DateTime.formatIso(entry.message.updatedAt) !== command.items[index]!.messageUpdatedAt,
    )
  )
    return { error: "stale_or_edited: refresh the queue and retry its leading messages." } as const;
  if (selected.some((entry) => !entry.eligible))
    return { error: "This queue prefix requires individual delivery." } as const;
  const plan = planQueuedSteerBatch(
    selected.map((entry) => ({ message: entry.message!, eligible: entry.eligible })),
  );
  if (plan.count !== command.items.length)
    return {
      error: `${plan.reason}: ${plan.count} messages fit; use a smaller batch or the first row's Steer action.`,
    } as const;
  if (
    plan.attachments.length > 0 &&
    session.capabilities.turns.activeSteeringAcceptsAttachments === false
  )
    return { error: "This provider requires individual delivery for attachments." } as const;
  return {
    target,
    rootNodeId: target.rootNodeId,
    provider,
    session,
    turn,
    selected,
    plan,
  } as const;
}

type BatchEvent = {
  [K in OrchestrationV2DomainEvent["type"]]: Omit<
    Extract<OrchestrationV2DomainEvent, { type: K }>,
    "id"
  >;
}[OrchestrationV2DomainEvent["type"]];
export function queuedSteerBatchEvents(
  batch: Exclude<ReturnType<typeof validateQueuedSteerBatch>, { readonly error: string }>,
  command: QueuedSteerBatchCommand,
  now: DateTime.Utc,
  ordinal: number,
  reportsReads: boolean,
  turnItemId: (messageId: MessageId) => TurnItemId,
): ReadonlyArray<BatchEvent> {
  const events: Array<BatchEvent> = [];
  for (const [index, entry] of batch.selected.entries()) {
    const { run, root, attempt, message } = entry;
    // The provider sends one receipt for the entire offer, keyed by its first message.
    const awaitingReceipt = reportsReads && index === 0;
    events.push({
      type: "run.updated",
      threadId: command.threadId,
      runId: run.id,
      nodeId: root!.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...run, status: "cancelled", queuePosition: null, completedAt: now },
    });
    events.push({
      type: "run-attempt.updated",
      threadId: command.threadId,
      runId: run.id,
      nodeId: root!.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...attempt!, status: "cancelled", completedAt: now },
    });
    events.push({
      type: "node.updated",
      threadId: command.threadId,
      runId: run.id,
      nodeId: root!.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...root!, status: "cancelled", completedAt: now },
    });
    const moved = {
      ...message!,
      runId: batch.target.id,
      nodeId: batch.rootNodeId,
      updatedAt: now,
    };
    events.push({
      type: "message.updated",
      threadId: command.threadId,
      runId: batch.target.id,
      nodeId: batch.rootNodeId,
      providerInstanceId: batch.target.providerInstanceId,
      occurredAt: now,
      payload: moved,
    });
    events.push({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: batch.target.id,
      nodeId: batch.rootNodeId,
      providerInstanceId: batch.target.providerInstanceId,
      occurredAt: now,
      payload: {
        id: turnItemId(message!.id),
        threadId: command.threadId,
        runId: batch.target.id,
        nodeId: batch.rootNodeId,
        providerThreadId: batch.provider.id,
        providerTurnId: batch.turn.id,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: ordinal + index,
        status: awaitingReceipt ? "pending" : "completed",
        title: null,
        startedAt: now,
        completedAt: awaitingReceipt ? null : now,
        updatedAt: now,
        type: "user_message",
        messageId: message!.id,
        inputIntent: "promoted_queued_to_steer",
        text: message!.text,
        attachments: message!.attachments,
        createdBy: message!.createdBy,
        creationSource: message!.creationSource,
        ...(message!.context ? { context: message!.context } : {}),
        ...(message!.senderThreadId === undefined
          ? {}
          : { senderThreadId: message!.senderThreadId }),
        ...(message!.linkedSender === undefined ? {} : { linkedSender: message!.linkedSender }),
        ...(message!.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: message!.scheduledTaskId }),
      },
    });
  }
  return events;
}
