import { expect, it } from "vite-plus/test";

import {
  consumeHistoryShortcutNavigation,
  markHistoryShortcutNavigation,
} from "./historyShortcutFocus";

it("skips composer focus once for thread entry right after a history shortcut", () => {
  markHistoryShortcutNavigation(1_000);

  expect(consumeHistoryShortcutNavigation(1_400)).toBe(true);
  expect(consumeHistoryShortcutNavigation(1_500)).toBe(false);
});

it("lets a later thread open focus the composer when the shortcut went nowhere", () => {
  markHistoryShortcutNavigation(1_000);

  expect(consumeHistoryShortcutNavigation(3_001)).toBe(false);
});
