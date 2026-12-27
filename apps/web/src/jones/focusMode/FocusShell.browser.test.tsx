/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRouteModal } from "../../components/AppRouteModal";
import { AppSidebarLayout } from "../../components/AppSidebarLayout";
import { ChatRightPanel } from "../../components/chat/ChatRightPanel";
import { RightPanelMaximizeControl } from "../../components/chat/PanelLayoutControls";
import { THREAD_SIDEBAR_WIDTH_STORAGE_KEY } from "../../components/threadSidebarWidth";
import { CommandDialog, CommandDialogPopup } from "../../components/ui/command";
import { Dialog, DialogPopup } from "../../components/ui/dialog";
import { PortalContainerContext } from "../../components/ui/portal-container";
import { useRightPanelSheetLayout } from "../../hooks/useRightPanelSheetLayout";
import { createPopoutContainer } from "../../threadPopoutStore";
import { act, render } from "../../../test/render";
import { useReportFocusRightPanel } from "./FocusModeLayoutContext";
import { FocusShell } from "./FocusShell";
import {
  resetFocusDisplayCacheForTests,
  type FocusDisplayBridge,
  type FocusDisplayInfo,
} from "./focusDisplayBridge";
import { FOCUS_MODE_PREFERENCES_KEY, writeFocusModePreferences } from "./focusModePreferences";
import { toggleFocusMode, useFocusModeSessionStore } from "./focusModeSession";
import type { FocusModeLayoutPreference } from "./resolveFocusLayout";
import { FOCUS_SIDEBAR_WIDTH_STORAGE_KEY } from "./useFocusSidebarLayout";

// The thread list is its own feature; the sidebar chrome around it is real.
vi.mock("../../components/Sidebar", () => ({
  default: () => <div data-testid="thread-list" />,
}));

const SIDEBAR_OPEN_STORAGE_KEY = "chat_thread_sidebar_open";
const PANEL_WIDTH_STORAGE_KEY = "t3code:preview-panel-width:focus-test";
const WINDOWED_SIDEBAR_WIDTH = 256;

let mounts = 0;

function Workspace(props: {
  readonly panelOpen: boolean;
  readonly maximized: boolean;
  readonly onCloseSheet?: () => void;
}) {
  const sheet = useRightPanelSheetLayout();
  const [row, setRow] = useState<HTMLDivElement | null>(null);
  // Mounted only to count remounts across Focus Mode toggles.
  const [counted] = useState(() => {
    mounts += 1;
    return mounts;
  });
  // Reports like ChatView does: the panel's placement, for the shell's grid.
  useReportFocusRightPanel({
    enabled: true,
    occupied: props.panelOpen && !props.maximized,
    maximized: props.panelOpen && props.maximized,
  });
  const noop = () => {};
  return (
    <div
      ref={setRow}
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
      data-mount-count={counted}
      data-testid="workspace-row"
    >
      <div
        className={props.maximized ? "w-0 flex-none" : "min-w-0 flex-1"}
        data-testid="chat-column"
      />
      {props.panelOpen ? (
        <ChatRightPanel
          sheet={sheet && !props.maximized}
          layoutControls={
            <RightPanelMaximizeControl maximized={false} onToggle={noop} shortcutLabel={null} />
          }
          maximized={props.maximized}
          workspaceLayoutElement={row}
          widthStorageKey={PANEL_WIDTH_STORAGE_KEY}
          sheetAnimationDurationMs={0}
          onCloseSheet={props.onCloseSheet ?? noop}
          open
          keybindings={[]}
          getShortcutContext={() => ({
            terminalFocus: false,
            terminalOpen: false,
            previewFocus: false,
            previewOpen: true,
            isWeb: true,
            isDesktop: false,
          })}
          surfaces={[{ id: "diff", kind: "diff" }]}
          environmentId={EnvironmentId.make("environment-local")}
          threadRef={scopeThreadRef(
            EnvironmentId.make("environment-local"),
            ThreadId.make("thread-focus"),
          )}
          activeSurfaceId="diff"
          pendingSurfaceIds={new Set()}
          terminalLabelsById={new Map()}
          onActivate={noop}
          onCloseSurface={noop}
          onCloseSelectedSurfaces={noop}
          onCloseOtherSurfaces={noop}
          onCloseSurfacesToRight={noop}
          onCloseAllSurfaces={noop}
          onCopyFilePath={noop}
          onAddBrowser={noop}
          onAddBrowserInProfile={noop}
          onAddTerminal={noop}
          onAddDiff={noop}
          onAddFiles={noop}
          onAddPullRequest={noop}
          onAddPullRequests={noop}
          onAddDevice={noop}
          browserAvailable
          terminalAvailable
          diffAvailable
          filesAvailable
          pullRequestAvailable
          pullRequestsAvailable
          deviceAvailable
        >
          <div data-testid="panel-content" />
        </ChatRightPanel>
      ) : null}
    </div>
  );
}

