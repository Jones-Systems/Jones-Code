/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppSidebarLayout } from "../../components/AppSidebarLayout";
import {
  BackgroundThreadContext,
  HiddenThreadContext,
} from "../../components/chat/backgroundThread";
import { PreviewPanelShell } from "../../components/preview/PreviewPanelShell";
import { THREAD_SIDEBAR_WIDTH_STORAGE_KEY } from "../../components/threadSidebarWidth";
import { ToastProvider, toastManager } from "../../components/ui/toast";
import { act, render } from "../../../test/render";
import { AttentionNotificationDock } from "../attentionNotifications/AttentionNotificationDock";
import { usePopoutSlotStore } from "../popoutThreads/popoutSlotStore";
import { FocusShell } from "./FocusShell";
import { FOCUS_MODE_PREFERENCES_KEY, writeFocusModePreferences } from "./focusModePreferences";
import { useFocusModeSessionStore } from "./focusModeSession";
import {
  MAIN_LEFT_INSET_PROPERTY,
  MAIN_RIGHT_INSET_PROPERTY,
  setMainWorkspaceInsets,
} from "./mainWorkspaceInsets";

vi.mock("../../components/Sidebar", () => ({
  default: () => <div data-testid="thread-list" />,
}));
vi.mock("../popoutThreads/useMainThreadRef", () => ({ useMainThreadRef: () => null }));
vi.mock("../popoutThreads/PopoutThreadPane", () => ({
  PopoutThreadPane: (props: { readonly slot: string }) => (
    <section className="flex min-h-0 flex-1 flex-col" data-testid={`pane-${props.slot}`} />
  ),
  PopoutParkedPane: () => null,
}));

const VIEWPORT = 1512;
const SIDEBAR_OPEN_STORAGE_KEY = "chat_thread_sidebar_open";
const PANEL_WIDTH_STORAGE_KEY = "test:main-workspace-overlays-panel-width";
const ENVIRONMENT = EnvironmentId.make("environment-local");
const threadRef = (id: string) => scopeThreadRef(ENVIRONMENT, ThreadId.make(id));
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
const rightGap = (selector: string) => Math.round(window.innerWidth - rectOf(selector).right);
const rootProperty = (name: string) => document.documentElement.style.getPropertyValue(name);

async function overlayFixture(viewport: number) {
  const original = { width: window.innerWidth, height: window.innerHeight };
  const reset = () => {
    setMainWorkspaceInsets("focus-mode", null);
    setMainWorkspaceInsets("windowed-popout-dock", null);
    setMainWorkspaceInsets("sidebar", null);
    localStorage.removeItem(FOCUS_MODE_PREFERENCES_KEY);
    localStorage.removeItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY);
    localStorage.removeItem(SIDEBAR_OPEN_STORAGE_KEY);
    localStorage.removeItem(PANEL_WIDTH_STORAGE_KEY);
    usePopoutSlotStore.setState({ left: null, right: null });
    useFocusModeSessionStore.setState({ windowFullscreen: false, fullscreenOverride: null });
    for (const id of shownToasts.splice(0)) toastManager.close(id);
  };
  reset();
  await page.viewport(viewport, 900);
  await expect.poll(() => window.innerWidth).toBe(viewport);
  return {
    async [Symbol.asyncDispose]() {
      reset();
      await page.viewport(original.width, original.height);
    },
  };
}

