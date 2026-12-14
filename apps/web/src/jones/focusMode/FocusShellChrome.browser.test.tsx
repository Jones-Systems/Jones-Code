/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { THREAD_SIDEBAR_WIDTH_STORAGE_KEY } from "../../components/threadSidebarWidth";
import { render } from "../../../test/render";
import { usePopoutSlotStore } from "../popoutThreads/popoutSlotStore";
import { WindowedPopoutDock } from "../popoutThreads/WindowedPopoutDock";
import { FocusShell } from "./FocusShell";
import { FOCUS_MODE_PREFERENCES_KEY, writeFocusModePreferences } from "./focusModePreferences";
import { useFocusModeSessionStore } from "./focusModeSession";
import {
  MAIN_LEFT_INSET_PROPERTY,
  MAIN_RIGHT_INSET_PROPERTY,
  setMainWorkspaceInsets,
} from "./mainWorkspaceInsets";

// The desktop app's window chrome: empty gutters keep a strip to drag the window by.
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  isElectron: true,
}));
vi.mock("../popoutThreads/useMainThreadRef", () => ({ useMainThreadRef: () => null }));
// The pane's own chrome is covered by the pop-out tests; here it only has to fill the gutter.
vi.mock("../popoutThreads/PopoutThreadPane", () => ({
  PopoutThreadPane: (props: { readonly slot: string }) => (
    <section className="flex min-h-0 flex-1 flex-col" data-testid={`pane-${props.slot}`}>
      <header data-testid={`pane-header-${props.slot}`} style={{ height: 52 }} />
    </section>
  ),
  PopoutParkedPane: () => null,
}));
vi.mock("../../components/ui/sidebar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../components/ui/sidebar")>()),
  useSidebar: () => ({ isMobile: false, open: true }),
}));

const ENVIRONMENT = EnvironmentId.make("environment-local");
const threadRef = (id: string) => scopeThreadRef(ENVIRONMENT, ThreadId.make(id));

function rootProperty(name: string): string {
  return document.documentElement.style.getPropertyValue(name);
}

function rect(selector: string) {
  const element = document.querySelector(selector);
  if (!element) throw new Error(`No element matches ${selector}`);
  return element.getBoundingClientRect();
}

async function chromeFixture(options: { readonly viewport: number; readonly focus: boolean }) {
  const original = { width: window.innerWidth, height: window.innerHeight };
  const reset = () => {
    localStorage.removeItem(FOCUS_MODE_PREFERENCES_KEY);
    localStorage.removeItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY);
    usePopoutSlotStore.setState({ left: null, right: null });
    useFocusModeSessionStore.setState({ windowFullscreen: false, fullscreenOverride: null });
  };
  reset();
  localStorage.setItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, "256");
  if (options.focus) writeFocusModePreferences({ manualFocusModeEnabled: true });
  await page.viewport(options.viewport, 900);
  await expect.poll(() => window.innerWidth).toBe(options.viewport);
  return {
    async [Symbol.asyncDispose]() {
      reset();
      await page.viewport(original.width, original.height);
    },
  };
}

