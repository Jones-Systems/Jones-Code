/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";
import "~/components/ChatView";

import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, NodeId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { DeviceServiceState } from "@t3tools/contracts/device";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type {
  TerminalAttachStreamEvent,
  TerminalMetadataStreamEvent,
  TerminalWriteInput,
} from "@t3tools/contracts/terminal";
import { createMemoryHistory } from "@tanstack/react-router";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
// oxlint-disable-next-line t3code/require-disposable-render -- Reuses the mounted AppRoot shell across compatible tests and disposes it when the file finishes.
import { afterAll, afterEach, describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "../../AppRoot";
import { toastManager } from "../../components/ui/toast";
import {
  applyDeviceSnapshot,
  dockFloatingPreviewInPanel,
  resetDeviceSessionBaselinesForTests,
} from "../../components/preview/agentOpenedPreviews";
import { THREAD_SIDEBAR_WIDTH_STORAGE_KEY } from "../../components/threadSidebarWidth";
import { useComposerDraftStore } from "../../composerDraftStore";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { isMacPlatform } from "../../lib/utils";
import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "../../previewMiniPlayerStore";
import {
  migratePersistedRightPanelState,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../../rightPanelStore";
import { getRouter, type AppRouter } from "../../router";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShells } from "../../state/entities";
import { environmentShell } from "../../state/shell";
import { waitForAtomValue } from "../../state/waitForAtomValue";
import { useTerminalUiStateStore } from "../../terminalUiStateStore";
import { type ThreadPopout, useThreadPopoutStore } from "../../threadPopoutStore";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { useUiStateStore } from "../../uiStateStore";
import {
  answerRpc,
  ENVIRONMENT_ID,
  type FakeDriver,
  type FakeThread,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { act, render, type Screen } from "../../../test/render";
import {
  openFloatingDeviceInPanel,
  showFloatingDeviceInOpenedPanel,
} from "../device/floatingDevicePanel";
import {
  DEFAULT_FOCUS_MODE_PREFERENCES,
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
vi.mock("../../jones/attentionNotifications/AttentionNotificationCoordinator", () => ({
  AttentionNotificationCoordinator: () => null,
}));
vi.mock("../../jones/threadMonitor/MonitorController", () => ({ MonitorController: () => null }));
vi.mock("../../jones/superwhisper/SuperwhisperCoordinator", () => ({
  SuperwhisperCoordinator: () => null,
}));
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
const defaultThreads = [alpha, beta, gamma] as const;

const devicePhone = {
  hostId: "local",
  id: "phone",
  platform: "ios",
  name: "Test iPhone",
  version: "iOS 19",
  booted: true,
  physical: false,
} as const;

const makeDeviceState = (threadId: DeviceServiceState["sessions"][number]["threadId"] | null) =>
  ({
    hosts: [
      {
        id: "local",
        kind: "local",
        label: "This Mac",
        platforms: [{ platform: "ios", available: true }],
        hubInstalled: true,
        agentDeviceInstalled: true,
      },
    ],
    hostStatus: "ready",
    hostStatuses: { local: { status: "ready" } },
    devices: [devicePhone],
    sessions: threadId
      ? [
          {
            threadId,
            hostId: "local",
            deviceId: "phone",
            platform: "ios",
            openedAt: "2026-01-01T00:00:00.000Z",
          },
        ]
      : [],
    onboardingCompleted: true,
    agentAccessEnabled: true,
    hubBasePath: "/api/device-hub",
    revision: 1,
  }) satisfies DeviceServiceState;

let servedDeviceState: DeviceServiceState = makeDeviceState(null);
const deviceQueues = new Set<Queue.Queue<DeviceServiceState>>();
function publishDeviceState(state: DeviceServiceState) {
  servedDeviceState = state;
  for (const queue of deviceQueues) Queue.offerUnsafe(queue, state);
}

let currentTerminalMetadata: TerminalMetadataStreamEvent = {
  type: "snapshot",
  terminals: [],
};
const terminalMetadataQueues = new Set<Queue.Queue<TerminalMetadataStreamEvent>>();
function publishTerminalMetadata(event: TerminalMetadataStreamEvent) {
  currentTerminalMetadata = event;
  for (const queue of terminalMetadataQueues) Queue.offerUnsafe(queue, event);
}

function poll<T>(actual: () => T | Promise<T>, options?: Parameters<typeof expect.poll>[1]) {
  return expect.poll(actual, { interval: 5, ...options });
}

const initialViewport = { width: window.innerWidth, height: window.innerHeight };
let noMotionStyle: HTMLStyleElement | null = null;

function ensureNoMotionStyle() {
  if (noMotionStyle) return;
  noMotionStyle = document.createElement("style");
  noMotionStyle.textContent =
    "*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; animation-duration: 0s !important; animation-delay: 0s !important; }";
  document.head.append(noMotionStyle);
}

async function setViewport(width: number, height: number) {
  ensureNoMotionStyle();
  if (window.innerWidth !== width || window.innerHeight !== height) {
    await page.viewport(width, height);
  }
}

interface MountedApp {
  readonly router: AppRouter;
  readonly screen: Screen;
  readonly env: Disposable;
  threads: readonly [FakeThread, ...ReadonlyArray<FakeThread>];
  readonly extra: Disposable;
}

let mountedApp: MountedApp | null = null;

function installSharedRpcs(): Disposable {
  const stack = new DisposableStack();
  stack.use(
    answerRpc(WS_METHODS.subscribeTerminalMetadata, () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Effect.acquireRelease(
            Queue.unbounded<TerminalMetadataStreamEvent>(),
            (q) => Effect.sync(() => terminalMetadataQueues.delete(q)),
          );
          terminalMetadataQueues.add(queue);
          return Stream.concat(Stream.make(currentTerminalMetadata), Stream.fromQueue(queue));
        }),
      ),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.subscribeDeviceState, () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Effect.acquireRelease(Queue.unbounded<DeviceServiceState>(), (q) =>
            Effect.sync(() => deviceQueues.delete(q)),
          );
          deviceQueues.add(queue);
          return Stream.concat(Stream.make(servedDeviceState), Stream.fromQueue(queue));
        }),
      ),
    ),
  );
  stack.use(answerRpc(WS_METHODS.deviceList, () => Effect.succeed({ devices: [devicePhone] })));
  return stack;
}

