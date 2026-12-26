import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DispatcherFailoverOrder,
  DispatcherSlotState,
} from "@t3tools/contracts/jones/dispatcher";
import { expect, it, vi } from "vite-plus/test";
import {
  dispatcherHostReadiness,
  editDispatcherFailoverOrder,
  mergeDispatcherFailoverOrder,
  migrateDispatcherFailoverOrder,
  observeDispatcherSlot,
  rebaseUnobservedDispatcherEdit,
  startDispatcherFailoverReconciliation,
  syncDispatcherFailoverOrder,
} from "./dispatcherFailoverOrder.ts";

it("keeps the cache offline and can adopt a newer order from any reachable host", () => {
  const cached = {
    environmentIds: ["laptop", "vps"],
    revision: 2,
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  const stale = { ...cached, revision: 1 };
  const newer = { ...cached, revision: 3, environmentIds: ["mini", "vps", "laptop"] };
  expect(mergeDispatcherFailoverOrder(cached, [undefined, stale])).toBe(cached);
  expect(mergeDispatcherFailoverOrder(cached, [undefined, newer, stale])).toBe(newer);
  const competing = { ...newer, updatedAt: "2026-12-01T01:00:00.000Z" };
  expect(mergeDispatcherFailoverOrder(newer, [competing])).toBe(competing);
  expect(mergeDispatcherFailoverOrder(competing, [newer])).toBe(competing);
});

const legacy = migrateDispatcherFailoverOrder(["laptop", "mini", "mini", " invalid", null]);
const time = "2026-12-07T00:00:00Z";

function fixturePeer(initial: DispatcherFailoverOrder | null, canWrite = true) {
  let order = initial;
  const read = vi.fn(async () => order);
  const write = vi.fn(async (next: DispatcherFailoverOrder) => {
    order = mergeDispatcherFailoverOrder(order, [next]) ?? next;
    return order;
  });
  return { read, ...(canWrite ? { write } : {}), stored: () => order };
}

it("converges partitioned client edits on every host at the edited revision", async () => {
  const previous = { ...legacy, revision: 4, environmentIds: [] };
  let webCache: DispatcherFailoverOrder | null = {
    ...editDispatcherFailoverOrder(previous, ["laptop", "mini"]),
    updatedAt: time,
  };
  let mobileCache: DispatcherFailoverOrder | null = {
    ...editDispatcherFailoverOrder(previous, ["mini", "laptop"]),
    updatedAt: time,
  };
  const laptop = fixturePeer(previous);
  const mini = fixturePeer(previous);
  const syncWeb = (peers: readonly (typeof laptop)[]) =>
    syncDispatcherFailoverOrder(
      peers,
      async (update) => (webCache = update(webCache)),
      new AbortController().signal,
    );
  const syncMobile = (peers: readonly (typeof mini)[]) =>
    syncDispatcherFailoverOrder(
      peers,
      async (update) => (mobileCache = update(mobileCache)),
      new AbortController().signal,
    );
  await Promise.all([syncWeb([laptop]), syncMobile([mini])]);
  expect(laptop.stored()).toEqual(webCache);
  expect(mini.stored()).toEqual(mobileCache);
  const winner = { environmentIds: ["mini", "laptop"], revision: 5, updatedAt: time };
  await Promise.all([syncWeb([laptop, mini]), syncMobile([mini, laptop])]);
  expect([webCache, mobileCache, laptop.stored(), mini.stored()]).toEqual([
    winner,
    winner,
    winner,
    winner,
  ]);
  expect(laptop.write).toHaveBeenLastCalledWith(winner);
  laptop.write?.mockClear();
  mini.write?.mockClear();
  await Promise.all([syncMobile([laptop, mini]), syncWeb([mini, laptop])]);
  expect(laptop.write).not.toHaveBeenCalled();
  expect(mini.write).not.toHaveBeenCalled();
  expect(editDispatcherFailoverOrder(webCache, ["laptop", "mini"]).revision).toBe(6);
});

it("migrates legacy order, adopts a read-only host's winner and fills an empty host", async () => {
  const newest = { ...legacy, environmentIds: ["mini", "laptop"], revision: 2, updatedAt: time };
  const unavailable = {
    read: vi.fn(async () => {
      throw new Error("Offline");
    }),
    write: vi.fn(),
  };
  const blank = fixturePeer(null);
  const mini = fixturePeer(newest, false);
  let cache: DispatcherFailoverOrder | null = legacy;
  const updateCache = async (update: (order: typeof cache) => typeof cache) =>
    (cache = update(cache));
  await syncDispatcherFailoverOrder(
    [unavailable, blank, mini],
    updateCache,
    new AbortController().signal,
  );
  expect(legacy.environmentIds).toEqual(["laptop", "mini"]);
  expect(cache).toEqual(newest);
  expect(blank.stored()).toEqual(newest);
  expect(unavailable.write).not.toHaveBeenCalled();
});

it("merges a winning CAS receipt and catches stale hosts up after reconnect", async () => {
  const first = { ...legacy, revision: 2 };
  const later = { ...first, environmentIds: ["mini", "laptop"], revision: 3, updatedAt: time };
  const racing = { read: async () => null, write: async () => later };
  const laptop = fixturePeer(first);
  let cache: DispatcherFailoverOrder | null = first;
  const updateCache = async (update: (order: typeof cache) => typeof cache) =>
    (cache = update(cache));
  await syncDispatcherFailoverOrder([racing], updateCache, new AbortController().signal);
  expect(cache).toEqual(later);
  await syncDispatcherFailoverOrder([laptop], updateCache, new AbortController().signal);
  expect(laptop.stored()).toEqual(later);
});

it("keeps its revision when an older server returns a losing equal-revision receipt", async () => {
  const preferred = { ...legacy, revision: 3, updatedAt: time };
  const concurrent = { ...legacy, revision: 3, environmentIds: ["mini", "laptop"] };
  const racing = { read: async () => null, write: async () => concurrent };
  let cache: DispatcherFailoverOrder | null = preferred;
  await syncDispatcherFailoverOrder(
    [racing],
    async (update) => (cache = update(cache)),
    new AbortController().signal,
  );
  expect(cache).toEqual(preferred);
});

it("reports a pass incomplete when a peer read or write fails and complete once converged", async () => {
  const newest = { ...legacy, revision: 3, updatedAt: time };
  const stale = fixturePeer(legacy);
  const writeStale = stale.write!;
  const failingWrite = vi
    .fn<(order: DispatcherFailoverOrder) => Promise<DispatcherFailoverOrder | undefined>>()
    .mockRejectedValueOnce(new Error("transient"))
    .mockImplementation(writeStale);
  const flaky = { read: stale.read, write: failingWrite };
  let cache: DispatcherFailoverOrder | null = newest;
  const updateCache = async (update: (order: typeof cache) => typeof cache) =>
    (cache = update(cache));
  const signal = new AbortController().signal;
  expect(await syncDispatcherFailoverOrder([flaky], updateCache, signal)).toEqual({
    incomplete: true,
  });
  expect(stale.stored()).toEqual(legacy);
  expect(await syncDispatcherFailoverOrder([flaky], updateCache, signal)).toEqual({
    incomplete: false,
  });
  expect(stale.stored()).toEqual(newest);

  const offline = { read: async () => Promise.reject(new Error("offline")) };
  expect(await syncDispatcherFailoverOrder([offline, stale], updateCache, signal)).toEqual({
    incomplete: true,
  });
  expect(await syncDispatcherFailoverOrder([offline], updateCache, signal)).toEqual({
    incomplete: true,
  });
  // A read-only host that lags is not a failure: this client cannot write it.
  const readOnly = fixturePeer(legacy, false);
  expect(await syncDispatcherFailoverOrder([readOnly], updateCache, signal)).toEqual({
    incomplete: false,
  });
  // A failed cache write leaves the pass incomplete.
  expect(
    await syncDispatcherFailoverOrder([fixturePeer(null)], async () => undefined, signal),
  ).toEqual({ incomplete: true });
});

it("retries an incomplete pass with bounded backoff until it converges", async () => {
  const waits: number[] = [];
  const delay = async (ms: number) => {
    waits.push(ms);
  };
  const results = [true, true, false];
  const pass = vi.fn(async () => ({ incomplete: results.shift() ?? false }));
  const stop = startDispatcherFailoverReconciliation(pass, () => () => {}, {
    retryDelaysMs: [10, 20, 40],
    delay,
  });
  await vi.waitFor(() => expect(pass).toHaveBeenCalledTimes(3));
  expect(waits).toEqual([10, 20]);
  stop();

  // A pass that never converges stops after the last retry and waits for the next wake.
  waits.length = 0;
  const failing = vi.fn(async () => ({ incomplete: true }));
  let wake = () => {};
  const unsubscribe = vi.fn();
  const stopFailing = startDispatcherFailoverReconciliation(
    failing,
    (next) => {
      wake = next;
      return unsubscribe;
    },
    { retryDelaysMs: [10, 20, 40], delay },
  );
  await vi.waitFor(() => expect(failing).toHaveBeenCalledTimes(4));
  expect(waits).toEqual([10, 20, 40]);
  wake();
  await vi.waitFor(() => expect(failing).toHaveBeenCalledTimes(8));
  stopFailing();
  expect(unsubscribe).toHaveBeenCalledOnce();
  wake();
  expect(failing).toHaveBeenCalledTimes(8);
});

it("aborts a pending retry when a new wake starts a cycle or the owner stops", async () => {
  vi.useFakeTimers();
  try {
    const signals: AbortSignal[] = [];
    const pass = vi.fn(async (signal: AbortSignal) => {
      signals.push(signal);
      return { incomplete: true };
    });
    let wake = () => {};
    const stop = startDispatcherFailoverReconciliation(pass, (next) => {
      wake = next;
      return () => {};
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(pass).toHaveBeenCalledTimes(1);
    wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(signals[0]?.aborted).toBe(true);
    expect(pass).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pass).toHaveBeenCalledTimes(3);
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pass).toHaveBeenCalledTimes(3);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("reapplies an edit made before any host answered when it is newer than the winner", () => {
  const remote = { environmentIds: ["mini", "laptop"], revision: 5, updatedAt: time };
  const edit = {
    environmentIds: ["vps", "laptop"],
    revision: 2,
    updatedAt: "2026-12-07T01:00:00Z",
  };
  const rebased = rebaseUnobservedDispatcherEdit(remote, edit);
  expect(rebased).toMatchObject({ environmentIds: ["vps", "laptop"], revision: 6 });
  // A remote edit made after the local one wins, and the merged edit itself is unchanged.
  const later = { ...remote, updatedAt: "2026-12-07T02:00:00Z" };
  expect(rebaseUnobservedDispatcherEdit(later, edit)).toBe(later);
  expect(rebaseUnobservedDispatcherEdit(edit, edit)).toBe(edit);
  expect(rebaseUnobservedDispatcherEdit(null, edit)).toBeNull();
});

const readySlot = {
  slot: "primary",
  revision: 3,
  binding: {
    threadId: ThreadId.make("dispatcher"),
    projectId: ProjectId.make("project"),
    threadCreatedAt: "2026-12-06T00:00:00Z",
    updatedAt: "2026-12-06T00:00:00Z",
  },
  previousThreadId: null,
  status: "ready",
  modelSummary: null,
} satisfies DispatcherSlotState;

it("uses every value of the open slot subscription and separates failure from loading", () => {
  // The open-stream contract (a delivered value is live, never `waiting`) is covered by
  // client-runtime's liveSubscription test; this covers what the Dispatcher reads from it.
  expect(observeDispatcherSlot({ status: "live", value: readySlot })).toEqual({
    slot: readySlot,
    pending: false,
    failed: false,
  });
  expect(observeDispatcherSlot(undefined)).toEqual({
    slot: undefined,
    pending: false,
    failed: false,
  });
  expect(observeDispatcherSlot({ status: "connecting" })).toMatchObject({ pending: true });
  expect(observeDispatcherSlot({ status: "failed", retrying: false })).toEqual({
    slot: undefined,
    pending: false,
    failed: true,
  });
  expect(observeDispatcherSlot({ status: "failed", retrying: true })).toEqual({
    slot: undefined,
    pending: true,
    failed: false,
  });

  const host = {
    isEnabled: true,
    connected: true,
    canRead: true,
    canOperate: true,
    supported: true,
    slot: undefined,
  };
  expect(dispatcherHostReadiness(host)).toBe("loading");
  expect(dispatcherHostReadiness({ ...host, subscriptionFailed: true })).toBe("failed");
  expect(dispatcherHostReadiness({ ...host, slot: readySlot, subscriptionFailed: true })).toBe(
    "ready",
  );
});
