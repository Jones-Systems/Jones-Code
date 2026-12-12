// @effect-diagnostics globalTimers:off - Tests settle promise chains with a macrotask turn.
import type { ReadLaneClock, ReadLaneVisibility } from "./readLane.ts";

/** A manual clock for read lanes: time moves only through `advance`. Test-only. */
export class ManualClock implements ReadLaneClock {
  private time = 0;
  private nextId = 1;
  private readonly tasks = new Map<number, { readonly at: number; readonly run: () => void }>();

  now = () => this.time;

  setTimeout = (run: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.tasks.set(id, { at: this.time + Math.max(0, ms), run });
    return id;
  };

  clearTimeout = (handle: unknown) => {
    this.tasks.delete(handle as number);
  };

  /** Timers waiting to run. */
  get pending() {
    return this.tasks.size;
  }

  /** Moves time forward, running each due timer in order and settling promises after each. */
  async advance(ms: number) {
    const end = this.time + ms;
    await settle();
    for (;;) {
      let next: [number, { readonly at: number; readonly run: () => void }] | undefined;
      for (const entry of this.tasks)
        if (entry[1].at <= end && (next === undefined || entry[1].at < next[1].at)) next = entry;
      if (next === undefined) break;
      this.tasks.delete(next[0]);
      this.time = Math.max(this.time, next[1].at);
      next[1].run();
      await settle();
    }
    this.time = end;
    await settle();
  }
}

/** Lets every queued promise callback run. */
export function settle() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

export class ManualVisibility implements ReadLaneVisibility {
  private shown = true;
  private readonly listeners = new Set<() => void>();
  visible = () => this.shown;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  set(visible: boolean) {
    this.shown = visible;
    for (const listener of Array.from(this.listeners)) listener();
  }
}

export interface Deferred<A> {
  readonly promise: Promise<A>;
  readonly resolve: (value: A) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<A>(): Deferred<A> {
  let resolve!: (value: A) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<A>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

/** A read source whose calls are answered by the test, in any order. */
export function scriptedSource<A>() {
  const calls: Deferred<A>[] = [];
  return {
    calls,
    read: () => {
      const call = deferred<A>();
      calls.push(call);
      return call.promise;
    },
  };
}
