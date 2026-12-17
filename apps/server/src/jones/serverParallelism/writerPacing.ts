// Writer admission paced by compute progress, not wall time. Unpaced, all 500
// writer transactions finished in the first seconds of a window, so writer
// percentiles sampled a startup burst instead of the steady compute span. The
// candidate and the baseline use this same gate so both measure the same span.

export interface WriterPacing {
  /** Records one completed compute request on one lane. */
  readonly advance: () => void;
  /** Releases every waiter. Called when compute settles, including on failure. */
  readonly finish: () => void;
  /** Resolves once compute has progressed far enough to admit this transaction. */
  readonly until: (transaction: number) => Promise<void>;
  readonly progress: () => number;
}

/**
 * Transaction `i` is admitted after `i * lanes` compute requests: one request
 * per lane per transaction, matching the windows' equal round counts.
 */
export function makeWriterPacing(lanes: number): WriterPacing {
  if (!Number.isSafeInteger(lanes) || lanes <= 0) throw new Error("Invalid writer pacing lanes");
  let completed = 0;
  let finished = false;
  let waiters: { readonly target: number; readonly resolve: () => void }[] = [];
  const release = () => {
    const ready = waiters.filter((waiter) => finished || completed >= waiter.target);
    if (ready.length === 0) return;
    waiters = waiters.filter((waiter) => !ready.includes(waiter));
    for (const waiter of ready) waiter.resolve();
  };
  return {
    advance: () => {
      completed++;
      release();
    },
    finish: () => {
      finished = true;
      release();
    },
    until: (transaction) => {
      const target = transaction * lanes;
      if (finished || completed >= target) return Promise.resolve();
      return new Promise((resolve) => {
        waiters.push({ target, resolve });
      });
    },
    progress: () => completed,
  };
}

/** How much of the compute span the writer actually covered. */
export function writerCoverage(
  compute: { readonly start: number; readonly end: number } | undefined,
  writer: { readonly start: number; readonly end: number } | undefined,
) {
  if (!compute || !writer) return null;
  const computeMs = compute.end - compute.start;
  const writerSpanMs = writer.end - writer.start;
  return {
    computeMs,
    writerSpanMs,
    coverage: computeMs > 0 ? writerSpanMs / computeMs : null,
  };
}
