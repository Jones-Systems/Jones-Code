import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";

export type ThreadChecklistCardReference = NonNullable<
  NonNullable<ReturnType<typeof compactDynamicToolOutput>>["threadChecklistCard"]
>;

/** The live checklist card a completed checklist tool call asked to show in the chat. */
export function threadChecklistCardFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): ThreadChecklistCardReference | undefined {
  if (item.output == null) return undefined;
  const output = compactDynamicToolOutput(item.output, item.toolName);
  return output?.isError ? undefined : output?.threadChecklistCard;
}

export function threadChecklistCardsEqual(
  a: ThreadChecklistCardReference,
  b: ThreadChecklistCardReference,
): boolean {
  return a.threadId === b.threadId && a.checklistId === b.checklistId;
}
