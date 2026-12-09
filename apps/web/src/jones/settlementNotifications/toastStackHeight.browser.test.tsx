import "~/index.css";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { ToastProvider, toastManager } from "~/components/ui/toast";
import { act, render } from "../../../test/render";

describe("stacked toast height and hover transitions", () => {
  it("syncs behind-stack toast height transitions and avoids hover-exit pointer recapture", async () => {
    await using _screen = await render(<ToastProvider timeout={0}>{null}</ToastProvider>);
    try {
      await act(async () => {
        toastManager.add({
          title: "Short behind toast",
          description: "Compact body",
          timeout: 0,
        });
        toastManager.add({
          title: "Tall frontmost toast",
          description: (
            <span className="block h-[140px]">Tall content pushing frontmost height way up</span>
          ),
          timeout: 0,
        });
      });

      const roots = () => [
        ...document.querySelectorAll<HTMLElement>('[data-slot="toast-viewport"] [data-position]'),
      ];
      await expect.poll(() => roots().length).toBe(2);

      const front = roots()[0]!;
      const behind = roots()[1]!;

      await expect
        .poll(() => Number.parseFloat(getComputedStyle(behind).getPropertyValue("--toast-height")))
        .toBeGreaterThan(0);

      const ownHeight = Number.parseFloat(
        getComputedStyle(behind).getPropertyValue("--toast-height"),
      );
      const frontHeight = Number.parseFloat(
        getComputedStyle(front).getPropertyValue("--toast-height"),
      );
      expect(frontHeight).toBeGreaterThan(ownHeight + 40);

      // Collapsed behind-stack root disables pointer events so it can never recapture a departing pointer.
      expect(getComputedStyle(behind).pointerEvents).toBe("none");
      // Height transition matches transform duration (0.5s) instead of snapping on frame 0.
      expect(getComputedStyle(behind).transitionDuration).toBe("0.5s, 0.5s, 0.5s");
      // Frontmost toast bridges the gap to the next toast, while the last toast has no bottom overhang.
      expect(getComputedStyle(front, "::after").content).not.toBe("none");
      expect(getComputedStyle(behind, "::after").content).toBe("none");

      // Hover the frontmost toast to expand the stack; behind toast becomes interactive at its own height.
      await userEvent.hover(front);
      await expect.poll(() => behind.hasAttribute("data-expanded")).toBe(true);
      expect(getComputedStyle(behind).pointerEvents).toBe("auto");
      await expect
        .poll(() => Math.abs(behind.getBoundingClientRect().height - ownHeight))
        .toBeLessThan(2);

      // Unhovering returns to collapsed cleanly with pointer-events disabled on the behind root.
      await userEvent.unhover(front);
      await expect.poll(() => behind.hasAttribute("data-expanded")).toBe(false);
      expect(getComputedStyle(behind).pointerEvents).toBe("none");
    } finally {
      await act(async () => toastManager.close());
    }
  });

  it("still measures shrinking height when an expanded behind-stack toast collapses its details", async () => {
    await using _screen = await render(<ToastProvider timeout={0}>{null}</ToastProvider>);
    try {
      await act(async () => {
        toastManager.add({
          title: "Expandable behind toast",
          description: "Summary",
          timeout: 0,
          data: {
            expandableContent: <div style={{ height: 120 }}>Expandable details body</div>,
          },
        });
        toastManager.add({
          title: "Frontmost notice",
          description: "Short front",
          timeout: 0,
        });
      });

      const roots = () => [
        ...document.querySelectorAll<HTMLElement>('[data-slot="toast-viewport"] [data-position]'),
      ];
      await expect.poll(() => roots().length).toBe(2);
      const front = roots()[0]!;
      const behind = roots()[1]!;

      await userEvent.hover(front);
      await expect.poll(() => behind.hasAttribute("data-expanded")).toBe(true);
      const beforeExpand = Number.parseFloat(
        getComputedStyle(behind).getPropertyValue("--toast-height"),
      );

      await page.getByRole("button", { name: "Show details" }).click();
      await expect
        .poll(() => Number.parseFloat(getComputedStyle(behind).getPropertyValue("--toast-height")))
        .toBeGreaterThan(beforeExpand + 60);

      await page.getByRole("button", { name: "Hide details" }).click();
      await expect
        .poll(() =>
          Math.abs(
            Number.parseFloat(getComputedStyle(behind).getPropertyValue("--toast-height")) -
              beforeExpand,
          ),
        )
        .toBeLessThan(4);
    } finally {
      await act(async () => toastManager.close());
    }
  });
});
