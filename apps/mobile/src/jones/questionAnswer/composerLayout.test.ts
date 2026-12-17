import { describe, expect, it } from "vite-plus/test";

import { derivePendingUserInputMaxHeight } from "../../features/threads/pendingUserInputLayout";

describe("question card beside the visible mobile composer", () => {
  it.each([
    { label: "iOS safe area", keyboardHeight: 336, bottomInset: 34 },
    { label: "Android keyboard", keyboardHeight: 300, bottomInset: 0 },
  ])("keeps both composer sizes below the card with $label", ({ keyboardHeight, bottomInset }) => {
    const viewport = {
      windowHeight: 844,
      keyboardHeight,
      navigationHeaderHeight: 103,
    };
    const collapsedComposerHeight = 60 + bottomInset;
    const expandedComposerHeight = 156 + bottomInset;
    const collapsedCardHeight = derivePendingUserInputMaxHeight({
      ...viewport,
      composerOverlapHeight: collapsedComposerHeight,
    });
    const expandedCardHeight = derivePendingUserInputMaxHeight({
      ...viewport,
      composerOverlapHeight: expandedComposerHeight,
    });

    expect(collapsedCardHeight + collapsedComposerHeight).toBe(
      expandedCardHeight + expandedComposerHeight,
    );
    expect(expandedCardHeight).toBeGreaterThanOrEqual(160);
    expect(
      expandedCardHeight +
        expandedComposerHeight +
        keyboardHeight +
        viewport.navigationHeaderHeight,
    ).toBeLessThan(viewport.windowHeight);
  });
});

describe("short iPhone viewports", () => {
  it.each([0, 336])(
    "keeps the card inside the space left by the composer with a %d-point keyboard",
    (keyboardHeight) => {
      const viewport = {
        windowHeight: 667,
        keyboardHeight,
        navigationHeaderHeight: 96,
        composerOverlapHeight: 156,
      };
      const height = derivePendingUserInputMaxHeight(viewport);
      expect(height).toBe(667 - keyboardHeight - 96 - 156 - 12);
    },
  );

  it("gives the composer all remaining space when the keyboard leaves no room for the card", () => {
    expect(
      derivePendingUserInputMaxHeight({
        windowHeight: 375,
        keyboardHeight: 265,
        navigationHeaderHeight: 52,
        composerOverlapHeight: 96,
      }),
    ).toBe(0);
  });
});