function shellsMatchFixture(threads: ReadonlyArray<FakeThread>): boolean {
  const expected = threads.filter((t) => !t.olderSettled && !t.deleted && !t.archived);
  const actual = readThreadShells().filter((shell) => shell.environmentId === ENVIRONMENT_ID);
  if (actual.length !== expected.length) return false;
  const byId = new Map(actual.map((shell) => [shell.id, shell] as const));
  return expected.every((thread) => {
    const shell = byId.get(thread.id);
    if (!shell) return false;
    return (
      shell.projectId === (thread.projectId ?? PROJECT_ID) &&
      shell.title === thread.title &&
      (shell.activeOrderKey ?? null) === (thread.activeOrderKey ?? null) &&
      (shell.pinnedAt != null) === (thread.pinnedAt != null) &&
      (shell.pinOrderKey ?? null) === (thread.pinOrderKey ?? null) &&
      (shell.settledAt != null) === Boolean(thread.settled) &&
      (shell.snoozedUntil != null) === (thread.snoozedUntil != null || Boolean(thread.woke)) &&
      (shell.lastSnoozeWakeAt != null) === (thread.lastSnoozeWakeAt != null)
    );
  });
}

function resetRightPanelStore() {
  useRightPanelStore.setState({
    byThreadKey: {},
    pendingMaximizeThreadKey: null,
    threadPanelVisibilityByThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
    terminalObservationsByThreadKey: {},
  });
}

function slotHasDraft(
  slotState: ReturnType<typeof usePopoutSlotStore.getState>["left"],
  drafts: ReturnType<typeof useComposerDraftStore.getState>["draftsByThreadKey"],
): boolean {
  if (!slotState) return false;
  if (slotState.kind === "thread") {
    return Boolean(drafts[scopedThreadKey(slotState.ref)]);
  }
  return slotState.selectedThreadRef
    ? Boolean(drafts[scopedThreadKey(slotState.selectedThreadRef)])
    : false;
}

async function disposeMountedApp() {
  const current = mountedApp;
  if (!current) return;
  mountedApp = null;
  try {
    await resetWorkspaceState(true);
    await current.screen[Symbol.asyncDispose]();
  } finally {
    try {
      current.extra[Symbol.dispose]();
    } finally {
      current.env[Symbol.dispose]();
    }
  }
}

// oxlint-disable-next-line t3code/require-disposable-render -- Invalidates the reused AppRoot shell if a test fails mid-way so state cannot leak.
afterEach(async (ctx) => {
  if (ctx.task.result?.state === "fail") {
    await disposeMountedApp();
  }
});

// oxlint-disable-next-line t3code/require-disposable-render -- Tears down the shared AppRoot shell, style tag, and viewport when the file finishes.
afterAll(async () => {
  try {
    await disposeMountedApp();
  } finally {
    noMotionStyle?.remove();
    noMotionStyle = null;
    if (
      window.innerWidth !== initialViewport.width ||
      window.innerHeight !== initialViewport.height
    ) {
      await page.viewport(initialViewport.width, initialViewport.height);
    }
  }
});

async function resetWorkspaceState(full = false) {
  const drafts = useComposerDraftStore.getState().draftsByThreadKey;
  const slots = usePopoutSlotStore.getState();
  const unmountLeft = full || slotHasDraft(slots.left, drafts);
  const unmountRight = full || slotHasDraft(slots.right, drafts);
  if (unmountLeft || unmountRight) {
    // Commit Lexical slot unmount before the next test re-opens pop-out slots.
    await act(() => {
      usePopoutSlotStore.setState((state) => ({
        left: unmountLeft ? null : state.left,
        right: unmountRight ? null : state.right,
      }));
    });
  }
  usePopoutThreadDetailsStore.setState({ openThreadKeyBySlot: { left: null, right: null } });
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  resetRightPanelStore();
  useFocusModeSessionStore.setState({ windowFullscreen: false, fullscreenOverride: null });
  useUiStateStore.getState().setSidebarProjectScopeKeys([]);
  useThreadSelectionStore.getState().clearSelection();
  if (full) {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    for (const key of [
      "chat_thread_sidebar_open",
      THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
      FOCUS_SIDEBAR_WIDTH_STORAGE_KEY,
      FOCUS_MODE_PREFERENCES_KEY,
    ]) {
      localStorage.removeItem(key);
    }
  }
  toastManager.close();
  if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
    document.activeElement.blur();
  }
}

