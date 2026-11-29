import {
  CommandId,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import type { CommandReceiptV2 } from "../../orchestration-v2/CommandReceiptStore.ts";
import type { OrchestrationEffectV2 } from "../../orchestration-v2/EffectOutbox.ts";
import * as Context from "effect/Context";
import type * as SqlClient from "effect/sql/SqlClient";

export const processLossCancellation =
  "Cancelled because the server process ended before the effect completed.";

export const restoreSteerBatchRetry = "Restore accepted steer batch: ";
export const restoreSteerBatchAfterProcessLoss =
  restoreSteerBatchRetry + "Recovered after process loss: ";

export function pendingSteerBatchRestoration(sql: SqlClient.SqlClient) {
  return sql`effect_type = 'provider-turn.steer-batch'
    AND status IN ('pending', 'running')
    AND attempt_count > 0 AND completed_at IS NULL
    AND instr(COALESCE(last_error, ''), ${restoreSteerBatchRetry}) = 1`;
}

export const HoldRecoveredSteer = Context.Reference<boolean>(
  "t3/jones/orchestration/SteerRecovery/HoldRecoveredSteer",
  { defaultValue: () => false },
);

export const SteerBatchQueuePredecessors = Context.Reference<
  ReadonlyArray<ReadonlyArray<MessageId>> | undefined
>("t3/jones/orchestration/SteerRecovery/SteerBatchQueuePredecessors", {
  defaultValue: () => undefined,
});

type QueuePlacement = {
  readonly steerFollowUpQueuePosition?: number | undefined;
  readonly steerFollowUpQueuePredecessors?: ReadonlyArray<MessageId> | undefined;
};

export const SteerFollowUpQueuePlacement = Context.Reference<QueuePlacement | undefined>(
  "t3/jones/orchestration/SteerRecovery/SteerFollowUpQueuePlacement",
  { defaultValue: () => undefined },
);

export function steerFollowUpPosition(
  runs: ReadonlyArray<OrchestrationV2Run>,
  placement: QueuePlacement | undefined,
) {
  if (placement?.steerFollowUpQueuePredecessors === undefined)
    return placement?.steerFollowUpQueuePosition;
  const predecessors = new Set(placement.steerFollowUpQueuePredecessors);
  // Numeric positions belong to the live queue and can be reused after cancellation.
  return (
    1 +
    Math.max(
      0,
      ...runs.flatMap((run) =>
        run.status === "queued" && predecessors.has(run.userMessageId)
          ? [run.queuePosition ?? run.ordinal]
          : [],
      ),
    )
  );
}

type SteerFollowUp = Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;

export const SteerBatchFollowUps = Context.Reference<ReadonlyArray<SteerFollowUp> | undefined>(
  "t3/jones/orchestration/SteerRecovery/SteerBatchFollowUps",
  { defaultValue: () => undefined },
);

type SteeringRequest = Extract<
  OrchestrationEffectV2["request"],
  { readonly type: "provider-turn.steer" | "provider-turn.steer-batch" }
>;
type SteeringEffect = OrchestrationEffectV2 & { readonly request: SteeringRequest };

export type SteerRecoveryCandidate = {
  readonly item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;
  readonly message: OrchestrationV2ConversationMessage;
  readonly run: OrchestrationV2Run;
  readonly steer: SteeringRequest | undefined;
  readonly promotedRun: OrchestrationV2Run | undefined;
  readonly afterRunOrdinal: number;
  readonly placement: QueuePlacement | undefined;
  readonly queuePosition: number | undefined;
  readonly proof: { readonly effect: SteeringEffect; readonly resultSequence: number } | undefined;
};

export function recoveredSteerPromotions(deliveries: ReadonlyArray<SteerRecoveryCandidate>) {
  const byMessage = new Map(deliveries.map((delivery) => [delivery.message.id, delivery]));
  const promotions = deliveries.flatMap((head) => {
    if (head.proof === undefined) return [];
    const { effect, resultSequence } = head.proof;
    const { request } = effect;
    const tail: SteerRecoveryCandidate[] = [];
    if (request.type === "provider-turn.steer-batch") {
      if (request.messageId !== head.message.id) return [];
      for (const id of request.messageIds.slice(1)) {
        const member = byMessage.get(id);
        if (member?.proof?.effect.id !== effect.id || member.run.id !== head.run.id) return [];
        tail.push(member);
      }
    } else if (head.placement?.steerFollowUpQueuePredecessors === undefined) {
      return [];
    }
    return [{ head, tail, effect, resultSequence }];
  });
  // Undo removals in reverse acceptance order. Later promotions could only
  // record predecessors that earlier promotions had left in the queue.
  return promotions.sort((left, right) => right.resultSequence - left.resultSequence);
}

export function indexSteerEffects(effects: ReadonlyArray<OrchestrationEffectV2>) {
  const byMessageId = new Map<MessageId, SteeringEffect[]>();
  for (const effect of effects) {
    const { request } = effect;
    if (request.type !== "provider-turn.steer" && request.type !== "provider-turn.steer-batch")
      continue;
    const memberIds =
      request.type === "provider-turn.steer" ? [request.messageId] : request.messageIds;
    for (const id of new Set(memberIds)) {
      const rows = byMessageId.get(id);
      const steer = { ...effect, request };
      if (rows === undefined) byMessageId.set(id, [steer]);
      else rows.push(steer);
    }
  }
  return byMessageId;
}

export function retiredSteer(effect: OrchestrationEffectV2) {
  return effect.status === "cancelled" && effect.lastError === processLossCancellation;
}

export function unclaimedRetiredSteer(effect: OrchestrationEffectV2) {
  return (
    retiredSteer(effect) &&
    effect.attemptCount === 0 &&
    effect.leaseOwner === null &&
    effect.completedAt !== null &&
    effect.nativeCreationExecutionReference === undefined
  );
}

export function provesUnsentSteer(
  effect: SteeringEffect,
  receipt: CommandReceiptV2 | undefined,
  item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
  run: OrchestrationV2Run,
  turn: OrchestrationV2ProviderTurn | undefined,
) {
  const { request } = effect;
  return (
    unclaimedRetiredSteer(effect) &&
    effect.threadId === run.threadId &&
    effect.id === `effect:${effect.commandId}:${request.type}:${request.providerTurnId}` &&
    receipt?.threadId === effect.threadId &&
    receipt.status === "accepted" &&
    receipt.error === null &&
    receipt.resultSequence > 0 &&
    (request.type === "provider-turn.steer-batch"
      ? receipt.commandType === "queued-message.promote-batch-to-steer" &&
        request.messageId === request.messageIds[0] &&
        new Set(request.messageIds).size === request.messageIds.length
      : receipt.commandType === "message.dispatch" ||
        receipt.commandType === "queued-message.promote-to-steer") &&
    turn?.id === request.providerTurnId &&
    turn.id === item.providerTurnId &&
    turn.runAttemptId === run.activeAttemptId &&
    turn.providerThreadId === request.providerThreadId &&
    turn.providerThreadId === item.providerThreadId
  );
}

export function recordedSteerMembership(
  effect: SteeringEffect,
  receipt: CommandReceiptV2,
  run: OrchestrationV2Run,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) {
  if (events.at(-1)?.sequence !== receipt.resultSequence) return false;
  const { request } = effect;
  const membership = events.flatMap(({ event }) =>
    event.type === "turn-item.updated" &&
    event.threadId === run.threadId &&
    event.payload.type === "user_message" &&
    event.payload.runId === run.id &&
    event.payload.providerThreadId === request.providerThreadId &&
    event.payload.providerTurnId === request.providerTurnId
      ? [event.payload.messageId]
      : [],
  );
  const expected =
    request.type === "provider-turn.steer" ? [request.messageId] : request.messageIds;
  return membership.length === expected.length && membership.every((id, i) => id === expected[i]);
}

export const steerBatchRestoreReceiptId = (effect: Pick<OrchestrationEffectV2, "id">) =>
  CommandId.make(`command:steer-batch-restore:${effect.id}`);

export function provesPriorBatchRestoration(
  effect: SteeringEffect,
  promotion: CommandReceiptV2 | undefined,
  restoration: CommandReceiptV2 | undefined,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
  nextPromotionSequence: number,
) {
  const { request, threadId } = effect;
  if (
    request.type !== "provider-turn.steer-batch" ||
    request.messageId !== request.messageIds[0] ||
    new Set(request.messageIds).size !== request.messageIds.length ||
    effect.attemptCount === 0 ||
    effect.leaseOwner !== null ||
    effect.completedAt === null ||
    (effect.status !== "succeeded" && !retiredSteer(effect)) ||
    effect.nativeCreationExecutionReference !== undefined ||
    effect.id !== `effect:${effect.commandId}:${request.type}:${request.providerTurnId}` ||
    promotion?.threadId !== threadId ||
    promotion.commandId !== effect.commandId ||
    promotion.status !== "accepted" ||
    promotion.error !== null ||
    promotion.commandType !== "queued-message.promote-batch-to-steer" ||
    promotion.resultSequence <= 0 ||
    restoration?.threadId !== threadId ||
    restoration.commandId !== steerBatchRestoreReceiptId(effect) ||
    restoration.status !== "accepted" ||
    restoration.error !== null ||
    restoration.commandType !== "message.dispatch" ||
    restoration.resultSequence <= promotion.resultSequence ||
    restoration.resultSequence >= nextPromotionSequence ||
    events.at(-1)?.sequence !== restoration.resultSequence
  )
    return false;
  const queued = events.flatMap(({ event }) =>
    event.type === "run.created" && event.threadId === threadId && event.payload.status === "queued"
      ? [event.payload]
      : [],
  );
  const messages = new Map(
    events.flatMap(({ event }) =>
      event.type === "message.updated" && event.threadId === threadId
        ? [[event.payload.id, event.payload.runId] as const]
        : [],
    ),
  );
  return (
    queued.length === request.messageIds.length &&
    queued.every(
      (run, index) =>
        run.userMessageId === request.messageIds[index] &&
        messages.get(run.userMessageId) === run.id,
    )
  );
}

export function originalSteerRequestTime(
  runs: ReadonlyArray<OrchestrationV2Run>,
  message: OrchestrationV2ConversationMessage,
  source: OrchestrationV2Run,
) {
  const original = runs.find(
    (run) =>
      run.id !== source.id &&
      run.userMessageId === message.id &&
      run.status === "cancelled" &&
      run.startedAt === null,
  );
  return original?.requestedAt ?? message.createdAt;
}

export function recordedSteerBatchFollowUps(
  head: SteerFollowUp,
  tail: ReadonlyArray<SteerFollowUp>,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) {
  const queued = events.flatMap(({ event }) =>
    event.type === "run.created" &&
    event.threadId === head.threadId &&
    event.payload.status === "queued"
      ? [event.payload.userMessageId]
      : [],
  );
  const commands = [head, ...tail];
  return (
    queued.length === commands.length &&
    commands.every((member, i) => member.messageId === queued[i])
  );
}

export function planSteerBatchFollowUps(
  effect: OrchestrationEffectV2,
  request: Extract<SteeringRequest, { readonly type: "provider-turn.steer-batch" }>,
  records: Pick<
    OrchestrationV2ThreadProjection,
    "providerTurns" | "attempts" | "runs" | "messages"
  >,
  replay: boolean,
): ReadonlyArray<SteerFollowUp> {
  const turn = records.providerTurns.find(
    (candidate) =>
      candidate.id === request.providerTurnId &&
      candidate.providerThreadId === request.providerThreadId,
  );
  const source = records.attempts.find((attempt) => attempt.id === turn?.runAttemptId);
  if (source === undefined) return [];
  const followUps: SteerFollowUp[] = [];
  for (const [index, messageId] of request.messageIds.entries()) {
    const message = records.messages.find((row) => row.id === messageId);
    if (message === undefined || (!replay && message.runId !== source.runId)) return [];
    const original = records.runs.findLast(
      (run) => run.userMessageId === message.id && run.id !== source.runId,
    );
    const selection = request.modelSelection ?? original?.modelSelection;
    followUps.push({
      type: "message.dispatch",
      commandId:
        index === 0
          ? steerBatchRestoreReceiptId(effect)
          : CommandId.make(`${steerBatchRestoreReceiptId(effect)}:${index}`),
      threadId: effect.threadId,
      messageId,
      steerFollowUpOfRunId: source.runId,
      steerFollowUpAfterRunOrdinal: 0,
      text: message.text,
      attachments: message.attachments,
      ...(message.context ? { context: message.context } : {}),
      ...(selection !== undefined && message.followsThreadSelection !== true
        ? { modelSelection: selection }
        : {}),
      dispatchMode: { type: "queue_after_active" },
      queuedToolBoundaryEligible: index > 0,
      createdBy: message.createdBy,
      creationSource: message.creationSource,
      ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
      ...(message.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),
      ...(message.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: message.scheduledTaskId }),
    });
  }
  return followUps;
}
