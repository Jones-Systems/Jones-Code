/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";
import "~/components/ChatView";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createMemoryHistory } from "@tanstack/react-router";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "../../AppRoot";
import { THREAD_SIDEBAR_WIDTH_STORAGE_KEY } from "../../components/threadSidebarWidth";
import { useComposerDraftStore } from "../../composerDraftStore";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { isMacPlatform } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { getRouter } from "../../router";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentShell } from "../../state/shell";
import { waitForAtomValue } from "../../state/waitForAtomValue";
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
import type { FocusModeLayoutPreference } from "../focusMode/resolveFocusLayout";
import { FOCUS_SIDEBAR_WIDTH_STORAGE_KEY } from "../focusMode/useFocusSidebarLayout";
import { MAIN_RIGHT_INSET_PROPERTY } from "../focusMode/mainWorkspaceInsets";
import { POPOUT_SLOTS_STORAGE_KEY, usePopoutSlotStore } from "./popoutSlotStore";
import { threadSlot } from "./popoutSlots";
import { usePopoutThreadDetailsStore } from "./popoutThreadDetails";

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

async function renderWorkspace(
  focus: boolean,
  options?: { readonly layout?: FocusModeLayoutPreference },
) {
  writeFocusModePreferences({
    manualFocusModeEnabled: focus,
    ...(options?.layout === undefined ? {} : { focusModeLayout: options.layout }),
  });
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
  const screen = await render(<AppRoot router={router} />, { router: false });
  // The chats in the main pane and both pop-out slots come from thread shells that arrive over the
  // fake connection. The first test of the file opens that connection cold, which can take longer
  // than a poll's default second on a loaded CI runner. Each test starts once the threads are live.
  const live = await waitForAtomValue({
    registry: appAtomRegistry,
    atom: environmentShell.statusAtom(ENVIRONMENT_ID),
    predicate: (status) => status === "live",
    timeoutMs: 10_000,
  });
  if (!live) {
    await screen[Symbol.asyncDispose]();
    throw new Error("The fake environment's thread shells never went live");
  }
  return screen;
}