function App(props: { readonly panelOpen: boolean; readonly maximized: boolean }) {
  return (
    <FocusShell>
      <AppSidebarLayout>
        <Workspace panelOpen={props.panelOpen} maximized={props.maximized} />
      </AppSidebarLayout>
    </FocusShell>
  );
}

function rect(selector: string) {
  const element = document.querySelector(selector);
  if (!element) throw new Error(`No element matches ${selector}`);
  const { left, top, width, height, right } = element.getBoundingClientRect();
  return { left, top, width, height, right };
}

const chatColumn = () => rect('[data-testid="chat-column"]');
const rightPanel = () => rect('[data-preview-panel-mode="inline"]');
const sidebar = () => rect('[data-slot="sidebar-container"]');

async function setViewport(width: number) {
  await page.viewport(width, 900);
  await expect.poll(() => window.innerWidth).toBe(width);
}

function resetState() {
  localStorage.removeItem(FOCUS_MODE_PREFERENCES_KEY);
  localStorage.removeItem(FOCUS_SIDEBAR_WIDTH_STORAGE_KEY);
  localStorage.removeItem(PANEL_WIDTH_STORAGE_KEY);
  localStorage.removeItem(SIDEBAR_OPEN_STORAGE_KEY);
  localStorage.setItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, String(WINDOWED_SIDEBAR_WIDTH));
  useFocusModeSessionStore.setState({
    windowFullscreen: false,
    fullscreenOverride: null,
    activeArrangement: null,
  });
  delete (window as unknown as Record<string, unknown>).jonesFocusDisplay;
  resetFocusDisplayCacheForTests();
}

/** Sets up preferences and viewport for one test, and restores everything when disposed. */
async function focusFixture(options: {
  readonly viewport: number;
  readonly manual?: boolean;
  readonly layout?: FocusModeLayoutPreference;
}) {
  const original = { width: window.innerWidth, height: window.innerHeight };
  mounts = 0;
  resetState();
  if (options.manual === true || options.layout !== undefined) {
    writeFocusModePreferences({
      ...(options.manual === true ? { manualFocusModeEnabled: true } : {}),
      ...(options.layout === undefined ? {} : { focusModeLayout: options.layout }),
    });
  }
  await setViewport(options.viewport);
  return {
    async [Symbol.asyncDispose]() {
      resetState();
      localStorage.removeItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY);
      await page.viewport(original.width, original.height);
    },
  };
}

function PlacementReporter({
  enabled = true,
  maximized = false,
}: {
  readonly enabled?: boolean;
  readonly maximized?: boolean;
}) {
  useReportFocusRightPanel({ enabled, occupied: !maximized, maximized });
  return null;
}

const placement = () =>
  document.querySelector("[data-focus-core]")?.getAttribute("data-focus-right-panel");