function Overlays() {
  return (
    <ToastProvider>
      <AttentionNotificationDock
        entries={[]}
        surface="dock"
        tombstones={[{ key: "answered", title: "Answered thread", text: "draft" }]}
        onOpenThread={vi.fn()}
        onHide={vi.fn()}
      />
    </ToastProvider>
  );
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

  it("keeps toasts and input requests in the main panel across inline right-panel open, resize, maximize, and close", async () => {
    await using _fixture = await overlayFixture(1280);
    localStorage.setItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, "256");
    showToast("Inline panel notice");

    const view = (props: { readonly open: boolean; readonly maximized?: boolean }) => (
      <>
        <Overlays />
        <FocusShell>
          <AppSidebarLayout>
            <div className="flex h-dvh min-h-0 min-w-0 flex-1 overflow-hidden">
              <div
                className={props.maximized ? "w-0 flex-none" : "min-w-0 flex-1"}
                data-testid="main-column"
              />
              <PreviewPanelShell
                mode="inline"
                open={props.open}
                maximized={props.maximized ?? false}
                defaultWidth={540}
                widthStorageKey={PANEL_WIDTH_STORAGE_KEY}
              >
                <div data-testid="right-panel-body" />
              </PreviewPanelShell>
            </div>
          </AppSidebarLayout>
        </FocusShell>
      </>
    );

    await using screen = await render(view({ open: false }));
    await expect.element(page.getByText("Inline panel notice")).toBeVisible();

    const dock = '[data-slot="attention-dock"]';
    const toast = '[data-slot="toast-viewport"]';
    const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    const toastInset = rightGap(toast);

    // Closed inline panel contributes no right inset, even though its collapsed border remains mounted.
    expect(rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe("");
    expect(rootProperty(MAIN_LEFT_INSET_PROPERTY)).toBe("256px");
    expect(rightGap(dock)).toBe(rem);

    // Opening the inline panel keeps both overlays inside the main column beside it.
    await screen.rerender(view({ open: true }));
    await expect.poll(() => rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe("540px");
    expect(rectOf(dock).right).toBeLessThanOrEqual(rectOf('[data-testid="main-column"]').right);
    expect(rectOf(toast).right).toBeLessThanOrEqual(rectOf('[data-testid="main-column"]').right);
    expect(rightGap(dock)).toBe(rem + 540);
    expect(rightGap(toast)).toBe(toastInset + 540);

    // Dragging the panel wider moves overlays with the divider and caps them at the sidebar border.
    const handle = screen.getByRole("separator").element();
    using _capture = vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
    const pointer = { bubbles: true, pointerId: 1, button: 0 };
    await act(() => {
      handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 740 }));
      handle.dispatchEvent(new PointerEvent("pointermove", { ...pointer, clientX: 620 }));
    });
    await expect.poll(() => rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe("660px");
    const narrowMain = rectOf('[data-testid="main-column"]');
    expect(narrowMain.width).toBe(1280 - 256 - 660);
    expect(rectOf(dock).right).toBeLessThanOrEqual(narrowMain.right);
    expect(rectOf(dock).left).toBeGreaterThanOrEqual(narrowMain.left);
    expect(rectOf(toast).right).toBeLessThanOrEqual(narrowMain.right);
    expect(rectOf(toast).left).toBeGreaterThanOrEqual(narrowMain.left);
    await act(() => {
      handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 620 }));
    });

    // Maximizing the right panel removes its inset so overlays return to the visible panel.
    await screen.rerender(view({ open: true, maximized: true }));
    await expect.poll(() => rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe("");
    expect(rightGap(dock)).toBe(rem);
    expect(rightGap(toast)).toBe(toastInset);

    // Closing the right panel clears its inset completely.
    await screen.rerender(view({ open: false, maximized: false }));
    await expect.poll(() => rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe("");
    expect(rightGap(dock)).toBe(rem);
  });

  it("stacks an inline right panel with the windowed pop-out dock and updates when either closes", async () => {
    await using _fixture = await overlayFixture(VIEWPORT);
    localStorage.setItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, "256");
    usePopoutSlotStore.getState().openThreadInSlot("left", threadRef("thread-popout"));

    const view = (panelOpen: boolean) => (
      <FocusShell>
        <AppSidebarLayout>
          <div className="flex h-dvh min-h-0 min-w-0 flex-1 overflow-hidden">
            <div className="min-w-0 flex-1" data-testid="main-column" />
            <PreviewPanelShell
              mode="inline"
              open={panelOpen}
              defaultWidth={400}
              widthStorageKey={PANEL_WIDTH_STORAGE_KEY}
            >
              <div />
            </PreviewPanelShell>
          </div>
        </AppSidebarLayout>
      </FocusShell>
    );

    await using screen = await render(view(true));
    const popoutWidth = () => rectOf("[data-jones-popout-dock]").width;
    await expect
      .poll(() => rootProperty(MAIN_RIGHT_INSET_PROPERTY))
      .toBe(`${Math.round(popoutWidth() + 400)}px`);

    // Closing the windowed pop-out dock shifts the right panel right and drops the inset to 400px.
    await act(() => {
      usePopoutSlotStore.setState({ left: null, right: null });
    });
    await expect.poll(() => rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe("400px");

    // Reopening the dock and closing the right panel leaves only the dock's inset.
    await act(() => {
      usePopoutSlotStore.getState().openThreadInSlot("left", threadRef("thread-popout"));
    });
    await screen.rerender(view(false));
    await expect.poll(() => rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe(`${popoutWidth()}px`);
  });

  it("ignores inline right panels mounted inside kept-alive background or hidden threads", async () => {
    await using _fixture = await overlayFixture(1280);

    await using _screen = await render(
      <div className="flex h-dvh w-screen">
        <div className="flex-1" />
        <BackgroundThreadContext value>
          <PreviewPanelShell mode="inline" open defaultWidth={500}>
            <div />
          </PreviewPanelShell>
        </BackgroundThreadContext>
        <HiddenThreadContext value>
          <PreviewPanelShell mode="inline" open defaultWidth={500}>
            <div />
          </PreviewPanelShell>
        </HiddenThreadContext>
      </div>,
    );

    expect(rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe("");
  });

  it("adds an inline panel inside Focus Mode's core without double-counting the right gutter", async () => {
    await using _fixture = await overlayFixture(VIEWPORT);
    localStorage.setItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, "256");
    writeFocusModePreferences({ manualFocusModeEnabled: true });

    await using _screen = await render(
      <FocusShell>
        <AppSidebarLayout>
          <div className="flex h-dvh min-h-0 min-w-0 flex-1 overflow-hidden">
            <div className="min-w-0 flex-1" data-testid="main-column" />
            <PreviewPanelShell
              mode="inline"
              open
              defaultWidth={360}
              widthStorageKey={PANEL_WIDTH_STORAGE_KEY}
            >
              <div />
            </PreviewPanelShell>
          </div>
        </AppSidebarLayout>
      </FocusShell>,
    );

    const rightGutter = rectOf('[data-focus-gutter="right"]').width;
    expect(rightGutter).toBeGreaterThan(0);
    await expect.poll(() => rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe(`${rightGutter + 360}px`);
  });
});