async function renderWorkspace(
  focus: boolean,
  options?: {
    readonly layout?: FocusModeLayoutPreference;
    readonly threads?: readonly [FakeThread, ...ReadonlyArray<FakeThread>];
    readonly fresh?: boolean;
  },
): Promise<AsyncDisposable> {
  const threads = options?.threads ?? defaultThreads;
  const fresh = options?.fresh === true;
  if (fresh) {
    await disposeMountedApp();
  }

  const applySetup = () => {
    const leftThread = threads[1] ?? beta;
    const rightThread = threads[2] ?? gamma;
    writeFocusModePreferences({
      ...DEFAULT_FOCUS_MODE_PREFERENCES,
      manualFocusModeEnabled: focus,
      ...(options?.layout === undefined ? {} : { focusModeLayout: options.layout }),
    });
    localStorage.setItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, "256");
    usePopoutSlotStore
      .getState()
      .openThreadInSlot("left", scopeThreadRef(ENVIRONMENT_ID, leftThread.id));
    usePopoutSlotStore
      .getState()
      .openThreadInSlot("right", scopeThreadRef(ENVIRONMENT_ID, rightThread.id));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
  };

  let localScreen: Screen | null = null;
  let localEnv: Disposable | null = null;
  let localExtra: Disposable | null = null;
  const targetPath = `/${ENVIRONMENT_ID}/${threads[0].id}`;

  if (mountedApp) {
    const current = mountedApp;
    const threadsChanged = current.threads !== threads;
    try {
      await act(() => {
        if (threadsChanged) {
          installFakeEnvironment(threads);
          current.threads = threads;
        }
        applySetup();
        return current.router.state.location.pathname !== targetPath
          ? current.router.navigate({ to: targetPath, replace: true })
          : undefined;
      });
      if (threadsChanged) {
        await poll(() => shellsMatchFixture(threads), { timeout: 10_000 }).toBe(true);
      }
    } catch (error) {
      await disposeMountedApp();
      throw error;
    }
  } else {
    try {
      localEnv = installFakeEnvironment(threads);
      localExtra = installSharedRpcs();
      applySetup();
      const router = getRouter(createMemoryHistory({ initialEntries: [targetPath] }));
      await router.load();
      localScreen = await render(<AppRoot router={router} />, { router: false, locale: false });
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
        throw new Error("The fake environment's thread shells never went live");
      }
      await poll(() => shellsMatchFixture(threads), { timeout: 10_000 }).toBe(true);
      if (!fresh) {
        mountedApp = {
          router,
          screen: localScreen,
          env: localEnv,
          threads,
          extra: localExtra,
        };
        localScreen = null;
        localEnv = null;
        localExtra = null;
      }
    } catch (error) {
      try {
        await resetWorkspaceState(true);
        await localScreen?.[Symbol.asyncDispose]();
      } finally {
        try {
          localExtra?.[Symbol.dispose]();
        } finally {
          localEnv?.[Symbol.dispose]();
        }
      }
      throw error;
    }
  }

  return {
    async [Symbol.asyncDispose]() {
      try {
        await resetWorkspaceState(fresh);
        await localScreen?.[Symbol.asyncDispose]();
      } finally {
        try {
          localExtra?.[Symbol.dispose]();
        } finally {
          localEnv?.[Symbol.dispose]();
        }
      }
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
  await setViewport(1920, 1080);
  await using _screen = await renderWorkspace(true, { layout: "centered" });
  await poll(gammaComposer, { timeout: 10_000 }).toBeTruthy();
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
  await poll(() => slot("right")?.querySelector("[data-right-panel-tabbar]")).toBeTruthy();
  expect(panelPlacement()).toBe("none");
  expect(slot("left")!.querySelector("[data-right-panel-tabbar]")).toBeNull();
  expect(chat()!.querySelector("h2")?.textContent).toBe(alpha.title);
  await page.elementLocator(gammaComposer()!).click();
  await userEvent.keyboard(
    isMacPlatform(navigator.platform)
      ? "{Meta>}{Alt>}b{/Alt}{/Meta}"
      : "{Control>}{Alt>}b{/Alt}{/Control}",
  );
  await poll(() => slot("right")?.querySelector("[data-right-panel-tabbar]")).toBeNull();
  expect(panelPlacement()).toBe("none");

  await setViewport(1280, 800);
  const title = popoutButton("right", `Focus thread in sidebar: ${gamma.title}`);
  await poll(
    () =>
      title.element().getBoundingClientRect().bottom <= right.element().getBoundingClientRect().top,
  ).toBe(true);
  expect(title.element().getBoundingClientRect().width).toBeGreaterThan(0);
  await title.dblClick();
  await expect
    .element(page.elementLocator(slot("right")!).getByRole("textbox", { name: "Thread title" }))
    .toHaveValue(gamma.title);
  await userEvent.keyboard("{Escape}");
});

