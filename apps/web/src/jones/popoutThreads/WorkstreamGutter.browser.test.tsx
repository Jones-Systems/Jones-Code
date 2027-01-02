/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";

import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  personalThreadKey,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createMemoryHistory } from "@tanstack/react-router";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
// oxlint-disable-next-line t3code/require-disposable-render -- Reuses the mounted AppRoot shell across compatible tests and disposes it when the file finishes.
import { afterAll, afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "../../AppRoot";
import { toastManager } from "../../components/ui/toast";
import { THREAD_SIDEBAR_WIDTH_STORAGE_KEY } from "../../components/threadSidebarWidth";
import { useComposerDraftStore } from "../../composerDraftStore";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { useRightPanelStore } from "../../rightPanelStore";
import { getRouter, type AppRouter } from "../../router";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironmentSupportsSettlement, readThreadShells } from "../../state/entities";
import { environmentShell } from "../../state/shell";
import { waitForAtomValue } from "../../state/waitForAtomValue";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  type FakeDriver,
  type FakeThread,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
  runningRun,
  updateFakeServerConfig,
} from "../../../test/fakeEnvironment";
import { act, render, type Screen } from "../../../test/render";
import {
  DEFAULT_FOCUS_MODE_PREFERENCES,
  FOCUS_MODE_PREFERENCES_KEY,
  writeFocusModePreferences,
} from "../focusMode/focusModePreferences";
import { useFocusModeSessionStore } from "../focusMode/focusModeSession";
import type { FocusModeLayoutPreference } from "../focusMode/resolveFocusLayout";
import { FOCUS_SIDEBAR_WIDTH_STORAGE_KEY } from "../focusMode/useFocusSidebarLayout";
import {
  finishWorkstreamReferenceDrag,
  startWorkstreamReferenceDrag,
} from "../workstreams/workstreamReferenceDrop";
import { THREAD_STATUS_FILTER_SESSION_KEY } from "../threadStatusFilter/useThreadStatusFilter";
import { useThreadTitleDrag } from "../threadTitleDrag/threadTitleDrag";
import { fakeProfile, fakeProfileServer } from "../sidebarProfiles/fakeProfiles.test-support";
import { readActiveSidebarProfile, SELECTED_SIDEBAR_PROFILE_KEY } from "../sidebarProfiles/state";
import { registerWorkstreamThreadPlacement } from "../workstreams/workstreamThreadPlacement";
import { useThreadPopoutStore, type ThreadPopout } from "../../threadPopoutStore";
import { usePopoutSlotStore } from "./popoutSlotStore";
import { profileSlot, threadSlot, workstreamSlot, type PopoutSlots } from "./popoutSlots";
import { WORKSTREAM_GUTTER_WIDE_PX } from "./GutterWorkspacePane";
import { setWorkstreamGutterFilter } from "./workstreamGutterFilter";

