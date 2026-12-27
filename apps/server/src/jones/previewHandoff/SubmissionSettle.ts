// oxlint-disable effecttsgo/global-timers -- These deadlines run in Playwright and stream callbacks.
import type { PreviewHandoffOutcome } from "@t3tools/contracts/jones/browserHandoff";

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal.aborted) done();
    else signal.addEventListener("abort", done, { once: true });
  });

/** Share one budget with the tracked navigation promises and submission events. */
export const drainNavigations = async (
  pending: ReadonlySet<Promise<void>>,
  signal: AbortSignal,
  deadline: number,
) => {
  if (pending.size === 0) return;
  const timer = new AbortController();
  const stop = () => timer.abort();
  signal.addEventListener("abort", stop, { once: true });
  try {
    await Promise.race([Promise.all(pending), pause(deadline - performance.now(), timer.signal)]);
  } finally {
    stop();
    signal.removeEventListener("abort", stop);
  }
};

/** Retain no URLs, payloads, headers or strong references to browser requests. */
export class SubmissionSettle {
  private readonly mutations = new WeakSet<object>();
  private pending = 0;
  private mutationGeneration_ = 0;
  private lastInput = -Infinity;
  private failed = false;
  /** A request can start and finish entirely inside a snapshot capture. */
  get mutationGeneration() {
    return this.mutationGeneration_;
  }
  get pendingMutationCount() {
    return this.pending;
  }
  get interacted() {
    return this.lastInput !== -Infinity;
  }

  reset() {
    this.lastInput = -Infinity;
    this.failed = false;
  }
  dispatched() {
    this.lastInput = performance.now();
  }
  started(request: object, method: string) {
    if (method === "GET" || this.mutations.has(request)) return;
    this.mutations.add(request);
    this.mutationGeneration_++;
    this.pending++;
  }
  finished(request: object, failed = false) {
    if (!this.mutations.delete(request)) return;
    this.pending--;
    if (failed && this.interacted) this.failed = true;
  }

  async settle(
    loading: () => boolean,
    signal: AbortSignal,
    deadline = performance.now() + 5200,
  ): Promise<PreviewHandoffOutcome> {
    if (performance.now() - this.lastInput > 2000) {
      if (this.failed) return "unknown";
      return loading() || this.pending > 0 ? "still-loading" : "settled";
    }
    const trigger = Math.min(200, deadline - performance.now());
    if (trigger > 0) await pause(trigger, signal);
    while (!signal.aborted && (loading() || this.pending > 0)) {
      if (performance.now() >= deadline) return "still-loading";
      await pause(50, signal);
    }
    return signal.aborted || this.failed ? "unknown" : "settled";
  }
}

/** A sign-in RPC can arrive ahead of the final keystroke on the viewer socket. */
export class ViewerInputSequence {
  private latest: number | undefined;
  get last() {
    return this.latest ?? 0;
  }
  dropped = 0;
  private priorDrops = 0;
  private readonly listeners = new Set<() => void>();
  private failed = false;

  beginPrivateSignIn() {
    this.priorDrops = this.dropped;
  }

  received(seq: number) {
    if (seq < 0 || !Number.isSafeInteger(seq)) return false;
    if (this.latest !== undefined && seq <= this.latest) return false;
    this.dropped += Math.max(0, seq - this.last - 1);
    this.latest = seq;
    for (const wake of this.listeners) wake();
    return true;
  }

  close() {
    this.failed = true;
    for (const wake of this.listeners) wake();
  }

  through(seq: number) {
    return new Promise<void>((resolve, reject) => {
      const check = (expired = false) => {
        if (!expired && !this.failed && this.last < seq) return;
        this.listeners.delete(check);
        clearTimeout(timer);
        if (expired || this.failed || this.dropped !== this.priorDrops)
          reject(new Error("Viewer input incomplete."));
        else resolve();
      };
      const timer = setTimeout(() => check(true), 5000);
      this.listeners.add(check);
      check();
    });
  }
}
