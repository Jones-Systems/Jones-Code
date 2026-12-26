/**
 * Names the synchronous work that held the main thread, for the event-loop stall log. Nothing else
 * runs during such work, so a stall is only ever explained afterwards: the longest named section
 * is kept until the stall monitor takes it with the delay it measured over the same time.
 */
export interface MainThreadActivity {
  readonly label: string;
  readonly ms: number;
}

let longest: MainThreadActivity | undefined;

/**
 * Marks the start of synchronous work; call the result when it ends, with a more exact label if
 * the work only then knows what filled it. Labels must not hold user content.
 */
export const enterMainThread = (label: string) => {
  const startedAt = performance.now();
  return (exact: string = label) => {
    const ms = performance.now() - startedAt;
    if (longest === undefined || ms > longest.ms) longest = { label: exact, ms };
  };
};

/** The longest section since the last call. */
export const takeMainThreadActivity = () => {
  const taken = longest;
  longest = undefined;
  return taken;
};
