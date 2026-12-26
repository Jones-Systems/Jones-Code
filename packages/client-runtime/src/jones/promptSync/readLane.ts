// oxlint-disable effecttsgo/global-timers -- Browser view lifecycles own these read timers outside Effect.

/**
 * One repeatable read shared by every view that shows it: joins reads in flight, applies results in
 * start order, refreshes past older reads, reads on a cadence while watched and visible, and keeps
 * its last value in memory for a while after the last view leaves. It never repeats a write.
 */

export const MAX_READS_IN_FLIGHT = 2;

export type ReadFailureKind = "transient" | "refused";

export interface ReadLaneClock {
  /** Monotonic milliseconds. */
  readonly now: () => number;
  readonly setTimeout: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
}

export interface ReadLaneVisibility {
  readonly visible: () => boolean;
  /** Calls `listener` whenever visibility may have changed; returns an unsubscribe. */
  readonly subscribe: (listener: () => void) => () => void;
}

export interface ReadLaneOptions<A> {
  readonly read: () => Promise<A>;
  /** Cadence while subscribed and visible. */
  readonly intervalMs: number;
  /**
   * A value younger than this needs no read when the first subscriber arrives. Defaults to the
   * interval. A view that shows only values this young sees one as soon as it is read.
   */
  readonly freshMs?: number;
  /** Whether a failure can clear soon. Defaults to transient. */
  readonly classify?: (error: unknown) => ReadFailureKind;
  /** Longest delay after repeated transient failures. Defaults to 6 intervals. */
  readonly maxBackoffMs?: number;
  /** Delay before the next automatic read after a refused read. */
  readonly refusedRetryMs?: number;
  /** How long the last value is kept after the last subscriber leaves. */
  readonly idleTtlMs?: number;
  readonly clock?: ReadLaneClock;
  readonly visibility?: ReadLaneVisibility;
}

export interface ReadObservation<A> {
  readonly value: A;
  /** When the read that produced the value started, on the lane clock. */
  readonly startedAt: number;
  readonly receivedAt: number;
}

export interface ReadFailure {
  readonly error: unknown;
  readonly kind: ReadFailureKind;
  readonly startedAt: number;
  readonly receivedAt: number;
}

export interface ReadLaneSnapshot<A> {
  /** The newest successful read since the last refusal, retained across transient failures. */
  readonly observation: ReadObservation<A> | null;
  /** The newest settled read failed. Any observation shown is older than this failure. */
  readonly failure: ReadFailure | null;
  /** Reads in flight. */
  readonly reading: number;
  /** Settled reads that applied, so a view can tell that a read finished. */
  readonly settled: number;
}

interface InFlight<A> {
  readonly sequence: number;
  readonly startedAt: number;
  readonly outcome: Promise<ReadObservation<A>>;
  readonly corrections: Array<(value: A) => A>;
}

