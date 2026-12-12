import {
  type CommandId,
  EventId,
  type OrchestrationV2DomainEvent,
  TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { TurnItemPositionStoreV2Shape } from "../../orchestration-v2/TurnItemPositionStore.ts";

// Public commands can supply arbitrary string keys and command IDs, but not this symbol.
export const pullRequestSettlement = Symbol("pullRequestSettlement");
export interface PullRequestSettlement {
  readonly sequence: number;
  readonly state: "merged" | "closed";
}

// Allocate in the command transaction after the other items have their final positions.
export const settlementNotice = Effect.fn("PullRequestSettlement.notice")(function* (
  commandId: CommandId,
  { threadId, occurredAt }: Pick<OrchestrationV2DomainEvent, "threadId" | "occurredAt">,
  state: PullRequestSettlement["state"],
  allocate: TurnItemPositionStoreV2Shape["allocate"],
) {
  const id = TurnItemId.make(`turn-item:pr-settlement:${commandId}`);
  const ordinal = yield* allocate({
    threadId,
    turnItemId: id,
    runId: null,
    placement: "thread_end",
  });
  return {
    id: EventId.make(`event:pr-settlement:${commandId}`),
    type: "turn-item.updated",
    threadId,
    occurredAt,
    payload: {
      id,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      type: "system_notice",
      status: "completed",
      level: "info",
      title: "Automatic settlement",
      message: `Jones Code automatically settled this thread because the pull request ${state}.`,
      startedAt: occurredAt,
      completedAt: occurredAt,
      updatedAt: occurredAt,
    },
  } satisfies OrchestrationV2DomainEvent;
});
