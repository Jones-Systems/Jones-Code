import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { pausableAtom } from "../../state/threadUpdateHold";

const INTERVAL_MS = 30_000;

/** A check that counts its polls, and polls only while something reads it. */
function polledCheck(options: { readonly loadsAfterMs?: number } = {}) {
  const counts = { polls: 0, subscriptions: 0, open: 0 };
  const source = Atom.make<AsyncResult.AsyncResult<number>>((get) => {
    counts.subscriptions += 1;
    counts.open += 1;
    const poll = () => {
      counts.polls += 1;
      get.setSelf(AsyncResult.success(counts.polls, { waiting: true }));
    };
    const first = setTimeout(poll, options.loadsAfterMs ?? 0);
    const interval = setInterval(poll, INTERVAL_MS);
    get.addFinalizer(() => {
      counts.open -= 1;
      clearTimeout(first);
      clearInterval(interval);
    });
    return AsyncResult.initial(true);
  });
  return { counts, source };
}

function pane(source: Atom.Atom<AsyncResult.AsyncResult<number>>) {
  const registry = AtomRegistry.make();
  const paused = Atom.make<string | null>(null);
  registry.mount(paused);
  const atom = pausableAtom(paused, "thread", source);
  const shown: Array<number | null> = [];
  registry.subscribe(atom, (result) => shown.push(AsyncResult.getOrElse(result, () => null)), {
    immediate: true,
  });
  return {
    registry,
    shown,
    value: () => AsyncResult.getOrElse(registry.get(atom), () => null),
    pause: (threadKey: string | null) => registry.set(paused, threadKey),
  };
}

describe("held pane checks", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("stops polling while paused and reads again at once after", () => {
    const { counts, source } = polledCheck();
    const { pause, value, shown } = pane(source);
    vi.advanceTimersByTime(INTERVAL_MS * 20);
    expect(counts).toEqual({ polls: 21, subscriptions: 1, open: 1 });

    pause("thread");
    vi.advanceTimersByTime(INTERVAL_MS * 20);
    expect(counts).toEqual({ polls: 21, subscriptions: 1, open: 0 });
    expect(value()).toBe(21);

    pause(null);
    vi.advanceTimersByTime(0);
    expect(counts).toEqual({ polls: 22, subscriptions: 2, open: 1 });
    expect(value()).toBe(22);
    // Never blank in between.
    expect(shown.slice(1)).not.toContain(null);

    vi.advanceTimersByTime(INTERVAL_MS);
    expect(value()).toBe(23);
    pause("thread");
    vi.advanceTimersByTime(INTERVAL_MS * 5);
    expect(counts).toEqual({ polls: 23, subscriptions: 2, open: 0 });
  });

  it("loads a check that opens paused, then pauses it", async () => {
    const { counts, source } = polledCheck({ loadsAfterMs: 500 });
    const { pause, value } = pane(source);
    pause("thread");
    expect(value()).toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    expect(value()).toBe(1);
    vi.advanceTimersByTime(INTERVAL_MS * 10);
    expect(counts).toEqual({ polls: 1, subscriptions: 1, open: 0 });
  });

  it("leaves the check running for another reader, and catches up from it", () => {
    const { counts, source } = polledCheck();
    const { pause, registry, value } = pane(source);
    vi.advanceTimersByTime(0);
    const stopMainChat = registry.mount(source);
    pause("thread");
    vi.advanceTimersByTime(INTERVAL_MS * 3);
    expect(counts).toEqual({ polls: 4, subscriptions: 1, open: 1 });
    expect(value()).toBe(1);

    pause(null);
    expect(value()).toBe(4);
    stopMainChat();
    expect(counts.open).toBe(1);
  });

  it("does not pause another thread's checks", () => {
    const { counts, source } = polledCheck();
    const { pause } = pane(source);
    pause("side-chat");
    vi.advanceTimersByTime(INTERVAL_MS * 3);
    expect(counts).toEqual({ polls: 4, subscriptions: 1, open: 1 });
  });
});
