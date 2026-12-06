/**
 * Where Send and Next Thread goes: the next row in the order the sidebar shows,
 * which is the Workstream order with its pins, status filter, and hidden groups
 * applied. Only the sidebar knows that order, so it supplies the keys.
 */
export function resolveSendAndAdvanceTarget(input: {
  /** The sending thread's row, as the sidebar lists it. */
  readonly currentKey: string;
  /** Row keys in sidebar order. The open thread stays in it even when its group is windowed out. */
  readonly traversalKeys: readonly string[];
  /**
   * The next listed row after one a filter has removed, as keyboard traversal resolves it.
   * Only asked when `currentKey` is not listed.
   */
  readonly hiddenNeighbor: (direction: "next") => string | null;
  /** False for drafts, settled and snoozed rows, and rows another client has removed. */
  readonly isCandidate: (key: string) => boolean;
}): string | null {
  const index = input.traversalKeys.indexOf(input.currentKey);
  if (index === -1) {
    const neighbor = input.hiddenNeighbor("next");
    return neighbor !== null && input.isCandidate(neighbor) ? neighbor : null;
  }
  // Stops at the end of the list instead of wrapping to the top.
  return input.traversalKeys.slice(index + 1).find(input.isCandidate) ?? null;
}
