/** The few turn-item fields the context lookup reads, so it works on any projection's items. */
interface ContextItem {
  readonly id: string;
  readonly type: string;
  readonly requestId?: string;
}

/**
 * The assistant message that led up to a question: the nearest one before the request's own
 * item, or the thread's latest one when the request's item is not in the list yet. Items are in
 * timeline order.
 */
export function precedingAssistantMessageId(
  items: ReadonlyArray<ContextItem>,
  requestId: string,
): string | null {
  const requestIndex = items.findIndex(
    (item) => item.type === "user_input_request" && item.requestId === requestId,
  );
  const before = requestIndex < 0 ? items : items.slice(0, requestIndex);
  return before.findLast((item) => item.type === "assistant_message")?.id ?? null;
}