/** Monotonic browser time and global timers, resolved at each call so test timers apply. */
export const browserReadLaneClock: ReadLaneClock = {
  now: () => performance.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export const alwaysVisible: ReadLaneVisibility = {
  visible: () => true,
  subscribe: () => () => undefined,
};

const MAX_TIMER_MS = 2_147_483_647;

export class ReadLane<A> {
  private readonly clock: ReadLaneClock;
  private readonly visibility: ReadLaneVisibility;
  private readonly classify: (error: unknown) => ReadFailureKind;
  private readonly maxBackoffMs: number;
  private readonly refusedRetryMs: number;
  private readonly idleTtlMs: number;
  private snapshot: ReadLaneSnapshot<A> = {
    observation: null,
    failure: null,
    reading: 0,
    settled: 0,
  };
  private sequence = 0;
  /** Sequence of the newest read whose outcome applied. */
  private applied = 0;
  private lastSuccess = 0;
  /** Discards reads started before the last idle eviction. */
  private epoch = 0;
  private readonly inFlight: InFlight<A>[] = [];
  private trailing: PromiseWithResolvers<ReadObservation<A>> | null = null;
  /** A read that {@link ReadLane.refresh} started in the current synchronous turn. */
  private joinable: InFlight<A> | null = null;
  private failures = 0;
  private readonly listeners = new Set<() => void>();
  private tick: unknown = undefined;
  private nextTickAt: number | null = null;
  private evict: unknown = undefined;
  private stopVisibility: (() => void) | null = null;
  private wasVisible = false;

  private readonly options: ReadLaneOptions<A>;

  constructor(options: ReadLaneOptions<A>) {
    this.options = options;
    this.clock = options.clock ?? browserReadLaneClock;
    this.visibility = options.visibility ?? alwaysVisible;
    this.classify = options.classify ?? (() => "transient");
    this.maxBackoffMs = options.maxBackoffMs ?? options.intervalMs * 6;
    this.refusedRetryMs = options.refusedRetryMs ?? options.intervalMs * 30;
    this.idleTtlMs = options.idleTtlMs ?? 5 * 60_000;
  }

  getSnapshot = (): ReadLaneSnapshot<A> => this.snapshot;

  /** Whether any view is subscribed, so background follow-ups can stop when nobody looks. */
  get active(): boolean {
    return this.listeners.size > 0;
  }

  /** Whether the newest read was refused and its hold has not passed. */
  get holding(): boolean {
    const { failure } = this.snapshot;
    return (
      failure?.kind === "refused" && this.clock.now() - failure.receivedAt < this.refusedRetryMs
    );
  }

  /**
   * Starts the cadence for the first subscriber. A value newer than one interval is not read
   * again at once; otherwise a read starts now, joined by anyone else who asks.
   */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.activate();
    return () => {
      if (!this.listeners.delete(listener) || this.listeners.size > 0) return;
      this.deactivate();
    };
  };

  /**
   * A read no older than `maxAgeMs`: a recent value, the newest read in flight, or a new read.
   * Rejects with the read's error. A value is reused only when no newer read has failed.
   */
  read(options: { readonly maxAgeMs?: number } = {}): Promise<ReadObservation<A>> {
    const { observation, failure } = this.snapshot;
    const maxAgeMs = options.maxAgeMs ?? 0;
    if (
      observation !== null &&
      failure === null &&
      this.clock.now() - observation.receivedAt <= maxAgeMs
    )
      return Promise.resolve(observation);
    const newest = this.inFlight.at(-1);
    if (newest !== undefined) return newest.outcome;
    return this.start();
  }

  /**
   * A read started at or after this call, for reconciling a write the caller just made. It
   * never waits behind an earlier read unless {@link MAX_READS_IN_FLIGHT} reads already run.
   * Refreshes in one synchronous turn share a read; a clock tie never orders a read after a write.
   */
  refresh(): Promise<ReadObservation<A>> {
    const joinable = this.joinable;
    if (joinable !== null && this.inFlight.includes(joinable)) return joinable.outcome;
    if (this.trailing !== null) return this.trailing.promise;
    if (this.inFlight.length >= MAX_READS_IN_FLIGHT) {
      this.trailing = Promise.withResolvers<ReadObservation<A>>();
      this.trailing.promise.catch(noop);
      return this.trailing.promise;
    }
    const outcome = this.start();
    const started = this.inFlight.at(-1)!;
    this.joinable = started;
    queueMicrotask(() => {
      if (this.joinable === started) this.joinable = null;
    });
    return outcome;
  }

  /** Apply a confirmed change to cached and already-started reads without renewing their age. */
  reconcile(correct: (value: A) => A) {
    for (const read of this.inFlight) read.corrections.push(correct);
    const { observation } = this.snapshot;
    if (observation === null) return;
    const value = correct(observation.value);
    if (value !== observation.value) {
      this.snapshot = { ...this.snapshot, observation: { ...observation, value } };
      this.publish({});
    }
  }

  /** Stops timers and drops the value. Reads in flight finish without effect. */
  dispose() {
    this.listeners.clear();
    this.stopVisibility?.();
    this.stopVisibility = null;
    this.clearTick();
    this.clearEviction();
    this.dropValue();
  }

  private start(): Promise<ReadObservation<A>> {
    const sequence = ++this.sequence;
    const corrections: Array<(value: A) => A> = [];
    const epoch = this.epoch;
    const startedAt = this.clock.now();
    let settle!: (result: PromiseSettledResult<A>) => void;
    const settled = new Promise<PromiseSettledResult<A>>((resolve) => {
      settle = resolve;
    });
    const outcome = settled.then((result) => {
      const index = this.inFlight.findIndex((read) => read.sequence === sequence);
      if (index !== -1) this.inFlight.splice(index, 1);
      const receivedAt = this.clock.now();
      // The newest settled read controls failure reporting and cadence.
      const applies = epoch === this.epoch && sequence > this.applied;
      if (applies) this.applied = sequence;
      if (result.status === "fulfilled") {
        const value = corrections.reduce((value, correct) => correct(value), result.value);
        const observation = { value, startedAt, receivedAt };
        if (applies) {
          this.lastSuccess = sequence;
          this.failures = 0;
          this.publish({ observation, failure: null });
        } else this.publish({});
        this.continueCadence();
        return observation;
      }
      const error: unknown = result.reason;
      if (applies) {
        const kind = this.classify(error);
        this.failures = kind === "transient" ? this.failures + 1 : 0;
        this.publish({
          observation: kind === "refused" ? null : this.snapshot.observation,
          failure: { error, kind, startedAt, receivedAt },
        });
      } else if (
        epoch === this.epoch &&
        sequence > this.lastSuccess &&
        this.snapshot.observation !== null &&
        this.classify(error) === "refused"
      ) {
        // A newer timeout cannot authorize retaining a sample that this read refused.
        this.publish({ observation: null });
      } else this.publish({});
      this.continueCadence();
      throw error;
    });
    // A caller that ignores the outcome must not surface an unhandled rejection.
    outcome.catch(noop);
    this.inFlight.push({ sequence, startedAt, outcome, corrections });
    this.publish({});
    try {
      this.options.read().then(
        (value) => settle({ status: "fulfilled", value }),
        (reason: unknown) => settle({ status: "rejected", reason }),
      );
    } catch (reason) {
      settle({ status: "rejected", reason });
    }
    return outcome;
  }

  /** The cadence continues from the newest outcome once no read is running. */
  private continueCadence() {
    // Claim the slot in the same turn that checks it. A later promise callback could
    // race another refresh, or restart a read after the lane was dropped.
    if (this.trailing !== null && this.inFlight.length < MAX_READS_IN_FLIGHT) {
      const trailing = this.trailing;
      this.trailing = null;
      trailing.resolve(this.start());
      return;
    }
    if (this.listeners.size > 0 && this.inFlight.length === 0) this.scheduleAfterSettle();
  }

  private publish(change: Partial<Pick<ReadLaneSnapshot<A>, "observation" | "failure">>) {
    const settledChange = "observation" in change || "failure" in change;
    this.snapshot = {
      observation:
        change.observation !== undefined ? change.observation : this.snapshot.observation,
      failure: change.failure !== undefined ? change.failure : this.snapshot.failure,
      reading: this.inFlight.length,
      settled: this.snapshot.settled + (settledChange ? 1 : 0),
    };
    for (const listener of Array.from(this.listeners)) listener();
  }

  private activate() {
    this.clearEviction();
    this.wasVisible = this.visibility.visible();
    this.stopVisibility = this.visibility.subscribe(this.onVisibility);
    const { observation, failure } = this.snapshot;
    const now = this.clock.now();
    const fresh =
      observation !== null &&
      failure === null &&
      now - observation.receivedAt < (this.options.freshMs ?? this.options.intervalMs);
    if (this.inFlight.length > 0) return;
    if (fresh) {
      this.schedule(observation.receivedAt + this.options.intervalMs);
    } else if (failure !== null && this.holding) {
      this.schedule(failure.receivedAt + this.refusedRetryMs);
    } else if (this.wasVisible) {
      // The cadence counts from this read's start, as an interval timer would.
      this.nextTickAt = now + this.options.intervalMs;
      void this.start().catch(noop);
    } else {
      this.schedule(now + this.options.intervalMs);
    }
  }

  private deactivate() {
    this.stopVisibility?.();
    this.stopVisibility = null;
    this.clearTick();
    this.clearEviction();
    if (this.idleTtlMs < MAX_TIMER_MS)
      this.evict = this.clock.setTimeout(() => {
        this.evict = undefined;
        if (this.listeners.size === 0) this.dropValue();
      }, this.idleTtlMs);
  }

  private dropValue() {
    this.epoch++;
    this.applied = this.sequence;
    this.failures = 0;
    this.inFlight.length = 0;
    this.trailing?.reject(new Error("Queued prompt refresh cancelled"));
    this.trailing = null;
    this.joinable = null;
    this.snapshot = {
      observation: null,
      failure: null,
      reading: 0,
      settled: this.snapshot.settled,
    };
  }

  private clearEviction() {
    if (this.evict !== undefined) this.clock.clearTimeout(this.evict);
    this.evict = undefined;
  }

  private onVisibility = () => {
    const visible = this.visibility.visible();
    const returned = visible && !this.wasVisible;
    this.wasVisible = visible;
    if (!returned || this.listeners.size === 0 || this.inFlight.length > 0) return;
    // A refused source stays on its long hold; anything else reads as soon as the view returns.
    if (this.holding) return;
    this.clearTick();
    this.nextTickAt = this.clock.now() + this.options.intervalMs;
    void this.start().catch(noop);
  };

  /** The next automatic read after the newest outcome. */
  private scheduleAfterSettle() {
    const { failure } = this.snapshot;
    const now = this.clock.now();
    if (failure !== null && failure.receivedAt >= (this.snapshot.observation?.receivedAt ?? -1)) {
      if (failure.kind === "refused") {
        this.schedule(failure.receivedAt + this.refusedRetryMs);
        return;
      }
      // The first failure keeps the cadence; later ones double the wait up to the cap.
      const backoff = Math.min(
        this.maxBackoffMs,
        this.options.intervalMs * 2 ** Math.max(0, this.failures - 1),
      );
      this.schedule(failure.receivedAt + backoff);
      return;
    }
    // Keep the cadence's phase, skipping ticks that fell inside a long read.
    const interval = this.options.intervalMs;
    let next = this.nextTickAt ?? now + interval;
    if (next <= now) next += Math.ceil((now - next + 1) / interval) * interval;
    this.schedule(next);
  }

  private schedule(at: number) {
    this.clearTick();
    this.nextTickAt = at;
    const delay = Math.max(0, Math.min(at - this.clock.now(), MAX_TIMER_MS));
    this.tick = this.clock.setTimeout(this.onTick, delay);
  }

  private clearTick() {
    if (this.tick !== undefined) this.clock.clearTimeout(this.tick);
    this.tick = undefined;
    this.nextTickAt = null;
  }

  private onTick = () => {
    this.tick = undefined;
    this.nextTickAt = null;
    if (this.listeners.size === 0) return;
    // A tick never starts a second read; the running read's outcome schedules the next one.
    if (this.inFlight.length > 0) return;
    // The next tick is one interval after this one, measured on the lane clock.
    const next = this.clock.now() + this.options.intervalMs;
    // A hidden view skips the tick; returning to it reads at once.
    if (!this.visibility.visible()) {
      this.schedule(next);
      return;
    }
    this.nextTickAt = next;
    void this.start().catch(noop);
  };
}

function noop() {}
