import { DEFAULT_SIDEBAR_BUTTONS } from "@t3tools/contracts/jones/sidebarButtons";
import { describe, expect, it } from "vite-plus/test";

import {
  HIDEABLE_NAVIGATION_ENTRIES,
  isDefaultSidebarLayout,
  placeSidebarButton,
  resolveSidebarButtons,
  shiftSidebarButton,
} from "./navigationEntries";

describe("Jones sidebar buttons", () => {
  it("keeps every id the old per-device hidden list may contain decodable", () => {
    expect(HIDEABLE_NAVIGATION_ENTRIES).toEqual([
      "pullRequests",
      "issues",
      "usage",
      "workQueue",
      "requests",
      "conversations",
    ]);
  });

  it("keeps the saved order, drops unknown and repeated ids, and places unnamed buttons", () => {
    expect(
      resolveSidebarButtons(
        { bar: ["wrapped", "usage", "future"], more: ["usage", "requests"], hidden: ["prompts"] },
        ["requests"],
      ),
    ).toEqual({
      bar: ["wrapped", "usage", "pullRequests", "uiVariations"],
      more: ["requests"],
      hidden: ["prompts"],
    });
  });

  it("keeps buttons hidden on this device hidden until the shared setting changes", () => {
    const layout = resolveSidebarButtons(DEFAULT_SIDEBAR_BUTTONS, [
      "workQueue",
      "usage",
      "issues",
      "conversations",
    ]);
    expect(layout).toEqual({
      bar: ["pullRequests", "uiVariations"],
      more: ["requests", "wrapped"],
      hidden: ["prompts", "usage"],
    });
    expect(isDefaultSidebarLayout(layout)).toBe(false);
    expect(isDefaultSidebarLayout(resolveSidebarButtons(DEFAULT_SIDEBAR_BUTTONS, []))).toBe(true);
  });

  it("moves a button to another place and reorders it within one", () => {
    const moved = placeSidebarButton(DEFAULT_SIDEBAR_BUTTONS, "requests", "bar");
    expect(moved).toEqual({
      bar: ["pullRequests", "usage", "uiVariations", "requests"],
      more: ["prompts", "wrapped"],
      hidden: [],
    });
    expect(shiftSidebarButton(moved, "bar", 3, -1).bar).toEqual([
      "pullRequests",
      "usage",
      "requests",
      "uiVariations",
    ]);
    expect(shiftSidebarButton(moved, "more", 0, 1).more).toEqual(["wrapped", "prompts"]);
  });
});
