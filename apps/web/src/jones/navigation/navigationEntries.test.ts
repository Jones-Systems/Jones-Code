import { describe, expect, it } from "vite-plus/test";

import {
  HIDEABLE_NAVIGATION_ENTRIES,
  JONES_SIDEBAR_NAVIGATION_ENTRIES,
  isNavigationEntryShown,
  navigationEntryForPath,
} from "./navigationEntries";

describe("Jones navigation entries", () => {
  it("keeps upstream ids decodable and offers every Jones sidebar destination", () => {
    expect(HIDEABLE_NAVIGATION_ENTRIES.slice(0, 3)).toEqual(["pullRequests", "issues", "usage"]);
    for (const entry of JONES_SIDEBAR_NAVIGATION_ENTRIES) {
      expect(HIDEABLE_NAVIGATION_ENTRIES).toContain(entry);
    }
    // The Jones sidebar has no Issues or retired Conversation Library links, so settings must not offer no-op toggles.
    expect(JONES_SIDEBAR_NAVIGATION_ENTRIES).not.toContain("issues");
    expect(JONES_SIDEBAR_NAVIGATION_ENTRIES).not.toContain("conversations");
    // Legacy stored hidden-entries lists with "conversations" remain decodable.
    expect(HIDEABLE_NAVIGATION_ENTRIES).toContain("conversations");
  });

  it("maps each hideable sidebar route to its entry and never maps Settings", () => {
    expect(navigationEntryForPath("/pull-requests")).toBe("pullRequests");
    expect(navigationEntryForPath("/usage")).toBe("usage");
    expect(navigationEntryForPath("/work-queue")).toBe("workQueue");
    expect(navigationEntryForPath("/requests")).toBe("requests");
    expect(navigationEntryForPath("/conversations")).toBeNull();
    expect(navigationEntryForPath("/settings")).toBeNull();
  });

  it("hides a hidden entry unless it is the open page, and always shows Settings", () => {
    expect(isNavigationEntryShown("workQueue", ["workQueue"], false)).toBe(false);
    expect(isNavigationEntryShown("workQueue", ["workQueue"], true)).toBe(true);
    expect(isNavigationEntryShown("requests", ["workQueue"], false)).toBe(true);
    expect(isNavigationEntryShown(null, ["pullRequests", "usage", "workQueue"], false)).toBe(true);
  });
});