// A chat that only says which thread it is, so the pane's wiring is what the tests read. The main
// one also reports the right panel, as the real chat does, so Focus Mode can hand it the gutter.
type ChatModule = typeof import("../../components/ChatView");
const chatFixture = vi.hoisted(() => ({
  ChatView: null as ChatModule["default"] | null,
  onMount: undefined as ((node: HTMLElement | null) => void) | undefined,
  resetMainPanel: undefined as (() => void) | undefined,
}));
vi.mock("../../components/ChatView", async () => {
  const [{ useEffect, useRef, useState }, { useReportFocusRightPanel }] = await Promise.all([
    import("react"),
    import("../focusMode/FocusModeLayoutContext"),
  ]);
  let mounts = 0;
  function ChatViewStub(props: Parameters<ChatModule["default"]>[0]) {
    const { ChatView } = chatFixture;
    const mount = useRef(++mounts);
    const [panelOpen, setPanelOpen] = useState(false);
    const main = props.embedded === undefined;
    useEffect(() => {
      if (!main) return;
      chatFixture.resetMainPanel = () => setPanelOpen(false);
      return () => {
        chatFixture.resetMainPanel = undefined;
      };
    }, [main]);
    useReportFocusRightPanel({ enabled: main, occupied: panelOpen, maximized: false });
    return (
      <section
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        ref={chatFixture.onMount}
        data-testid="chat"
        data-thread-id={props.threadId}
        data-embedded={String(!main)}
        data-mount={mount.current}
      >
        {ChatView && !main ? <ChatView {...props} /> : `Chat of ${props.threadId}`}
        {main ? (
          <button
            type="button"
            aria-label="Toggle right panel"
            onClick={() => setPanelOpen((open) => !open)}
          >
            Panel
          </button>
        ) : null}
      </section>
    );
  }
  return { default: ChatViewStub };
});
vi.mock("../../components/CommandPaletteHost", () => ({
  CommandPalette: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("../../components/settings/ThemeEditorHost", () => ({ ThemeEditorHost: () => null }));
vi.mock("../../jones/attentionNotifications/AttentionNotificationCoordinator", () => ({
  AttentionNotificationCoordinator: () => null,
}));
vi.mock("../../jones/pendingSends/PendingSendsCoordinator", () => ({
  PendingSendsCoordinator: () => null,
}));
vi.mock("../../jones/repoFreshness/RepoFreshnessNotice", () => ({
  RepoFreshnessNotice: () => null,
}));
vi.mock("../../jones/superwhisper/SuperwhisperCoordinator", () => ({
  SuperwhisperCoordinator: () => null,
}));
vi.mock("../../jones/threadMonitor/MonitorController", () => ({ MonitorController: () => null }));
vi.mock("../../jones/updates/ProviderUpdateNotice", () => ({ ProviderUpdateNotice: () => null }));
vi.mock(import("../../state/workstreamsPersonal"), async (original) => ({
  ...(await original()),
  usePersonalWorkstreams: vi.fn(),
}));
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (original) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    original<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const at = "2026-03-17T19:12:28.000Z";
const WORKSTREAM = "ws-gutter";
const OTHER_WORKSTREAM = "ws-other";

const make = (name: string, fields: Partial<FakeThread> = {}): FakeThread => ({
  ...threadWithHistory(name, 1),
  ...fields,
});
// The Workstream lists these in this order: its top thread is `beta`.
const main = make("alpha");
const beta = make("beta", { activeOrderKey: "a" });
const gamma = make("gamma", { activeOrderKey: "m" });
// The one thread that is working, which the status filter tells apart from the others.
const delta = {
  ...make("delta", { activeOrderKey: "t" }),
  runs: [runningRun(ThreadId.make("delta"), "delta-run-0", 1, "delta-user-0")],
} satisfies FakeThread;
const elsewhere = make("elsewhere", { activeOrderKey: "z" });
const members = [beta, gamma, delta];
const ref = (id: string) => scopeThreadRef(ENVIRONMENT_ID, ThreadId.make(id));

interface Options {
  readonly realHeader?: boolean;
  readonly slots?: PopoutSlots;
  readonly assigned?: ReadonlyArray<string>;
  readonly viewport?: number;
  readonly focusPercent?: number;
  readonly focusLayout?: FocusModeLayoutPreference;
  readonly lifecycle?: "active" | "completed";
  /** The Working shelf orders unpinned threads itself, so they only reorder with it off. */
  readonly workingShelf?: boolean;
}

function poll<T>(actual: () => T | Promise<T>, options?: Parameters<typeof expect.poll>[1]) {
  return expect.poll(actual, { interval: 5, ...options });
}

const initialViewport = { width: window.innerWidth, height: window.innerHeight };
let noMotionStyle: HTMLStyleElement | null = null;
let realChatViewPromise: Promise<ChatModule["default"]> | null = null;
let activeProfilesCount = 0;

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

const EMPTY_GUTTER_STATE: PersonalWorkstreamsState = {
  workstreams: [],
  environments: [],
  assignmentsByThreadKey: new Map(),
  pendingThreadKeys: new Set(),
  canCreate: true,
};
const sharedWorkstreamsAtom = Atom.make<PersonalWorkstreamsState>(EMPTY_GUTTER_STATE).pipe(
  Atom.keepAlive,
);
const unexpectedWorkstreamWrite = async () => {
  throw new Error("Unexpected Workstream write");
};
const sharedWorkstreamsController: ReturnType<typeof usePersonalWorkstreams>["controller"] = {
  get state() {
    return sharedWorkstreamsAtom;
  },
  canAssign: () => true,
  assign: unexpectedWorkstreamWrite,
  acknowledgeRouted: unexpectedWorkstreamWrite,
  create: unexpectedWorkstreamWrite,
  rename: unexpectedWorkstreamWrite,
  setColor: unexpectedWorkstreamWrite,
  setLifecycle: unexpectedWorkstreamWrite,
  reorder: unexpectedWorkstreamWrite,
  remove: unexpectedWorkstreamWrite,
  createAndAssign: unexpectedWorkstreamWrite,
  setEnvironments: vi.fn(),
  loadCache: vi.fn(),
  dispose: vi.fn(),
};

interface MountedGutter {
  readonly router: AppRouter;
  readonly screen: Screen;
  layoutKey: string;
}
let mountedGutter: MountedGutter | null = null;
let mountedGutterStale = false;
let retainedEnv: Disposable | null = null;
let retainedThreads: ReadonlyArray<FakeThread> | null = null;
let envDirty = true;

function sameThreadList(a: ReadonlyArray<FakeThread> | null, b: ReadonlyArray<FakeThread>) {
  return a !== null && a.length === b.length && a.every((thread, index) => thread === b[index]);
}

function setupEnvironment(
  fixtures: ReadonlyArray<FakeThread>,
  options?: Parameters<typeof installFakeEnvironment>[1],
): Disposable {
  const canSkip =
    retainedEnv !== null &&
    !envDirty &&
    options === undefined &&
    dispatchedCommands().length === 0 &&
    sameThreadList(retainedThreads, fixtures);
  if (!canSkip) {
    const env = installFakeEnvironment(fixtures, options);
    if (retainedEnv === null) retainedEnv = env;
    retainedThreads = fixtures;
    envDirty = options !== undefined;
  }
  return {
    [Symbol.dispose]() {
      if (options !== undefined || dispatchedCommands().length > 0) {
        envDirty = true;
      }
    },
  };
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

async function disposeMountedGutter() {
  const current = mountedGutter;
  mountedGutter = null;
  mountedGutterStale = false;
  if (!current) {
    appAtomRegistry.set(sharedWorkstreamsAtom, EMPTY_GUTTER_STATE);
    return;
  }
  try {
    resetGutterState(true);
    await current.screen[Symbol.asyncDispose]();
  } finally {
    appAtomRegistry.set(sharedWorkstreamsAtom, EMPTY_GUTTER_STATE);
    vi.mocked(usePersonalWorkstreams).mockReset();
  }
}

// oxlint-disable-next-line t3code/require-disposable-render -- Invalidates the reused AppRoot shell if a test fails mid-way so state cannot leak.
afterEach(async (ctx) => {
  if (ctx.task.result?.state === "fail") {
    envDirty = true;
    await disposeMountedGutter();
  }
});

// oxlint-disable-next-line t3code/require-disposable-render -- Tears down the shared AppRoot shell, environment, style tag, and viewport when the file finishes.
afterAll(async () => {
  try {
    await disposeMountedGutter();
  } finally {
    try {
      retainedEnv?.[Symbol.dispose]();
    } finally {
      retainedEnv = null;
      retainedThreads = null;
      envDirty = true;
      noMotionStyle?.remove();
      noMotionStyle = null;
      if (
        window.innerWidth !== initialViewport.width ||
        window.innerHeight !== initialViewport.height
      ) {
        await page.viewport(initialViewport.width, initialViewport.height);
      }
    }
  }
});

/** What a test leaves behind outside its tree: the stores and storage it set up. */
function resetGutterState(full = false) {
  if (full) {
    usePopoutSlotStore.setState({ left: null, right: null });
  }
  setWorkstreamGutterFilter("left", WORKSTREAM, null);
  setWorkstreamGutterFilter("right", WORKSTREAM, null);
  setWorkstreamGutterFilter("left", OTHER_WORKSTREAM, null);
  setWorkstreamGutterFilter("right", OTHER_WORKSTREAM, null);
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  useRightPanelStore.setState({
    byThreadKey: {},
    pendingMaximizeThreadKey: null,
    threadPanelVisibilityByThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
    terminalObservationsByThreadKey: {},
  });
  useFocusModeSessionStore.setState({ windowFullscreen: false, fullscreenOverride: null });
  chatFixture.resetMainPanel?.();
  finishWorkstreamReferenceDrag();
  toastManager.close();
  if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
    document.activeElement.blur();
  }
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
}

async function renderGutter(options: Options = {}) {
  const reusable =
    activeProfilesCount === 0 && sessionStorage.getItem(THREAD_STATUS_FILTER_SESSION_KEY) === null;
  if ((!reusable || mountedGutterStale) && mountedGutter) {
    await disposeMountedGutter();
  }
  const layoutKey = `${Boolean(options.realHeader)}:${options.viewport ?? 1920}:${options.focusLayout ?? "centered"}:${options.focusPercent ?? ""}`;
  const targetViewport = options.viewport ?? 1920;
  const viewportChanged = window.innerWidth !== targetViewport || window.innerHeight !== 1080;
  if (mountedGutter && reusable && (mountedGutter.layoutKey !== layoutKey || viewportChanged)) {
    // Unmount the gutter pane before swapping ChatViewStub or viewport geometry so
    // ResizeObserver and ChatViewStub measure fresh.
    await act(() => {
      usePopoutSlotStore.setState({ left: null, right: null });
    });
    mountedGutter.layoutKey = layoutKey;
  }
  // ChatView imports the workspace that mounts this stub. Let the mock finish registering
  // before loading the real module for the two header journeys.
  chatFixture.ChatView = options.realHeader
    ? await (realChatViewPromise ??= vi
        .importActual<ChatModule>("../../components/ChatView")
        .then((mod) => mod.default))
    : null;
  const assigned = options.assigned ?? members.map((thread) => thread.id);
  const state: PersonalWorkstreamsState = {
    workstreams: [WORKSTREAM, OTHER_WORKSTREAM].map((id, index) => ({
      id,
      name: id === WORKSTREAM ? "Gutter Work" : "Other Work",
      lifecycle: id === WORKSTREAM ? (options.lifecycle ?? "active") : "active",
      color: null,
      orderKey: index === 0 ? "m" : "t",
      createdAt: at,
      updatedAt: at,
    })),
    environments: [
      { environmentId: ENVIRONMENT_ID, status: "ready", confirmed: true, workstreamCount: 2 },
    ],
    assignmentsByThreadKey: new Map(
      [
        ...assigned.map((id) => [id, WORKSTREAM] as const),
        ["elsewhere", OTHER_WORKSTREAM] as const,
      ].map(([id, workstreamId]) => [
        personalThreadKey({ environmentId: ENVIRONMENT_ID, id: ThreadId.make(id) }),
        { threadId: ThreadId.make(id), workstreamId, revision: 1, updatedAt: at },
      ]),
    ),
    pendingThreadKeys: new Set(),
    canCreate: true,
  };
  vi.mocked(usePersonalWorkstreams).mockImplementation(function useGutterWorkstreams() {
    return { controller: sharedWorkstreamsController, state: useAtomValue(sharedWorkstreamsAtom) };
  });
  const slots = options.slots ?? { left: workstreamSlot(WORKSTREAM), right: null };
  const applySetup = () => {
    appAtomRegistry.set(sharedWorkstreamsAtom, state);
    writeFocusModePreferences({
      ...DEFAULT_FOCUS_MODE_PREFERENCES,
      manualFocusModeEnabled: true,
      focusModeLayout: options.focusLayout ?? "centered",
      ...(options.focusPercent === undefined
        ? {}
        : { focusModeWidthPercent: options.focusPercent }),
    });
    localStorage.setItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, "256");
    usePopoutSlotStore.setState({ left: slots.left, right: slots.right });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      ...(options.workingShelf === false ? { sidebarWorkingShelfEnabled: false } : {}),
      onboardingCompletedAt: at,
    });
  };
  await setViewport(targetViewport, 1080);
  const targetPath = `/${ENVIRONMENT_ID}/${main.id}`;
  const waitGutterReady = async () => {
    // The Workstream list is given synchronously, so the pane draws its sidebar at once, but its rows
    // and chat come from thread shells that arrive over the fake connection. The first test of the
    // file opens that connection cold, which took over two seconds on a loaded CI runner: longer
    // than a poll's default second. Each test starts once the environment's threads and config are live.
    const live = await waitForAtomValue({
      registry: appAtomRegistry,
      atom: environmentShell.statusAtom(ENVIRONMENT_ID),
      predicate: (status) => status === "live",
      timeoutMs: 10_000,
    });
    if (!live) {
      throw new Error("The fake environment's thread shells never went live");
    }
    await poll(
      () =>
        !readEnvironmentSupportsSettlement(ENVIRONMENT_ID) &&
        (retainedThreads !== null
          ? shellsMatchFixture(retainedThreads)
          : readThreadShells().some(
              (shell) => shell.environmentId === ENVIRONMENT_ID && shell.id === main.id,
            )),
      { timeout: 10_000 },
    ).toBe(true);
  };
  let router: AppRouter;
  let localScreen: Screen | null = null;
  if (mountedGutter && reusable) {
    router = mountedGutter.router;
    try {
      await act(() => {
        applySetup();
        return router.state.location.pathname !== targetPath
          ? router.navigate({ to: targetPath, replace: true })
          : undefined;
      });
      await waitGutterReady();
    } catch (error) {
      await disposeMountedGutter();
      throw error;
    }
  } else {
    applySetup();
    try {
      router = getRouter(createMemoryHistory({ initialEntries: [targetPath] }));
      await router.load();
      localScreen = await render(<AppRoot router={router} />, { router: false, locale: false });
      await waitGutterReady();
    } catch (error) {
      try {
        await localScreen?.[Symbol.asyncDispose]();
      } finally {
        resetGutterState(true);
        appAtomRegistry.set(sharedWorkstreamsAtom, EMPTY_GUTTER_STATE);
        vi.mocked(usePersonalWorkstreams).mockReset();
      }
      throw error;
    }
    if (reusable) {
      mountedGutter = { router, screen: localScreen, layoutKey };
      localScreen = null;
    }
  }
  return {
    router,
    stateAtom: sharedWorkstreamsAtom,
    async [Symbol.asyncDispose]() {
      try {
        await localScreen?.[Symbol.asyncDispose]();
      } finally {
        resetGutterState(!reusable);
        if (!reusable) {
          appAtomRegistry.set(sharedWorkstreamsAtom, EMPTY_GUTTER_STATE);
          vi.mocked(usePersonalWorkstreams).mockReset();
        }
      }
    },
  };
}

