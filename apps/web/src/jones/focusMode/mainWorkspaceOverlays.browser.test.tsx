import "~/index.css";

import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { ToastProvider, toastManager } from "../../components/ui/toast";
import { render } from "../../../test/render";
import { AttentionNotificationDock } from "../attentionNotifications/AttentionNotificationDock";
import { setMainWorkspaceInsets } from "./mainWorkspaceInsets";

const VIEWPORT = 1512;
const shownToasts: string[] = [];

function showToast(title: string) {
  shownToasts.push(toastManager.add({ type: "info", title }));
}

function rectOf(selector: string): DOMRect {
  const element = document.querySelector(selector);
  if (!element) throw new Error(`No element matches ${selector}`);
  return element.getBoundingClientRect();
}

/** The gap between an element's right edge and the window's. */
const rightGap = (selector: string) => window.innerWidth - rectOf(selector).right;

async function overlayFixture(viewport: number) {
  const original = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(viewport, 900);
  await expect.poll(() => window.innerWidth).toBe(viewport);
  return {
    async [Symbol.asyncDispose]() {
      setMainWorkspaceInsets("focus-mode", null);
      setMainWorkspaceInsets("windowed-popout-dock", null);
      for (const id of shownToasts.splice(0)) toastManager.close(id);
      await page.viewport(original.width, original.height);
    },
  };
}

describe("overlays over the main workspace", () => {
  it("keeps toasts inside the main workspace's right inset", async () => {
    await using _fixture = await overlayFixture(VIEWPORT);
    showToast("Saved over the chat");
    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
    await expect.element(page.getByText("Saved over the chat")).toBeVisible();

    const viewport = '[data-slot="toast-viewport"]';
    const toastInset = rightGap(viewport);
    expect(toastInset).toBeGreaterThan(0);

    setMainWorkspaceInsets("windowed-popout-dock", { left: 0, right: 420 });
    await expect.poll(() => rightGap(viewport)).toBe(toastInset + 420);

    setMainWorkspaceInsets("windowed-popout-dock", null);
    await expect.poll(() => rightGap(viewport)).toBe(toastInset);
  });

  it("narrows toasts to the main workspace when both gutters leave it little room", async () => {
    await using _fixture = await overlayFixture(1000);
    showToast("Narrow workspace");
    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
    await expect.element(page.getByText("Narrow workspace")).toBeVisible();
    const viewport = '[data-slot="toast-viewport"]';
    const toastInset = rightGap(viewport);

    setMainWorkspaceInsets("focus-mode", { left: 300, right: 300 });
    await expect.poll(() => rightGap(viewport)).toBe(toastInset + 300);
    // The toast area fits between the gutters: never wider than the workspace less its insets.
    expect(rectOf(viewport).width).toBe(1000 - 600 - toastInset * 2);
    expect(rectOf(viewport).left).toBeGreaterThanOrEqual(300 + toastInset);
  });

  it.each(["floating", "floating-top"] as const)(
    "keeps the %s input-request dock inside the main workspace, and only its cards take the pointer",
    async (layout) => {
      await using _fixture = await overlayFixture(VIEWPORT);
      await using _screen = await render(
        <AttentionNotificationDock
          entries={[]}
          surface="dock"
          layout={layout}
          tombstones={[{ key: "answered", title: "Answered thread", text: "draft" }]}
          onOpenThread={vi.fn()}
          onHide={vi.fn()}
        />,
      );
      const dock = '[data-slot="attention-dock"]';
      await expect.poll(() => document.querySelector(dock)).not.toBeNull();
      const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      expect(rightGap(dock)).toBe(rem);
      expect(rectOf(dock).width).toBe(28 * rem);

      setMainWorkspaceInsets("focus-mode", { left: 300, right: 280 });
      await expect.poll(() => rightGap(dock)).toBe(rem + 280);
      expect(rectOf(dock).width).toBe(28 * rem);

      // Narrower than a card: the dock shrinks to the workspace between the gutters.
      setMainWorkspaceInsets("focus-mode", { left: 500, right: 600 });
      await expect.poll(() => rightGap(dock)).toBe(rem + 600);
      expect(rectOf(dock).width).toBe(VIEWPORT - 500 - 600 - 2 * rem);

      // The dock's empty space passes the pointer through to the chat; its cards take it.
      const element = document.querySelector<HTMLElement>(dock)!;
      expect(getComputedStyle(element).pointerEvents).toBe("none");
      expect(getComputedStyle(element.firstElementChild!).pointerEvents).toBe("auto");
    },
  );
});