it("keeps details open alongside the chat and stacks them clear of narrow chats", async () => {
  await setViewport(3840, 1080);
  await using _screen = await renderWorkspace(true, { layout: "centered" });
  await poll(gammaComposer, { timeout: 10_000 }).toBeTruthy();
  const mainDetails = useRightPanelStore.getState().threadPanelVisibilityByThreadKey;
  const canvas = () =>
    slot("right")!.querySelector<HTMLElement>("[data-chat-canvas]")!.getBoundingClientRect();
  const initial = canvas();
  const composer = gammaComposer()!;
  await toggleDetails("right").click();
  await poll(() => details("right")?.getBoundingClientRect().width ?? 0).toBeGreaterThan(0);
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
  await poll(() => gammaComposer()?.textContent).toContain("Kept alongside details");
  await toggleDetails("left").click();
  expect(details("right")).not.toBeNull();
  expect(details("left")).not.toBeNull();
  await setViewport(1512, 982);
  await poll(() => details("right")!.getBoundingClientRect().bottom <= canvas().top).toBe(true);
  expect(gammaComposer()).toBe(composer);
  await toggleDetails("left").click();
  await expect.element(toggleDetails("left")).toHaveAttribute("aria-pressed", "false");
  await expect.element(toggleDetails("right")).toHaveAttribute("aria-pressed", "true");

  // In a short window the card must scroll inside its slot, clear of the timeline.
  await setViewport(1512, 600);
  const frame = details("right")!.querySelector<HTMLElement>("[data-thread-details-card]")!;
  const viewport = frame.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  await poll(() => viewport.scrollHeight > viewport.clientHeight).toBe(true);
  expect(frame.getBoundingClientRect().bottom).toBeLessThanOrEqual(canvas().top);
  viewport.scrollTop = viewport.scrollHeight;
  await poll(() => viewport.scrollTop).toBeGreaterThan(0);
  const changes = page.elementLocator(viewport).getByRole("button", { name: /^Changes/ });
  await expect.element(changes).toBeVisible();
  expect(changes.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
    frame.getBoundingClientRect().bottom,
  );
  await setViewport(1512, 982);
  await page.elementLocator(composer).click();
  await detailsShortcut();
  await poll(() => details("right")).toBeNull();
  await detailsShortcut();
  await poll(() => details("right")).not.toBeNull();
  details("right")!.querySelector("button")!.focus();
  await detailsShortcut();
  await poll(() => details("right")).toBeNull();
  expect(useRightPanelStore.getState().threadPanelVisibilityByThreadKey).toBe(mainDetails);
});

it("restores the gutter draft and Details after the main panel takes over", async () => {
  await setViewport(1512, 982);
  await using _screen = await renderWorkspace(true, { layout: "centered" });
  await poll(gammaComposer, { timeout: 10_000 }).toBeTruthy();
  await poll(() => slot("left")?.textContent).toContain(beta.title);
  await page.elementLocator(gammaComposer()!).click();
  await cdp().send("Input.insertText", { text: "Gamma draft survives" });
  await poll(() => gammaComposer()?.textContent).toContain("Gamma draft survives");
  await toggleDetails("right").click();
  await poll(() => details("right")).not.toBeNull();
  const closedChat = chat()!.getBoundingClientRect().toJSON();

  await panelToggle().click();
  await poll(panelPlacement).toBe("gutter");
  await poll(() => chat()?.getBoundingClientRect().toJSON()).toEqual(closedChat);
  expect(slot("right")).toBeNull();
  expect(slot("left")).not.toBeNull();

  await toggleMaximized();
  await poll(panelPlacement).toBe("maximized");
  const core = document.querySelector("[data-focus-core]")!;
  const sidebar = core.querySelector('[data-slot="sidebar-gap"]')!;
  expect(core.getBoundingClientRect()).toMatchObject({ left: 0, width: 1512 });
  await poll(() => panel()?.getBoundingClientRect()).toMatchObject({
    left: sidebar.getBoundingClientRect().width,
    right: 1512,
  });
  expect(slot("left")).toBeNull();
  expect(slot("right")).toBeNull();

  await toggleMaximized();
  await poll(panelPlacement).toBe("gutter");
  await poll(() => chat()?.getBoundingClientRect().toJSON()).toEqual(closedChat);
  expect(slot("left")).not.toBeNull();
  expect(slot("right")).toBeNull();

  await panelToggle().click();
  await poll(panelPlacement).toBe("none");
  await poll(() => gammaComposer()?.textContent).toContain("Gamma draft survives");
  await poll(() => details("right")).not.toBeNull();
  await expect.element(toggleDetails("right")).toHaveAttribute("aria-pressed", "true");
  expect(chat()!.getBoundingClientRect().toJSON()).toEqual(closedChat);
});

it("returns the plain standard UI outside Focus Mode and restores saved gutters when re-entering Focus Mode", async () => {
  await setViewport(1512, 982);
  await using _screen = await renderWorkspace(false);
  await poll(() => document.querySelector("[data-right-panel-toggle]")).not.toBeNull();

  // Outside Focus Mode, occupied slots render no right-edge dock or pop-out pane and add no inset.
  expect(document.querySelector("[data-jones-popout-dock]")).toBeNull();
  expect(document.querySelector("[data-jones-popout-slot]")).toBeNull();
  expect(document.documentElement.style.getPropertyValue(MAIN_RIGHT_INSET_PROPERTY)).toBe("");

  // Standard right panel layout applies directly without any windowed dock squeeze.
  await panelToggle().click();
  await poll(() => panel()?.getAttribute("data-preview-panel-mode")).toBe("inline");
  await panelToggle().click();
  await poll(panel).toBeNull();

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
  await poll(() => slot("left")?.textContent).toContain(beta.title);
  await poll(() => slot("right")?.textContent).toContain(gamma.title);
});