const pane = (side: "left" | "right" = "left") =>
  document.querySelector<HTMLElement>(`[data-jones-popout-slot="${side}"]`);
const rail = (side: "left" | "right" = "left") =>
  pane(side)?.querySelector<HTMLElement>("[data-jones-popout-workstream-sidebar]") ?? null;
const railRows = () =>
  [...(rail()?.querySelectorAll<HTMLElement>("[data-personal-thread]") ?? [])].map(
    (row) => (JSON.parse(row.dataset.personalThread!) as [string, string])[1],
  );
const railRow = (id: string) =>
  [...(rail()?.querySelectorAll<HTMLElement>("[data-personal-thread]") ?? [])].find(
    (row) => row.dataset.personalThread === JSON.stringify([ENVIRONMENT_ID, id]),
  ) ?? null;
const paneChat = (side: "left" | "right" = "left") =>
  pane(side)?.querySelector<HTMLElement>('[data-testid="chat"]') ?? null;
const mainChat = () =>
  document.querySelector<HTMLElement>('[data-testid="chat"][data-embedded="false"]');
const notice = (kind: string) =>
  pane()?.querySelector<HTMLElement>(`[data-jones-popout-notice="${kind}"]`) ?? null;
const body = () => pane()?.querySelector<HTMLElement>("[data-jones-workstream-body]") ?? null;
const header = () => pane()?.querySelector<HTMLElement>("[data-jones-popout-header]") ?? null;
const selectedThread = () => {
  const slot = usePopoutSlotStore.getState().left;
  return slot?.kind === "workstream" ? (slot.selectedThreadRef?.threadId ?? null) : null;
};
/** The rail's row for the thread the gutter shows, which the sidebar marks as the current page. */
const activeRows = () =>
  [...(rail()?.querySelectorAll<HTMLElement>("[data-sidebar-row][aria-current]") ?? [])].map(
    (row) =>
      (
        JSON.parse(row.closest<HTMLElement>("[data-personal-thread]")!.dataset.personalThread!) as [
          string,
          string,
        ]
      )[1],
  );
const clickRow = async (id: string) => {
  const target = railRow(id)?.querySelector<HTMLElement>("[data-sidebar-row]");
  if (!target) throw new Error(`No row for ${id} in the Workstream sidebar`);
  await userEvent.click(page.elementLocator(target));
};