describe("Focus Mode pop-out chrome", () => {
  it("puts an occupied gutter's pane flush with the window top and keeps a drag strip only on an empty gutter", async () => {
    await using _fixture = await chromeFixture({ viewport: 1920, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", threadRef("thread-left"));
    await using _screen = await render(
      <FocusShell>
        <div data-testid="core" />
      </FocusShell>,
    );

    await expect.poll(() => document.querySelector('[data-testid="pane-left"]')).not.toBeNull();
    expect(document.querySelector('[data-jones-gutter-drag-strip="left"]')).toBeNull();
    expect(rect('[data-testid="pane-header-left"]').top).toBe(0);
    expect(rect('[data-jones-popout-gutter="left"]').top).toBe(0);

    // The empty right gutter is bare window chrome: a strip drags the window above its drop zone.
    const strip = document.querySelector<HTMLElement>('[data-jones-gutter-drag-strip="right"]');
    expect(strip).not.toBeNull();
    expect(strip?.classList.contains("drag-region")).toBe(true);
    expect(rect('[data-jones-popout-gutter-drop="right"]').top).toBe(
      strip!.getBoundingClientRect().bottom,
    );

    // The left gutter tells its pane header where to start, clear of the window controls.
    const gutter = document.querySelector<HTMLElement>('[data-focus-gutter="left"]');
    expect(gutter?.style.getPropertyValue("--jones-popout-header-start")).not.toBe("");
    expect(gutter?.style.getPropertyValue("--jones-popout-header-end")).toBe("0.75rem");
  });

  it("publishes the gutters as the main workspace's insets while Focus Mode is active, and clears them when it ends", async () => {
    await using _fixture = await chromeFixture({ viewport: 1920, focus: true });
    const app = (
      <FocusShell>
        <div data-testid="core" />
      </FocusShell>
    );
    await using screen = await render(app);

    const left = rect('[data-focus-gutter="left"]').width;
    const right = rect('[data-focus-gutter="right"]').width;
    expect(left).toBeGreaterThan(0);
    expect(rootProperty(MAIN_LEFT_INSET_PROPERTY)).toBe(`${left}px`);
    expect(rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe(`${right}px`);

    await screen.unmount();
    expect(rootProperty(MAIN_LEFT_INSET_PROPERTY)).toBe("");
    expect(rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe("");
  });

  it("mounts only the right gutter and publishes only the right inset in left-aligned laptop Focus Mode", async () => {
    await using _fixture = await chromeFixture({ viewport: 1512, focus: true });
    usePopoutSlotStore.getState().openThreadInSlot("left", threadRef("thread-left"));
    await using screen = await render(
      <FocusShell>
        <div data-testid="core" />
      </FocusShell>,
    );

    expect(document.querySelector('[data-focus-gutter="left"]')).toBeNull();
    expect(document.querySelector('[data-testid="pane-left"]')).toBeNull();
    const right = rect('[data-focus-gutter="right"]').width;
    expect(right).toBe(680);
    expect(document.querySelector('[data-jones-gutter-drag-strip="right"]')).not.toBeNull();
    expect(rootProperty(MAIN_LEFT_INSET_PROPERTY)).toBe("");
    expect(rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe("680px");

    await screen.unmount();
    expect(rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe("");
  });

  it("publishes no insets outside Focus Mode", async () => {
    await using _fixture = await chromeFixture({ viewport: 1512, focus: false });
    await using _screen = await render(
      <FocusShell>
        <div data-testid="core" />
      </FocusShell>,
    );
    expect(document.querySelector("[data-focus-gutter]")).toBeNull();
    expect(rootProperty(MAIN_LEFT_INSET_PROPERTY)).toBe("");
    expect(rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe("");
  });

  it("publishes the windowed dock's width as the right inset", async () => {
    await using _fixture = await chromeFixture({ viewport: 1512, focus: false });
    usePopoutSlotStore.getState().openThreadInSlot("left", threadRef("thread-left"));
    await using screen = await render(<WindowedPopoutDock sidebarWidth={256} />);

    const dock = document.querySelector<HTMLElement>("[data-jones-popout-dock]");
    expect(dock).not.toBeNull();
    expect(rootProperty(MAIN_LEFT_INSET_PROPERTY)).toBe("");
    expect(rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe(
      `${dock!.getBoundingClientRect().width}px`,
    );

    await screen.unmount();
    expect(rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe("");
  });
});

describe("main workspace insets", () => {
  it("keeps the larger share of each side, so one source never clobbers another", () => {
    try {
      setMainWorkspaceInsets("focus-mode", { left: 240, right: 200 });
      setMainWorkspaceInsets("windowed-popout-dock", { left: 0, right: 320 });
      expect(rootProperty(MAIN_LEFT_INSET_PROPERTY)).toBe("240px");
      expect(rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe("320px");

      setMainWorkspaceInsets("windowed-popout-dock", null);
      expect(rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe("200px");

      setMainWorkspaceInsets("focus-mode", null);
      expect(rootProperty(MAIN_LEFT_INSET_PROPERTY)).toBe("");
      expect(rootProperty(MAIN_RIGHT_INSET_PROPERTY)).toBe("");
    } finally {
      setMainWorkspaceInsets("focus-mode", null);
      setMainWorkspaceInsets("windowed-popout-dock", null);
    }
  });
});