it("answers a program's terminal query once while its thread moves between main and a gutter", async () => {
  await setViewport(1920, 1080);
  const betaRef = scopeThreadRef(ENVIRONMENT_ID, beta.id);
  const terminal = {
    threadId: beta.id,
    terminalId: "term-1",
    cwd: "/repo",
    worktreePath: null,
    status: "running" as const,
    pid: 123,
    exitCode: null,
    exitSignal: null,
    label: "Terminal 1",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  publishTerminalMetadata({
    type: "snapshot",
    terminals: [{ ...terminal, hasRunningSubprocess: false }],
  });
  using _metadata = {
    [Symbol.dispose]: () => publishTerminalMetadata({ type: "snapshot", terminals: [] }),
  };
  const attached = new Set<Queue.Queue<TerminalAttachStreamEvent>>();
  using _attach = answerRpc(WS_METHODS.terminalAttach, () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const output = yield* Effect.acquireRelease(
          Queue.unbounded<TerminalAttachStreamEvent>(),
          (queue) => Effect.sync(() => attached.delete(queue)),
        );
        attached.add(output);
        const snapshot = { ...terminal, history: "", sequence: 0, sessionGeneration: "shell-1" };
        return Stream.concat(
          Stream.make({ type: "snapshot" as const, snapshot }),
          Stream.fromQueue(output),
        );
      }),
    ),
  );
  using _resize = answerRpc(WS_METHODS.terminalResize, () => Effect.void);
  const replies: string[] = [];
  using _write = answerRpc(WS_METHODS.terminalWrite, (input: TerminalWriteInput) =>
    Effect.sync(() => {
      if (input.reply) replies.push(input.data);
    }),
  );
  let sequence = 0;
  const print = (data: string) => {
    sequence += 1;
    const output = { type: "output" as const, threadId: beta.id, terminalId: "term-1" };
    for (const queue of attached) Queue.offerUnsafe(queue, { ...output, sequence, data });
  };
  using _terminalUi = {
    [Symbol.dispose]: () => useTerminalUiStateStore.getState().setTerminalOpen(betaRef, false),
  };
  useTerminalUiStateStore.getState().setTerminalOpen(betaRef, true);
  await using _screen = await renderWorkspace(true, { layout: "centered" });
  const drawerIn = (root: Element | null | undefined) =>
    root?.querySelector("[data-terminal-owner] canvas") ?? null;

  await popoutButton("left", "Open in main").click();
  await poll(() => drawerIn(chat()), { timeout: 10_000 }).toBeTruthy();
  await popoutButton("right", "Open in main").click();
  await poll(() => drawerIn(slot("left")), { timeout: 10_000 }).toBeTruthy();

  // Replies are written in order, so the second answer arrives after every answer to the first.
  print("\u001b[6n");
  await poll(() => replies.length).toBeGreaterThan(0);
  print("\u001b[5n");
  await poll(() => replies).toContain("\u001b[0n");
  expect(replies).toEqual(["\u001b[1;1R", "\u001b[0n"]);
});

it("leaves room for the active title alongside unavailable host status in Focus Mode", async () => {
  await setViewport(1512, 982);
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
    await setViewport(viewport.width, viewport.height);
    await poll(() => status()?.textContent).toBe("Host status unavailable");
    await expect.element(page.elementLocator(status()!)).toBeVisible();
    await poll(() => title()?.textContent).toBe(alpha.title);
    await poll(() => title()!.clientWidth).toBeGreaterThanOrEqual(80);
    const activeTitle = title()!;
    expect(activeTitle.scrollWidth).toBe(activeTitle.clientWidth);

    // Exercise wider title metrics even when the platform's default font fits.
    activeTitle.style.letterSpacing = "0.1em";
    expect(activeTitle.scrollWidth).toBe(activeTitle.clientWidth);
    activeTitle.style.removeProperty("letter-spacing");
  }
});