it("opens the Workstream's own sidebar beside the live chat of its top thread", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using _gutter = await renderGutter();

  await poll(() => rail()).not.toBeNull();
  await poll(() => railRows()).toEqual(["beta", "gamma", "delta"]);
  await poll(() => paneChat()?.dataset.threadId).toBe("beta");
  expect(paneChat()?.dataset.embedded).toBe("true");
  expect(mainChat()?.dataset.threadId).toBe("alpha");

  // The sidebar is the sidebar's own card for this one Workstream, and no other.
  const sidebar = rail()!;
  expect(sidebar.matches("[data-jones-thread-board]")).toBe(true);
  expect(sidebar.querySelectorAll("[data-native-workstream]")).toHaveLength(1);
  expect(sidebar.querySelector('[data-jones-board-section="workstream"]')).not.toBeNull();
  expect(sidebar.querySelector('[data-workstream-group-slot="ws-gutter"]')).not.toBeNull();
  expect(sidebar.querySelector("[data-workstream-header]")?.textContent).toContain("Gutter Work");
  // The status pill sits above the card, so the header is one row: name, then count or actions.
  const pill = sidebar.querySelector('[data-status-pill="option-c"]')!;
  const card = sidebar.querySelector("[data-native-workstream]")!;
  expect(card.contains(pill)).toBe(false);
  expect(pill.getBoundingClientRect().bottom).toBeLessThanOrEqual(card.getBoundingClientRect().top);
  const middle = (selector: string) => {
    const box = card.querySelector(selector)!.getBoundingClientRect();
    return (box.top + box.bottom) / 2;
  };
  const titleMiddle = middle('[data-testid="personal-workstream-title"]');
  expect(Math.abs(middle("[data-personal-group-count]") - titleMiddle)).toBeLessThan(3);
  expect(sidebar.textContent).not.toContain("Other Work");
  expect(railRow("elsewhere")).toBeNull();
  expect(railRow("alpha")).toBeNull();
  expect(getComputedStyle(sidebar.closest("[data-jones-workstream-rail]")!).backgroundColor).toBe(
    getComputedStyle(document.querySelector('[data-slot="sidebar-inner"]')!).backgroundColor,
  );
  // The thread shown is the active row, though nothing was picked by hand.
  expect(activeRows()).toEqual(["beta"]);
  expect(selectedThread()).toBeNull();
});

it("gives the pane the main chat's top bar, with its own sidebar, details, open and close controls", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using _gutter = await renderGutter({ realHeader: true });
  await poll(() => paneChat()?.dataset.threadId).toBe("beta");

  const bar = header()!;
  expect(bar.matches("[data-chat-header]")).toBe(true);
  // The Workstream header spans both the rail and the live thread.
  expect(Math.round(bar.getBoundingClientRect().height)).toBe(52);
  await poll(() => bar.querySelector("h2")?.textContent).toBe("Thread beta");
  expect(bar.textContent).not.toMatch(/left|right/i);
  for (const name of [
    "Hide Workstream sidebar",
    "Toggle thread details panel",
    "Open in main",
    "Close pop-out",
  ]) {
    await expect.element(page.elementLocator(bar).getByRole("button", { name })).toBeVisible();
  }
  // No Netdata strip or host status in a pane's bar.
  expect(bar.querySelector('[role="status"]')).toBeNull();

  await setViewport(1280, 800);
  const showSidebar = page
    .elementLocator(bar)
    .getByRole("button", { name: "Show Workstream sidebar" });
  await expect.element(showSidebar).toBeVisible();
  const actions = page.elementLocator(bar).getByRole("button", { name: "Open in main" });
  expect(showSidebar.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
    actions.element().getBoundingClientRect().top,
  );
  await showSidebar.click();
  await poll(() => rail()).not.toBeNull();
  const workspace = pane()!.querySelector<HTMLElement>("[data-jones-popout-workspace]")!;
  expect(workspace.getBoundingClientRect().width).toBe(body()!.getBoundingClientRect().width);
});