describe("FocusShell layout", () => {
  it.each(["Settings", "Command palette", "Pop-out dialog"])(
    "keeps focus in %s when the right panel changes layout",
    async (name) => {
      await using _fixture = await focusFixture({ viewport: 1200 });
      const popups = name === "Pop-out dialog" ? createPopoutContainer(document) : undefined;
      using _popups = { [Symbol.dispose]: () => popups?.remove() };
      const onCloseSheet = vi.fn();
      const panel = <Workspace panelOpen maximized={false} onCloseSheet={onCloseSheet} />;
      const fields = (
        <>
          <input aria-label="Search" />
          <button type="button">Next</button>
        </>
      );
      const dialog =
        name === "Settings" ? (
          <AppRouteModal label={name}>{fields}</AppRouteModal>
        ) : popups ? (
          <Dialog defaultOpen>
            <DialogPopup aria-label={name} showCloseButton={false}>
              {fields}
            </DialogPopup>
          </Dialog>
        ) : (
          <CommandDialog defaultOpen>
            <CommandDialogPopup aria-label={name}>{fields}</CommandDialogPopup>
          </CommandDialog>
        );
      const view = (open: boolean) => (
        <PortalContainerContext value={popups}>
          <button type="button">Chat</button>
          <button type="button">Send</button>
          {panel}
          {open && dialog}
        </PortalContainerContext>
      );
      await using screen = await render(view(false));
      await page.getByRole("button", { name: "Chat" }).click();
      await screen.rerender(view(true));
      const popup = page.getByRole("dialog", { name });
      const input = page.getByRole("textbox", { name: "Search" });
      const next = page.getByRole("button", { name: "Next" });
      await input.fill("text");

      await setViewport(900);
      await expect
        .poll(() => document.querySelector('[data-preview-panel-mode="sheet"]'))
        .toBeTruthy();
      await expect.element(input).toHaveFocus();
      await userEvent.tab();
      expect(popup.element().closest('[aria-hidden="true"], [inert]')).toBeNull();
      await expect.element(next).toHaveFocus();
      await userEvent.tab();
      await expect.element(input).toHaveFocus();

      await userEvent.keyboard("{Escape}");
      await expect.element(popup).not.toBeInTheDocument();
      expect(onCloseSheet).not.toHaveBeenCalled();
      const sheet = page.getByRole("dialog", { name: "Workspace panel" });
      await expect.element(sheet).toHaveFocus();
      await userEvent.tab();
      expect(sheet.element().querySelector("button:focus")).not.toBeNull();

      await screen.rerender(view(false));
      await screen.rerender(view(true));
      await input.fill("text");
      await setViewport(1200);
      await expect
        .poll(() => document.querySelector('[data-preview-panel-mode="inline"]'))
        .toBeTruthy();
      await expect.element(input).toHaveFocus();
      await userEvent.tab();
      await expect.element(next).toHaveFocus();
    },
  );

  it.each(["gutter", "maximized"] as const)(
    "keeps the main reporter's %s placement when a disabled reporter unmounts",
    async (expected) => {
      await using _fixture = await focusFixture({ viewport: 1512, manual: true });
      const app = (embedded: boolean) => (
        <FocusShell>
          {embedded ? <PlacementReporter enabled={false} /> : null}
          <PlacementReporter maximized={expected === "maximized"} />
        </FocusShell>
      );
      await using screen = await render(app(true));
      expect(placement()).toBe(expected);
      await screen.rerender(app(false));
      expect(placement()).toBe(expected);
      await screen.rerender(app(true));
      expect(placement()).toBe(expected);
    },
  );

  it("ignores an outgoing reporter's cleanup after its replacement reports", async () => {
    await using _fixture = await focusFixture({ viewport: 1512, manual: true });
    const app = (old: boolean, replacement: boolean) => (
      <FocusShell>
        {old ? <PlacementReporter key="outgoing" /> : null}
        {replacement ? <PlacementReporter key="incoming" maximized /> : null}
      </FocusShell>
    );
    await using screen = await render(app(true, false));
    expect(placement()).toBe("gutter");
    await screen.rerender(app(true, true));
    expect(placement()).toBe("maximized");
    await screen.rerender(app(false, true));
    expect(placement()).toBe("maximized");
    await screen.rerender(app(false, false));
    expect(placement()).toBe("none");
  });

  it.each([
    {
      viewport: 1512,
      layout: "centered" as const,
      left: 453,
      core: 605,
      right: 454,
      sidebarWidth: 245,
    },
    {
      viewport: 1920,
      layout: "auto" as const,
      left: 576,
      core: 768,
      right: 576,
      sidebarWidth: 256,
    },
  ])(
    "centers the workspace at $viewport px ($layout) and anchors the sidebar to it",
    async ({ viewport, layout, left, core, right, sidebarWidth }) => {
      await using _fixture = await focusFixture({ viewport, manual: true, layout });
      await using _screen = await render(<App panelOpen={false} maximized={false} />, {
        router: "/",
      });
      await expect
        .poll(() => document.querySelector("[data-focus-shell]")?.getAttribute("data-focus-mode"))
        .toBe("active");
      expect(
        document.querySelector("[data-focus-shell]")?.getAttribute("data-focus-arrangement"),
      ).toBe("centered");

      expect(rect('[data-focus-gutter="left"]')).toMatchObject({ left: 0, width: left });
      expect(rect("[data-focus-core]")).toMatchObject({ left, width: core });
      expect(rect('[data-focus-gutter="right"]')).toMatchObject({
        left: left + core,
        width: right,
      });
      // The sidebar's left edge is the gutter's right edge, and it is as wide as the core allows.
      expect(sidebar()).toMatchObject({ left, width: sidebarWidth });
      expect(chatColumn()).toMatchObject({ left: left + sidebarWidth, width: core - sidebarWidth });
      expect(chatColumn().width).toBeGreaterThanOrEqual(360);
      // The windowed width is only capped for display, never rewritten.
      expect(localStorage.getItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY)).toBe(
        String(WINDOWED_SIDEBAR_WIDTH),
      );
    },
  );

  it("left-aligns at 55%/45% with a single right gutter on laptop-sized viewports", async () => {
    await using _fixture = await focusFixture({ viewport: 1512, manual: true });
    await using _screen = await render(<App panelOpen={false} maximized={false} />, {
      router: "/",
    });
    await expect
      .poll(() => document.querySelector("[data-focus-shell]")?.getAttribute("data-focus-mode"))
      .toBe("active");
    expect(
      document.querySelector("[data-focus-shell]")?.getAttribute("data-focus-arrangement"),
    ).toBe("left-aligned");
    expect(document.querySelector('[data-focus-gutter="left"]')).toBeNull();
    expect(rect("[data-focus-core]")).toMatchObject({ left: 0, width: 832 });
    expect(rect('[data-focus-gutter="right"]')).toMatchObject({ left: 832, width: 680 });
    expect(sidebar()).toMatchObject({ left: 0, width: 256 });
    expect(chatColumn()).toMatchObject({ left: 256, width: 576 });
  });

  it("uses left-aligned mode when the desktop bridge reports a built-in laptop display and updates live", async () => {
    await using _fixture = await focusFixture({ viewport: 1920, manual: true });
    let listener: ((info: FocusDisplayInfo) => void) | null = null;
    let current: FocusDisplayInfo = { isLaptopDisplay: true, displayWidth: 1920 };
    const bridge: FocusDisplayBridge = {
      getDisplayInfo: () => current,
      onDisplayInfoChange: (cb) => {
        listener = cb;
        return () => {
          listener = null;
        };
      },
    };
    (window as unknown as Record<string, unknown>).jonesFocusDisplay = bridge;
    resetFocusDisplayCacheForTests();

    await using _screen = await render(<App panelOpen={false} maximized={false} />, {
      router: "/",
    });
    await expect
      .poll(() =>
        document.querySelector("[data-focus-shell]")?.getAttribute("data-focus-arrangement"),
      )
      .toBe("left-aligned");
    expect(document.querySelector('[data-focus-gutter="left"]')).toBeNull();
    expect(rect("[data-focus-core]")).toMatchObject({ left: 0, width: 1056 });
    expect(rect('[data-focus-gutter="right"]')).toMatchObject({ left: 1056, width: 864 });

    // Moving the window onto an external monitor switches live to centered three-column Focus Mode.
    current = { isLaptopDisplay: false, displayWidth: 1920 };
    await act(() => {
      listener?.(current);
    });
    await expect
      .poll(() =>
        document.querySelector("[data-focus-shell]")?.getAttribute("data-focus-arrangement"),
      )
      .toBe("centered");
    expect(rect('[data-focus-gutter="left"]')).toMatchObject({ left: 0, width: 576 });
    expect(rect("[data-focus-core]")).toMatchObject({ left: 576, width: 768 });
    expect(rect('[data-focus-gutter="right"]')).toMatchObject({ left: 1344, width: 576 });
  });

  it.each([1512, 1920])(
    "keeps the chat column exactly where it is while the right panel opens in the gutter at %i px",
    async (viewport) => {
      await using _fixture = await focusFixture({ viewport, manual: true });
      await using screen = await render(<App panelOpen={false} maximized={false} />, {
        router: "/",
      });
      await expect
        .poll(() => document.querySelector("[data-focus-shell]")?.getAttribute("data-focus-mode"))
        .toBe("active");
      const closed = chatColumn();
      const core = rect("[data-focus-core]");
      const gutter = rect('[data-focus-gutter="right"]');
      const mountCountBefore = document
        .querySelector("[data-testid=workspace-row]")
        ?.getAttribute("data-mount-count");

      await act(async () => {
        await screen.rerender(<App panelOpen maximized={false} />);
      });
      await expect.poll(() => document.querySelector("[data-preview-panel-mode]")).not.toBeNull();

      // The chat column did not move or resize by a pixel.
      await expect.poll(chatColumn).toEqual(closed);
      // The panel is the right gutter: same left edge, same width, flush with the window.
      expect(rightPanel()).toMatchObject({ left: gutter.left, width: gutter.width });
      expect(rightPanel().right).toBe(viewport);
      // The workspace spans the gutter's track, so the gutter itself yields.
      expect(rect("[data-focus-core]")).toMatchObject({
        left: core.left,
        width: core.width + gutter.width,
      });
      expect(document.querySelector<HTMLElement>('[data-focus-gutter="right"]')?.hidden).toBe(true);
      // Same panel host: the thread view was not remounted.
      expect(
        document.querySelector("[data-testid=workspace-row]")?.getAttribute("data-mount-count"),
      ).toBe(mountCountBefore);
      // The width is fixed by the layout: no drag handle, and the stored width is untouched.
      expect(
        document.querySelector('[data-preview-panel-mode="inline"] > [role="separator"]'),
      ).not.toBeNull();
      expect(
        getComputedStyle(
          document.querySelector('[data-preview-panel-mode="inline"] > [role="separator"]')!,
        ).display,
      ).toBe("none");
      expect(localStorage.getItem(PANEL_WIDTH_STORAGE_KEY)).toBeNull();

      await act(async () => {
        await screen.rerender(<App panelOpen={false} maximized={false} />);
      });
      await expect.poll(() => document.querySelector("[data-preview-panel-mode]")).toBeNull();
      await expect.poll(chatColumn).toEqual(closed);
      expect(rect("[data-focus-core]")).toEqual(core);
      expect(document.querySelector<HTMLElement>('[data-focus-gutter="right"]')?.hidden).toBe(
        false,
      );
    },
  );

  it("maximizes across all three tracks and restores cleanly in centered mode", async () => {
    await using _fixture = await focusFixture({ viewport: 1512, manual: true, layout: "centered" });
    await using screen = await render(<App panelOpen maximized={false} />, { router: "/" });
    await expect.poll(() => document.querySelector("[data-preview-panel-mode]")).not.toBeNull();
    await expect.poll(() => rightPanel().width).toBe(454);
    const beforeChat = chatColumn();
    const beforeSidebar = sidebar();

    await act(async () => {
      await screen.rerender(<App panelOpen maximized />);
    });
    await expect.poll(() => rect("[data-focus-core]").width).toBe(1512);
    expect(rect("[data-focus-core]").left).toBe(0);
    expect(document.querySelector<HTMLElement>('[data-focus-gutter="left"]')?.hidden).toBe(true);
    expect(document.querySelector<HTMLElement>('[data-focus-gutter="right"]')?.hidden).toBe(true);
    // The sidebar follows the workspace to the window edge; the panel fills the rest.
    expect(sidebar().left).toBe(0);
    expect(rightPanel()).toMatchObject({ left: sidebar().width, right: 1512 });
    expect(chatColumn().width).toBe(0);

    await act(async () => {
      await screen.rerender(<App panelOpen maximized={false} />);
    });
    await expect.poll(() => rect("[data-focus-core]").left).toBe(453);
    await expect.poll(chatColumn).toEqual(beforeChat);
    expect(sidebar()).toMatchObject({ left: beforeSidebar.left, width: beforeSidebar.width });
    expect(rightPanel().width).toBe(454);
  });

  it("maximizes across both tracks and restores cleanly in left-aligned mode", async () => {
    await using _fixture = await focusFixture({ viewport: 1512, manual: true });
    await using screen = await render(<App panelOpen maximized={false} />, { router: "/" });
    await expect.poll(() => document.querySelector("[data-preview-panel-mode]")).not.toBeNull();
    await expect.poll(() => rightPanel().width).toBe(680);
    const beforeChat = chatColumn();
    const beforeSidebar = sidebar();

    await act(async () => {
      await screen.rerender(<App panelOpen maximized />);
    });
    await expect.poll(() => rect("[data-focus-core]").width).toBe(1512);
    expect(rect("[data-focus-core]").left).toBe(0);
    expect(document.querySelector('[data-focus-gutter="left"]')).toBeNull();
    expect(document.querySelector<HTMLElement>('[data-focus-gutter="right"]')?.hidden).toBe(true);
    expect(rightPanel()).toMatchObject({ left: sidebar().width, right: 1512 });
    expect(chatColumn().width).toBe(0);

    await act(async () => {
      await screen.rerender(<App panelOpen maximized={false} />);
    });
    await expect.poll(() => rightPanel().width).toBe(680);
    await expect.poll(chatColumn).toEqual(beforeChat);
    expect(sidebar()).toMatchObject({ left: beforeSidebar.left, width: beforeSidebar.width });
  });

  it("is layout-neutral when off, and toggling does not remount the app", async () => {
    await using _fixture = await focusFixture({ viewport: 1512 });
    await using _screen = await render(<App panelOpen={false} maximized={false} />, {
      router: "/",
    });
    await expect
      .poll(() => document.querySelector("[data-focus-shell]")?.getAttribute("data-focus-mode"))
      .toBe("off");
    expect(getComputedStyle(document.querySelector("[data-focus-shell]")!).display).toBe(
      "contents",
    );
    expect(document.querySelector("[data-focus-gutter]")).toBeNull();
    expect(sidebar()).toMatchObject({ left: 0, width: WINDOWED_SIDEBAR_WIDTH });
    expect(chatColumn()).toMatchObject({
      left: WINDOWED_SIDEBAR_WIDTH,
      width: 1512 - WINDOWED_SIDEBAR_WIDTH,
    });

    await act(async () => {
      toggleFocusMode();
    });
    await expect
      .poll(() => document.querySelector("[data-focus-shell]")?.getAttribute("data-focus-mode"))
      .toBe("active");
    expect(
      document.querySelector("[data-testid=workspace-row]")?.getAttribute("data-mount-count"),
    ).toBe("1");

    await act(async () => {
      toggleFocusMode();
    });
    await expect
      .poll(() => document.querySelector("[data-focus-shell]")?.getAttribute("data-focus-mode"))
      .toBe("off");
    expect(mounts).toBe(1);
    expect(sidebar()).toMatchObject({ left: 0, width: WINDOWED_SIDEBAR_WIDTH });
  });

  it("falls back to the normal layout in a window narrower than 1200px and returns when widened", async () => {
    await using _fixture = await focusFixture({ viewport: 1100, manual: true });
    await using _screen = await render(<App panelOpen={false} maximized={false} />, {
      router: "/",
    });
    await expect
      .poll(() => document.querySelector("[data-focus-shell]")?.getAttribute("data-focus-mode"))
      .toBe("off");
    expect(sidebar().left).toBe(0);

    await setViewport(1512);
    await expect
      .poll(() => document.querySelector("[data-focus-shell]")?.getAttribute("data-focus-mode"))
      .toBe("active");
    expect(
      document.querySelector("[data-focus-shell]")?.getAttribute("data-focus-arrangement"),
    ).toBe("left-aligned");
    expect(sidebar().left).toBe(0);
    expect(rect('[data-focus-gutter="right"]').width).toBe(680);

    await setViewport(1920);
    await expect
      .poll(() =>
        document.querySelector("[data-focus-shell]")?.getAttribute("data-focus-arrangement"),
      )
      .toBe("centered");
    expect(sidebar().left).toBe(576);
  });

  it("keeps the sidebar anchored to the workspace when it is collapsed and restored", async () => {
    await using _fixture = await focusFixture({ viewport: 1512, manual: true, layout: "centered" });
    await using _screen = await render(<App panelOpen={false} maximized={false} />, {
      router: "/",
    });
    await expect.poll(() => sidebar().left).toBe(453);

    await page.getByRole("button", { name: "Toggle main sidebar" }).click();
    // Collapsed, it parks just outside the workspace, under the gutter, not in the window's margin.
    await expect.poll(() => sidebar().right).toBe(453);
    expect(chatColumn().left).toBe(453);
    expect(chatColumn().width).toBe(605);

    await page.getByRole("button", { name: "Toggle main sidebar" }).click();
    await expect.poll(() => sidebar().left).toBe(453);
  });

  it("saves a Focus Mode sidebar drag apart from the windowed width", async () => {
    await using _fixture = await focusFixture({ viewport: 1920, manual: true });
    await using _screen = await render(<App panelOpen={false} maximized={false} />, {
      router: "/",
    });
    await expect.poll(() => sidebar().width).toBe(256);
    // A synthetic pointer has no live pointer to capture, so capture is stubbed; the drag logic
    // under test reads only the pointer positions.
    const setPointerCapture = vi
      .spyOn(HTMLElement.prototype, "setPointerCapture")
      .mockImplementation(() => {});
    try {
      const rail = document.querySelector('[data-slot="sidebar-rail"]');
      if (!rail) throw new Error("Missing sidebar rail");
      const startX = rail.getBoundingClientRect().left + 8;
      const pointer = (type: string, clientX: number) =>
        rail.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: 1,
            pointerType: "mouse",
            isPrimary: true,
            button: 0,
            clientX,
            clientY: 300,
          }),
        );
      await act(async () => {
        pointer("pointerdown", startX);
        pointer("pointermove", startX + 40);
      });
      // The drag resizes the sidebar live; release only once that has landed.
      await expect.poll(() => sidebar().width).toBe(296);
      await act(async () => {
        pointer("pointerup", startX + 40);
      });
    } finally {
      setPointerCapture.mockRestore();
    }

    await expect.poll(() => sidebar().width).toBe(296);
    // Measured from the workspace's edge, not the window's.
    expect(sidebar().left).toBe(576);
    expect(localStorage.getItem(FOCUS_SIDEBAR_WIDTH_STORAGE_KEY)).toBe("296");
    expect(localStorage.getItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY)).toBe(
      String(WINDOWED_SIDEBAR_WIDTH),
    );
  });
});