it("shows subagent hover details beside the hovered icon in left, main, and right Focus Mode panes", async () => {
  await setViewport(2200, 1080);

  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const withSubagent = (name: string, remote = false) => {
    const base = threadWithHistory(`Sub${name}`, 1);
    const runId = base.runs[0]!.id;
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

  await using _screen = await renderWorkspace(true, {
    layout: "centered",
    threads: [mainThread, leftThread, rightThread],
  });

  await poll(() => document.querySelectorAll('[data-v2-item-type="subagent"]').length).toBe(3);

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

describe("floating device panel state", () => {
  const ref = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));
  const PHONE = "device:local:phone";
  const TABLET = "device:local:tablet";
  const PHONE_TARGET = { hostId: "local", deviceId: "phone" };
  const float = { sheetLayout: false, autoShowFloatingPreview: true };
  const noFloat = { ...float, autoShowFloatingPreview: false };

  const session = (deviceId: string, openedAt = "2026-01-01T00:00:00.000Z") => ({
    threadId: ref.threadId,
    hostId: "local",
    deviceId,
    platform: "ios" as const,
    openedAt,
  });

  const snapshot = (sessions: ReadonlyArray<ReturnType<typeof session>>, options = float) =>
    applyDeviceSnapshot(
      ref.environmentId,
      {
        hosts: [],
        hostStatus: "ready",
        hostStatuses: {},
        devices: ["phone", "tablet"].map((id) => ({
          hostId: "local",
          id,
          platform: "ios" as const,
          name: id,
          version: "iOS 19",
          booted: true,
          physical: false,
        })),
        sessions,
        onboardingCompleted: true,
        agentAccessEnabled: true,
        hubBasePath: "/api/device-hub",
        revision: 0,
      } satisfies DeviceServiceState,
      options,
    );

  const panels = () => useRightPanelStore.getState();
  const panel = () => selectThreadRightPanelState(panels().byThreadKey, ref);
  const tabs = () => panel().surfaces.map((surface) => surface.id);
  const floatingSource = () =>
    usePreviewMiniPlayerStore.getState().byThreadKey[scopedThreadKey(ref)]?.source;
  const openPanel = (inPopout = false) => {
    panels().toggleVisibility(ref, inPopout);
    showFloatingDeviceInOpenedPanel(ref, inPopout);
    dockFloatingPreviewInPanel(ref);
  };

  const devicePanelFixture = (): Disposable => {
    const reset = () => {
      useThreadPopoutStore.setState({ popouts: [] });
      resetDeviceSessionBaselinesForTests();
      usePreviewMiniPlayerStore.setState({ byThreadKey: {} });
      resetRightPanelStore();
    };
    reset();
    snapshot([]);
    return { [Symbol.dispose]: reset };
  };

  describe("a device an agent opens", () => {
    it("gets a tab in the closed panel, which opens on it and ends the float", () => {
      using _fixture = devicePanelFixture();
      snapshot([session("phone")]);
      expect(panel().isOpen).toBe(false);
      expect(floatingSource()).toMatchObject({ deviceId: "phone" });

      openPanel();
      expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: PHONE });
      expect(floatingSource()).toBeUndefined();
    });

    it.each([
      { name: "closed", isOpen: false },
      { name: "open", isOpen: true },
    ])("joins the tabs of a panel that is $name without taking over", ({ isOpen }) => {
      using _fixture = devicePanelFixture();
      panels().open(ref, "files");
      if (!isOpen) panels().close(ref);
      snapshot([session("phone")]);
      expect(panel()).toMatchObject({ isOpen, activeSurfaceId: "files" });
      expect(tabs()).toEqual(["files", PHONE]);
      if (!isOpen) openPanel();
      expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "files" });
      expect(floatingSource()).toMatchObject({ deviceId: "phone" });
    });

    it("shows on the open launcher instead of floating, and leaves another float alone", () => {
      using _fixture = devicePanelFixture();
      panels().toggleVisibility(ref);
      usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab_a"));
      snapshot([session("phone")]);
      expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: PHONE });
      expect(floatingSource()).toEqual(browserMiniPlayerSource("tab_a"));
    });

    it("gets no tab back after the user closed it, until the user asks for the device", () => {
      using _fixture = devicePanelFixture();
      panels().open(ref, "files");
      snapshot([session("phone")]);
      panels().closeSurface(ref, PHONE);
      snapshot([session("phone"), session("tablet")]);
      snapshot([session("phone", "2026-01-02T00:00:00.000Z"), session("tablet")]);
      expect(tabs()).toEqual(["files", TABLET]);
      expect(floatingSource()).toMatchObject({ deviceId: "phone" });

      expect(openFloatingDeviceInPanel(ref)).toBe(true);
      expect(tabs()).toEqual(["files", TABLET, PHONE]);
      expect(panel().activeSurfaceId).toBe(PHONE);
      expect(floatingSource()).toBeUndefined();
      // Nothing floats any more, so the next request opens the picker.
      expect(openFloatingDeviceInPanel(ref)).toBe(false);
    });

    it("shows again when the user opens a panel whose only tab they had closed", () => {
      using _fixture = devicePanelFixture();
      snapshot([session("phone")]);
      panels().closeSurface(ref, PHONE);
      openPanel();
      expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: PHONE });
      expect(floatingSource()).toBeUndefined();
    });
  });

  describe("a device an agent opens with floating previews off", () => {
    it("opens the closed panel, and closes it again when the session ends", () => {
      using _fixture = devicePanelFixture();
      snapshot([session("phone")], noFloat);
      expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: PHONE });
      expect(tabs()).toEqual([PHONE]);
      expect(floatingSource()).toBeUndefined();

      snapshot([], noFloat);
      expect(panel().isOpen).toBe(false);
      expect(tabs()).toEqual([]);
    });

    it("takes over from another active tab, which returns when the session ends", () => {
      using _fixture = devicePanelFixture();
      panels().open(ref, "files");
      snapshot([session("phone")], noFloat);
      expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: PHONE });
      expect(tabs()).toEqual(["files", PHONE]);

      snapshot([], noFloat);
      expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "files" });
    });

    it("replaces an open device picker tab", () => {
      using _fixture = devicePanelFixture();
      panels().open(ref, "device");
      snapshot([session("phone")], noFloat);
      expect(panel().activeSurfaceId).toBe(PHONE);
      expect(tabs()).toEqual([PHONE]);
    });

    it("changes nothing when the user closed its tab", () => {
      using _fixture = devicePanelFixture();
      panels().open(ref, "files");
      snapshot([session("phone")], noFloat);
      panels().closeSurface(ref, PHONE);
      panels().close(ref);
      const before = panel();
      snapshot([session("phone", "2026-01-02T00:00:00.000Z")], noFloat);
      expect(panel()).toEqual(before);
      expect(tabs()).toEqual(["files"]);
      expect(floatingSource()).toBeUndefined();
    });

    it("changes nothing when it already has a tab", () => {
      using _fixture = devicePanelFixture();
      snapshot([session("phone")], noFloat);
      panels().open(ref, "files");
      panels().close(ref);
      const before = panel();
      snapshot([session("phone", "2026-01-02T00:00:00.000Z")], noFloat);
      expect(panel()).toEqual(before);
      expect(tabs()).toEqual([PHONE, "files"]);
    });

    it("changes nothing in a sheet layout", () => {
      using _fixture = devicePanelFixture();
      snapshot([session("phone")], { ...noFloat, sheetLayout: true });
      expect(panel().isOpen).toBe(false);
      expect(tabs()).toEqual([]);
      expect(floatingSource()).toBeUndefined();
    });
  });

  describe("when the device session ends", () => {
    it("closes the panel its automatic tab leaves empty, even after a reload", () => {
      using _fixture = devicePanelFixture();
      snapshot([session("phone")]);
      openPanel();
      useRightPanelStore.setState(
        migratePersistedRightPanelState(
          JSON.parse(JSON.stringify({ byThreadKey: panels().byThreadKey })),
        ),
      );
      resetDeviceSessionBaselinesForTests();
      snapshot([session("phone")]);
      expect(tabs()).toEqual([PHONE]);

      snapshot([]);
      expect(tabs()).toEqual([]);
      expect(panel().isOpen).toBe(false);
      // The tab was not dismissed, so the next session gets one again.
      snapshot([session("phone")]);
      expect(tabs()).toEqual([PHONE]);
    });

    it("returns an active automatic tab to its neighbour", () => {
      using _fixture = devicePanelFixture();
      panels().open(ref, "files");
      snapshot([session("phone")]);
      panels().activateSurface(ref, PHONE);
      snapshot([]);
      expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "files" });
      expect(tabs()).toEqual(["files"]);
    });

    it("keeps the tab of a device the user opened", () => {
      using _fixture = devicePanelFixture();
      snapshot([session("phone")]);
      expect(openFloatingDeviceInPanel(ref)).toBe(true);
      snapshot([]);
      expect(tabs()).toEqual([PHONE]);
    });
  });

  describe("when the user powers the device off", () => {
    const powerOff = () => panels().closeStoppedDevice(ref.environmentId, PHONE_TARGET);
    const endSession = () => snapshot([]);

    // The power-off reply and the snapshot that ends the session can arrive in either order.
    it.each([
      { first: "reply", steps: [powerOff, endSession] },
      { first: "snapshot", steps: [endSession, powerOff] },
    ])("leaves no tab or float, $first first, and an agent can open it again", ({ steps }) => {
      using _fixture = devicePanelFixture();
      snapshot([session("phone")]);
      for (const step of steps) step();
      expect(panel()).toMatchObject({ isOpen: false, surfaces: [] });
      expect(floatingSource()).toBeUndefined();

      snapshot([session("phone")]);
      expect(tabs()).toEqual([PHONE]);
      expect(floatingSource()).toMatchObject({ deviceId: "phone" });

      // A tab the user asked for outlives its session, but not a power-off.
      expect(openFloatingDeviceInPanel(ref)).toBe(true);
      for (const step of steps) step();
      expect(panel()).toMatchObject({ isOpen: false, surfaces: [] });

      snapshot([session("phone")], noFloat);
      expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: PHONE });
    });
  });

  it("a pop-out that hides its side chat tab stays closed until the user opens it", () => {
    using _fixture = devicePanelFixture();
    useThreadPopoutStore.setState({
      popouts: [{ key: scopedThreadKey(ref), threadRef: ref } as ThreadPopout],
    });
    const sideChat = ThreadId.make("side-chat");
    panels().openThread(ref, sideChat);
    snapshot([session("phone")]);
    expect(tabs()).toEqual([`thread:${sideChat}`]);

    openPanel(true);
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: PHONE });
    expect(floatingSource()).toBeUndefined();
  });
});