it("switches only the gutter's thread when a row is picked, and the main view stays put", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using gutter = await renderGutter({ realHeader: true });
  const { router } = gutter;
  await poll(() => paneChat()?.dataset.threadId).toBe("beta");
  const firstMount = paneChat()!.dataset.mount;

  await clickRow("gamma");

  await poll(() => paneChat()?.dataset.threadId).toBe("gamma");
  // A new chat for the new thread, keyed by the thread.
  expect(paneChat()!.dataset.mount).not.toBe(firstMount);
  expect(selectedThread()).toBe("gamma");
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/alpha`);
  expect(mainChat()?.dataset.threadId).toBe("alpha");
  expect(activeRows()).toEqual(["gamma"]);
  await expect.element(page.elementLocator(header()!).getByText("Thread gamma")).toBeVisible();
  expect(rail()).not.toBeNull();
});

it("keeps the rail's scroll position and mount while the thread changes", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using _gutter = await renderGutter();
  await poll(() => rail()).not.toBeNull();
  const sidebar = rail();

  await clickRow("delta");
  await poll(() => paneChat()?.dataset.threadId).toBe("delta");

  expect(rail()).toBe(sidebar);
});

it("keeps an explicit pick when the filter hides its row, and the sidebar's own filters untouched", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using _gutter = await renderGutter();
  await poll(() => railRows()).toEqual(["beta", "gamma", "delta"]);
  await clickRow("gamma");
  await poll(() => paneChat()?.dataset.threadId).toBe("gamma");
  const mainSidebarRows = () =>
    document.querySelectorAll('[data-native-workstream="ws-gutter"] [data-personal-thread]').length;
  const before = mainSidebarRows();

  await userEvent.click(
    page.elementLocator(rail()!.querySelector('[data-status-pill-segment="working"]')!),
  );

  // Only the thread waiting on an answer is listed, and the gutter still shows the picked one.
  await poll(() => railRows()).toEqual(["delta"]);
  expect(paneChat()?.dataset.threadId).toBe("gamma");
  expect(selectedThread()).toBe("gamma");
  // The sidebar's lists were never filtered by a gutter's choice.
  expect(mainSidebarRows()).toBe(before);
  expect(localStorage.getItem('jones:workstreams:status-filter:"ws-gutter"')).toBeNull();

  // Clearing the choice brings every thread back.
  await act(() => setWorkstreamGutterFilter("left", WORKSTREAM, null));
  await poll(() => railRows()).toEqual(["beta", "gamma", "delta"]);
});

it("switches the gutter's Workstream from the button beside the filter", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using _gutter = await renderGutter();
  await poll(() => railRows()).toEqual(["beta", "gamma", "delta"]);

  await userEvent.click(page.getByRole("button", { name: "Switch Workstream: Gutter Work" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Other Work" }));

  await poll(() => railRows()).toEqual(["elsewhere"]);
  await poll(() => paneChat()?.dataset.threadId).toBe("elsewhere");
  // Only this gutter moved: no thread was reassigned and the main chat stayed put.
  expect(mainChat()?.dataset.threadId).toBe("alpha");
  expect(rail()?.querySelector("[data-jones-gutter-workstream-picker]")?.textContent).toBe(
    "Other Work",
  );
});

it("wraps a long thread title onto a second line and keeps a short one at one", async () => {
  const long = make("long", {
    title: "Diagnose the TestFlight install failures on every device we still support",
    activeOrderKey: "b",
  });
  using _environment = setupEnvironment([main, beta, long, elsewhere]);
  await using _gutter = await renderGutter({ assigned: ["beta", "long"] });
  await poll(() => railRows()).toEqual(["beta", "long"]);

  const titleHeight = (id: string) =>
    railRow(id)!.querySelector("[data-jones-thread-title]")!.getBoundingClientRect().height;
  expect(titleHeight("long")).toBeCloseTo(titleHeight("beta") * 2, 0);
});

const pressNextThread = () => userEvent.keyboard("{Control>}{Shift>}]{/Shift}{/Control}");

it("steps the Workstream gutter under the mouse, and leaves it alone once the mouse is elsewhere", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  await using gutter = await renderGutter();
  await poll(() => paneChat()?.dataset.threadId).toBe("beta");
  const mainPath = gutter.router.history.location.pathname;

  await userEvent.hover(page.elementLocator(paneChat()!));
  await pressNextThread();
  await poll(() => paneChat()?.dataset.threadId).toBe("gamma");
  await pressNextThread();
  await poll(() => paneChat()?.dataset.threadId).toBe("delta");
  // The last row is the end: the main chat does not move in its place.
  await pressNextThread();
  expect(selectedThread()).toBe("delta");
  expect(gutter.router.history.location.pathname).toBe(mainPath);

  await userEvent.hover(page.elementLocator(mainChat()!));
  await pressNextThread();
  expect(selectedThread()).toBe("delta");
});

it("steps a thread gutter through the sidebar's threads when the mouse is over it", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  await using _gutter = await renderGutter({
    slots: { left: threadSlot(ref("beta")), right: threadSlot(ref("gamma")) },
  });
  await poll(() => paneChat("left")?.dataset.threadId).toBe("beta");
  await poll(() => paneChat("right")?.dataset.threadId).toBe("gamma");

  await userEvent.hover(page.elementLocator(paneChat("left")!));
  await pressNextThread();
  // The other gutter already shows gamma, so the step passes over it.
  await poll(() => paneChat("left")?.dataset.threadId).toBe("delta");
  expect(paneChat("right")?.dataset.threadId).toBe("gamma");
  expect(mainChat()?.dataset.threadId).toBe("alpha");
});

it("falls back to the top thread when the picked thread leaves the Workstream", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using gutter = await renderGutter();
  const { stateAtom } = gutter;
  await poll(() => railRows()).toEqual(["beta", "gamma", "delta"]);
  await clickRow("gamma");
  await poll(() => paneChat()?.dataset.threadId).toBe("gamma");

  const current = appAtomRegistry.get(stateAtom);
  const assignments = new Map(current.assignmentsByThreadKey);
  assignments.delete(
    personalThreadKey({ environmentId: ENVIRONMENT_ID, id: ThreadId.make("gamma") }),
  );
  await act(() =>
    appAtomRegistry.set(stateAtom, { ...current, assignmentsByThreadKey: assignments }),
  );

  await poll(() => railRows()).toEqual(["beta", "delta"]);
  await poll(() => paneChat()?.dataset.threadId).toBe("beta");
});

it("parks only the chat while the main view shows the picked thread, and the sidebar stays usable", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using gutter = await renderGutter();
  const { router } = gutter;
  await poll(() => paneChat()?.dataset.threadId).toBe("beta");

  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: "beta" },
    }),
  );

  await poll(() => notice("parked")).not.toBeNull();
  expect(paneChat()).toBeNull();
  expect(mainChat()?.dataset.threadId).toBe("beta");
  expect(rail()).not.toBeNull();
  expect(railRows()).toEqual(["beta", "gamma", "delta"]);
  // The rail still picks a thread to show, which is no longer parked.
  await clickRow("gamma");
  await poll(() => paneChat()?.dataset.threadId).toBe("gamma");
  expect(notice("parked")).toBeNull();
  expect(mainChat()?.dataset.threadId).toBe("beta");

  // And when the main view moves on, the pick returns.
  await clickRow("beta");
  await poll(() => notice("parked")).not.toBeNull();
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: "alpha" },
    }),
  );
  await poll(() => paneChat()?.dataset.threadId).toBe("beta");
});

it("shows a notice instead of a chat for a Workstream with no active thread, with the sidebar's new-thread control", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using _gutter = await renderGutter({ assigned: [] });

  await poll(() => notice("empty")).not.toBeNull();
  expect(notice("empty")?.textContent).toContain("No active threads");
  expect(paneChat()).toBeNull();
  expect(rail()).not.toBeNull();
  expect(railRows()).toEqual([]);
  expect(rail()?.textContent).toContain("No threads match the current filters");
  expect(header()?.querySelector("h2")?.textContent).toBe("Gutter Work");
  await expect
    .element(
      page.elementLocator(rail()!).getByRole("button", { name: "New thread in Gutter Work" }),
    )
    .toBeVisible();
});

it("shows a notice for a Workstream that was closed, and still takes a Workstream dropped on it", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using _gutter = await renderGutter({ lifecycle: "completed" });

  await poll(() => notice("missing")).not.toBeNull();
  expect(notice("missing")?.textContent).toContain("Workstream not found");
  expect(rail()).toBeNull();
  expect(paneChat()).toBeNull();

  const source = document.createElement("div");
  document.body.append(source);
  const transfer = new DataTransfer();
  startWorkstreamReferenceDrag(
    { dataTransfer: transfer, currentTarget: source } as never,
    OTHER_WORKSTREAM,
    { id: OTHER_WORKSTREAM, name: "Other Work" },
  );
  await act(() => {
    notice("missing")!.dispatchEvent(
      new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
  });
  source.remove();

  await poll(() => usePopoutSlotStore.getState().left).toEqual(workstreamSlot(OTHER_WORKSTREAM));
  await poll(() => rail()?.textContent).toContain("Other Work");
  await poll(() => paneChat()?.dataset.threadId).toBe("elsewhere");
});

it("closes the slot from the pane's close button, leaving an empty gutter to drop on", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using _gutter = await renderGutter();
  await poll(() => rail()).not.toBeNull();

  await userEvent.click(
    page.elementLocator(header()!).getByRole("button", { name: "Close pop-out" }),
  );

  await poll(() => usePopoutSlotStore.getState().left).toBeNull();
  await poll(() => document.querySelector('[data-jones-popout-gutter-drop="left"]')).not.toBeNull();
  expect(pane()).toBeNull();
});

it("opens the picked thread in the main view from the header", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using gutter = await renderGutter();
  const { router } = gutter;
  await poll(() => paneChat()?.dataset.threadId).toBe("beta");
  await clickRow("gamma");
  await poll(() => paneChat()?.dataset.threadId).toBe("gamma");

  await userEvent.click(
    page.elementLocator(header()!).getByRole("button", { name: "Open in main" }),
  );

  await poll(() => router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/gamma`);
  // The thread is the main view's now, so the pane parks its chat and keeps the sidebar.
  await poll(() => notice("parked")).not.toBeNull();
  expect(rail()).not.toBeNull();
});

it("docks the sidebar when the gutter is wide, remembers a hand toggle, and restores it", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using _gutter = await renderGutter({ focusPercent: 40 });
  await poll(() => rail()).not.toBeNull();
  expect(body()!.getBoundingClientRect().width).toBeGreaterThanOrEqual(WORKSTREAM_GUTTER_WIDE_PX);
  const docked = () => pane()?.querySelector('[data-jones-workstream-rail="docked"]') ?? null;
  expect(docked()).not.toBeNull();
  // The rail sits to the left of the chat, inside the pane's body under its top bar.
  expect(rail()!.getBoundingClientRect().right).toBeLessThanOrEqual(
    paneChat()!.getBoundingClientRect().left + 1,
  );
  expect(rail()!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
    header()!.getBoundingClientRect().bottom - 1,
  );

  await userEvent.click(
    page.elementLocator(header()!).getByRole("button", { name: "Hide Workstream sidebar" }),
  );
  await poll(docked).toBeNull();
  expect(rail()).toBeNull();
  expect(usePopoutSlotStore.getState().left).toEqual({
    ...workstreamSlot(WORKSTREAM),
    sidebarOpen: false,
  });
  expect(paneChat()?.dataset.threadId).toBe("beta");

  await userEvent.click(
    page.elementLocator(header()!).getByRole("button", { name: "Show Workstream sidebar" }),
  );
  await poll(docked).not.toBeNull();
  expect(usePopoutSlotStore.getState().left).toEqual({
    ...workstreamSlot(WORKSTREAM),
    sidebarOpen: true,
  });
});

