import { describe, expect, it } from "@effect/vitest";
import { IsoDateTime, type ThreadChecklistItem } from "@t3tools/contracts";

import {
  distinctChecklistSections,
  filterThreadChecklistItems,
  groupThreadChecklistItems,
  nextToggledChecklistStatus,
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
});
