import { describe, expect, it } from "@effect/vitest";
import { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ThreadChecklist,
  ThreadChecklistItem,
} from "@t3tools/contracts/jones/threadChecklist";

import {
  distinctChecklistSections,
  filterThreadChecklistItems,
  applyOptimisticThreadChecklistStatuses,
  groupThreadChecklistItems,
  moveThreadChecklistItem,
  nextToggledChecklistStatus,
  planThreadChecklistDrop,
  selectThreadChecklist,
  supportsMultipleThreadChecklists,
  supportsThreadChecklists,
} from "./threadChecklist.ts";

const now = IsoDateTime.make("2026-12-14T18:00:00.000Z");

const makeItem = (
  id: string,
  status: ThreadChecklistItem["status"],
  section: string | null,
  position: number,
): ThreadChecklistItem => ({
  id,
  text: `Task ${id}`,
  status,
  section,
  note: null,
  position,
  createdAt: now,
  updatedAt: now,
  completedAt: status === "done" ? now : null,
});

describe("threadChecklist client-runtime helpers", () => {
  it("checks supportsThreadChecklists capability safely", () => {
    expect(supportsThreadChecklists(null)).toBe(false);
    expect(supportsThreadChecklists({ capabilities: { repositoryIdentity: false } })).toBe(false);
    expect(
      supportsThreadChecklists({
        capabilities: { repositoryIdentity: false, supportsThreadChecklists: true },
      }),
    ).toBe(true);
  });

  it("toggles statuses cleanly between done and open", () => {
    expect(nextToggledChecklistStatus("open")).toBe("done");
    expect(nextToggledChecklistStatus("waiting")).toBe("done");
    expect(nextToggledChecklistStatus("blocked")).toBe("done");
    expect(nextToggledChecklistStatus("done")).toBe("open");
  });

  it("filters and groups checklist items by section in order of first appearance", () => {
    const items = [
      makeItem("1", "done", "Backend", 0),
      makeItem("2", "waiting", "UI", 1),
      makeItem("3", "blocked", "Backend", 2),
      makeItem("4", "open", null, 3),
    ];

    expect(filterThreadChecklistItems(items, "all").map((item) => item.id)).toEqual([
      "1",
      "2",
      "3",
      "4",
    ]);
    expect(filterThreadChecklistItems(items, "remaining").map((item) => item.id)).toEqual([
      "2",
      "3",
      "4",
    ]);
    expect(filterThreadChecklistItems(items, "attention").map((item) => item.id)).toEqual([
      "2",
      "3",
    ]);
    expect(filterThreadChecklistItems(items, "done").map((item) => item.id)).toEqual(["1"]);

    const groups = groupThreadChecklistItems(items);
    expect(
      groups.map((group) => [group.section, group.items.map((item) => item.id), group.doneCount]),
    ).toEqual([
      ["Backend", ["1", "3"], 1],
      ["UI", ["2"], 0],
      [null, ["4"], 0],
    ]);

    expect(distinctChecklistSections(items)).toEqual(["Backend", "UI"]);
  });

  it("only reports multiple checklists when the server also supports checklists", () => {
    expect(supportsMultipleThreadChecklists(null)).toBe(false);
    expect(
      supportsMultipleThreadChecklists({
        capabilities: { repositoryIdentity: false, supportsThreadChecklists: true },
      }),
    ).toBe(false);
    expect(
      supportsMultipleThreadChecklists({
        capabilities: {
          repositoryIdentity: false,
          supportsThreadChecklists: true,
          supportsMultipleThreadChecklists: true,
        },
      }),
    ).toBe(true);
  });

  it("moves items one step within their lane and across section edges", () => {
    const items = [
      makeItem("a", "open", "Work", 0),
      makeItem("b", "open", "Work", 1),
      makeItem("c", "done", "Work", 2),
      makeItem("x", "open", "Other", 3),
      makeItem("y", "open", "Other", 4),
    ];
    const ids = (list: ReadonlyArray<ThreadChecklistItem> | null) => list?.map((item) => item.id);

    expect(ids(moveThreadChecklistItem(items, "b", -1))).toEqual(["b", "a", "c", "x", "y"]);
    // An unfinished item never steps below a done one; past the edge it joins the next section.
    const crossed = moveThreadChecklistItem(items, "b", 1);
    expect(ids(crossed)).toEqual(["a", "c", "b", "x", "y"]);
    expect(crossed?.find((item) => item.id === "b")?.section).toBe("Other");
    // A done item joins the next section's done items.
    expect(ids(moveThreadChecklistItem(items, "c", 1))).toEqual(["a", "b", "x", "y", "c"]);
    expect(moveThreadChecklistItem(items, "a", -1)).toBeNull();
    expect(moveThreadChecklistItem(items, "missing", 1)).toBeNull();
  });

  it("plans drops that join the target section and keep done items at the bottom", () => {
    const items = [
      makeItem("a", "open", "Work", 0),
      makeItem("b", "open", "Work", 1),
      makeItem("c", "done", "Work", 2),
      makeItem("x", "open", "Other", 3),
    ];
    const dropped = planThreadChecklistDrop(items, "a", "x");
    expect(dropped?.map((item) => item.id)).toEqual(["b", "c", "x", "a"]);
    expect(dropped?.find((item) => item.id === "a")?.section).toBe("Other");
    // Dragging a done item above unfinished ones settles back to the same order.
    expect(planThreadChecklistDrop(items, "c", "a")).toBeNull();
    expect(planThreadChecklistDrop(items, "a", "a")).toBeNull();
  });

  it("applies pending check-offs with the server's ordering rules", () => {
    const items = [
      makeItem("a", "open", null, 0),
      makeItem("b", "open", null, 1),
      makeItem("c", "open", null, 2),
    ];
    const checked = applyOptimisticThreadChecklistStatuses(items, new Map([["a", "done"]]));
    expect(checked.map((item) => item.id)).toEqual(["b", "c", "a"]);
    expect(checked[2]!.status).toBe("done");
    const reopened = applyOptimisticThreadChecklistStatuses(checked, new Map([["a", "open"]]));
    expect(reopened.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(applyOptimisticThreadChecklistStatuses(items, new Map([["a", "open"]]))).toBe(items);
  });

  it("selects the requested checklist and falls back to the primary one", () => {
    const checklist = (checklistId: string): ThreadChecklist => ({
      threadId: ThreadId.make("thread-1"),
      checklistId,
      title: checklistId,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      items: [],
    });
    const lists = [checklist("default"), checklist("qa")];
    expect(selectThreadChecklist(lists, "qa")?.checklistId).toBe("qa");
    expect(selectThreadChecklist(lists, "gone")?.checklistId).toBe("default");
    expect(selectThreadChecklist(lists, null)?.checklistId).toBe("default");
    expect(selectThreadChecklist([], "qa")).toBeNull();
  });
});