it("collapses the sidebar into a slide-over drawer when the gutter is narrow", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using _gutter = await renderGutter({ focusPercent: 80 });
  await poll(() => paneChat()?.dataset.threadId).toBe("beta");
  expect(body()!.getBoundingClientRect().width).toBeLessThan(WORKSTREAM_GUTTER_WIDE_PX);
  expect(rail()).toBeNull();

  await userEvent.click(
    page.elementLocator(header()!).getByRole("button", { name: "Show Workstream sidebar" }),
  );
  await poll(() => rail()).not.toBeNull();
  const drawer = pane()!.querySelector<HTMLElement>('[data-jones-workstream-rail="drawer"]')!;
  expect(drawer).not.toBeNull();
  // It slides over the chat instead of pushing it.
  expect(paneChat()!.getBoundingClientRect().width).toBe(body()!.getBoundingClientRect().width);
  expect(usePopoutSlotStore.getState().left).toEqual(workstreamSlot(WORKSTREAM));

  await clickRow("gamma");
  await poll(() => paneChat()?.dataset.threadId).toBe("gamma");
  // Picking is what the drawer was for.
  await poll(() => rail()).toBeNull();

  await userEvent.click(
    page.elementLocator(header()!).getByRole("button", { name: "Show Workstream sidebar" }),
  );
  await poll(() => rail()).not.toBeNull();
  await userEvent.keyboard("{Escape}");
  await poll(() => rail()).toBeNull();

  await userEvent.click(
    page.elementLocator(header()!).getByRole("button", { name: "Show Workstream sidebar" }),
  );
  await poll(() => rail()).not.toBeNull();
  // The part of the scrim the drawer leaves uncovered, at the pane's right edge.
  const scrim = pane()!.querySelector<HTMLElement>("[data-jones-workstream-scrim]")!;
  await userEvent.click(page.elementLocator(scrim), {
    position: { x: scrim.getBoundingClientRect().width - 6, y: 40 },
  });
  await poll(() => rail()).toBeNull();
});

it("keeps the Workstream in storage while the right panel takes the right gutter, and restores it", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using _gutter = await renderGutter({
    slots: {
      left: null,
      right: { ...workstreamSlot(WORKSTREAM, ref("gamma")), sidebarOpen: true },
    },
    focusPercent: 40,
  });
  await poll(() => paneChat("right")?.dataset.threadId).toBe("gamma");
  const stored = usePopoutSlotStore.getState().right;

  await userEvent.click(page.getByRole("button", { name: "Toggle right panel", exact: true }));
  await poll(() =>
    document.querySelector("[data-focus-core]")?.getAttribute("data-focus-right-panel"),
  ).toBe("gutter");
  await poll(() => pane("right")).toBeNull();
  expect(usePopoutSlotStore.getState().right).toEqual(stored);

  await userEvent.click(page.getByRole("button", { name: "Toggle right panel", exact: true }));
  await poll(() => paneChat("right")?.dataset.threadId).toBe("gamma");
  expect(rail("right")).not.toBeNull();
  expect(usePopoutSlotStore.getState().right).toEqual(stored);
});

it("starts another Workstream in the slot from the baseline filter", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using _gutter = await renderGutter();
  await poll(() => railRows()).toEqual(["beta", "gamma", "delta"]);
  await userEvent.click(
    page.elementLocator(rail()!.querySelector('[data-status-pill-segment="working"]')!),
  );
  await poll(() => railRows()).toEqual(["delta"]);

  // The other Workstream is not narrowed by a choice made for this one.
  usePopoutSlotStore.getState().openWorkstreamInSlot("left", OTHER_WORKSTREAM);
  await poll(() => railRows()).toEqual(["elsewhere"]);
  expect(
    rail()?.querySelector('[data-status-pill-segment="working"][aria-pressed="true"]'),
  ).toBeNull();
});

it("does not park a Workstream thread in the right gutter for an unmounted left slot in left-aligned mode", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using _gutter = await renderGutter({
    viewport: 1512,
    focusLayout: "auto",
    slots: { left: threadSlot(ref("beta")), right: workstreamSlot(WORKSTREAM) },
  });
  await poll(() => paneChat("right")?.dataset.threadId).toBe("beta");
  expect(document.querySelector('[data-focus-gutter="left"]')).toBeNull();
  await poll(
    () =>
      rail("right")?.closest<HTMLElement>("[data-jones-workstream-rail]")?.dataset
        .jonesWorkstreamRail,
  ).toBe("docked");
});

it("parks a Workstream gutter chat when its picked thread is in a desktop pop-out window and brings it back", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  const closeWindow = vi.fn();
  const stopMirroringStyles = vi.fn();
  const betaRef = ref("beta");
  const fakeDoc = document.implementation.createHTMLDocument("popout");
  const fakePopout = {
    key: scopedThreadKey(betaRef),
    name: "t3-thread-popout:ws-test",
    threadRef: betaRef,
    window: {
      document: fakeDoc,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      close: closeWindow,
    } as unknown as Window,
    chat: fakeDoc.createElement("div"),
    popups: fakeDoc.createElement("div"),
    ChatView: (() => null) as unknown as ThreadPopout["ChatView"],
    stopMirroringStyles,
  } satisfies ThreadPopout;
  await using _gutter = await renderGutter();
  await poll(() => paneChat()?.dataset.threadId).toBe("beta");
  try {
    useThreadPopoutStore.setState({ popouts: [fakePopout], citations: {}, workingKey: null });
    await poll(() => notice("windowed")).not.toBeNull();
    expect(paneChat()).toBeNull();
    expect(rail()).not.toBeNull();

    await userEvent.click(
      page.elementLocator(pane()!).getByRole("button", { name: "Bring back here" }),
    );
    expect(closeWindow).toHaveBeenCalledTimes(1);
    await poll(() => paneChat()?.dataset.threadId).toBe("beta");
  } finally {
    useThreadPopoutStore.setState({ popouts: [], citations: {}, workingKey: null });
  }
});

/** Presses a row and moves the pointer to a point, leaving it held there. */
async function dragRow(id: string, to: { x: number; y: number }) {
  const source = railRow(id)!.querySelector<HTMLElement>("[data-sidebar-row]")!;
  const box = source.getBoundingClientRect();
  const fire = (target: EventTarget, type: string, x: number, y: number) =>
    act(() => {
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          isPrimary: true,
          buttons: type === "pointerup" ? 0 : 1,
          clientX: x,
          clientY: y,
        }),
      );
    });
  await fire(source, "pointerdown", box.left + 20, box.top + 10);
  await fire(document, "pointermove", to.x, to.y);
  return { release: () => fire(document, "pointerup", to.x, to.y) };
}
const centerOf = (element: Element) => {
  const box = element.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
};
function SettledTitle() {
  const onPointerDown = useThreadTitleDrag(
    scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("done")),
    "Done",
  );
  return (
    <button
      type="button"
      onPointerDown={onPointerDown}
      style={{ position: "fixed", top: 0, left: 0 }}
    >
      Done
    </button>
  );
}
/** Stands in for the sidebar's own writes, after the mounted sidebar has registered them. */
function stubPlacement() {
  const place = vi.fn(async () => true);
  const unregister = registerWorkstreamThreadPlacement({
    canMove: () => true,
    canPosition: () => true,
    place,
    reorderPinned: vi.fn(async () => true),
  });
  return {
    place,
    [Symbol.dispose]() {
      unregister();
      mountedGutterStale = true;
    },
  };
}

