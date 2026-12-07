import type { DispatcherFailoverOrder } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import {
  mergeDispatcherFailoverOrder,
  migrateDispatcherFailoverOrder,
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
    if (!order || next.revision > order.revision) order = next;
    return order;
  });
  return { read, ...(canWrite ? { write } : {}), stored: () => order };
}

it("converges equal revisions using the deterministic winner and a single increment", async () => {
  const cached = { ...legacy, revision: 5 };
  const laptop = fixturePeer(cached);
  const mini = fixturePeer({ environmentIds: ["mini", "laptop"], revision: 5, updatedAt: time });
  let cache: DispatcherFailoverOrder | null = cached;
  const updateCache = async (update: (order: typeof cache) => typeof cache) =>
    (cache = update(cache));
  await syncDispatcherFailoverOrder([laptop, mini], updateCache, new AbortController().signal);
  expect(cache).toEqual({ environmentIds: ["mini", "laptop"], revision: 6, updatedAt: time });
  expect(laptop.stored()).toEqual(cache);
  expect(mini.stored()).toEqual(cache);
  await syncDispatcherFailoverOrder([mini, laptop], updateCache, new AbortController().signal);
  expect(laptop.write).toHaveBeenCalledOnce();
  expect(mini.write).toHaveBeenCalledOnce();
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

it("raises the revision when a losing equal-revision row first appears in a write receipt", async () => {
  const preferred = { ...legacy, revision: 3, updatedAt: time };
  const concurrent = { ...legacy, revision: 3, environmentIds: ["mini", "laptop"] };
  const racing = { read: async () => null, write: async () => concurrent };
  let cache: DispatcherFailoverOrder | null = preferred;
  await syncDispatcherFailoverOrder(
    [racing],
    async (update) => (cache = update(cache)),
    new AbortController().signal,
  );
  expect(cache).toEqual({ ...preferred, revision: 4 });
});
