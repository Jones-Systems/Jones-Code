import type {
  MessageId,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2StoredEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type { CommandReceiptV2 } from "../../orchestration-v2/CommandReceiptStore.ts";
import type { OrchestrationEffectV2 } from "../../orchestration-v2/EffectOutbox.ts";
import * as Context from "effect/Context";

export const processLossCancellation =
  "Cancelled because the server process ended before the effect completed.";

export const AdvanceSteerBatchQueue = Context.Reference<boolean>(
  "t3/jones/orchestration/SteerRecovery/AdvanceSteerBatchQueue",
  { defaultValue: () => false },
);

type SteeringRequest = Extract<
  OrchestrationEffectV2["request"],
  { readonly type: "provider-turn.steer" | "provider-turn.steer-batch" }
>;
type SteeringEffect = OrchestrationEffectV2 & { readonly request: SteeringRequest };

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

export function provesUnsentSteer(
  effect: SteeringEffect,
  receipt: CommandReceiptV2 | undefined,
  item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
  run: OrchestrationV2Run,
  turn: OrchestrationV2ProviderTurn | undefined,
) {
  const { request } = effect;
  return (
    retiredSteer(effect) &&
    effect.attemptCount === 0 &&
    effect.leaseOwner === null &&
    effect.completedAt !== null &&
    effect.nativeCreationExecutionReference === undefined &&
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
