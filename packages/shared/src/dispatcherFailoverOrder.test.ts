import {
  ProjectId,
  ThreadId,
  type DispatcherFailoverOrder,
  type DispatcherSlotState,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import {
  dispatcherHostReadiness,
  editDispatcherFailoverOrder,
  mergeDispatcherFailoverOrder,
  migrateDispatcherFailoverOrder,
  observeDispatcherSlot,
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

it("uses every value of the open slot subscription and separates failure from loading", async () => {
  const registry = AtomRegistry.make();
  const live = Atom.make(Stream.concat(Stream.succeed(readySlot), Stream.never));
  const unmount = registry.mount(live);
  await expect.poll(() => AsyncResult.isSuccess(registry.get(live))).toBe(true);
  const open = registry.get(live);
  // The open stream never completes, so the current value stays `waiting`.
  expect(open.waiting).toBe(true);
  expect(observeDispatcherSlot(open)).toEqual({ slot: readySlot, pending: false, failed: false });
  unmount();

  expect(observeDispatcherSlot(undefined)).toEqual({
    slot: undefined,
    pending: false,
    failed: false,
  });
  expect(observeDispatcherSlot(AsyncResult.initial(true))).toMatchObject({ pending: true });
  const failure = AsyncResult.fail(new Error("denied"));
  expect(observeDispatcherSlot(failure)).toEqual({
    slot: undefined,
    pending: false,
    failed: true,
  });
  expect(observeDispatcherSlot(AsyncResult.waiting(failure))).toEqual({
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