it("reorders a gutter row by dragging it onto another row's edge", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using _gutter = await renderGutter();
  await poll(() => railRows()).toEqual(["beta", "gamma", "delta"]);
  using placement = stubPlacement();

  const last = railRow("delta")!;
  const box = last.getBoundingClientRect();
  const drag = await dragRow("beta", { x: box.left + box.width / 2, y: box.bottom - 6 });
  expect(last.dataset.threadTitleInsertion).toBe("after");
  expect(document.querySelector("[data-personal-thread-drag]")).not.toBeNull();
  await drag.release();

  expect(placement.place).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: "beta" }),
    WORKSTREAM,
    expect.objectContaining({ id: "delta" }),
    true,
  );
  expect(last.dataset.threadTitleInsertion).toBeUndefined();
  expect(document.querySelector("[data-personal-thread-drag]")).toBeNull();
  // The drag is not a click: the gutter still shows its top thread.
  expect(selectedThread()).toBeNull();
});

it("saves a gutter reorder while the sidebar shows Recent", async () => {
  sessionStorage.setItem(THREAD_STATUS_FILTER_SESSION_KEY, JSON.stringify("recent"));
  using _filter = {
    [Symbol.dispose]: () => sessionStorage.removeItem(THREAD_STATUS_FILTER_SESSION_KEY),
  };
  const pinnedAt = DateTime.makeUnsafe(at);
  const pins = [
    make("pin-one", { pinnedAt, pinOrderKey: "g" }),
    make("pin-two", { pinnedAt, pinOrderKey: "t" }),
  ];
  using _environment = setupEnvironment([main, ...pins, ...members, elsewhere], {
    activeThreadReorder: true,
    guardedActiveThreadReorder: true,
    pinnedThreadReorder: true,
  });
  await using _gutter = await renderGutter({
    assigned: [...pins, ...members].map((thread) => thread.id),
    workingShelf: false,
  });
  await poll(() => railRows()).toEqual(["pin-one", "pin-two", "beta", "gamma", "delta"]);
  const dropBelow = async (id: string, neighbor: string) => {
    const target = railRow(neighbor)!;
    const box = target.getBoundingClientRect();
    const drag = await dragRow(id, { x: box.left + box.width / 2, y: box.bottom - 6 });
    expect(target.dataset.threadTitleInsertion).toBe("after");
    await drag.release();
  };
  const writes = (type: "thread.active.reorder" | "thread.pin.reorder") =>
    dispatchedCommands().flatMap((command) => (command.type === type ? [command.threadId] : []));

  await dropBelow("beta", "delta");
  await poll(() => writes("thread.active.reorder")).toEqual(["beta"]);
  await dropBelow("pin-one", "pin-two");
  await poll(() => writes("thread.pin.reorder")).toEqual(["pin-one"]);
});

it("moves a row into the Workstream of the other gutter", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using _gutter = await renderGutter({
    slots: { left: workstreamSlot(WORKSTREAM), right: workstreamSlot(OTHER_WORKSTREAM) },
  });
  await poll(() => railRows()).toEqual(["beta", "gamma", "delta"]);
  await poll(() => rail("right")?.querySelector("[data-personal-thread]")).toBeTruthy();
  using placement = stubPlacement();

  const row = rail("right")!.querySelector("[data-personal-thread]")!;
  const box = row.getBoundingClientRect();
  const drag = await dragRow("gamma", { x: box.left + box.width / 2, y: box.top + 6 });
  expect(rail("right")!.querySelector("[data-thread-drop-target]")).not.toBeNull();
  await drag.release();

  expect(placement.place).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: "gamma" }),
    OTHER_WORKSTREAM,
    expect.objectContaining({ id: "elsewhere" }),
    false,
  );
});

it("restores a settled member dropped on its own Workstream's gutter", async () => {
  const done = make("done", { settled: true });
  using _environment = setupEnvironment([main, ...members, elsewhere, done]);
  await using _gutter = await renderGutter({ assigned: [...members, done].map(({ id }) => id) });
  await poll(() => railRows()).toEqual(["beta", "gamma", "delta"]);
  envDirty = true;
  await updateFakeServerConfig((config) => ({
    ...config,
    environment: {
      ...config.environment,
      capabilities: { ...config.environment.capabilities, threadSettlement: true },
    },
  }));
  await poll(() => readEnvironmentSupportsSettlement(ENVIRONMENT_ID)).toBe(true);
  await using title = await render(<SettledTitle />, { router: false, locale: false });
  const fire = (target: EventTarget, type: string, { x, y }: { x: number; y: number }) =>
    act(() =>
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          isPrimary: true,
          buttons: type === "pointerup" ? 0 : 1,
          clientX: x,
          clientY: y,
        }),
      ),
    );
  const source = title.container.querySelector("button")!;
  const to = centerOf(railRow("beta")!);
  await fire(source, "pointerdown", centerOf(source));
  await fire(document, "pointermove", to);
  expect(rail()!.querySelector("[data-thread-drop-target]")).not.toBeNull();
  await fire(document, "pointerup", to);
  await poll(() =>
    dispatchedCommands().flatMap((command) =>
      command.type === "thread.unsettle" ? [command.threadId] : [],
    ),
  ).toEqual(["done"]);
});

it("picks a row dropped on its own Workstream pane and keeps the Workstream open", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  await using _gutter = await renderGutter();
  await poll(() => paneChat()?.dataset.threadId).toBe("beta");

  const drag = await dragRow("gamma", centerOf(header()!));
  await drag.release();

  await poll(() => paneChat()?.dataset.threadId).toBe("gamma");
  expect(selectedThread()).toBe("gamma");
  expect(rail()).not.toBeNull();
});

/** Work holds the Workstream and the loose main thread; Home holds the other Workstream. */
async function installProfiles() {
  const server = fakeProfileServer(ENVIRONMENT_ID, {
    profiles: [fakeProfile("work", "Work", "a"), fakeProfile("home", "Home", "b")],
    workstreams: { [WORKSTREAM]: "work", [OTHER_WORKSTREAM]: "home" },
    threads: { loose: "work" },
  });
  const resources = new DisposableStack();
  activeProfilesCount += 1;
  envDirty = true;
  resources.defer(() => {
    activeProfilesCount -= 1;
    envDirty = true;
  });
  try {
    resources.use(answerRpc("sidebarProfiles.subscribe", server.subscribe));
    resources.use(answerRpc("sidebarProfiles.put", server.put));
    resources.defer(() => localStorage.removeItem(SELECTED_SIDEBAR_PROFILE_KEY));
    await updateFakeServerConfig((config) => ({
      ...config,
      environment: {
        ...config.environment,
        capabilities: { ...config.environment.capabilities, sidebarProfiles: { version: 2 } },
      },
    }));
  } catch (error) {
    resources.dispose();
    throw error;
  }
  return { server, [Symbol.dispose]: () => resources.dispose() };
}
const circle = (name: string) =>
  page
    .getByRole("group", { name: "Sidebar profiles" })
    .getByRole("button", { name: new RegExp(`^Show ${name}`) });
const gutterZone = () =>
  document.querySelector<HTMLElement>('[data-jones-popout-gutter-drop="left"]')!;

async function dragCircle(name: string, to: { x: number; y: number }) {
  await expect.element(circle(name)).toBeVisible();
  const source = circle(name).element();
  const from = centerOf(source);
  const fire = (type: string, x: number, y: number) =>
    act(() => {
      source.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
          button: 0,
          buttons: type === "pointerup" ? 0 : 1,
          clientX: x,
          clientY: y,
        }),
      );
    });
  await fire("pointerdown", from.x, from.y);
  await fire("pointermove", from.x + 10, from.y);
  await poll(() => document.querySelector("[data-sidebar-profile-dragging]")).not.toBeNull();
  await fire("pointermove", to.x, to.y);
  return { release: () => fire("pointerup", to.x, to.y) };
}

