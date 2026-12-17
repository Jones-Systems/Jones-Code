import { describe, expect, it } from "vite-plus/test";
import {
  NAVIGATION_TAB_ORDER,
  effectiveHiddenNavigationTabs,
  enabledNavigationTabs,
  isPinnedNavigationTab,
  moveNavigationTab,
  resolveHiddenNavigationTabs,
  resolveNavigationTabOrder,
  toggleNavigationTabVisibility,
  visibleNavigationTabs,
} from "./navigation-tab-order";

describe("navigation tab order", () => {
  it("keeps the other shared entry available when its remembered holder is hidden", () => {
    // The pinned Orchestrator keeps its place in the bar, so it counts toward the four visible tabs.
    const hidden = effectiveHiddenNavigationTabs(
      ["usage", "pullRequests"],
      "threads",
      "pullRequests",
    );
    expect(visibleNavigationTabs(undefined, hidden)).toEqual(["threads", "issues", "orchestrator"]);
    const activeHidden = effectiveHiddenNavigationTabs(["issues"], "issues", "issues");
    expect(visibleNavigationTabs(undefined, activeHidden)).toEqual([
      "threads",
      "pullRequests",
      "orchestrator",
      "usage",
    ]);
    expect(
      visibleNavigationTabs(
        undefined,
        effectiveHiddenNavigationTabs(["issues", "pullRequests"], "threads", "issues"),
      ),
    ).toEqual(["threads", "orchestrator", "usage"]);
    expect(
      visibleNavigationTabs(undefined, effectiveHiddenNavigationTabs([], "threads", "issues")),
    ).toEqual(["threads", "issues", "orchestrator", "usage"]);
  });

  it("places the Orchestrator before Usage in older saved orders and keeps a saved position", () => {
    expect(
      resolveNavigationTabOrder(["usage", "home", "inbox", "settings", "usage", null]),
    ).toEqual(["orchestrator", "usage", "threads", "pullRequests", "issues"]);
    expect(resolveNavigationTabOrder(["orchestrator", "usage"])).toEqual([
      "orchestrator",
      "usage",
      "threads",
      "pullRequests",
      "issues",
    ]);
    expect(resolveNavigationTabOrder()).toEqual(NAVIGATION_TAB_ORDER);
  });

  it("moves any section, the Orchestrator included, without changing the others' order", () => {
    for (const tab of NAVIGATION_TAB_ORDER) {
      for (let position = 0; position < NAVIGATION_TAB_ORDER.length; position++) {
        const order = moveNavigationTab(NAVIGATION_TAB_ORDER, tab, position);
        expect(order[position]).toBe(tab);
        expect(order.filter((other) => other !== tab)).toEqual(
          NAVIGATION_TAB_ORDER.filter((other) => other !== tab),
        );
      }
    }
  });

  it("keeps the Orchestrator pinned while other sections can be hidden", () => {
    expect(isPinnedNavigationTab("orchestrator")).toBe(true);
    expect(isPinnedNavigationTab("usage")).toBe(false);
    expect(resolveHiddenNavigationTabs(["orchestrator", "usage"])).toEqual(["usage"]);
    expect(toggleNavigationTabVisibility([], "orchestrator")).toEqual([]);
    expect(toggleNavigationTabVisibility(["orchestrator"], "orchestrator")).toEqual([]);
    expect(toggleNavigationTabVisibility([], "usage")).toEqual(["usage"]);
    expect(enabledNavigationTabs(undefined, ["orchestrator"])).toEqual(NAVIGATION_TAB_ORDER);
    expect(enabledNavigationTabs(moveNavigationTab(undefined, "usage", 0), ["usage"])).toEqual([
      "threads",
      "pullRequests",
      "issues",
      "orchestrator",
    ]);
    expect(effectiveHiddenNavigationTabs(["orchestrator", "usage"], "threads", "issues")).toEqual([
      "usage",
      "pullRequests",
    ]);
  });
});
