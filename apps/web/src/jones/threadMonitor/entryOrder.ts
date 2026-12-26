import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

/**
 * Orders messages like a fresh page (the server's `sortMessagesByTurnItemOrder`): last without a
 * turn item. One from before the loaded window also lacks its item here, and goes first.
 */
export function messagesInTurnItemOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "turnItems">,
): OrchestrationV2ThreadProjection["messages"] {
  const ordinals = new Map<string, number>();
  for (const item of projection.turnItems) {
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    ordinals.set(
      item.messageId,
      Math.min(item.ordinal, ordinals.get(item.messageId) ?? item.ordinal),
    );
  }
  const createdAt = (message: OrchestrationV2ConversationMessage) =>
    DateTime.toEpochMillis(message.createdAt);
  const windowStart = projection.messages.reduce(
    (start, message) => (ordinals.has(message.id) ? Math.min(start, createdAt(message)) : start),
    Infinity,
  );
  const queued = new Set<string>(
    projection.runs.flatMap((run) => (run.status === "queued" ? [run.userMessageId] : [])),
  );
  const position = (message: OrchestrationV2ConversationMessage) => {
    const ordinal = ordinals.get(message.id);
    if (ordinal !== undefined) return ordinal;
    const beforeWindow =
      windowStart !== Infinity && createdAt(message) < windowStart && !queued.has(message.id);
    return beforeWindow ? -1 : Number.MAX_SAFE_INTEGER;
  };
  return projection.messages.toSorted(
    (left, right) =>
      position(left) - position(right) ||
      createdAt(left) - createdAt(right) ||
      left.id.localeCompare(right.id),
  );
}