it("opens a profile dragged from its circle in a gutter of its own", async () => {
  const loose = make("loose", { activeOrderKey: "b" });
  using _environment = setupEnvironment([main, loose, ...members, elsewhere]);
  using profiles = await installProfiles();
  await using _gutter = await renderGutter({ slots: { left: null, right: null } });
  await expect.element(circle("Work")).toBeVisible();

  const start = centerOf(circle("Work").element());
  const drag = await dragCircle("Work", centerOf(gutterZone()));
  expect(centerOf(circle("Work").element())).toEqual(start);
  expect(gutterZone().hasAttribute("data-profile-pane-over")).toBe(true);
  expect(document.querySelector("[data-profile-drag-ghost]")?.textContent).toBe("Work");
  await drag.release();

  expect(usePopoutSlotStore.getState().left).toEqual(profileSlot("work"));
  expect(document.querySelector("[data-profile-drag-ghost]")).toBeNull();
  expect(document.documentElement.hasAttribute("data-profile-drag")).toBe(false);
  await poll(() => pane()?.dataset.jonesPopoutKind).toBe("profile");
  await poll(() => railRows()).toEqual(["loose", "beta", "gamma", "delta"]);
  expect(railRow("elsewhere")).toBeNull();
  await poll(() => paneChat()?.dataset.threadId).toBe("loose");
  // The drop is no reorder, and the main sidebar and chat stay where they were.
  expect(profiles.server.names()).toEqual(["Work", "Home"]);
  expect(profiles.server.snapshot().profiles.every((profile) => profile.rev === 1)).toBe(true);
  expect(readActiveSidebarProfile()).toBeNull();
  expect(mainChat()?.dataset.threadId).toBe("alpha");

  await clickRow("gamma");
  await poll(() => paneChat()?.dataset.threadId).toBe("gamma");
  expect(usePopoutSlotStore.getState().left).toEqual(profileSlot("work", ref("gamma")));

  // The button beside the filter changes this gutter alone.
  await userEvent.click(page.getByRole("button", { name: "Switch profile: Work" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Home" }));
  await poll(() => railRows()).toEqual(["elsewhere"]);
  expect(readActiveSidebarProfile()).toBeNull();
});

it("neither opens nor reorders a profile released where no pane takes it", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  using profiles = await installProfiles();
  await using _gutter = await renderGutter({ slots: { left: null, right: null } });

  const drag = await dragCircle("Work", centerOf(mainChat()!));
  await drag.release();

  expect(usePopoutSlotStore.getState()).toMatchObject({ left: null, right: null });
  expect(profiles.server.snapshot().profiles.every((profile) => profile.rev === 1)).toBe(true);
});

it("never mounts one thread's chat in a Workstream gutter and its profile's gutter", async ({
  onTestFinished,
}) => {
  // A second chat can mount and disappear before the next paint. Check every commit.
  const duplicates: string[] = [];
  chatFixture.onMount = (node) => {
    const id = node?.dataset.threadId;
    if (
      id &&
      paneChat("left")?.dataset.threadId === id &&
      paneChat("right")?.dataset.threadId === id
    ) {
      duplicates.push(id);
    }
  };
  onTestFinished(() => {
    chatFixture.onMount = undefined;
  });
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  using _profiles = await installProfiles();
  await using _gutter = await renderGutter({
    slots: { left: workstreamSlot(WORKSTREAM), right: profileSlot("work") },
  });
  await poll(() => paneChat("left")?.dataset.threadId).toBe("beta");
  await poll(
    () => pane("right")?.querySelector('[data-jones-popout-notice="parked"]')?.textContent,
  ).toContain("Showing in the other gutter");
  expect(paneChat("right")).toBeNull();

  // The left gutter moving on frees the thread for the right one.
  await clickRow("gamma");
  await poll(() => paneChat("right")?.dataset.threadId).toBe("beta");

  await clickRow("beta");
  await poll(() => paneChat("left")?.dataset.threadId).toBe("beta");
  await poll(() => paneChat("right")).toBeNull();
  expect(duplicates).toEqual([]);
});

it("still reorders when the pointer strays a little below the row, but not far above it", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  using profiles = await installProfiles();
  await using _gutter = await renderGutter({ slots: { left: null, right: null } });
  await expect.element(circle("Home")).toBeVisible();
  const home = centerOf(circle("Home").element());
  const row = circle("Home")
    .element()
    .closest("[data-sidebar-profile-bar]")!
    .getBoundingClientRect();

  const far = await dragCircle("Work", { x: home.x, y: row.top - 60 });
  await far.release();
  expect(profiles.server.snapshot().profiles.every((profile) => profile.rev === 1)).toBe(true);
  await poll(() => document.querySelector("[data-sidebar-profile-dragging]")).toBeNull();

  const near = await dragCircle("Work", { x: home.x, y: row.bottom + 8 });
  expect(document.querySelector("[data-profile-drag-ghost]")).toBeNull();
  await near.release();
  // The fake server keeps its Map in insertion order. A reorder changes the saved keys.
  await poll(() =>
    profiles.server
      .snapshot()
      .profiles.toSorted((a, b) => (a.orderKey < b.orderKey ? -1 : a.orderKey > b.orderKey ? 1 : 0))
      .map((profile) => profile.name),
  ).toEqual(["Home", "Work"]);
  await poll(() => centerOf(circle("Home").element()).x).toBeLessThan(home.x);
  expect(usePopoutSlotStore.getState()).toMatchObject({ left: null, right: null });
});

it("opens a profile dropped just inside the gutter beside its row", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  using profiles = await installProfiles();
  await using _gutter = await renderGutter({ slots: { left: null, right: null } });
  await expect.element(circle("Work")).toBeVisible();

  const drag = await dragCircle("Work", {
    x: gutterZone().getBoundingClientRect().right - 6,
    y: centerOf(circle("Work").element()).y,
  });
  await drag.release();

  expect(usePopoutSlotStore.getState().left).toEqual(profileSlot("work"));
  expect(profiles.server.snapshot().profiles.every((profile) => profile.rev === 1)).toBe(true);
});

it("ignores a profile dropped on a pop-out composer but opens it on the header", async () => {
  using _environment = setupEnvironment([main, ...members, elsewhere]);
  using profiles = await installProfiles();
  await using _gutter = await renderGutter({ realHeader: true });
  const composer = () => pane()?.querySelector('[data-chat-composer-form="true"]');
  await poll(composer).toBeTruthy();

  const cancel = await dragCircle("Home", centerOf(composer()!));
  expect(document.querySelector("[data-profile-pane-over]")).toBeNull();
  await cancel.release();
  expect(usePopoutSlotStore.getState().left).toEqual(workstreamSlot(WORKSTREAM));

  const swap = await dragCircle("Home", centerOf(header()!));
  expect(header()?.hasAttribute("data-profile-pane-over")).toBe(true);
  await swap.release();
  expect(usePopoutSlotStore.getState().left).toEqual(profileSlot("home"));
  await poll(() => paneChat()?.dataset.threadId).toBe("elsewhere");
  expect(readActiveSidebarProfile()).toBeNull();
  expect(mainChat()?.dataset.threadId).toBe("alpha");
  expect(profiles.server.snapshot().profiles.every((profile) => profile.rev === 1)).toBe(true);
});
