import { describe, expect, it } from "vite-plus/test";

import { orchestratorTabAfterSwipe, type OrchestratorTab } from "./orchestratorTabSwipe";

describe("orchestratorTabAfterSwipe", () => {
  it.each<[OrchestratorTab, number, OrchestratorTab | undefined]>([
    ["compose", -60, "input"],
    ["compose", 60, "done"],
    ["done", -60, "compose"],
    ["done", 60, undefined],
    ["input", 60, "compose"],
    ["input", -60, undefined],
  ])("resolves a swipe from %s by %i points to %s", (tab, translationX, expected) => {
    expect(orchestratorTabAfterSwipe(tab, { translationX, translationY: 0, canceled: false })).toBe(
      expected,
    );
  });

  it.each([
    { translationX: -30, translationY: 0, canceled: false },
    { translationX: 60, translationY: 0, canceled: true },
    { translationX: 5, translationY: 80, canceled: false },
    { translationX: -70, translationY: 50, canceled: false },
  ])("ignores incomplete or off-axis swipes ($translationX, $translationY, $canceled)", (event) => {
    expect(orchestratorTabAfterSwipe("compose", event)).toBeUndefined();
  });
});
