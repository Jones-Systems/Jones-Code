import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";

/**
 * The card dims while its thread is busy; the title's weight follows the shared recede rule. Jones:
 * rows on the Working shelf stay bright.
 */
export function shouldFadeThreadRow(input: {
  readonly status: ThreadListStatus;
  readonly selected: boolean;
  readonly inWorkingShelf: boolean;
}): boolean {
  return (
    !input.selected &&
    !input.inWorkingShelf &&
    (input.status === "preparing" || input.status === "working" || input.status === "waiting")
  );
}
