import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { moveRequestSelection, reconcileRequestSelection } from "./requestSelection";
import { requestSwipeDirection } from "./requestSwipe";

const a = RuntimeRequestId.make("a");
const b = RuntimeRequestId.make("b");
const c = RuntimeRequestId.make("c");
const d = RuntimeRequestId.make("d");
const e = RuntimeRequestId.make("e");
const initial = { requestId: b, requestIds: [a, b, c, d] };

describe("pending Input request selection", () => {
  it("starts on the first available request and clears on a known empty projection", () => {
    expect(reconcileRequestSelection(undefined, [a, b])?.requestId).toBe(a);
    expect(reconcileRequestSelection(initial, [])).toBeUndefined();
  });

  it("keeps the same selection through equivalent projections, inserts, and reordering", () => {
    expect(reconcileRequestSelection(initial, [a, b, c, d])).toBe(initial);
    expect(reconcileRequestSelection(initial, [e, d, b, c])?.requestId).toBe(b);
  });

  it("picks the next surviving neighbor in the old order, even if the new order differs", () => {
    expect(reconcileRequestSelection(initial, [e, d, a, c])?.requestId).toBe(c);
    expect(reconcileRequestSelection(initial, [e, a, d])?.requestId).toBe(d);
  });

  it("falls back to the nearest previous request, then to the first new request", () => {
    expect(reconcileRequestSelection({ ...initial, requestId: d }, [b, e, a])?.requestId).toBe(b);
    expect(reconcileRequestSelection(initial, [e])?.requestId).toBe(e);
  });

  it("jumps to a newly arrived request that outranks the open one, then pages freely", () => {
    const recovery = RuntimeRequestId.make("checkout-recovery:run");
    const priorities = new Map([
      [recovery, 0],
      [e, 1],
      [a, 2],
      [b, 2],
      [c, 2],
      [d, 3],
    ]);
    const open = { requestId: b, requestIds: [a, b, c] };
    const jumped = reconcileRequestSelection(open, [recovery, a, b, c], priorities);
    expect(jumped?.requestId).toBe(recovery);
    // The most urgent arrival wins when several arrive together.
    expect(reconcileRequestSelection(open, [recovery, e, a, b, c], priorities)?.requestId).toBe(
      recovery,
    );
    // Paging back to the older card sticks while nothing more urgent arrives.
    const pagedBack = moveRequestSelection(moveRequestSelection(jumped!, 1), 1);
    expect(pagedBack.requestId).toBe(b);
    expect(
      reconcileRequestSelection(pagedBack, [recovery, a, b, c, d], priorities)?.requestId,
    ).toBe(b);
    // Equal or lower arrivals and known requests never move the selection.
    expect(reconcileRequestSelection(open, [a, b, c, d], priorities)?.requestId).toBe(b);
    expect(
      reconcileRequestSelection(
        { requestId: recovery, requestIds: [recovery, a] },
        [recovery, e, a],
        priorities,
      )?.requestId,
    ).toBe(recovery);
    // A higher arrival also beats the neighbor chosen when the open request resolves.
    expect(reconcileRequestSelection(open, [e, a, c], priorities)?.requestId).toBe(e);
  });

  it("steps in projected order and clamps at both ends", () => {
    const first = moveRequestSelection(initial, -1);
    expect(first.requestId).toBe(a);
    expect(moveRequestSelection(first, -1)).toBe(first);
    const last = moveRequestSelection(moveRequestSelection(initial, 1), 1);
    expect(last.requestId).toBe(d);
    expect(moveRequestSelection(last, 1)).toBe(last);
    expect(moveRequestSelection(last, -1).requestId).toBe(c);
    const single = { requestId: a, requestIds: [a] };
    expect(moveRequestSelection(single, 1)).toBe(single);
    expect(moveRequestSelection(single, -1)).toBe(single);
  });
});

describe("Input header swipes", () => {
  it("pages forward on right and backward on left", () => {
    expect(requestSwipeDirection(65, 4)).toBe(1);
    expect(requestSwipeDirection(-65, -4)).toBe(-1);
  });

  it("ignores short, steep, and vertical drags", () => {
    expect(requestSwipeDirection(39, 0)).toBeNull();
    expect(requestSwipeDirection(-45, 35)).toBeNull();
    expect(requestSwipeDirection(0, -100)).toBeNull();
  });
});
