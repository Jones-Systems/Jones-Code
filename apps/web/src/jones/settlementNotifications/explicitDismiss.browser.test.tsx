/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { act, render as renderTest, type Screen } from "../../../test/render";
import "~/index.css";

import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

vi.mock(import("~/hooks/useThreadRouteTarget"), () => ({
  useThreadRouteTarget: () => null,
}));

import { ToastProvider, toastManager } from "~/components/ui/toast";

let root: Screen;
let container: HTMLDivElement;

async function setupTest(): Promise<AsyncDisposable> {
  let initialized = false;
  let ownedContainer: HTMLDivElement | undefined;
  async function cleanup() {
    const screen = initialized ? root : undefined;
    try {
      await act(async () => toastManager.close());
      await act(async () => screen?.unmount());
    } finally {
      try {
        await screen?.[Symbol.asyncDispose]();
      } finally {
        ownedContainer?.remove();
        vi.unstubAllGlobals();
      }
    }
  }
  try {
    ownedContainer = container = document.createElement("div");
    document.body.append(container);
    root = await renderTest(null, { container: container, router: false });
    initialized = true;
    await act(async () => await root.rerender(<ToastProvider />));

    return { [Symbol.asyncDispose]: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function closeButton() {
  return document.querySelector<HTMLButtonElement>('[aria-label="Dismiss notification"]')!;
}

async function addToast(explicitDismissOnly = false) {
  const onClose = vi.fn();
  const navigate = vi.fn();
  await act(async () => {
    toastManager.add({
      title: <button onClick={navigate}>Settled thread</button>,
      description: "Settlement details",
      timeout: 0,
      data: { explicitDismissOnly, onClose },
    });
  });
  await expect.poll(() => closeButton()).not.toBeNull();
  return { onClose, navigate };
}

it("keeps default Escape dismissal", async () => {
  await using _fixture = await setupTest();
  await addToast();
  closeButton().focus();
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => closeButton()).toBeNull();
});

it("keeps an explicit-only toast through navigation and Escape until X closes it once", async () => {
  await using _fixture = await setupTest();
  const { onClose, navigate } = await addToast(true);
  const title = document.querySelector<HTMLButtonElement>('[data-slot="toast-title"] button')!;
  await userEvent.click(title);
  expect(navigate).toHaveBeenCalledTimes(1);
  closeButton().focus();
  await userEvent.keyboard("{Escape}");
  expect(closeButton()).not.toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  await userEvent.click(closeButton());
  await expect.poll(() => closeButton()).toBeNull();
  expect(onClose).toHaveBeenCalledTimes(1);
});

async function swipeRight() {
  const description = document.querySelector<HTMLElement>('[data-slot="toast-description"]')!;
  const toast = description.closest<HTMLElement>("[data-position]")!;
  // Synthetic pointers have no browser capture; keep the real bubbling handlers.
  const capture = vi.spyOn(toast, "setPointerCapture").mockImplementation(() => {});
  const pointer = (type: string, clientX: number, movementX = 0) =>
    description.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        pointerType: "touch",
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        clientX,
        clientY: 20,
        movementX,
      }),
    );
  await act(async () => {
    pointer("pointerdown", 20);
  });
  await act(async () => {
    pointer("pointermove", 25, 5);
  });
  await act(async () => {
    pointer("pointermove", 100, 75);
  });
  await act(async () => {
    pointer("pointermove", 260, 160);
  });
  await act(async () => {
    pointer("pointerup", 260);
  });
  capture.mockRestore();
}

it("keeps default swipe dismissal", async () => {
  await using _fixture = await setupTest();
  await addToast();
  await swipeRight();
  await expect.poll(() => closeButton()).toBeNull();
});

it("ignores swipe dismissal for an explicit-only toast", async () => {
  await using _fixture = await setupTest();
  const { onClose } = await addToast(true);
  await swipeRight();
  expect(closeButton()).not.toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  await userEvent.click(closeButton());
  await expect.poll(() => closeButton()).toBeNull();
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("keeps ordinary expandable toasts at their original width", async () => {
  await using _fixture = await setupTest();
  await act(async () => {
    toastManager.add({
      title: "Ordinary notice",
      timeout: 0,
      data: { expandableContent: <p>{"Detail ".repeat(100)}</p> },
    });
  });
  const toast = closeButton().closest<HTMLElement>("[data-position]")!;
  // The contract is the toast's layout width. getBoundingClientRect is taken after the toast's
  // 0.5 s slide-in transform, which rounds the width to 360.00003 or 359.99997 mid-slide.
  const layoutWidth = () => Number.parseFloat(getComputedStyle(toast).width);
  const width = layoutWidth();
  expect(width).toBeGreaterThan(0);
  await userEvent.click(page.getByRole("button", { name: "Show details" }));
  expect(document.querySelector('[data-slot="toast-expandable-panel"]')).not.toBeNull();
  expect(layoutWidth()).toBe(width);
});

describe("stacked toast height and hover transitions", () => {
  it("syncs behind-stack toast height transitions and avoids hover-exit pointer recapture", async () => {
    await using _screen = await renderTest(<ToastProvider timeout={0}>{null}</ToastProvider>);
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
    await using _screen = await renderTest(<ToastProvider timeout={0}>{null}</ToastProvider>);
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
