/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { act, render as renderTest, type Screen } from "../../../test/render";
import "~/index.css";

import { useState } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

vi.mock(import("~/hooks/useThreadRouteTarget"), () => ({
  useThreadRouteTarget: () => null,
}));

import { makeWorkspaceFileDropHandlers } from "~/components/chat/workspaceFileDrop";
import { ToastProvider, toastManager } from "~/components/ui/toast";
import { showContextMenuFallback } from "~/contextMenuFallback";
import { useThreadPopoutStore, type ThreadPopout } from "~/threadPopoutStore";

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

const panel = (doc: Document = document) =>
  doc.querySelector('[data-slot="toast-expandable-panel"]');

function place<K extends "button" | "iframe" | "div">(tag: K, css: string) {
  const element = document.createElement(tag);
  element.style.cssText = `position:fixed;${css}`;
  document.body.append(element);
  return Object.assign(element, { [Symbol.dispose]: () => element.remove() });
}

const OUTSIDE = "left:8px;bottom:8px;width:120px;height:60px;";

function PortaledPopup() {
  const [picked, setPicked] = useState(0);
  return createPortal(
    <button
      style={{ position: "fixed", left: 8, bottom: 80, pointerEvents: "auto" }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={() => setPicked((count) => count + 1)}
    >
      Popup {picked}
    </button>,
    document.body,
  );
}

async function addNotice(collapseOnOutsidePress = true) {
  const onClose = vi.fn();
  await act(async () => {
    toastManager.add({
      title: "2 threads settled",
      description: "Settled threads",
      timeout: 0,
      data: {
        explicitDismissOnly: true,
        onClose,
        expandableContent: (
          <>
            <a href="#settled-link">Settled link</a>
            <div style={{ height: 900 }}>Notes</div>
            <PortaledPopup />
          </>
        ),
        expandableDescriptionTrigger: true,
        expandableCollapseOnOutsidePress: collapseOnOutsidePress,
      },
    });
  });
  return onClose;
}
const expandNotice = () => page.getByRole("button", { name: "Show details" }).click();
/**
 * A collapse waits for the press to finish. The browser delivers a later real hover after that, once
 * the toast has stopped moving, so a wrong collapse shows by then.
 */
const settle = (target: Element = closeButton()) => userEvent.hover(target);

describe("collapse on an outside press", () => {
  it("closes only the panel, after the press has done its own job", async () => {
    await using _fixture = await setupTest();
    using outside = place("button", OUTSIDE);
    const seen: string[] = [];
    for (const type of ["pointerdown", "click"] as const) {
      outside.addEventListener(type, (event) => {
        seen.push(`${type}:${event.defaultPrevented}:${panel() !== null}`);
        event.stopPropagation();
      });
    }
    const onClose = await addNotice();
    await expandNotice();
    await userEvent.click(outside);
    await expect.poll(() => panel()).toBeNull();
    expect(seen).toEqual(["pointerdown:false:true", "click:false:true"]);
    expect(document.activeElement).toBe(outside);
    expect(closeButton()).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("ignores secondary presses and toasts that did not ask for it", async () => {
    await using _fixture = await setupTest();
    using outside = place("button", OUTSIDE);
    await addNotice();
    await expandNotice();
    await userEvent.click(outside, { button: "right" });
    await settle();
    expect(panel()).not.toBeNull();
    await act(async () => toastManager.close());
    await expect.poll(() => closeButton()).toBeNull();

    await addNotice(false);
    await page.getByText("2 threads settled").click();
    expect(panel()).toBeNull();
    await expandNotice();
    await userEvent.click(outside);
    await settle();
    expect(panel()).not.toBeNull();
  });

  it("stays open for presses, scrolling and popups that belong to the toast", async () => {
    await using _fixture = await setupTest();
    await addNotice();
    await expandNotice();
    await page.getByText("2 threads settled").click();
    await page.getByText("Settled link").click();
    await userEvent.wheel(panel()!, { delta: { y: 200 } });
    await expect.poll(() => panel()!.scrollTop).toBeGreaterThan(0);
    await page.getByRole("button", { name: "Popup 0" }).click();
    await expect.element(page.getByRole("button", { name: "Popup 1" })).toBeVisible();
    // The web fallback for context menus is plain DOM, outside React's tree.
    const link = page.getByText("Settled link");
    link.element().addEventListener("contextmenu", (event) => {
      event.preventDefault();
      void showContextMenuFallback([{ id: "copy", label: "Copy link" }], { x: 8, y: 8 });
    });
    await link.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Copy link" }).click();
    await expect.poll(() => document.querySelector("[data-context-menu]")).toBeNull();
    await settle();
    expect(panel()).not.toBeNull();
  });

  it("lets one click reach the toast stacked behind it", async () => {
    await using _fixture = await setupTest();
    const onBehind = vi.fn();
    await act(async () => {
      toastManager.add({
        title: "Behind",
        timeout: 0,
        data: { secondaryActionProps: { children: "Behind action", onClick: onBehind } },
      });
    });
    await addNotice();
    await expandNotice();
    await page.getByRole("button", { name: "Behind action" }).click();
    expect(onBehind).toHaveBeenCalledTimes(1);
    await expect.poll(() => panel()).toBeNull();
  });

  it("closes for a click in an embedded page but not for a switch to another app", async () => {
    await using _fixture = await setupTest();
    using frame = place("iframe", OUTSIDE);
    await addNotice();
    await expandNotice();
    window.dispatchEvent(new Event("blur"));
    await settle();
    expect(panel()).not.toBeNull();
    await userEvent.click(frame);
    await expect.poll(() => panel()).toBeNull();
    expect(document.activeElement).toBe(frame);
  });

  it("opens the closed card from anywhere on it, except its dismiss button", async () => {
    await using _fixture = await setupTest();
    const onClose = await addNotice();
    const titleBox = () => page.getByText("2 threads settled").element().getBoundingClientRect();
    const closedHeight = titleBox().height;
    const card = closeButton().closest<HTMLElement>("[data-position]")!;
    // Top left corner, beside the title.
    await userEvent.click(card, { position: { x: 4, y: 14 } });
    await expect.poll(() => panel()).not.toBeNull();
    expect(titleBox().height).toBe(closedHeight);

    const trigger = document.querySelector<HTMLElement>('[aria-label="Hide details"]')!;
    trigger.focus();
    await userEvent.keyboard("{Enter}");
    expect(panel()).toBeNull();
    await userEvent.keyboard(" ");
    expect(panel()).not.toBeNull();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(closeButton());
    await expect.poll(() => closeButton()).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("listens only while the panel is open", async () => {
    await using _fixture = await setupTest();
    const active = new Set<unknown>();
    const { addEventListener, removeEventListener } = window;
    const add = vi.spyOn(window, "addEventListener").mockImplementation(function (
      this: Window,
      ...args: Parameters<Window["addEventListener"]>
    ) {
      if (args[0] === "pointercancel") active.add(args[1]);
      addEventListener.apply(window, args);
    });
    const remove = vi.spyOn(window, "removeEventListener").mockImplementation(function (
      this: Window,
      ...args: Parameters<Window["removeEventListener"]>
    ) {
      active.delete(args[1]);
      removeEventListener.apply(window, args);
    });
    try {
      await addNotice();
      expect(active.size).toBe(0);
      await expandNotice();
      expect(active.size).toBe(1);
      await page.getByRole("button", { name: "Hide details" }).click();
      expect(active.size).toBe(0);
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });

  it("watches the pop-out window that shows the toast", async () => {
    await using _fixture = await setupTest();
    using frame = place("iframe", "inset:0;width:600px;height:600px;");
    const view = frame.contentWindow!;
    const popups = view.document.body;
    const popout = { key: "popout", window: view, popups } as unknown as ThreadPopout;
    try {
      await act(async () =>
        useThreadPopoutStore.setState({ popouts: [popout], workingKey: "popout" }),
      );
      await addNotice();
      const trigger = () => popups.querySelector<HTMLElement>('[aria-label="Show details"]');
      await expect.poll(trigger).not.toBeNull();
      await act(async () => trigger()!.click());
      expect(panel(view.document)).not.toBeNull();
      const press = (target: Element) => {
        for (const type of ["pointerdown", "pointerup"]) {
          target.dispatchEvent(
            new PointerEvent(type, { bubbles: true, composed: true, isPrimary: true }),
          );
        }
      };
      press(panel(view.document)!);
      press(document.body);
      await settle(frame);
      expect(panel(view.document)).not.toBeNull();
      press(popups);
      await expect.poll(() => panel(view.document)).toBeNull();
    } finally {
      await act(async () => useThreadPopoutStore.setState({ popouts: [], workingKey: null }));
    }
  });
});

describe("files dragged over a toast", () => {
  /** A real OS-style drag, which Chromium hit-tests, at a point in this test's frame. */
  async function drag(type: "dragEnter" | "dragOver" | "drop" | "dragCancel", at: DOMRect) {
    const frame = window.frameElement!.getBoundingClientRect();
    const scale = frame.width / window.innerWidth;
    await cdp().send("Input.dispatchDragEvent", {
      type,
      x: frame.x + (at.x + at.width / 2) * scale,
      y: frame.y + (at.y + at.height / 2) * scale,
      data: { items: [], files: ["/synthetic/screenshot.png"], dragOperationsMask: 1 },
    });
  }
  function chatUnderToasts() {
    const chat = place("div", "inset:0;");
    const host = { setDragActive: vi.fn(), addFiles: vi.fn(), addFolders: vi.fn() };
    const handlers = makeWorkspaceFileDropHandlers(host);
    const on = (type: string, handler: (event: never) => void) =>
      chat.addEventListener(type, handler as unknown as EventListener);
    on("dragenter", handlers.onDragEnter);
    on("dragover", handlers.onDragOver);
    on("dragleave", handlers.onDragLeave);
    on("drop", handlers.onDrop);
    return { chat, host };
  }
  const viewport = () => document.querySelector('[data-slot="toast-viewport"]')!;
  const hit = (at: DOMRect) =>
    document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2)!;

  it("drops them on the chat underneath, then takes the pointer again", async () => {
    await using _fixture = await setupTest();
    const { chat, host } = chatUnderToasts();
    using _chat = chat;
    await addNotice();
    await expandNotice();
    await settle();
    const at = panel()!.getBoundingClientRect();
    expect(viewport().contains(hit(at))).toBe(true);
    await drag("dragEnter", at);
    await drag("dragOver", at);
    await drag("dragOver", at);
    await expect.poll(() => host.setDragActive.mock.lastCall).toEqual([true]);
    expect(hit(at)).toBe(chat);
    await drag("drop", at);
    await expect.poll(() => host.setDragActive.mock.lastCall).toEqual([false]);
    expect(host.addFiles.mock.calls.flat(2)).toMatchObject([{ name: "screenshot.png" }]);
    expect(viewport().contains(hit(at))).toBe(true);
    expect(panel()).not.toBeNull();
  });

  it("clears after a cancelled drag, a drag out of the window and a silent end", async () => {
    await using _fixture = await setupTest();
    await addNotice();
    const marked = () => viewport().hasAttribute("data-file-drag");
    const fire = (type: string, types: string[] = ["Files"]) => {
      const event = new DragEvent(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: { types } });
      document.body.dispatchEvent(event);
    };
    fire("dragenter", ["text/plain"]);
    expect(marked()).toBe(false);
    for (const end of ["dragend", "dragleave", "drop"]) {
      fire("dragover");
      expect(marked()).toBe(true);
      fire(end);
      expect(marked(), end).toBe(false);
    }
    fire("dragenter");
    document.body.dispatchEvent(
      new DragEvent("dragleave", { bubbles: true, relatedTarget: closeButton() }),
    );
    expect(marked()).toBe(true);
    document.body.dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
    expect(marked()).toBe(false);
  });
});