describe("floating device panel in the app", () => {
  const deviceThread = threadWithHistory("device-float", 1);
  const deviceThreads = [deviceThread] as const;

  /** The app on one thread, whose agent can open and close the simulator. */
  async function openThread(_name: string, autoShowFloatingPreview = true) {
    const reset = () => {
      resetDeviceSessionBaselinesForTests();
      usePreviewMiniPlayerStore.setState({ byThreadKey: {} });
      resetRightPanelStore();
      useUiStateStore.getState().setSidebarProjectScopeKeys([]);
      useThreadSelectionStore.getState().clearSelection();
      toastManager.close();
      if (
        document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body
      ) {
        document.activeElement.blur();
      }
    };
    reset();
    await setViewport(1400, 900);
    publishDeviceState(makeDeviceState(null));
    const applySettings = () => {
      writeFocusModePreferences({
        ...DEFAULT_FOCUS_MODE_PREFERENCES,
        manualFocusModeEnabled: false,
      });
      usePopoutSlotStore.setState({ left: null, right: null });
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
        browserAutoShowFloatingPreview: autoShowFloatingPreview,
      });
    };
    const targetPath = `/${ENVIRONMENT_ID}/${deviceThread.id}`;
    if (mountedApp) {
      const current = mountedApp;
      const threadsChanged = current.threads !== deviceThreads;
      try {
        await act(() => {
          if (threadsChanged) {
            installFakeEnvironment(deviceThreads);
            current.threads = deviceThreads;
          }
          applySettings();
          return current.router.state.location.pathname !== targetPath
            ? current.router.navigate({ to: targetPath, replace: true })
            : undefined;
        });
        if (threadsChanged) {
          await poll(() => shellsMatchFixture(deviceThreads), { timeout: 10_000 }).toBe(true);
        }
        await expect.element(page.getByTestId("composer-editor"), { interval: 10 }).toBeVisible();
      } catch (error) {
        await disposeMountedApp();
        throw error;
      }
    } else {
      let env: Disposable | null = null;
      let extra: Disposable | null = null;
      let screen: Screen | null = null;
      try {
        env = installFakeEnvironment(deviceThreads);
        extra = installSharedRpcs();
        applySettings();
        const router = getRouter(createMemoryHistory({ initialEntries: [targetPath] }));
        await router.load();
        screen = await render(<AppRoot router={router} />, { router: false, locale: false });
        const live = await waitForAtomValue({
          registry: appAtomRegistry,
          atom: environmentShell.statusAtom(ENVIRONMENT_ID),
          predicate: (status) => status === "live",
          timeoutMs: 10_000,
        });
        if (!live) {
          throw new Error("The fake environment's thread shells never went live");
        }
        await poll(() => shellsMatchFixture(deviceThreads), { timeout: 10_000 }).toBe(true);
        await expect.element(page.getByTestId("composer-editor"), { interval: 10 }).toBeVisible();
        mountedApp = { router, screen, env, threads: deviceThreads, extra };
      } catch (error) {
        try {
          await resetWorkspaceState(true);
          await screen?.[Symbol.asyncDispose]();
        } finally {
          try {
            extra?.[Symbol.dispose]();
          } finally {
            env?.[Symbol.dispose]();
          }
        }
        throw error;
      }
    }
    const serve = (state: DeviceServiceState) =>
      act(() => {
        publishDeviceState(state);
        applyDeviceSnapshot(ENVIRONMENT_ID, state, {
          sheetLayout: false,
          autoShowFloatingPreview,
        });
      });
    await serve(makeDeviceState(null));
    return {
      threadKey: scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, deviceThread.id)),
      startDevice: () => serve(makeDeviceState(deviceThread.id)),
      endDevice: () => serve(makeDeviceState(null)),
      async [Symbol.asyncDispose]() {
        publishDeviceState(makeDeviceState(null));
        reset();
      },
    };
  }

  const float = page.getByLabelText("Floating device preview", { exact: true });
  const launcher = page.getByText("Open a surface", { exact: true });
  const toggle = page.getByRole("button", { name: "Toggle right panel", exact: true });
  const deviceTab = page.getByRole("button", { name: "Test iPhone", exact: true });
  const filesTab = page.getByRole("button", { name: "Files", exact: true });

  it("opening the panel shows the floating device, and closes again when the device ends", async () => {
    await using app = await openThread("device-float-open");
    await app.startDevice();
    await expect.element(float).toBeVisible();
    await expect.element(toggle).toHaveAttribute("aria-pressed", "false");

    await toggle.click();
    await expect.element(deviceTab).toHaveAttribute("aria-pressed", "true");
    await expect.element(float).not.toBeInTheDocument();
    await expect.element(launcher).not.toBeInTheDocument();

    await toggle.click();
    await expect.element(float).toBeVisible();
    await toggle.click();
    await expect.element(deviceTab).toHaveAttribute("aria-pressed", "true");
    await expect.element(float).not.toBeInTheDocument();

    await app.endDevice();
    await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
    await expect.element(deviceTab).not.toBeInTheDocument();
  });

  it("a device that starts beside an open tab waits in its own tab until selected", async () => {
    await using app = await openThread("device-float-tab");
    await toggle.click();
    await page.getByRole("button", { name: /^Files/ }).click();
    await app.startDevice();
    await expect.element(float).toBeVisible();
    await expect.element(filesTab).toHaveAttribute("aria-pressed", "true");

    await deviceTab.click();
    await expect.element(deviceTab).toHaveAttribute("aria-pressed", "true");
    await expect.element(float).not.toBeInTheDocument();
  });

  it("a device that starts while the launcher is open replaces the launcher", async () => {
    await using app = await openThread("device-float-launcher");
    await toggle.click();
    await expect.element(launcher).toBeVisible();
    await app.startDevice();
    await expect.element(deviceTab).toHaveAttribute("aria-pressed", "true");
    await expect.element(float).not.toBeInTheDocument();
  });

  it("with floating previews off, a device opens the closed panel until it ends", async () => {
    await using app = await openThread("device-float-off", false);
    await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
    await app.startDevice();
    await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
    await expect.element(deviceTab).toHaveAttribute("aria-pressed", "true");
    await expect.element(float).not.toBeInTheDocument();

    await app.endDevice();
    await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  });

  it("the Device action docks the floating device, then opens the picker", async () => {
    await using app = await openThread("device-float-action");
    await toggle.click();
    await page.getByRole("button", { name: /^Files/ }).click();
    await app.startDevice();
    await expect.element(float).toBeVisible();
    const chooseDevice = async () => {
      await page.getByRole("button", { name: "Add panel surface" }).click();
      await page.getByRole("menuitem", { name: /^Device/ }).click();
    };
    await chooseDevice();
    await expect.element(deviceTab).toHaveAttribute("aria-pressed", "true");
    await expect.element(float).not.toBeInTheDocument();

    await chooseDevice();
    await expect
      .poll(() => useRightPanelStore.getState().byThreadKey[app.threadKey]?.activeSurfaceId)
      .toBe("device");
    await expect.element(deviceTab).toBeInTheDocument();
  });
});