function workspaceFixture(): AsyncDisposable {
  const { innerWidth, innerHeight } = window;
  return {
    async [Symbol.asyncDispose]() {
      usePopoutSlotStore.setState({ left: null, right: null });
      usePopoutThreadDetailsStore.setState({ openThreadKeyBySlot: { left: null, right: null } });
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
const panelToggle = () =>
  page.elementLocator(document.querySelector("[data-focus-core] [data-right-panel-toggle]")!);
const toggleMaximized = () =>
  userEvent.keyboard(
    isMacPlatform(navigator.platform)
      ? "{Meta>}{Alt>}e{/Alt}{/Meta}"
      : "{Control>}{Alt>}e{/Alt}{/Control}",
  );

const popoutButton = (side: "left" | "right", name: string) =>
  page.elementLocator(slot(side)!).getByRole("button", { name, exact: true });
const details = (side: "left" | "right") =>
  slot(side)?.querySelector<HTMLElement>("[data-side-chat-details]") ?? null;
const toggleDetails = (side: "left" | "right") => popoutButton(side, "Toggle thread details panel");
const detailsShortcut = () =>
  userEvent.keyboard(
    isMacPlatform(navigator.platform)
      ? "{Meta>}{Shift>}b{/Shift}{/Meta}"
      : "{Control>}{Shift>}b{/Shift}{/Control}",
  );

it("uses the live thread's breadcrumb, rename and panel controls in either gutter", async () => {
  await using _fixture = workspaceFixture();
  await page.viewport(1920, 1080);
  using _environment = installFakeEnvironment([alpha, beta, gamma]);
  await using _screen = await renderWorkspace(true, { layout: "centered" });
  await expect.poll(gammaComposer, { timeout: 10_000 }).toBeTruthy();
  for (const [side, thread] of [
    ["left", beta],
    ["right", gamma],
  ] as const) {
    const header = slot(side)!.querySelector<HTMLElement>("[data-jones-popout-header]")!;
    const title = popoutButton(side, `Focus thread in sidebar: ${thread.title}`);
    await expect.element(title).toBeVisible();
    await expect
      .element(page.elementLocator(header).getByRole("button", { name: /^New thread in / }))
      .toBeVisible();
    const actions = popoutButton(side, `Thread actions for ${thread.title}`);
    await actions.click();
    await expect
      .element(page.getByRole("menuitem", { name: "Rename thread", exact: true }))
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
    await title.dblClick();
    const input = page.elementLocator(header).getByRole("textbox", { name: "Thread title" });
    await expect.element(input).toHaveValue(thread.title);
    await userEvent.keyboard("{Escape}");
    await expect.element(title).toHaveFocus();
    expect(getComputedStyle(header, "::before").content).toBe("none");
    const controls = [
      "Toggle thread details panel",
      "Toggle terminal drawer",
      "Toggle right panel",
      "Open in main",
      "Close pop-out",
    ];
    const sizes = new Set<string>();
    for (const name of controls) {
      const button = popoutButton(side, name);
      await expect.element(button).toBeVisible();
      const box = button.element().getBoundingClientRect();
      sizes.add(`${box.width}x${box.height}`);
      expect(box.right).toBeLessThanOrEqual(header.getBoundingClientRect().right);
    }
    expect(sizes.size).toBe(1);
    expect(
      toggleDetails(side).element().querySelector('svg[class*="lucide-square-menu"]'),
    ).not.toBeNull();
    expect(
      popoutButton(side, "Open in main")
        .element()
        .querySelector('svg[class*="lucide-external-link"]'),
    ).not.toBeNull();
    expect(
      popoutButton(side, "Close pop-out").element().querySelector('svg[class*="lucide-x"]'),
    ).not.toBeNull();
  }
  const right = popoutButton("right", "Toggle right panel");
  await right.click();
  await expect.poll(() => slot("right")?.querySelector("[data-right-panel-tabbar]")).toBeTruthy();
  expect(panelPlacement()).toBe("none");
  expect(slot("left")!.querySelector("[data-right-panel-tabbar]")).toBeNull();
  expect(chat()!.querySelector("h2")?.textContent).toBe(alpha.title);
  await page.elementLocator(gammaComposer()!).click();
  await userEvent.keyboard(
    isMacPlatform(navigator.platform)
      ? "{Meta>}{Alt>}b{/Alt}{/Meta}"
      : "{Control>}{Alt>}b{/Alt}{/Control}",
  );
  await expect.poll(() => slot("right")?.querySelector("[data-right-panel-tabbar]")).toBeNull();
  expect(panelPlacement()).toBe("none");

  await page.viewport(1280, 800);
  const title = popoutButton("right", `Focus thread in sidebar: ${gamma.title}`);
  await expect
    .poll(
      () =>
        title.element().getBoundingClientRect().bottom <=
        right.element().getBoundingClientRect().top,
    )
    .toBe(true);
  expect(title.element().getBoundingClientRect().width).toBeGreaterThan(0);
  await title.dblClick();
  await expect
    .element(page.elementLocator(slot("right")!).getByRole("textbox", { name: "Thread title" }))
    .toHaveValue(gamma.title);
  await userEvent.keyboard("{Escape}");
});

it("keeps details open alongside the chat and stacks them clear of narrow chats", async () => {
  await using _fixture = workspaceFixture();
  await page.viewport(3840, 1080);
  using _environment = installFakeEnvironment([alpha, beta, gamma]);
  await using _screen = await renderWorkspace(true, { layout: "centered" });
  await expect.poll(gammaComposer, { timeout: 10_000 }).toBeTruthy();
  const mainDetails = useRightPanelStore.getState().threadPanelVisibilityByThreadKey;
  const canvas = () =>
    slot("right")!.querySelector<HTMLElement>("[data-chat-canvas]")!.getBoundingClientRect();
  const initial = canvas();
  const composer = gammaComposer()!;
  await toggleDetails("right").click();
  await expect.poll(() => details("right")?.getBoundingClientRect().width ?? 0).toBeGreaterThan(0);
  const card = details("right")!.getBoundingClientRect();
  const header = slot("right")!
    .querySelector("[data-jones-popout-header]")!
    .getBoundingClientRect();
  expect(card.top).toBeGreaterThanOrEqual(header.bottom);
  expect(card.right).toBeLessThanOrEqual(header.right);
  expect(canvas().width).toBeLessThan(initial.width);
  expect(canvas().right).toBeLessThanOrEqual(card.left);
  expect(composer.getBoundingClientRect().right).toBeLessThanOrEqual(card.left);
  await page.elementLocator(composer).click();
  await cdp().send("Input.insertText", { text: "Kept alongside details" });
  await expect.poll(() => gammaComposer()?.textContent).toContain("Kept alongside details");
  await toggleDetails("left").click();
  expect(details("right")).not.toBeNull();
  expect(details("left")).not.toBeNull();
  await page.viewport(1512, 982);
  await expect
    .poll(() => details("right")!.getBoundingClientRect().bottom <= canvas().top)
    .toBe(true);
  expect(gammaComposer()).toBe(composer);
  await toggleDetails("left").click();
  await expect.element(toggleDetails("left")).toHaveAttribute("aria-pressed", "false");
  await expect.element(toggleDetails("right")).toHaveAttribute("aria-pressed", "true");

  // In a short window the card must scroll inside its slot, clear of the timeline.
  await page.viewport(1512, 600);
  const frame = details("right")!.querySelector<HTMLElement>("[data-thread-details-card]")!;
  const viewport = frame.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  await expect.poll(() => viewport.scrollHeight > viewport.clientHeight).toBe(true);
  expect(frame.getBoundingClientRect().bottom).toBeLessThanOrEqual(canvas().top);
  viewport.scrollTop = viewport.scrollHeight;
  await expect.poll(() => viewport.scrollTop).toBeGreaterThan(0);
  const changes = page.elementLocator(viewport).getByRole("button", { name: /^Changes/ });
  await expect.element(changes).toBeVisible();
  expect(changes.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
    frame.getBoundingClientRect().bottom,
  );
  await page.viewport(1512, 982);
  await page.elementLocator(composer).click();
  await detailsShortcut();
  await expect.poll(() => details("right")).toBeNull();
  await detailsShortcut();
  await expect.poll(() => details("right")).not.toBeNull();
  details("right")!.querySelector("button")!.focus();
  await detailsShortcut();
  await expect.poll(() => details("right")).toBeNull();
  expect(useRightPanelStore.getState().threadPanelVisibilityByThreadKey).toBe(mainDetails);
});

it("restores the gutter draft and Details after the main panel takes over", async () => {
  await using _fixture = workspaceFixture();
  await page.viewport(1512, 982);
  using _environment = installFakeEnvironment([alpha, beta, gamma]);
  await using _screen = await renderWorkspace(true, { layout: "centered" });
  await expect.poll(gammaComposer, { timeout: 10_000 }).toBeTruthy();
  await expect.poll(() => slot("left")?.textContent).toContain(beta.title);
  await page.elementLocator(gammaComposer()!).click();
  await cdp().send("Input.insertText", { text: "Gamma draft survives" });
  await expect.poll(() => gammaComposer()?.textContent).toContain("Gamma draft survives");
  await toggleDetails("right").click();
  await expect.poll(() => details("right")).not.toBeNull();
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
  await expect.poll(() => details("right")).not.toBeNull();
  await expect.element(toggleDetails("right")).toHaveAttribute("aria-pressed", "true");
  expect(chat()!.getBoundingClientRect().toJSON()).toEqual(closedChat);
});

it("returns the plain standard UI outside Focus Mode and restores saved gutters when re-entering Focus Mode", async () => {
  await using _fixture = workspaceFixture();
  await page.viewport(1512, 982);
  using _environment = installFakeEnvironment([alpha, beta, gamma]);
  await using _screen = await renderWorkspace(false);
  await expect.poll(() => document.querySelector("[data-right-panel-toggle]")).not.toBeNull();

  // Outside Focus Mode, occupied slots render no right-edge dock or pop-out pane and add no inset.
  expect(document.querySelector("[data-jones-popout-dock]")).toBeNull();
  expect(document.querySelector("[data-jones-popout-slot]")).toBeNull();
  expect(document.documentElement.style.getPropertyValue(MAIN_RIGHT_INSET_PROPERTY)).toBe("");

  // Standard right panel layout applies directly without any windowed dock squeeze.
  await panelToggle().click();
  await expect.poll(() => panel()?.getAttribute("data-preview-panel-mode")).toBe("inline");
  await panelToggle().click();
  await expect.poll(panel).toBeNull();

  // Both occupied slots remain persisted in the store and localStorage.
  const expectedLeft = threadSlot(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const expectedRight = threadSlot(scopeThreadRef(ENVIRONMENT_ID, gamma.id));
  expect(usePopoutSlotStore.getState().left).toEqual(expectedLeft);
  expect(usePopoutSlotStore.getState().right).toEqual(expectedRight);
  const stored = JSON.parse(localStorage.getItem(POPOUT_SLOTS_STORAGE_KEY) ?? "null") as {
    readonly state?: { readonly left?: unknown; readonly right?: unknown };
  } | null;
  expect(stored?.state).toEqual({ left: expectedLeft, right: expectedRight });

  // Re-entering Focus Mode restores both gutter panes.
  writeFocusModePreferences({ manualFocusModeEnabled: true, focusModeLayout: "centered" });
  await expect.poll(() => slot("left")?.textContent).toContain(beta.title);
  await expect.poll(() => slot("right")?.textContent).toContain(gamma.title);
});

it("leaves room for the active title alongside unavailable host status in Focus Mode", async () => {
  await using _fixture = workspaceFixture();
  await page.viewport(1512, 982);
  using _environment = installFakeEnvironment([alpha, beta, gamma]);
  await using _screen = await renderWorkspace(true, { layout: "centered" });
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

it("shows subagent hover details beside the hovered icon in left, main, and right Focus Mode panes", async () => {
  await using _fixture = workspaceFixture();
  await page.viewport(2200, 1080);

  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const withSubagent = (name: string, remote = false) => {
    const base = threadWithHistory(name, 1);
    const runId = RunId.make(`${name}-run-0`);
    const item = {
      id: TurnItemId.make(`${name}-sub-1`),
      threadId: base.id,
      runId,
      nodeId: NodeId.make(`node-${name}-sub-1`),
      ordinal: 2,
      type: "subagent",
      status: "running",
      createdAt: at,
      updatedAt: at,
      subagentId: NodeId.make(`node-${name}-sub-1`),
      providerInstanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      origin: "app_owned",
      title: `${name} delegated agent`,
      childThreadId: remote ? null : ThreadId.make(`child-${name}-1`),
      result: null,
      progress: remote ? "Running in the linked environment." : "Working on fix",
      startedAt: at,
      completedAt: null,
      ...(remote
        ? {
            remoteChild: {
              environmentId: EnvironmentId.make("remote-mini"),
              threadId: ThreadId.make("remote-child-1"),
              label: "MJones's Mac mini (2)",
            },
          }
        : {}),
    } as unknown as OrchestrationV2TurnItem;
    return { ...base, items: [...base.items, item] };
  };

  const mainThread = withSubagent("Alpha");
  const leftThread = withSubagent("Beta", true);
  const rightThread = withSubagent("Gamma");

  using _environment = installFakeEnvironment([mainThread, leftThread, rightThread]);
  await using _screen = await renderWorkspace(true, { layout: "centered" });

  await expect
    .poll(() => document.querySelectorAll('[data-v2-item-type="subagent"]').length)
    .toBe(3);

  for (const [selector, expectedTitle] of [
    ['[data-jones-popout-slot="left"]', "Beta delegated agent"],
    ["[data-focus-core]", "Alpha delegated agent"],
    ['[data-jones-popout-slot="right"]', "Gamma delegated agent"],
  ] as const) {
    const row = document.querySelector<HTMLElement>(`${selector} [data-v2-item-type="subagent"]`)!;
    expect(row).not.toBeNull();
    const icon = row.querySelector<HTMLElement>("span")!;
    await userEvent.hover(icon);
    await expect
      .poll(() => document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent)
      .toContain(expectedTitle);
    const popup = document.querySelector<HTMLElement>('[data-slot="tooltip-popup"][data-open]')!;
    const rowRect = row.getBoundingClientRect();
    const popupRect = popup.getBoundingClientRect();
    // Anchored right above the hovered icon at the start of the row, not centered across the full row.
    expect(Math.abs(popupRect.left - rowRect.left)).toBeLessThanOrEqual(16);
    expect(popupRect.bottom).toBeLessThanOrEqual(rowRect.top);
    await userEvent.unhover(icon);
    await expect
      .poll(() => document.querySelector('[data-slot="tooltip-popup"][data-open]'))
      .toBeNull();
  }
});
