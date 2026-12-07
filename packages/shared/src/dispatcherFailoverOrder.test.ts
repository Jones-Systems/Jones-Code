import { expect, it } from "vite-plus/test";
import { mergeDispatcherFailoverOrder } from "./dispatcherFailoverOrder.ts";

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
