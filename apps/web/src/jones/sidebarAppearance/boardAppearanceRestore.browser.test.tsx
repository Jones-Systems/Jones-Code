import { expect, it } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { SIDEBAR_APPEARANCE_STORAGE_KEY } from "./model";
import { THREAD_BOARD_APPEARANCE_KEY } from "./threadBoardAppearance";
import {
  restoreBoardAppearanceDefaults,
  useBoardAppearanceRestore,
} from "./boardAppearanceRestore";

const KEYS = [THREAD_BOARD_APPEARANCE_KEY, SIDEBAR_APPEARANCE_STORAGE_KEY];

function appearanceStorage(): Disposable {
  const previous = KEYS.map((key) => [key, localStorage.getItem(key)] as const);
  for (const key of KEYS) localStorage.removeItem(key);
  return {
    [Symbol.dispose]() {
      for (const [key, value] of previous) {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    },
  };
}

function Probe() {
  const { dirty } = useBoardAppearanceRestore();
  return <output data-testid="dirty">{String(dirty)}</output>;
}

it("reports and resets customized Jones board appearance", async () => {
  using _storage = appearanceStorage();
  await using screen = await render(<Probe />);
  const read = () => screen.container.querySelector('[data-testid="dirty"]')!.textContent;
  expect(read()).toBe("false");

  await act(() => {
    localStorage.setItem(THREAD_BOARD_APPEARANCE_KEY, JSON.stringify({ cardGap: 8 }));
    window.dispatchEvent(new StorageEvent("storage", { key: THREAD_BOARD_APPEARANCE_KEY }));
  });
  await expect.poll(read).toBe("true");

  await act(() => restoreBoardAppearanceDefaults());
  await expect.poll(read).toBe("false");
  expect(localStorage.getItem(THREAD_BOARD_APPEARANCE_KEY)).toBeNull();
  expect(localStorage.getItem(SIDEBAR_APPEARANCE_STORAGE_KEY)).toBeNull();
});

it("clears a customized sidebar appearance too", async () => {
  using _storage = appearanceStorage();
  localStorage.setItem(
    SIDEBAR_APPEARANCE_STORAGE_KEY,
    JSON.stringify({ cardScale: 1, workstreamSpacing: "default" }),
  );
  await using screen = await render(<Probe />);
  await expect
    .poll(() => screen.container.querySelector('[data-testid="dirty"]')!.textContent)
    .toBe("true");

  await act(() => restoreBoardAppearanceDefaults());
  await expect
    .poll(() => screen.container.querySelector('[data-testid="dirty"]')!.textContent)
    .toBe("false");
  expect(localStorage.getItem(SIDEBAR_APPEARANCE_STORAGE_KEY)).toBeNull();
});
