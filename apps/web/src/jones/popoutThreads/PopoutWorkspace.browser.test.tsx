import "~/index.css";
import "~/components/ChatView";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createMemoryHistory } from "@tanstack/react-router";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "../../AppRoot";
import { THREAD_SIDEBAR_WIDTH_STORAGE_KEY } from "../../components/threadSidebarWidth";
import { useComposerDraftStore } from "../../composerDraftStore";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { isMacPlatform } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { getRouter } from "../../router";
import {
  ENVIRONMENT_ID,
  type FakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import {
  FOCUS_MODE_PREFERENCES_KEY,
  writeFocusModePreferences,
} from "../focusMode/focusModePreferences";
import { useFocusModeSessionStore } from "../focusMode/focusModeSession";
import { FOCUS_SIDEBAR_WIDTH_STORAGE_KEY } from "../focusMode/useFocusSidebarLayout";
import { usePopoutSlotStore } from "./popoutSlotStore";

// The app, routes, panes and placement hooks all run against the normal client runtime.
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (original) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    original<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const alpha = threadWithHistory("Alpha", 1);
const beta = threadWithHistory("Beta", 1);
const gamma = threadWithHistory("Gamma", 1);

async function renderWorkspace(focus: boolean) {
  writeFocusModePreferences({ manualFocusModeEnabled: focus });
  localStorage.setItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, "256");
  usePopoutSlotStore.getState().openThreadInSlot("left", scopeThreadRef(ENVIRONMENT_ID, beta.id));
  usePopoutSlotStore.getState().openThreadInSlot("right", scopeThreadRef(ENVIRONMENT_ID, gamma.id));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${alpha.id}`] }),
  );
  await router.load();
  return render(<AppRoot router={router} />, { router: false });
}

function workspaceFixture(): AsyncDisposable {
  const { innerWidth, innerHeight } = window;
  return {
    async [Symbol.asyncDispose]() {
      usePopoutSlotStore.setState({ left: null, right: null });
      useComposerDraftStore.setState({ draftsByThreadKey: {} });
      useRightPanelStore.setState({ byThreadKey: {} });
      useFocusModeSessionStore.setState({ windowFullscreen: false, fullscreenOverride: null });
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      for (const key of [
        "chat_thread_sidebar_open",
        THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
        FOCUS_SIDEBAR_WIDTH_STORAGE_KEY,
        FOCUS_MODE_PREFERENCES_KEY,
      ]) {
        localStorage.removeItem(key);
      }
      await page.viewport(innerWidth, innerHeight);
    },
  };
}

const slot = (side: "left" | "right") =>
  document.querySelector(`[data-jones-popout-slot="${side}"]`);
const gammaComposer = () => slot("right")?.querySelector('[data-testid="composer-editor"]');
const chat = () => document.querySelector("[data-focus-core] [data-chat-column]");
const panel = () => document.querySelector("[data-preview-panel-mode]");
const panelPlacement = () =>
  document.querySelector("[data-focus-core]")?.getAttribute("data-focus-right-panel");
const panelToggle = () => page.getByRole("button", { name: "Toggle right panel", exact: true });
const toggleMaximized = () =>
  userEvent.keyboard(
    isMacPlatform(navigator.platform)
      ? "{Meta>}{Alt>}e{/Alt}{/Meta}"
      : "{Control>}{Alt>}e{/Alt}{/Control}",
  );

it("keeps both gutter placements while the real pop-out chats mount and unmount", async () => {
  await using _fixture = workspaceFixture();
  await page.viewport(1512, 982);
  using _environment = installFakeEnvironment([alpha, beta, gamma]);
  await using _screen = await renderWorkspace(true);
  await expect.poll(gammaComposer).toBeTruthy();
  await expect.poll(() => slot("left")?.textContent).toContain(beta.title);
  await page.elementLocator(gammaComposer()!).click();
  await cdp().send("Input.insertText", { text: "Gamma draft survives" });
  await expect.poll(() => gammaComposer()?.textContent).toContain("Gamma draft survives");
  const closedChat = chat()!.getBoundingClientRect().toJSON();

  await panelToggle().click();
  await expect.poll(panelPlacement).toBe("gutter");
  await expect.poll(() => chat()?.getBoundingClientRect().toJSON()).toEqual(closedChat);
  expect(slot("right")).toBeNull();
  expect(slot("left")).not.toBeNull();

  await toggleMaximized();
  await expect.poll(panelPlacement).toBe("maximized");
  const core = document.querySelector("[data-focus-core]")!;
  const sidebar = core.querySelector('[data-slot="sidebar-gap"]')!;
  expect(core.getBoundingClientRect()).toMatchObject({ left: 0, width: 1512 });
  await expect
    .poll(() => panel()?.getBoundingClientRect())
    .toMatchObject({
      left: sidebar.getBoundingClientRect().width,
      right: 1512,
    });
  expect(slot("left")).toBeNull();
  expect(slot("right")).toBeNull();

  await toggleMaximized();
  await expect.poll(panelPlacement).toBe("gutter");
  await expect.poll(() => chat()?.getBoundingClientRect().toJSON()).toEqual(closedChat);
  expect(slot("left")).not.toBeNull();
  expect(slot("right")).toBeNull();

  await panelToggle().click();
  await expect.poll(panelPlacement).toBe("none");
  await expect.poll(() => gammaComposer()?.textContent).toContain("Gamma draft survives");
  expect(chat()!.getBoundingClientRect().toJSON()).toEqual(closedChat);
});

it("keeps the panel in a sheet while the sidebar and dock leave a narrow outlet", async () => {
  await using _fixture = workspaceFixture();
  await page.viewport(1366, 900);
  using _environment = installFakeEnvironment([alpha, beta, gamma]);
  await using _screen = await renderWorkspace(false);
  await expect.poll(() => document.querySelector("[data-jones-popout-dock]")).not.toBeNull();
  await panelToggle().click();
  await expect.poll(() => panel()?.getAttribute("data-preview-panel-mode")).toBe("sheet");

  await userEvent.keyboard("{Escape}");
  await expect.poll(panel).toBeNull();
  await page.viewport(1512, 982);
  await expect.poll(() => chat()?.getBoundingClientRect().width).toBe(836);
  await panelToggle().click();
  await expect.poll(() => panel()?.getAttribute("data-preview-panel-mode")).toBe("sheet");
  expect(chat()?.getBoundingClientRect().width).toBe(836);

  await page.viewport(1920, 1080);
  await expect.poll(() => panel()?.getAttribute("data-preview-panel-mode")).toBe("inline");
  await expect.poll(() => chat()?.getBoundingClientRect().width).toBe(704);
});

it("leaves room for the active title alongside unavailable host status in Focus Mode", async () => {
  await using _fixture = workspaceFixture();
  await page.viewport(1512, 982);
  using _environment = installFakeEnvironment([alpha, beta, gamma]);
  await using _screen = await renderWorkspace(true);
  // The main chat's header; each pop-out's top bar is built the same way.
  const mainHeader = "[data-chat-header]:not([data-jones-popout-header])";
  const status = () => document.querySelector(`${mainHeader} [role="status"]`);
  const title = () =>
    document.querySelector<HTMLElement>(
      `${mainHeader} [aria-current=page] h2 [data-slot=workspace-breadcrumb-text]`,
    );

  for (const viewport of [
    { width: 1512, height: 982 },
    { width: 1920, height: 1080 },
  ]) {
    await page.viewport(viewport.width, viewport.height);
    await expect.poll(() => status()?.textContent).toBe("Host status unavailable");
    await expect.element(page.elementLocator(status()!)).toBeVisible();
    await expect.poll(() => title()?.textContent).toBe(alpha.title);
    await expect.poll(() => title()!.clientWidth).toBeGreaterThanOrEqual(80);
    const activeTitle = title()!;
    expect(activeTitle.scrollWidth).toBe(activeTitle.clientWidth);

    // Exercise wider title metrics even when the platform's default font fits.
    activeTitle.style.letterSpacing = "0.1em";
    expect(activeTitle.scrollWidth).toBe(activeTitle.clientWidth);
    activeTitle.style.removeProperty("letter-spacing");
  }
});
