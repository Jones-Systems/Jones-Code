import { describe, expect, it } from "@effect/vitest";

import type { ThreadChecklistItemStatus } from "./threadChecklist.ts";
import {
  applyThreadChecklistItemChange,
  captureThreadChecklistRestorePlacement,
  type OrderableThreadChecklistItem,
  settleListedThreadChecklistOrder,
  settleThreadChecklistOrder,
} from "./threadChecklistOrdering.ts";

const item = (
  id: string,
  section: string | null = null,
  status: ThreadChecklistItemStatus = "open",
): OrderableThreadChecklistItem => ({ id, section, status, restorePlacement: null });

const ids = (items: ReadonlyArray<OrderableThreadChecklistItem>) => items.map((entry) => entry.id);

const setStatus = (
  items: ReadonlyArray<OrderableThreadChecklistItem>,
  id: string,
  status: ThreadChecklistItemStatus,
) => applyThreadChecklistItemChange(items, { ...items.find((entry) => entry.id === id)!, status });

describe("thread checklist ordering", () => {
  it("settles done items below unfinished ones without moving sections", () => {
    const settled = settleThreadChecklistOrder([
      item("a", "Work", "done"),
      item("x", "Other"),
      item("b", "Work"),
      item("y", "Other", "done"),
      item("z", "Other"),
    ]);
    expect(ids(settled)).toEqual(["b", "x", "a", "z", "y"]);
  });

  it("captures the neighbour and index within the item's section", () => {
    const items = [item("a", "Work"), item("x", "Other"), item("b", "Work")];
    expect(captureThreadChecklistRestorePlacement(items, "a")).toEqual({
      afterItemId: null,
      index: 0,
    });
    expect(captureThreadChecklistRestorePlacement(items, "b")).toEqual({
      afterItemId: "a",
      index: 1,
    });
    expect(captureThreadChecklistRestorePlacement(items, "missing")).toBeNull();
  });

  it("moves a completed item to the bottom of its section and keeps sections in place", () => {
    let items = [item("a", "Work"), item("b", "Work"), item("x", "Other"), item("c", "Work")];
    items = setStatus(items, "a", "done");
    expect(ids(items)).toEqual(["b", "c", "x", "a"]);
    items = setStatus(items, "b", "done");
    expect(ids(items)).toEqual(["c", "a", "x", "b"]);
  });

  it("returns each reopened item to the spot it was checked off from", () => {
    const start = [item("a"), item("b"), item("c"), item("d")];
    const twoDone = setStatus(setStatus(start, "b", "done"), "a", "done");
    expect(ids(twoDone)).toEqual(["c", "d", "b", "a"]);
    // A neighbour that was checked off later is followed to its own spot, so either order works.
    for (const order of [
      ["a", "b"],
      ["b", "a"],
    ]) {
      let reopened = twoDone;
      for (const id of order) reopened = setStatus(reopened, id, "open");
      expect(ids(reopened)).toEqual(["a", "b", "c", "d"]);
      expect(reopened.every((entry) => entry.restorePlacement === null)).toBe(true);
    }

    // Undoing completions in reverse always rebuilds the original order.
    const threeDone = setStatus(twoDone, "c", "done");
    expect(ids(threeDone)).toEqual(["d", "b", "a", "c"]);
    let reopened = threeDone;
    for (const id of ["c", "a", "b"]) reopened = setStatus(reopened, id, "open");
    expect(ids(reopened)).toEqual(["a", "b", "c", "d"]);
  });

  it("falls back to the remembered index, then to the end of unfinished items", () => {
    let items = setStatus([item("a"), item("b"), item("c"), item("d")], "c", "done");
    items = items.filter((entry) => entry.id !== "b");
    expect(ids(setStatus(items, "c", "waiting"))).toEqual(["a", "d", "c"]);

    const unplaced = [item("a"), item("b", null, "done"), item("c")].map((entry) => ({
      ...entry,
      restorePlacement: null,
    }));
    expect(ids(setStatus(settleThreadChecklistOrder(unplaced), "b", "open"))).toEqual([
      "a",
      "c",
      "b",
    ]);
  });

  it("puts an item that changes section at the end of its new section's matching items", () => {
    const items = [
      item("a", "Work"),
      item("b", "Work"),
      item("x", "Other"),
      item("y", "Other", "done"),
    ];
    const moved = applyThreadChecklistItemChange(items, { ...items[0]!, section: "Other" });
    expect(ids(moved)).toEqual(["b", "x", "a", "y"]);

    const done = setStatus(items, "a", "done");
    const doneMoved = applyThreadChecklistItemChange(done, {
      ...done.find((entry) => entry.id === "a")!,
      section: "Other",
    });
    expect(ids(doneMoved)).toEqual(["b", "x", "y", "a"]);
    expect(doneMoved.find((entry) => entry.id === "a")!.restorePlacement).toBeNull();
  });

  it("settles listed orders, keeping earlier placements and capturing new completions", () => {
    const previous = setStatus([item("a"), item("b"), item("c")], "a", "done");
    const listed = [
      { ...previous.find((entry) => entry.id === "a")! },
      item("c", null, "done"),
      item("b"),
      item("d"),
    ];
    const settled = settleListedThreadChecklistOrder(
      listed,
      new Map(previous.map((entry) => [entry.id, entry] as const)),
    );
    expect(ids(settled)).toEqual(["b", "d", "a", "c"]);
    expect(settled.find((entry) => entry.id === "a")!.restorePlacement).toEqual({
      afterItemId: null,
      index: 0,
    });
    expect(settled.find((entry) => entry.id === "c")!.restorePlacement).toEqual({
      afterItemId: "a",
      index: 1,
    });
    expect(settled.find((entry) => entry.id === "b")!.restorePlacement).toBeNull();
  });
});
