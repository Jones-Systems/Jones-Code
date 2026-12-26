/** Tools whose results may ask clients to show a live checklist card in the chat. */
const CHECKLIST_CARD_TOOLS: ReadonlySet<string> = new Set([
  "t3_thread_checklist_read",
  "t3_thread_checklist_update",
]);

const MAX_ID_LENGTH = 128;

/**
 * Checklist results carry the whole checklist and an index of the thread's checklists, which
 * outgrow the generic result budget; reading the card marker needs the full result.
 */
// 200 items can carry 4,000 detail characters each, plus notes and JSON escaping.
const CHECKLIST_RESULT_BYTES = 8 * 1024 * 1024;

export function threadChecklistResultBudget(tool: string | null): number | undefined {
  return tool !== null && CHECKLIST_CARD_TOOLS.has(tool) ? CHECKLIST_RESULT_BYTES : undefined;
}

export interface ThreadChecklistCardReference {
  readonly threadId: string;
  readonly checklistId: string;
}

const boundedId = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH
    ? value
    : undefined;

/**
 * The `threadChecklistCard` a checklist tool returned when the agent passed `showInChat`.
 * Other tools cannot make a card appear.
 */
export function readThreadChecklistCard(
  tool: string | null,
  value: unknown,
): ThreadChecklistCardReference | undefined {
  if (tool === null || !CHECKLIST_CARD_TOOLS.has(tool)) return undefined;
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const threadId = boundedId(record.threadId);
  const checklistId = boundedId(record.checklistId);
  return threadId !== undefined && checklistId !== undefined
    ? { threadId, checklistId }
    : undefined;
}
