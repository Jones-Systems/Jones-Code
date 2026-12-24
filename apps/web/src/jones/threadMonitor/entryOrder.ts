import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";

/**
 * The projection's messages in timeline order. Resumed events append messages as they arrive, so a
 * queued prompt can precede the answer it waited for; a fresh page sorts them by turn item.
 * A message whose item is not loaded stays after the message it follows.
 */
export function messagesInTurnItemOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems">,
): OrchestrationV2ThreadProjection["messages"] {
  const ordinals = new Map<string, number>();
  for (const item of projection.turnItems) {
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    ordinals.set(
      item.messageId,
      Math.min(item.ordinal, ordinals.get(item.messageId) ?? item.ordinal),
    );
  }
  let position = -1;
  return projection.messages
    .map((message) => {
      position = ordinals.get(message.id) ?? position;
      return { message, position };
    })
    .toSorted((left, right) => left.position - right.position)
    .map(({ message }) => message);
}
