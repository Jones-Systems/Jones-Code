/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";
import { useAtomValue } from "@effect/atom-react";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import type { PersonalWorkstreamsState } from "@t3tools/client-runtime/jones/workstreams/personal";
import { pinOrderKeyBetween } from "@t3tools/client-runtime/state/thread-sort";
import { derivePhysicalProjectKeyFromPath } from "@t3tools/client-runtime/state/project-grouping";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { useRef } from "react";
// oxlint-disable-next-line t3code/require-disposable-render -- Reuses the mounted AppRoot shell across compatible tests and disposes it when the file finishes.
import { afterAll, expect, it, type Mock, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import {
  threadContextDropTargetProps,
  useThreadContextDrop,
} from "~/components/chat/threadContextDrag";
import { environmentCatalog } from "~/connection/catalog";
import { ToastProvider, toastManager } from "~/components/ui/toast";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { sidebarRowsAreHeld } from "~/jones/navigation/steadySidebar";
import { useThreadTitleDrag } from "~/jones/threadTitleDrag/threadTitleDrag";
import { getRouter, type AppRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  readEnvironmentSupportsActiveReorder,
  readEnvironmentSupportsGuardedActiveReorder,
  readEnvironmentSupportsPinReorder,
  readEnvironmentSupportsPinning,
  readEnvironmentSupportsSettlement,
  readThreadShells,
} from "~/state/entities";
import { usePersonalWorkstreams } from "~/state/workstreamsPersonal";
import { useThreadSelectionStore } from "~/threadSelectionStore";
import { useUiStateStore } from "~/uiStateStore";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  refreshFakeShell,
  rejectPendingCommand,
  threadWithHistory,
  updateFakeServerConfig,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { act, render, type Screen } from "../../../test/render";
import { DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS } from "../environmentFilters/model";
import { sidebarEnvironmentFiltersAtom } from "../environmentFilters/state";
import { getSettlementNotificationController } from "../settlementNotifications/controller";
import {
  SettlementNotificationToastContent,
  SingleSettlementToastBody,
} from "../settlementNotifications/SettlementNotificationToastContent";
import { fakeProfile, fakeProfileServer } from "../sidebarProfiles/fakeProfiles.test-support";
import { SELECTED_SIDEBAR_PROFILE_KEY, selectSidebarProfile } from "../sidebarProfiles/state";
import { THREAD_STATUS_FILTER_SESSION_KEY } from "../threadStatusFilter/useThreadStatusFilter";
import { showPersonalPositionWaiting } from "./personalNotifications";
import { personalGroupCollapsedKey } from "./personalSidebarOrder";
import { personalThreadExpandedKey, personalThreadLimitKey } from "./personalThreadWindow";

vi.mock("~/components/ChatView", () => ({ default: () => null }));
vi.mock("~/components/CommandPaletteHost", async () => {
  const { ThreadContextDragGhost } = await import("~/components/chat/ThreadContextDragGhost");
  return {
    CommandPalette: ({ children }: { children: React.ReactNode }) => (
      <>
        <ThreadContextDragGhost />
        {children}
      </>
    ),
  };
});
vi.mock("~/components/settings/ThemeEditorHost", () => ({ ThemeEditorHost: () => null }));
vi.mock("~/jones/attentionNotifications/AttentionNotificationCoordinator", () => ({
  AttentionNotificationCoordinator: () => null,
}));
vi.mock("~/jones/pendingSends/PendingSendsCoordinator", () => ({
  PendingSendsCoordinator: () => null,
}));
vi.mock("~/jones/repoFreshness/RepoFreshnessNotice", () => ({ RepoFreshnessNotice: () => null }));
vi.mock("~/jones/superwhisper/SuperwhisperCoordinator", () => ({
  SuperwhisperCoordinator: () => null,
}));
vi.mock("~/jones/threadMonitor/MonitorController", () => ({ MonitorController: () => null }));
vi.mock("~/jones/updates/ProviderUpdateNotice", () => ({ ProviderUpdateNotice: () => null }));
vi.mock(import("~/state/workstreamsPersonal"), async (original) => ({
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
vi.mock(import("~/jones/hostStatus/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));
const placements = vi.hoisted((): Array<Promise<boolean>> => []);
vi.mock(import("./personalThreadPlacement"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    placePersonalThread: (input: Parameters<typeof actual.placePersonalThread>[0]) => {
      const result = actual.placePersonalThread(input);
      placements.push(result);
      return result;
    },
  };
});

// Code-split route chunks otherwise transform inside the first test's timeout.
const warm = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
await Promise.all(
  warm
    .matchRoutes(`/${ENVIRONMENT_ID}/warm-up`)
    .map((match) => warm.loadRouteChunk(warm.looseRoutesById[match.routeId]!)),
);

const at = "2026-03-17T19:12:28.000Z";
const woke = { lastSnoozeWakeAt: DateTime.makeUnsafe("2026-03-18T00:00:00Z") };
const individuallySnoozed = { snoozedUntil: DateTime.makeUnsafe("2098-01-01T00:00:00Z") };
const secondEnvironment = EnvironmentId.make("environment-render-second");
const outsideProject = ProjectId.make("outside-project");
const makeThread = (id: string, fields: Partial<FakeThread> = {}): FakeThread => ({
  ...threadWithHistory(id, 0),
  ...fields,
});
const workAndHome = {
  profiles: [fakeProfile("work", "Work", "a0"), fakeProfile("home", "Home", "a1")],
  threads: { "1-work": "work", "2-home": "home", "3-work": "work", "4-home": "home" },
};
const activePane = () => document.querySelector<HTMLElement>("[data-profile-pane]:not([inert])");

async function selectProfile(name: "All" | "Work" | "Home") {
  await page
    .getByRole("group", { name: "Sidebar profiles" })
    .getByRole("button", { name: name === "All" ? "Show All" : new RegExp(`^Show ${name}\\b`) })
    .click();
  await waitFor(() => {
    expect(activePane()).toHaveAttribute(
      "data-profile-pane",
      name === "All" ? "" : name.toLowerCase(),
    );
    expect(document.querySelector("[data-profile-shield]")).toHaveAttribute("hidden");
  });
}

function lane(id: string | null) {
  return [...(activePane()?.querySelectorAll<HTMLElement>("[data-native-workstream]") ?? [])].find(
    (section) => section.dataset.nativeWorkstream === JSON.stringify(id),
  );
}

function rows(id: string | null) {
  return [...(lane(id)?.querySelectorAll<HTMLElement>("[data-personal-thread]") ?? [])].map(
    (row) => JSON.parse(row.dataset.personalThread!)[1] as string,
  );
}

function row(id: string, pinned = false) {
  const attribute = pinned ? "threadItem" : "personalThread";
  const selector = pinned ? "[data-thread-item]" : "[data-personal-thread]";
  const key = pinned
    ? scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, ThreadId.make(id)))
    : JSON.stringify([ENVIRONMENT_ID, id]);
  const element = [...(activePane()?.querySelectorAll<HTMLElement>(selector) ?? [])].find(
    (entry) => entry.dataset[attribute] === key,
  );
  if (!element) throw new Error(`Missing row ${id}`);
  return element;
}

function press(
  target: EventTarget,
  type: string,
  element: Element,
  fraction: number,
  buttons = type === "pointerup" ? 0 : 1,
) {
  const bounds = element.getBoundingClientRect();
  return pressAt(
    target,
    type,
    {
      clientX: bounds.left + bounds.width / 2,
      clientY: bounds.top + bounds.height * fraction,
    },
    buttons,
  );
}

function pressAt(
  target: EventTarget,
  type: string,
  { clientX, clientY }: Pick<PointerEvent, "clientX" | "clientY">,
  buttons = type === "pointerup" ? 0 : 1,
) {
  const event = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true,
    button: 0,
    buttons,
    clientX,
    clientY,
  });
  target.dispatchEvent(event);
  return event;
}

const insertion = () => document.querySelector("[data-personal-thread-insertion]");
// A live pointer sensor blocks the context menu until it finishes, in sort and context drags alike.
function dragLive() {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  document.documentElement.dispatchEvent(event);
  return event.defaultPrevented;
}
const positionNotice = () => page.getByText("Thread can't be placed here", { exact: true });

async function waitForDragLayout(source: HTMLElement, destination?: HTMLElement) {
  await waitFor(() => {
    expect(sidebarRowsAreHeld()).toBe(false);
    // The board wrapper can still be translating even though its rows are visible.
    const moving = document.getAnimations().some(({ effect, playState }) => {
      if (!(effect instanceof KeyframeEffect) || !(effect.target instanceof Element)) return false;
      return (
        (effect.target.contains(source) ||
          (destination !== undefined && effect.target.contains(destination))) &&
        playState === "running" &&
        Number.isFinite(effect.getComputedTiming().endTime)
      );
    });
    expect(moving).toBe(false);
  });
}

function startPress(row: HTMLElement, surface: HTMLElement, fraction: number) {
  // The shift guard owns the 500 ms after a layout change. Start a new synthetic
  // gesture after that window without sending a press the guard would swallow.
  using _clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 500);
  expect(press(row, "pointerdown", surface, fraction).defaultPrevented).toBe(false);
}

async function beginDrag(from: HTMLElement, destination?: HTMLElement) {
  const source = from.querySelector<HTMLElement>("[data-sidebar-row]") ?? from;
  const fromShelf = from.dataset.threadItem !== undefined;
  if (fromShelf) {
    await waitFor(() => expect(readEnvironmentSupportsPinning(ENVIRONMENT_ID)).toBe(true));
  }
  await waitForDragLayout(from, destination);
  await act(() => {
    startPress(from, source, 0.5);
    if (fromShelf) press(document, "pointermove", source, 0.7);
  });
}

const shelfBoundaries = ["pointerleave", "outside viewport", "lostpointercapture"] as const;

function leaveShelfDrag(boundary: (typeof shelfBoundaries)[number], source: HTMLElement) {
  return act(() => {
    if (boundary === "lostpointercapture") {
      press(source, boundary, source, 0.5);
      return;
    }
    document.documentElement.dispatchEvent(
      new PointerEvent(boundary === "pointerleave" ? "pointerleave" : "pointermove", {
        bubbles: boundary !== "pointerleave",
        cancelable: true,
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
        buttons: 1,
        clientX: -1,
        clientY: source.getBoundingClientRect().top,
      }),
    );
  });
}

async function previewDropAt(from: HTMLElement, neighbor: HTMLElement, after = false) {
  let fraction = after ? 0.8 : 0.2;
  if (from.dataset.personalThread !== undefined) {
    await waitForDragLayout(from, neighbor);
    const source = from.getBoundingClientRect();
    const target = neighbor.getBoundingClientRect();
    const sourceBeforeNeighbor =
      from.parentElement === neighbor.parentElement && source.top < target.top;
    const packedTop = target.top - (sourceBeforeNeighbor ? source.height : 0);
    const ghostTop = packedTop + target.height * (after ? 0.75 : 0.25);
    const grab = sourceBeforeNeighbor ? 0.9 : 0.15;
    fraction = (ghostTop + source.height * grab - target.top) / target.height;
    await act(() => startPress(from, from, grab));
  } else await beginDrag(from, neighbor);
  let landing!: PointerEvent;
  await act(() => {
    landing = press(document, "pointermove", neighbor, fraction);
  });
  const gap = insertion();
  if (gap) expect(after ? gap.previousElementSibling : gap.nextElementSibling).toBe(neighbor);
  return { gap, landing };
}

async function dropAt(from: HTMLElement, neighbor: HTMLElement, after = false) {
  const { gap, landing } = await previewDropAt(from, neighbor, after);
  await act(() => pressAt(document, "pointerup", landing));
  return gap !== null;
}

async function selectProject(name: "render" | "All projects") {
  await page.getByLabelText(/^Filter threads by project/).click();
  const option = page.getByRole("option", { name, exact: true });
  await option.click();
  await expect.element(option, { interval: 10 }).not.toBeInTheDocument();
}

const activeWrites = () =>
  dispatchedCommands().filter((command) => command.type === "thread.active.reorder");
const pins = () => dispatchedCommands().filter((command) => command.type === "thread.pin");
const unpins = () => dispatchedCommands().filter((command) => command.type === "thread.unpin");
const pinWrites = () =>
  dispatchedCommands().filter((command) => command.type === "thread.pin.reorder");

const { waitFor: rawWaitFor } = vi;
const waitFor: typeof vi.waitFor = (callback, options) =>
  rawWaitFor(
    callback,
    typeof options === "number" ? { timeout: options, interval: 5 } : { interval: 5, ...options },
  );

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
  if (window.innerWidth !== width || window.innerHeight !== height) {
    await page.viewport(width, height);
  }
}

const notifyLocalStorageKey = (key: string) =>
  window.dispatchEvent(new CustomEvent("t3code:local_storage_change", { detail: { key } }));

type WorkstreamsController = ReturnType<typeof usePersonalWorkstreams>["controller"];
const EMPTY_WORKSTREAMS_STATE: PersonalWorkstreamsState = {
  workstreams: [],
  environments: [],
  assignmentsByThreadKey: new Map(),
  pendingThreadKeys: new Set(),
  canCreate: false,
};
const sharedWorkstreamsAtom = Atom.make<PersonalWorkstreamsState>(EMPTY_WORKSTREAMS_STATE).pipe(
  Atom.keepAlive,
);
let activeWorkstreamsController: WorkstreamsController | null = null;
const sharedWorkstreamsController: WorkstreamsController = {
  get state() {
    return sharedWorkstreamsAtom;
  },
  canAssign: (...args) => activeWorkstreamsController!.canAssign(...args),
  assign: (...args) => activeWorkstreamsController!.assign(...args),
  acknowledgeRouted: (...args) => activeWorkstreamsController!.acknowledgeRouted(...args),
  create: (...args) => activeWorkstreamsController!.create(...args),
  rename: (...args) => activeWorkstreamsController!.rename(...args),
  setColor: (...args) => activeWorkstreamsController!.setColor(...args),
  setLifecycle: (...args) => activeWorkstreamsController!.setLifecycle(...args),
  reorder: (...args) => activeWorkstreamsController!.reorder(...args),
  remove: (...args) => activeWorkstreamsController!.remove(...args),
  createAndAssign: (...args) => activeWorkstreamsController!.createAndAssign(...args),
  setEnvironments: (...args) => activeWorkstreamsController?.setEnvironments(...args),
  loadCache: (...args) => activeWorkstreamsController?.loadCache(...args),
  dispose: (...args) => activeWorkstreamsController?.dispose(...args),
};

interface MountedSidebar {
  router: AppRouter;
  screen: Screen;
  readonly env: Disposable;
}
let mountedSidebar: MountedSidebar | null = null;
const activeNoticeToasts = new Set<ReturnType<typeof toastManager.add>>();

async function clearOpenToasts() {
  const controller = getSettlementNotificationController();
  const visible = controller.getSnapshot().visible;
  if (visible.length > 0) {
    await act(() => controller.dismiss(visible.map(({ id }) => id)));
  }
  const hasToast =
    activeNoticeToasts.size > 0 ||
    document.querySelector('[data-slot="toast-viewport"] [data-slot="toast-close"]') !== null;
  await act(() => {
    for (const id of activeNoticeToasts) toastManager.close(id);
    activeNoticeToasts.clear();
    toastManager.close();
  });
  if (!hasToast) return;
  const closeButtons = () =>
    document.querySelectorAll<HTMLButtonElement>(
      '[data-slot="toast-viewport"] [data-slot="toast-close"]',
    );
  if (closeButtons().length > 0) {
    await act(() => {
      for (const button of closeButtons()) button.click();
    });
  }
  try {
    await rawWaitFor(
      () => {
        if (closeButtons().length > 0) {
          throw new Error("Waiting for toast to close");
        }
      },
      { interval: 2, timeout: 300 },
    );
  } catch {
    // If a toast updated mid-pointer-gesture refuses to dismiss, remount cleanly on the next test.
    if (mountedSidebar) await disposeMountedSidebar({ skipToastClear: true });
  }
}

async function disposeMountedSidebar(options?: { readonly skipToastClear?: boolean }) {
  const current = mountedSidebar;
  if (!current) {
    appAtomRegistry.set(sharedWorkstreamsAtom, EMPTY_WORKSTREAMS_STATE);
    return;
  }
  mountedSidebar = null;
  try {
    if (!options?.skipToastClear) {
      await clearOpenToasts();
    }
    await current.screen[Symbol.asyncDispose]();
  } finally {
    current.env[Symbol.dispose]();
    appAtomRegistry.set(sharedWorkstreamsAtom, EMPTY_WORKSTREAMS_STATE);
    activeWorkstreamsController = null;
    vi.mocked(usePersonalWorkstreams).mockReset();
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    useThreadSelectionStore.getState().clearSelection();
  }
}

// oxlint-disable-next-line t3code/require-disposable-render -- Tears down the shared AppRoot shell, style tag, and viewport when the file finishes.
afterAll(async () => {
  try {
    await disposeMountedSidebar();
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

type WorkstreamAssign = ReturnType<typeof usePersonalWorkstreams>["controller"]["assign"];

function shellsMatchFixture(threads: readonly FakeThread[]): boolean {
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

async function withSidebar(
  {
    threads,
    assignments,
    folders = false,
    snoozed = false,
    workstreamsReady = true,
    guardedActiveThreadReorder = true,
    secondaryThreads,
    holdCommand,
    linkAlphaProject = false,
    canCreate = false,
    viewportHeight = 1000,
    profiles,
  }: {
    threads: FakeThread[];
    assignments: Readonly<Record<string, string>>;
    folders?: boolean;
    snoozed?: boolean;
    workstreamsReady?: boolean;
    guardedActiveThreadReorder?: boolean;
    secondaryThreads?: readonly FakeThread[];
    holdCommand?: (command: ReturnType<typeof dispatchedCommands>[number]) => boolean;
    linkAlphaProject?: boolean;
    canCreate?: boolean;
    viewportHeight?: number;
    profiles?: Parameters<typeof fakeProfileServer>[1];
  },
  inspect: (fixture: {
    assign: Mock<WorkstreamAssign>;
    finishDrop: () => Promise<boolean>;
    /** Replays the first `accepted` active writes (all by default) into the shell. */
    replaySavedOrder: (accepted?: number) => Promise<void>;
    wakeAlpha: () => Promise<void>;
    wakeThread: (id: string) => Promise<void>;
    retitle: (id: string) => Promise<void>;
    unpinSavedThread: (id: string) => Promise<void>;
    addThread: (thread: FakeThread) => Promise<void>;
    enableWorkstreams: () => Promise<void>;
    remount: () => Promise<void>;
  }) => Promise<void>,
) {
  ensureNoMotionStyle();
  const reusable =
    !profiles &&
    !secondaryThreads &&
    sessionStorage.getItem(THREAD_STATUS_FILTER_SESSION_KEY) === null;
  if (!reusable && mountedSidebar) {
    await disposeMountedSidebar();
  }
  const windowPreferences = [null, "alpha", "beta", "created"].flatMap((id) =>
    [personalGroupCollapsedKey(id), personalThreadExpandedKey(id), personalThreadLimitKey(id)].map(
      (key) => [key, localStorage.getItem(key)] as const,
    ),
  );
  for (const [key, value] of windowPreferences) {
    if (value !== null) {
      localStorage.removeItem(key);
      notifyLocalStorageKey(key);
    }
  }
  using _restoreWindow = {
    [Symbol.dispose]() {
      for (const [key, value] of windowPreferences) {
        const current = localStorage.getItem(key);
        if (value === null) {
          if (current !== null) {
            localStorage.removeItem(key);
            notifyLocalStorageKey(key);
          }
        } else if (current !== value) {
          localStorage.setItem(key, value);
          notifyLocalStorageKey(key);
        }
      }
    },
  };
  const state: PersonalWorkstreamsState = {
    workstreams: ["Alpha", "Beta"].map((name, index) => ({
      id: name.toLowerCase(),
      name,
      lifecycle: "active",
      color: null,
      orderKey: index === 0 ? "m" : "t",
      createdAt: at,
      updatedAt: at,
      ...(linkAlphaProject && index === 0
        ? {
            nameIcon: {
              projectKey: derivePhysicalProjectKeyFromPath(ENVIRONMENT_ID, "/workspace/render"),
              updatedAt: at,
            },
          }
        : {}),
      ...(snoozed && index === 0
        ? { snoozedAt: at, snoozedUntil: "2099-01-01T00:00:00.000Z" }
        : {}),
    })),
    environments: [
      {
        environmentId: ENVIRONMENT_ID,
        status: workstreamsReady ? "ready" : "update_required",
        confirmed: true,
        workstreamCount: 2,
      },
    ],
    assignmentsByThreadKey: new Map(
      [
        ...threads.map(({ id }) => ({ environmentId: ENVIRONMENT_ID, id })),
        ...(secondaryThreads ?? []).map(({ id }) => ({ environmentId: secondEnvironment, id })),
      ].flatMap((thread) => {
        const { id } = thread;
        const workstreamId = assignments[id];
        return workstreamId === undefined
          ? []
          : [
              [
                personalThreadKey(thread),
                { threadId: id, workstreamId, revision: 1, updatedAt: at },
              ] as const,
            ];
      }),
    ),
    pendingThreadKeys: new Set(),
    canCreate,
  };
  const assign = vi.fn<WorkstreamAssign>(async (thread, workstreamId) => {
    const current = appAtomRegistry.get(sharedWorkstreamsAtom);
    const next = new Map(current.assignmentsByThreadKey);
    next.set(personalThreadKey(thread), {
      threadId: thread.id,
      workstreamId,
      revision: 2,
      updatedAt: at,
    });
    appAtomRegistry.set(sharedWorkstreamsAtom, { ...current, assignmentsByThreadKey: next });
    return { ok: true, value: undefined };
  });
  const unexpectedMutation = async () => {
    throw new Error("Unexpected Workstream definition write");
  };
  const controller: WorkstreamsController = {
    get state() {
      return sharedWorkstreamsAtom;
    },
    canAssign: () => true,
    assign,
    acknowledgeRouted: unexpectedMutation,
    create: unexpectedMutation,
    rename: unexpectedMutation,
    setColor: unexpectedMutation,
    setLifecycle: unexpectedMutation,
    reorder: unexpectedMutation,
    remove: unexpectedMutation,
    createAndAssign: async (thread, name) => {
      if (!canCreate) return unexpectedMutation();
      const current = appAtomRegistry.get(sharedWorkstreamsAtom);
      const created = {
        id: "created",
        name,
        lifecycle: "active" as const,
        color: null,
        orderKey: "z",
        createdAt: at,
        updatedAt: at,
      };
      appAtomRegistry.set(sharedWorkstreamsAtom, {
        ...current,
        workstreams: [...current.workstreams, created],
      });
      await assign(thread, created.id);
      return { ok: true, value: created };
    },
    setEnvironments: vi.fn(),
    loadCache: vi.fn(),
    dispose: vi.fn(),
  };
  activeWorkstreamsController = controller;
  vi.mocked(usePersonalWorkstreams).mockImplementation(function usePlacementWorkstreams() {
    return { controller: sharedWorkstreamsController, state: useAtomValue(sharedWorkstreamsAtom) };
  });
  const envOptions = {
    activeThreadReorder: true,
    guardedActiveThreadReorder,
    pinnedThreadReorder: true,
    extraProjects: [{ id: outsideProject, title: "outside" }],
    ...(holdCommand ? { holdCommand } : {}),
    ...(secondaryThreads
      ? {
          secondary: { environmentId: secondEnvironment, label: "Mini", threads: secondaryThreads },
        }
      : {}),
  };
  let localEnv: Disposable | null = null;
  let screen: Screen | null = null;
  let secondaryRegistered = false;
  let failed = false;
  using profileResources = new DisposableStack();
  try {
    if (!mountedSidebar) {
      localEnv = installFakeEnvironment(threads, envOptions);
    }
    if (profiles) {
      const profileServer = fakeProfileServer(ENVIRONMENT_ID, profiles);
      const selected = localStorage.getItem(SELECTED_SIDEBAR_PROFILE_KEY);
      const cacheKey = `jones.sidebar-profiles.snapshot.v1:${ENVIRONMENT_ID}`;
      const cached = localStorage.getItem(cacheKey);
      profileResources.defer(() => {
        selectSidebarProfile(selected);
        if (cached === null) localStorage.removeItem(cacheKey);
        else localStorage.setItem(cacheKey, cached);
      });
      selectSidebarProfile(null);
      profileResources.use(answerRpc("sidebarProfiles.subscribe", profileServer.subscribe));
      profileResources.use(answerRpc("sidebarProfiles.put", profileServer.put));
      await updateFakeServerConfig((config) => ({
        ...config,
        environment: {
          ...config.environment,
          capabilities: { ...config.environment.capabilities, sidebarProfiles: { version: 1 } },
        },
      }));
    }
    placements.length = 0;
    const finishDrop = async () => {
      await waitFor(() => expect(placements).toHaveLength(1));
      return placements.shift()!;
    };
    const targetPath = `/${ENVIRONMENT_ID}/${threads[0]!.id}`;
    const applySettings = () => {
      appAtomRegistry.set(sharedWorkstreamsAtom, state);
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        boringSidebarEnabled: folders,
        sidebarWorkingShelfEnabled: false,
        onboardingCompletedAt: at,
      });
      useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    };
    await setViewport(1400, viewportHeight);
    const waitReady = async (checkFilterVisible: boolean) => {
      const recentFilter =
        sessionStorage.getItem(THREAD_STATUS_FILTER_SESSION_KEY) === JSON.stringify("recent");
      await waitFor(
        () => {
          if (checkFilterVisible) {
            expect(activePane()).not.toBeNull();
          }
          expect(sidebarRowsAreHeld()).toBe(false);
          expect(readEnvironmentSupportsActiveReorder(ENVIRONMENT_ID)).toBe(true);
          expect(readEnvironmentSupportsPinReorder(ENVIRONMENT_ID)).toBe(true);
          expect(readEnvironmentSupportsGuardedActiveReorder(ENVIRONMENT_ID)).toBe(
            guardedActiveThreadReorder,
          );
          expect(readEnvironmentSupportsSettlement(ENVIRONMENT_ID)).toBe(false);
          expect(shellsMatchFixture(threads)).toBe(true);
          if (!workstreamsReady || recentFilter) {
            expect(activePane()?.querySelector("[data-native-workstream]")).toBeNull();
          } else {
            expect(activePane()?.querySelector("[data-native-workstream]")).not.toBeNull();
          }
        },
        { timeout: 10_000 },
      );
    };
    const mount = async () => {
      const router = getRouter(createMemoryHistory({ initialEntries: [targetPath] }));
      await router.load();
      const mountedScreen = await render(<AppRoot router={router} />, {
        router: false,
        locale: false,
      });
      try {
        await waitReady(true);
      } catch (error) {
        await mountedScreen[Symbol.asyncDispose]();
        throw error;
      }
      return { router, screen: mountedScreen };
    };
    if (mountedSidebar && reusable) {
      const current = mountedSidebar;
      await act(() => {
        installFakeEnvironment(threads, envOptions);
        applySettings();
        return current.router.state.location.pathname !== targetPath
          ? current.router.navigate({ to: targetPath, replace: true })
          : undefined;
      });
      await waitReady(false);
      screen = current.screen;
    } else {
      applySettings();
      const mounted = await mount();
      screen = mounted.screen;
      if (reusable) {
        mountedSidebar = { router: mounted.router, screen: mounted.screen, env: localEnv! };
        localEnv = null;
      }
    }
    if (secondaryThreads) {
      const connectionId = "fixture-secondary";
      const label = "Mini";
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The browser fixture uses the mounted app's Atom registry.
      await Effect.runPromise(
        environmentCatalog.register.run(
          appAtomRegistry,
          new BearerConnectionRegistration({
            target: new BearerConnectionTarget({
              environmentId: secondEnvironment,
              connectionId,
              label,
            }),
            profile: new BearerConnectionProfile({
              environmentId: secondEnvironment,
              connectionId,
              label,
              httpBaseUrl: window.location.origin,
              wsBaseUrl: window.location.origin.replace(/^http/, "ws"),
            }),
            credential: new BearerConnectionCredential({ token: "synthetic-browser-fixture" }),
          }),
        ),
      );
      secondaryRegistered = true;
      await waitFor(() =>
        expect(
          readThreadShells().some(({ environmentId }) => environmentId === secondEnvironment),
        ).toBe(true),
      );
    }
    await inspect({
      assign,
      finishDrop,
      replaySavedOrder: async (accepted) => {
        const keys = new Map(
          activeWrites()
            .slice(0, accepted)
            .map(({ threadId, orderKey }) => [threadId, orderKey]),
        );
        const pinKeys = new Map(pinWrites().map(({ threadId, orderKey }) => [threadId, orderKey]));
        const newlyPinned = new Map(pins().map((command) => [command.threadId, command]));
        const unpinned = new Set(unpins().map(({ threadId }) => threadId));
        for (const [index, thread] of threads.entries()) {
          const pin = newlyPinned.get(thread.id);
          threads[index] = {
            ...thread,
            ...(keys.has(thread.id) ? { activeOrderKey: keys.get(thread.id)! } : {}),
            ...(pin
              ? { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: pin.orderKey ?? null }
              : {}),
            ...(pinKeys.has(thread.id) ? { pinOrderKey: pinKeys.get(thread.id)! } : {}),
            ...(unpinned.has(thread.id) ? { pinnedAt: null } : {}),
          };
        }
        await refreshFakeShell();
      },
      wakeAlpha: () =>
        act(() => {
          const current = appAtomRegistry.get(sharedWorkstreamsAtom);
          appAtomRegistry.set(sharedWorkstreamsAtom, {
            ...current,
            workstreams: current.workstreams.map((workstream) =>
              workstream.id === "alpha" ? { ...workstream, snoozedUntil: null } : workstream,
            ),
          });
        }),
      wakeThread: async (id) => {
        const index = threads.findIndex((thread) => thread.id === id);
        threads[index] = { ...threads[index]!, snoozedUntil: null, ...woke };
        await refreshFakeShell();
      },
      unpinSavedThread: async (id) => {
        const index = threads.findIndex((thread) => thread.id === id);
        threads[index] = { ...threads[index]!, pinnedAt: null };
        await refreshFakeShell();
      },
      addThread: async (thread) => {
        threads.push(thread);
        await refreshFakeShell();
      },
      retitle: async (id) => {
        const index = threads.findIndex((thread) => thread.id === id);
        threads[index] = { ...threads[index]!, title: `${threads[index]!.title} (renamed)` };
        await refreshFakeShell();
      },
      enableWorkstreams: () =>
        act(() => {
          const current = appAtomRegistry.get(sharedWorkstreamsAtom);
          appAtomRegistry.set(sharedWorkstreamsAtom, {
            ...current,
            environments: current.environments.map((environment) => ({
              ...environment,
              status: "ready" as const,
            })),
          });
        }),
      remount: async () => {
        const saved = structuredClone(appAtomRegistry.get(sharedWorkstreamsAtom));
        const previous = mountedSidebar;
        mountedSidebar = null;
        const currentScreen = screen;
        screen = null;
        try {
          await currentScreen?.[Symbol.asyncDispose]();
          appAtomRegistry.set(sharedWorkstreamsAtom, saved);
          const mounted = await mount();
          screen = mounted.screen;
          if (reusable && previous) {
            mountedSidebar = {
              router: mounted.router,
              screen: mounted.screen,
              env: previous.env,
            };
          }
        } catch (error) {
          previous?.env[Symbol.dispose]();
          throw error;
        }
      },
    });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      if (secondaryRegistered) {
        // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- Remove the fixture from the mounted app's Atom registry.
        await Effect.runPromise(environmentCatalog.remove.run(appAtomRegistry, secondEnvironment));
      }
      await clearOpenToasts();
    } finally {
      useUiStateStore.getState().setSidebarProjectScopeKeys([]);
      useThreadSelectionStore.getState().clearSelection();
      if (
        document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body
      ) {
        document.activeElement.blur();
      }
      if (failed && mountedSidebar) {
        await disposeMountedSidebar({ skipToastClear: true });
      } else if (!reusable || failed) {
        try {
          await screen?.[Symbol.asyncDispose]();
        } finally {
          localEnv?.[Symbol.dispose]();
          appAtomRegistry.set(sharedWorkstreamsAtom, EMPTY_WORKSTREAMS_STATE);
          activeWorkstreamsController = null;
          vi.mocked(usePersonalWorkstreams).mockReset();
        }
      }
    }
  }
}

it("reorders a woken snoozed-group member in Unassigned and restores its saved membership on wake", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("a1", { activeOrderKey: "m" }),
        makeThread("b1", { activeOrderKey: "z" }),
        makeThread("w1", { ...woke, activeOrderKey: "t" }),
        makeThread("w2", { ...woke, activeOrderKey: "x" }),
      ],
      assignments: { b1: "beta", w1: "alpha", w2: "alpha" },
      snoozed: true,
    },
    async ({ assign, finishDrop, replaySavedOrder, wakeAlpha }) => {
      await waitFor(() => expect(rows(null)).toEqual(["a1", "w1", "w2"]));
      expect(lane("alpha")).toBeUndefined();
      await dropAt(row("w1"), row("a1"));
      expect(await finishDrop()).toBe(true);
      await replaySavedOrder();
      await waitFor(() => expect(rows(null)).toEqual(["w1", "a1", "w2"]));

      await dropAt(row("w2"), row("b1"));
      expect(await finishDrop()).toBe(true);
      await replaySavedOrder();
      await waitFor(() => expect(rows("beta")).toEqual(["w2", "b1"]));
      await wakeAlpha();
      await waitFor(() => expect(lane("alpha")).toBeDefined());
      expect({
        assignments: assign.mock.calls.map(([thread, id]) => [thread.id, id]),
        alpha: rows("alpha"),
        unassigned: rows(null),
      }).toEqual({ assignments: [["w2", "beta"]], alpha: ["w1"], unassigned: ["a1"] });
    },
  );
});

it("preserves Alpha's stationary order when the excluded environment is revealed and reloaded", async () => {
  const setMiniVisible = (visible: boolean) =>
    appAtomRegistry.set(sidebarEnvironmentFiltersAtom, {
      ...DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS,
      Mini: visible,
    });
  setMiniVisible(false);
  try {
    await withSidebar(
      {
        threads: [
          makeThread("a1", { activeOrderKey: "m" }),
          makeThread("a2", { activeOrderKey: "m" }),
          makeThread("u1", { activeOrderKey: "t" }),
        ],
        secondaryThreads: [makeThread("a3", { activeOrderKey: "n" })],
        assignments: { a1: "alpha", a2: "alpha", a3: "alpha" },
      },
      async ({ assign, finishDrop, replaySavedOrder, remount }) => {
        await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a2"]));
        expect(await dropAt(row("u1"), row("a1"), true)).toBe(true);
        const placed = await finishDrop();
        if (placed) {
          await waitFor(() => expect(rows("alpha")).toEqual(["a1", "u1", "a2"]));
          expect(activeWrites().every(({ threadId }) => threadId !== "a3")).toBe(true);
        } else {
          expect(assign).not.toHaveBeenCalled();
          expect(unpins()).toEqual([]);
          expect(activeWrites()).toEqual([]);
          await expect.element(positionNotice()).toBeVisible();
        }
        await replaySavedOrder();
        await act(() => setMiniVisible(true));
        const expected = placed ? ["a1", "u1", "a2", "a3"] : ["a1", "a2", "a3"];
        await waitFor(() => expect(rows("alpha")).toEqual(expected));
        await remount();
        await waitFor(() => expect(rows("alpha")).toEqual(expected));
      },
    );
  } finally {
    setMiniVisible(true);
  }
});

it("places after A1 without reversing the source row of a continuation in an excluded environment", async () => {
  const previousFilters = appAtomRegistry.get(sidebarEnvironmentFiltersAtom);
  appAtomRegistry.set(sidebarEnvironmentFiltersAtom, {
    ...DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS,
    Mini: false,
  });
  try {
    const continuation = makeThread("continued");
    await withSidebar(
      {
        threads: [
          makeThread("a1", { activeOrderKey: "m" }),
          makeThread("a2", { activeOrderKey: "m" }),
          makeThread("a3", { activeOrderKey: "m" }),
          makeThread("source", {
            activeOrderKey: "m",
            handoff: {
              state: "departed",
              environmentId: secondEnvironment,
              handoffId: "placement-handoff",
              label: "Mini",
              threadId: continuation.id,
            },
          }),
        ],
        secondaryThreads: [continuation],
        assignments: { a1: "alpha", a2: "alpha", a3: "alpha", source: "alpha" },
      },
      async ({ finishDrop, replaySavedOrder, remount }) => {
        await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a2", "a3", "source"]));
        expect(rows(null)).not.toContain(continuation.id);
        expect(await dropAt(row("a3"), row("a1"), true)).toBe(true);
        expect(await finishDrop()).toBe(true);
        await replaySavedOrder();
        await remount();
        await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a3", "a2", "source"]));
      },
    );
  } finally {
    appAtomRegistry.set(sidebarEnvironmentFiltersAtom, previousFilters);
  }
});

it("shows a second placement waiting notice after the first expires", async () => {
  ensureNoMotionStyle();
  await disposeMountedSidebar();
  await using _screen = await render(<ToastProvider timeout={400} />);
  const notice = page.getByText("Still waiting to confirm the thread position", { exact: true });
  try {
    await act(showPersonalPositionWaiting);
    await expect.element(notice).toBeVisible();
    await expect.element(notice, { timeout: 5_000 }).not.toBeInTheDocument();
    await act(showPersonalPositionWaiting);
    await expect.element(notice, { timeout: 2_000 }).toBeVisible();
  } finally {
    await act(() => toastManager.close());
  }
});

it("places against the rendered active rows and preserves saved order when an assigned pin is unpinned", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("a1", { activeOrderKey: "m" }),
        makeThread("a2", { activeOrderKey: "t" }),
        makeThread("p", { activeOrderKey: "q", pinnedAt: DateTime.makeUnsafe(at) }),
        makeThread("u1", { activeOrderKey: "z" }),
      ],
      assignments: { a1: "alpha", a2: "alpha", p: "alpha" },
    },
    async ({ finishDrop, replaySavedOrder, unpinSavedThread, remount }) => {
      await waitFor(() => expect(rows("alpha")).toEqual(["p", "a1", "a2"]));
      expect(await dropAt(row("u1"), row("a1"), true)).toBe(true);
      expect(await finishDrop()).toBe(true);
      await waitFor(() => expect(rows("alpha")).toEqual(["p", "a1", "u1", "a2"]));
      expect(activeWrites().map(({ threadId }) => threadId)).toEqual(["u1"]);
      await replaySavedOrder();
      await unpinSavedThread("p");
      await remount();
      await waitFor(() => expect(rows("alpha")).toEqual(["a1", "p", "u1", "a2"]));
    },
  );
});

it("refuses a multi-row tie split when the older server advertises only active reorder", async () => {
  await withSidebar(
    {
      threads: ["a1", "a2", "a3"].map((id) => makeThread(id, { activeOrderKey: "c" })),
      assignments: { a1: "alpha", a2: "alpha", a3: "alpha" },
      guardedActiveThreadReorder: false,
    },
    async ({ finishDrop }) => {
      await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a2", "a3"]));
      expect(readEnvironmentSupportsActiveReorder(ENVIRONMENT_ID)).toBe(true);
      await waitFor(() =>
        expect(readEnvironmentSupportsGuardedActiveReorder(ENVIRONMENT_ID)).toBe(false),
      );
      expect(await dropAt(row("a3"), row("a1"), true)).toBe(true);
      expect(await finishDrop()).toBe(false);
      expect(activeWrites()).toEqual([]);
      expect(rows("alpha")).toEqual(["a1", "a2", "a3"]);
    },
  );
});

it("rejects a tied-key drop that would invert the project-filtered Alpha members", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("other", { activeOrderKey: "m" }),
        makeThread("sleep-anchor", {
          lastSnoozeWakeAt: DateTime.makeUnsafe("2026-03-18T00:00Z"),
          activeOrderKey: "m",
        }),
        makeThread("sleep-tail", { projectId: outsideProject, activeOrderKey: "n" }),
        makeThread("a4", { activeOrderKey: "t" }),
      ],
      assignments: { "sleep-anchor": "alpha", "sleep-tail": "alpha" },
      snoozed: true,
      folders: true,
    },
    async ({ assign, finishDrop, replaySavedOrder, wakeAlpha, remount }) => {
      await selectProject("render");
      await waitFor(() => expect(rows(null)).toEqual(["other", "sleep-anchor", "a4"]));
      expect(lane("alpha")).toBeUndefined();
      expect(await dropAt(row("a4"), row("other"), true)).toBe(true);
      const saved = await finishDrop();
      const writes = activeWrites().map(({ threadId, orderKey }) => [threadId, orderKey]);
      const notices = positionNotice().elements().length;
      await replaySavedOrder();
      await wakeAlpha();
      await selectProject("All projects");
      await waitFor(() => expect(rows("alpha")).toHaveLength(2));
      const woken = rows("alpha");
      await remount();
      await waitFor(() => expect(rows("alpha")).toHaveLength(2));
      // Splitting the other/sleep-anchor tie would rekey sleep-anchor past sleep-tail, so the drop is rejected.
      expect({ saved, writes, notices, woken, remounted: rows("alpha") }).toEqual({
        saved: false,
        writes: [],
        notices: 1,
        woken: ["sleep-anchor", "sleep-tail"],
        remounted: ["sleep-anchor", "sleep-tail"],
      });
      expect(assign).not.toHaveBeenCalled();
      expect(unpins()).toEqual([]);
    },
  );
});

it.each([
  { held: 3, outcome: "reject" },
  { held: 2, outcome: "hold" },
] as const)(
  "keeps every partial save of a three-write tie split in the old or new order ($outcome write $held)",
  async ({ held, outcome }) => {
    let reorders = 0;
    await withSidebar(
      {
        threads: ["a1", "a2", "a3"].map((id) => makeThread(id, { activeOrderKey: "c" })),
        assignments: { a1: "alpha", a2: "alpha", a3: "alpha" },
        holdCommand: (command) => command.type === "thread.active.reorder" && ++reorders === held,
      },
      async ({ finishDrop, replaySavedOrder }) => {
        await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a2", "a3"]));
        expect(await dropAt(row("a3"), row("a1"), true)).toBe(true);
        await waitFor(() => expect(activeWrites()).toHaveLength(held));
        const writes = () => activeWrites().map(({ threadId, orderKey }) => [threadId, orderKey]);
        if (outcome === "hold") {
          try {
            expect(writes()).toEqual([
              ["a2", "tn"],
              ["a3", "nb"],
            ]);
            // The first write landed and the second is in flight.
            expect([
              ["a1", "a2", "a3"],
              ["a1", "a3", "a2"],
            ]).toContainEqual(rows("alpha"));
          } finally {
            // Settle the held write even on failure, so its pending order does not leak onward.
            await rejectPendingCommand("Synthetic held write released");
          }
          expect(await finishDrop()).toBe(false);
          return;
        }
        await rejectPendingCommand("Synthetic third write rejected");
        expect(await finishDrop()).toBe(false);
        await expect
          .element(page.getByText("Thread position may not have been saved", { exact: true }))
          .toBeVisible();
        expect(writes()).toEqual([
          ["a2", "tn"],
          ["a3", "nb"],
          ["a1", "gn"],
        ]);
        await replaySavedOrder(2);
        await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a3", "a2"]));
      },
    );
  },
);

it.each([
  "same project",
  "Unassigned pin",
  "outside project",
  "harmless rekey",
  "settled sibling",
  "different saved lane",
])("preserves saved order through individual and Workstream wake (%s)", async (scenario) => {
  const pinned = scenario === "Unassigned pin";
  const filtered = scenario === "outside project";
  const harmless = scenario === "harmless rekey";
  const settled = scenario === "settled sibling";
  const otherLane = scenario === "different saved lane";
  const preservesOrderAfterRekey = harmless || settled || otherLane;
  const tailId = harmless ? "early-tail" : "sleep-tail";
  const savedAlpha =
    settled || otherLane
      ? ["sleep-anchor"]
      : harmless
        ? [tailId, "sleep-anchor"]
        : ["sleep-anchor", tailId];
  await withSidebar(
    {
      threads: [
        makeThread("other"),
        makeThread("sleep-anchor", woke),
        makeThread(tailId, {
          ...individuallySnoozed,
          ...(filtered ? { projectId: outsideProject } : {}),
          ...(settled ? { settled: true } : {}),
        }),
        makeThread("a4", {
          activeOrderKey: "t",
          ...(pinned ? { pinnedAt: DateTime.makeUnsafe(at) } : {}),
        }),
      ],
      assignments: { "sleep-anchor": "alpha", [tailId]: otherLane ? "beta" : "alpha" },
      snoozed: true,
      folders: true,
    },
    async ({ assign, finishDrop, replaySavedOrder, wakeAlpha, wakeThread, remount }) => {
      if (filtered) await selectProject("render");
      await waitFor(() =>
        expect(rows(null)).toEqual(
          pinned ? ["a4", "other", "sleep-anchor"] : ["other", "sleep-anchor", "a4"],
        ),
      );
      expect(lane("alpha")).toBeUndefined();
      expect(await dropAt(row("a4"), row("other"))).toBe(true);
      const saved = await finishDrop();
      const writes = activeWrites().map(({ threadId, orderKey }) => [threadId, orderKey]);
      const notices = positionNotice().elements().length;
      await replaySavedOrder();
      await wakeThread(tailId);
      await wakeAlpha();
      if (filtered) await selectProject("All projects");
      await waitFor(() => expect(rows("alpha")).toHaveLength(savedAlpha.length));
      const woken = rows("alpha");
      await remount();
      await waitFor(() => expect(rows("alpha")).toHaveLength(savedAlpha.length));
      expect({
        saved,
        assignments: assign.mock.calls,
        unpinned: unpins().map(({ threadId }) => threadId),
        writes,
        notices,
        woken,
        remounted: rows("alpha"),
      }).toEqual({
        // A plain key would move the woken anchor behind the sleeping tail in the saved lane.
        saved: preservesOrderAfterRekey,
        assignments: [],
        unpinned: [],
        writes: preservesOrderAfterRekey
          ? [
              ["sleep-anchor", "n"],
              ["other", "h"],
              ["a4", "e"],
            ]
          : [],
        notices: preservesOrderAfterRekey ? 0 : 1,
        woken: savedAlpha,
        remounted: savedAlpha,
      });
      if (otherLane) expect(rows("beta")).toEqual([tailId]);
    },
  );
});

it("leaves a keyless sleeping sibling in its saved position when a drop would move it", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("a1", woke),
        makeThread("a2", individuallySnoozed),
        makeThread("a3", woke),
        makeThread("a4", { activeOrderKey: "t" }),
      ],
      assignments: { a1: "alpha", a2: "alpha", a3: "alpha" },
      snoozed: true,
    },
    async ({ assign, finishDrop, wakeAlpha, wakeThread }) => {
      await waitFor(() => expect(rows(null)).toEqual(["a1", "a3", "a4"]));
      expect(await dropAt(row("a4"), row("a1"))).toBe(true);
      expect({
        saved: await finishDrop(),
        writes: activeWrites().map(({ threadId, orderKey }) => [threadId, orderKey]),
        notices: positionNotice().elements().length,
      }).toEqual({ saved: false, writes: [], notices: 1 });
      expect(assign).not.toHaveBeenCalled();
      expect(unpins()).toEqual([]);
      await wakeThread("a2");
      await wakeAlpha();
      await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a2", "a3"]));
    },
  );
});

it("refuses to rekey a filtered sibling, then places U1 after A2 when revealed", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("a1"),
        makeThread("a2", { projectId: outsideProject }),
        makeThread("a3", { activeOrderKey: "m" }),
        makeThread("u1", { activeOrderKey: "t" }),
      ],
      assignments: { a1: "alpha", a2: "alpha", a3: "alpha" },
    },
    async ({ assign, finishDrop, replaySavedOrder, remount }) => {
      await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a2", "a3"]));
      await selectProject("render");
      await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a3"]));

      expect(await dropAt(row("u1"), row("a1"))).toBe(true);
      expect(await finishDrop(), "the keyless tail includes read-only A2").toBe(false);
      expect(positionNotice().elements()).toHaveLength(1);
      expect(assign).not.toHaveBeenCalled();
      expect(activeWrites()).toEqual([]);

      await selectProject("All projects");
      await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a2", "a3"]));
      expect(await dropAt(row("u1"), row("a2"), true)).toBe(true);
      expect(await finishDrop(), "only U1 needs a key between A2 and A3").toBe(true);
      expect(assign).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: "u1" }),
        "alpha",
      );
      expect(activeWrites().map(({ threadId, orderKey }) => [threadId, orderKey])).toEqual([
        ["u1", "g"],
      ]);
      await replaySavedOrder();
      await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a2", "u1", "a3"]));
      await remount();
      await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a2", "u1", "a3"]));
    },
  );
});

it("saves keyless Unassigned order in a profile and keeps the other profile's order", async () => {
  const original = ["1-work", "2-home", "3-work", "4-home"];
  await withSidebar(
    {
      threads: original.map((id) => makeThread(id)),
      assignments: {},
      profiles: workAndHome,
    },
    async ({ assign, finishDrop, replaySavedOrder }) => {
      await waitFor(() => expect(rows(null)).toEqual(original));
      await selectProfile("Work");
      await waitFor(() => expect(rows(null)).toEqual(["1-work", "3-work"]));

      expect(await dropAt(row("1-work"), row("3-work"), true)).toBe(true);
      const saved = await finishDrop();
      expect({ saved, rejectionNotices: positionNotice().elements().length }).toEqual({
        saved: true,
        rejectionNotices: 0,
      });
      expect(assign).not.toHaveBeenCalled();
      expect(activeWrites().map(({ threadId }) => threadId)).toContain("1-work");
      await replaySavedOrder();
      await waitFor(() => expect(rows(null)).toEqual(["3-work", "1-work"]));

      await selectProfile("All");
      await waitFor(() => expect(rows(null)).toEqual(["2-home", "3-work", "1-work", "4-home"]));
    },
  );
});

it.each(["All", "Work"] as const)(
  "saves order on %s past a keyless sibling that a status filter hides",
  async (profile) => {
    const working = threadWithHistory("4-home", 1);
    sessionStorage.setItem(THREAD_STATUS_FILTER_SESSION_KEY, JSON.stringify("hide-working"));
    using _status = {
      [Symbol.dispose]() {
        sessionStorage.removeItem(THREAD_STATUS_FILTER_SESSION_KEY);
      },
    };
    await withSidebar(
      {
        threads: [
          makeThread("1-work"),
          makeThread("2-home"),
          makeThread("3-work"),
          { ...working, runs: [{ ...working.runs[0]!, status: "running", completedAt: null }] },
        ],
        assignments: {},
        profiles: workAndHome,
      },
      async ({ finishDrop, replaySavedOrder }) => {
        await waitFor(() => expect(rows(null)).toEqual(["1-work", "2-home", "3-work"]));
        await selectProfile(profile);
        if (profile === "Work")
          await waitFor(() => expect(rows(null)).toEqual(["1-work", "3-work"]));

        expect(await dropAt(row("1-work"), row("3-work"), true)).toBe(true);
        expect(await finishDrop()).toBe(true);
        expect(positionNotice().elements()).toHaveLength(0);
        await replaySavedOrder();
        await selectProfile("All");
        await waitFor(() => expect(rows(null)).toEqual(["2-home", "3-work", "1-work"]));
      },
    );
  },
);

it.each(["All", "Work"] as const)("saves keyless Unassigned pin order on %s", async (profile) => {
  const original = ["1-work", "2-home", "3-work", "4-home"];
  const threads = original.map((id) => makeThread(id, { pinnedAt: DateTime.makeUnsafe(at) }));
  const saved: string[] = [];
  await withSidebar({ threads, assignments: {}, profiles: workAndHome }, async () => {
    // Each pin write must reach the live roster before the next guarded write.
    using _pinProjection = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      (command: OrchestrationV2Command) =>
        Effect.promise(async () => {
          if (command.type !== "thread.pin.reorder") throw new Error("Expected a pin order write");
          const index = threads.findIndex(({ id }) => id === command.threadId);
          threads[index] = { ...threads[index]!, pinOrderKey: command.orderKey };
          await refreshFakeShell();
          saved.push(command.threadId);
          return { sequence: saved.length };
        }),
    );
    await waitFor(() => expect(rows(null)).toEqual(original));
    await selectProfile(profile);
    if (profile === "Work") await waitFor(() => expect(rows(null)).toEqual(["1-work", "3-work"]));

    expect(await dropAt(row("1-work"), row("3-work"), true)).toBe(true);
    const reordered = ["2-home", "3-work", "1-work", "4-home"];
    await waitFor(() => {
      expect(saved).toContain("1-work");
      expect(rows(null)).toEqual(profile === "All" ? reordered : ["3-work", "1-work"]);
    });
    await selectProfile("All");
    await waitFor(() => expect(rows(null)).toEqual(reordered));
  });
});

it("keeps an assigned and then unassigned thread in the selected profile", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("1-work", { activeOrderKey: "d" }),
        makeThread("3-work", { activeOrderKey: "n" }),
        makeThread("2-home", { activeOrderKey: "t" }),
        makeThread("anchor", { activeOrderKey: "m" }),
      ],
      assignments: { anchor: "alpha" },
      profiles: { ...workAndHome, workstreams: { alpha: "work" } },
    },
    async ({ assign, finishDrop, replaySavedOrder }) => {
      await selectProfile("Work");
      await waitFor(() => {
        expect(rows(null)).toEqual(["1-work", "3-work"]);
        expect(rows("alpha")).toEqual(["anchor"]);
      });

      expect(await dropAt(row("1-work"), row("anchor"), true)).toBe(true);
      expect(await finishDrop()).toBe(true);
      await replaySavedOrder();
      await waitFor(() => {
        expect(rows(null)).toEqual(["3-work"]);
        expect(rows("alpha")).toEqual(["anchor", "1-work"]);
      });

      expect(await dropAt(row("1-work"), row("3-work"))).toBe(true);
      expect(await finishDrop()).toBe(true);
      await replaySavedOrder();
      await waitFor(() => {
        expect(rows(null)).toEqual(["1-work", "3-work"]);
        expect(rows("alpha")).toEqual(["anchor"]);
      });
      expect(assign.mock.calls.map(([thread, workstream]) => [thread.id, workstream])).toEqual([
        ["1-work", "alpha"],
        ["1-work", null],
      ]);
      expect(positionNotice().elements()).toHaveLength(0);
    },
  );
});

it("reorders after switching profiles with Workstreams unavailable and the other panes mounted", async () => {
  await withSidebar(
    {
      threads: ["1-work", "2-home", "3-work", "4-home"].map((id) => makeThread(id)),
      assignments: {},
      profiles: workAndHome,
      workstreamsReady: false,
    },
    async ({ replaySavedOrder }) => {
      await selectProfile("Home");
      await waitFor(() =>
        expect(document.querySelectorAll("[data-profile-pane][inert]")).toHaveLength(2),
      );
      await selectProfile("Work");
      expect(lane(null)).toBeUndefined();
      const source = row("1-work", true);
      const destination = row("3-work", true);
      for (const card of [source, destination]) {
        const { x, y, width, height } = card.getBoundingClientRect();
        expect(
          document.elementFromPoint(x + width / 2, y + height / 2)?.closest("[data-profile-pane]"),
        ).toBe(activePane());
      }

      await dropAt(source, destination, true);
      await waitFor(() =>
        expect(activeWrites().map(({ threadId }) => threadId)).toContain("1-work"),
      );
      await replaySavedOrder();
      await waitFor(() => expect(row("3-work", true).nextElementSibling).toBe(row("1-work", true)));
      expect(positionNotice().elements()).toHaveLength(0);
    },
  );
});

it.each([
  { folders: false, fixedKey: null, tailKey: null },
  { folders: true, fixedKey: "d", tailKey: "p" },
])(
  "preserves a fixed out-of-project sibling with key $fixedKey and folders=$folders",
  async ({ folders, fixedKey, tailKey }) => {
    await withSidebar(
      {
        threads: [
          makeThread("a1"),
          makeThread("a2", { projectId: outsideProject, activeOrderKey: fixedKey }),
          makeThread("a3", { activeOrderKey: tailKey }),
          makeThread("a4", { activeOrderKey: "t" }),
        ],
        assignments: { a1: "alpha", a2: "alpha", a3: "alpha", a4: "alpha" },
        folders,
      },
      async ({ assign, finishDrop, replaySavedOrder, remount }) => {
        await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a2", "a3", "a4"]));
        await selectProject("render");
        await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a3", "a4"]));
        const { gap } = await previewDropAt(row("a4"), row("a1"));
        expect(gap).not.toBeNull();
        expect(positionNotice().elements()).toHaveLength(0);
        await act(() => press(document, "pointerup", gap!, 0.5));
        const saved = await finishDrop();
        expect(positionNotice().elements()).toHaveLength(fixedKey === null ? 1 : 0);
        expect(assign).not.toHaveBeenCalled();
        expect(unpins()).toEqual([]);
        const writes = activeWrites().map(({ threadId, orderKey }) => [threadId, orderKey]);
        await replaySavedOrder();
        await selectProject("All projects");
        await waitFor(() => expect(rows("alpha")).toHaveLength(4));
        const clearFilter = rows("alpha");
        await remount();
        await waitFor(() => expect(rows("alpha")).toHaveLength(4));
        const expected = fixedKey === null ? ["a1", "a2", "a3", "a4"] : ["a4", "a1", "a2", "a3"];
        expect({ saved, writes, clearFilter, remounted: rows("alpha") }).toEqual({
          saved: fixedKey !== null,
          writes:
            fixedKey === null
              ? []
              : [
                  ["a1", expect.stringMatching(/^[a-z]+$/)],
                  ["a4", expect.stringMatching(/^[a-z]+$/)],
                ],
          clearFilter: expected,
          remounted: expected,
        });
      },
    );
  },
);

it.each([null, "t"])(
  "places a pin beside a fixed out-of-project sibling with retained key %s",
  async (key) => {
    await withSidebar(
      {
        threads: [
          makeThread("a1"),
          makeThread("a2", { pinnedAt: DateTime.makeUnsafe(at), activeOrderKey: key }),
          makeThread("a3", { projectId: outsideProject, activeOrderKey: "p" }),
        ],
        assignments: { a1: "alpha", a3: "alpha" },
      },
      async ({ assign, finishDrop, replaySavedOrder, remount }) => {
        await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a3"]));
        await selectProject("render");
        await waitFor(() => expect(rows("alpha")).toEqual(["a1"]));
        const { gap } = await previewDropAt(row("a2"), row("a1"), true);
        expect(gap).not.toBeNull();
        expect(positionNotice().elements()).toHaveLength(0);
        await act(() => press(document, "pointerup", gap!, 0.5));
        const saved = await finishDrop();
        expect(positionNotice().elements()).toHaveLength(0);
        await replaySavedOrder();
        await selectProject("All projects");
        await remount();
        await waitFor(() => expect(rows("alpha")).toContain("a3"));
        expect({
          saved,
          assignments: assign.mock.calls.map(([thread, id]) => [thread.id, id]),
          unpinned: unpins().map(({ threadId }) => threadId),
          orderWrites: activeWrites().map(({ threadId }) => threadId),
          reloaded: rows("alpha"),
        }).toEqual({
          saved: true,
          assignments: [["a2", "alpha"]],
          unpinned: ["a2"],
          orderWrites: key === null ? [] : ["a2"],
          reloaded: ["a1", "a2", "a3"],
        });
      },
    );
  },
);

it.each(shelfBoundaries)(
  "cancels an Unassigned pin drag after %s and keeps a fresh in-window release possible",
  async (boundary) => {
    await withSidebar(
      {
        threads: [
          makeThread("a1"),
          makeThread("a2", { pinnedAt: DateTime.makeUnsafe(at) }),
          makeThread("a3"),
        ],
        assignments: { a1: "alpha", a3: "alpha" },
      },
      async ({ assign, finishDrop, replaySavedOrder }) => {
        await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a3"]));
        const pin = row("a2");
        const anchor = row("a1");
        expect((await previewDropAt(pin, anchor, true)).gap).not.toBeNull();
        await leaveShelfDrag(boundary, pin);
        const gapCleared = insertion() === null;
        await act(() => {
          press(document, "pointermove", anchor, 0.8, 0);
          press(document, "pointerup", anchor, 0.8);
        });
        if (placements.length > 0) await finishDrop();
        expect({
          gapCleared,
          assignments: assign.mock.calls.length,
          unpins: unpins().length,
          writes: activeWrites().length,
          notices: positionNotice().elements().length,
        }).toEqual({ gapCleared: true, assignments: 0, unpins: 0, writes: 0, notices: 0 });

        // Before a1 is not a2's natural slot, so only an honored release writes its key.
        const { gap } = await previewDropAt(pin, anchor);
        expect(gap?.nextElementSibling).toBe(anchor);
        const release = boundary === "outside viewport" ? "pointerup" : "pointermove";
        await act(() => {
          press(document, release, gap!, 0.5, 0);
          if (release === "pointermove") press(document, "pointerup", anchor, 0.2);
        });
        expect(await finishDrop()).toBe(true);
        expect(assign).toHaveBeenCalledOnce();
        expect(unpins()).toHaveLength(1);
        expect(
          activeWrites()
            .map(({ threadId }) => threadId)
            .sort(),
        ).toEqual(["a1", "a2", "a3"]);
        expect(insertion()).toBeNull();
        await replaySavedOrder();
        await waitFor(() => expect(rows("alpha")).toEqual(["a2", "a1", "a3"]));
      },
    );
  },
);

it.each([...shelfBoundaries, "pointerup"] as const)(
  "does not let a late Workstream bridge claim a shelf press (%s)",
  async (release) => {
    await withSidebar(
      {
        threads: [
          makeThread("a1"),
          makeThread("a2", { pinnedAt: DateTime.makeUnsafe(at) }),
          makeThread("a3"),
          makeThread("a0", { pinnedAt: DateTime.makeUnsafe(at) }),
        ],
        assignments: { a1: "alpha", a3: "alpha" },
        workstreamsReady: false,
      },
      async ({ assign, enableWorkstreams, finishDrop }) => {
        expect(lane("alpha")).toBeUndefined();
        const pin = row("a2", true);
        await beginDrag(pin);
        if (release !== "pointerup") await leaveShelfDrag(release, pin);
        await enableWorkstreams();
        await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a3"]));
        expect(row("a2")).not.toBe(pin);
        expect(dragLive()).toBe(false);
        const anchor = row("a1");
        if (release === "pointerup") await act(() => press(document, "pointermove", anchor, 0.8));
        const gap = insertion();
        await act(() => {
          if (release === "pointerup") press(document, "pointerup", anchor, 0.8);
          else {
            press(document, "pointermove", anchor, 0.8, 0);
            press(document, "pointerup", anchor, 0.8);
          }
        });
        const submitted = placements.length;
        if (submitted > 0) await finishDrop();
        expect({
          showedGap: gap !== null,
          gapCleared: insertion() === null,
          submitted,
          assignments: assign.mock.calls.length,
          unpins: unpins().length,
          activeWrites: activeWrites().length,
          pinWrites: pinWrites().length,
          notices: positionNotice().elements().length,
        }).toEqual({
          showedGap: false,
          gapCleared: true,
          submitted: 0,
          assignments: 0,
          unpins: 0,
          activeWrites: 0,
          pinWrites: 0,
          notices: 0,
        });
        expect(dragLive()).toBe(false);
      },
    );
  },
);

it("allows a fresh Unassigned pin drag after the Workstream bridge arrives", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("a1"),
        makeThread("a2", { pinnedAt: DateTime.makeUnsafe(at) }),
        makeThread("a3"),
        makeThread("a0", { pinnedAt: DateTime.makeUnsafe(at) }),
      ],
      assignments: { a1: "alpha", a3: "alpha" },
      workstreamsReady: false,
    },
    async ({ assign, enableWorkstreams }) => {
      expect(lane("alpha")).toBeUndefined();
      const pin = row("a2", true);
      await beginDrag(pin);
      expect(dragLive()).toBe(true);
      await enableWorkstreams();
      await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a3"]));
      expect(dragLive()).toBe(false);
      expect(row("a2")).not.toBe(pin);
      expect(await dropAt(row("a2"), row("a0"))).toBe(true);
      await waitFor(() => expect(pinWrites().map(({ threadId }) => threadId)).toContain("a2"));
      expect({
        placements: placements.length,
        assignments: assign.mock.calls.length,
        activeWrites: activeWrites().length,
      }).toEqual({ placements: 0, assignments: 0, activeWrites: 0 });
    },
  );
});

it("keeps an Unassigned pin drag alive through a shell refresh before the drop", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("a1"),
        makeThread("a2", { pinnedAt: DateTime.makeUnsafe(at) }),
        makeThread("a3"),
      ],
      assignments: { a1: "alpha", a3: "alpha" },
    },
    async ({ assign, finishDrop, replaySavedOrder, retitle }) => {
      await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a3"]));
      await beginDrag(row("a2"));
      await retitle("a1");
      expect(dragLive()).toBe(true);
      const anchor = row("a1");
      await act(() => press(document, "pointermove", anchor, 0.2));
      const gap = insertion();
      expect(gap?.nextElementSibling).toBe(anchor);
      await act(() => press(document, "pointerup", gap!, 0.5));
      expect(await finishDrop()).toBe(true);
      expect(assign).toHaveBeenCalledOnce();
      expect(unpins()).toHaveLength(1);
      expect(
        activeWrites()
          .map(({ threadId }) => threadId)
          .sort(),
      ).toEqual(["a1", "a2", "a3"]);
      await replaySavedOrder();
      await waitFor(() => expect(rows("alpha")).toEqual(["a2", "a1", "a3"]));
    },
  );
});

function ComposerDropTarget({ onDrop }: { onDrop: Parameters<typeof useThreadContextDrop>[3] }) {
  const target = useRef<HTMLDivElement>(null);
  useThreadContextDrop(target, ENVIRONMENT_ID, "fixture", onDrop);
  return (
    <div
      {...threadContextDropTargetProps()}
      ref={target}
      style={{ position: "fixed", left: 600, top: 100, width: 200, height: 40 }}
    >
      Composer
    </div>
  );
}

it("preserves composer drops and local pin sorting while Workstreams is unavailable", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("p1", { pinnedAt: DateTime.makeUnsafe(at) }),
        makeThread("p2", { pinnedAt: DateTime.makeUnsafe(at) }),
      ],
      assignments: {},
      workstreamsReady: false,
    },
    async ({ assign }) => {
      const mention = vi.fn();
      await using screen = await render(<ComposerDropTarget onDrop={mention} />, {
        router: false,
        locale: false,
      });
      const target = screen.container.querySelector("[data-thread-context-drop]")!;
      const source = row("p2", true);
      await dropAt(source, target as HTMLElement);
      expect(mention).toHaveBeenCalledExactlyOnceWith(
        [scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("p2"))],
        expect.any(Function),
      );
      expect(pinWrites()).toEqual([]);
      expect(lane(null)).toBeUndefined();

      await dropAt(source, row("p1", true));
      await waitFor(() => expect(pinWrites().map(({ threadId }) => threadId)).toContain("p2"));
      expect(placements).toEqual([]);
      expect(assign).not.toHaveBeenCalled();
      expect(unpins()).toEqual([]);
      expect(activeWrites()).toEqual([]);
    },
  );
});

it("drags threads out of Recent and never lets a drop inside it change the order", async () => {
  sessionStorage.setItem(THREAD_STATUS_FILTER_SESSION_KEY, JSON.stringify("recent"));
  using _state = {
    [Symbol.dispose]() {
      sessionStorage.removeItem(THREAD_STATUS_FILTER_SESSION_KEY);
      useThreadSelectionStore.getState().clearSelection();
    },
  };
  await withSidebar(
    {
      threads: [
        makeThread("a1", { activeOrderKey: "g" }),
        makeThread("a2", { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "m" }),
        makeThread("a3", { activeOrderKey: "t" }),
        makeThread("s1", settled),
      ],
      assignments: { a1: "alpha" },
    },
    async ({ assign }) => {
      await waitFor(() => expect(row("a3", true)).toBeVisible());
      expect(document.querySelector("[data-native-workstream]")).toBeNull();
      const order = () =>
        [...document.querySelectorAll<HTMLElement>("[data-thread-item]")].map(
          (entry) => entry.dataset.threadItem,
        );
      const before = order();
      const mention = vi.fn();
      const refs = (...ids: string[]) =>
        ids.map((id) => scopeThreadRef(ENVIRONMENT_ID, ThreadId.make(id)));
      await using screen = await render(
        <>
          <ComposerDropTarget onDrop={mention} />
          <PinnedChatTitle top={200} />
        </>,
        { router: false, locale: false },
      );
      const target = screen.container.querySelector<HTMLElement>("[data-thread-context-drop]")!;

      const ids = ["a1", "a2", "a3"];
      for (const from of ids) {
        for (const to of ids.filter((id) => id !== from)) {
          const { landing } = await previewDropAt(row(from, true), row(to, true), true);
          expect(dragLive()).toBe(true);
          expect(document.querySelector("[data-thread-context-drag-preview]")).toBeNull();
          await act(() => pressAt(document, "pointerup", landing));
        }
      }
      // A chat title takes no place in the list either.
      const title = await previewDropAt(screen.container.querySelector("button")!, row("a3", true));
      expect(document.querySelector("[data-thread-title-insertion]")).toBeNull();
      await act(() => pressAt(document, "pointerup", title.landing));
      expect(mention).not.toHaveBeenCalled();

      const notice = (await showNotice(["s1"])).title;
      await dropAt(notice, row("a3", true));
      expect(mention).not.toHaveBeenCalled();
      await dropAt(notice, target);
      expect(mention).toHaveBeenLastCalledWith(refs("s1"), expect.any(Function));
      mention.mockClear();
      expect(unsettles()).toEqual([]);

      await dropAt(row("a2", true), target);
      expect(mention).toHaveBeenLastCalledWith(refs("a2"), expect.any(Function));
      await act(() => {
        for (const ref of refs("a1", "a3"))
          useThreadSelectionStore.getState().toggleThread(scopedThreadKey(ref));
      });
      await dropAt(row("a3", true), target);
      expect(mention).toHaveBeenLastCalledWith(refs("a1", "a3"), expect.any(Function));
      expect(mention).toHaveBeenCalledTimes(2);

      expect(order()).toEqual(before);
      expect(assign).not.toHaveBeenCalled();
      expect([...activeWrites(), ...pinWrites(), ...pins(), ...unpins()]).toEqual([]);
      expect(dispatchedCommands().filter(({ type }) => type === "thread.settle")).toEqual([]);
    },
  );
});

function PinnedChatTitle({ top = 100 }: { top?: number }) {
  const onPointerDown = useThreadTitleDrag(
    scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("a2")),
    "Pinned chat",
  );
  return (
    <button
      type="button"
      onPointerDown={onPointerDown}
      style={{ position: "fixed", left: 600, top }}
    >
      Pinned chat
    </button>
  );
}

it("still places a pinned thread on a Workstream from its chat title", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("a1"),
        makeThread("a2", { pinnedAt: DateTime.makeUnsafe(at) }),
        makeThread("a3"),
      ],
      assignments: { a1: "alpha", a3: "alpha" },
    },
    async ({ assign, finishDrop, replaySavedOrder }) => {
      await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a3"]));
      await using screen = await render(<PinnedChatTitle />, { router: false, locale: false });
      const source = screen.container.querySelector("button")!;
      expect(await dropAt(source, row("a1"))).toBe(true);
      expect(await finishDrop()).toBe(true);
      expect(assign.mock.calls.map(([thread, id]) => [thread.id, id])).toEqual([["a2", "alpha"]]);
      expect(unpins().map(({ threadId }) => threadId)).toEqual(["a2"]);
      expect(
        activeWrites()
          .map(({ threadId }) => threadId)
          .sort(),
      ).toEqual(["a1", "a2", "a3"]);
      await replaySavedOrder();
      await waitFor(() => expect(rows("alpha")).toEqual(["a2", "a1", "a3"]));
    },
  );
});

it("pins at the bottom of Unassigned using keys from every Workstream", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("loose-pin", { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "m" }),
        makeThread("assigned-pin", { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "t" }),
        makeThread("to-pin"),
      ],
      assignments: { "assigned-pin": "alpha" },
    },
    async ({ replaySavedOrder, remount }) => {
      await waitFor(() => expect(rows(null)).toEqual(["loose-pin", "to-pin"]));
      const card = row("to-pin").querySelector("[data-sidebar-row]")!;
      await act(() => {
        card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      });
      await page.getByRole("menuitem", { name: "Pin", exact: true }).click();
      await waitFor(() =>
        expect(pins().map(({ threadId, orderKey }) => [threadId, orderKey])).toEqual([
          ["to-pin", pinOrderKeyBetween("t", null)],
        ]),
      );
      await replaySavedOrder();
      await remount();
      await waitFor(() => expect(rows(null)).toEqual(["loose-pin", "to-pin"]));
      expect(rows("alpha")).toEqual(["assigned-pin"]);
    },
  );
});

it("pins below the existing named pins and restores the saved active position on unpin", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("existing-pin", { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "m" }),
        makeThread("first", { activeOrderKey: "c" }),
        makeThread("to-pin", { activeOrderKey: "m" }),
        makeThread("last", { activeOrderKey: "t" }),
      ],
      assignments: { "existing-pin": "alpha", first: "alpha", "to-pin": "alpha", last: "alpha" },
    },
    async ({ replaySavedOrder, remount, unpinSavedThread }) => {
      await waitFor(() =>
        expect(rows("alpha")).toEqual(["existing-pin", "first", "to-pin", "last"]),
      );
      const card = row("to-pin").querySelector("[data-sidebar-row]")!;
      await act(() => {
        card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      });
      await page.getByRole("menuitem", { name: "Pin", exact: true }).click();
      await waitFor(() =>
        expect(pins().map(({ threadId, orderKey }) => [threadId, orderKey])).toEqual([
          ["to-pin", pinOrderKeyBetween("m", null)],
        ]),
      );
      expect(activeWrites()).toEqual([]);
      await replaySavedOrder();
      await remount();
      await waitFor(() =>
        expect(rows("alpha")).toEqual(["existing-pin", "to-pin", "first", "last"]),
      );
      await unpinSavedThread("to-pin");
      await remount();
      await waitFor(() =>
        expect(rows("alpha")).toEqual(["existing-pin", "first", "to-pin", "last"]),
      );
    },
  );
});

it.each([
  { group: null, label: "Unassigned", withPins: false },
  { group: null, label: "Unassigned", withPins: true },
  { group: "alpha", label: "Alpha", withPins: true },
])(
  "retains manual $label order after a keyless arrival and reload (pins=$withPins)",
  async ({ group, label, withPins }) => {
    const pinnedThreads = withPins
      ? [
          makeThread("pin-a", { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "c" }),
          makeThread("pin-b", { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "m" }),
        ]
      : [];
    const threads = [
      ...pinnedThreads,
      makeThread("active-a"),
      makeThread("active-b", { activeOrderKey: withPins ? "0c" : null }),
      makeThread("active-c", { activeOrderKey: "m" }),
    ];
    await withSidebar(
      {
        threads,
        assignments: group === null ? {} : Object.fromEntries(threads.map(({ id }) => [id, group])),
        linkAlphaProject: group === "alpha",
      },
      async ({ addThread, assign, finishDrop, replaySavedOrder, remount }) => {
        const pinnedOrder = withPins ? ["pin-b", "pin-a"] : [];
        await waitFor(() =>
          expect(rows(group)).toEqual([
            ...pinnedThreads.map(({ id }) => id),
            "active-a",
            "active-b",
            "active-c",
          ]),
        );
        if (withPins) {
          const divider = lane(group)?.querySelector("[data-personal-pinned-divider]");
          expect(divider?.previousElementSibling).toBe(row("pin-b"));
          expect(divider?.nextElementSibling).toBe(row("active-a"));
          expect(await dropAt(row("pin-b"), row("pin-a"))).toBe(true);
          await waitFor(() =>
            expect(pinWrites().map(({ threadId }) => threadId)).toEqual(["pin-b"]),
          );
          expect(unpins()).toEqual([]);
          await replaySavedOrder();
          await waitFor(() =>
            expect(rows(group)).toEqual([...pinnedOrder, "active-a", "active-b", "active-c"]),
          );
        }
        expect(await dropAt(row("active-c"), row("active-a"))).toBe(true);
        expect(await finishDrop()).toBe(true);
        const written = activeWrites();
        expect(written.map(({ threadId }) => threadId).sort()).toEqual([
          "active-a",
          "active-b",
          "active-c",
        ]);
        expect(written.every(({ orderKey }) => /^[a-z]+$/.test(orderKey))).toBe(true);
        await replaySavedOrder();
        await waitFor(() =>
          expect(rows(group)).toEqual([...pinnedOrder, "active-c", "active-a", "active-b"]),
        );
        let arriving = makeThread("newly-created", {
          activeOrderKey: null,
          createdAt: DateTime.makeUnsafe("2026-12-02T20:00:00Z"),
        });
        if (group !== null) {
          const drafts = useComposerDraftStore.getState();
          const before = new Set(Object.keys(drafts.draftThreadsByThreadKey));
          const startedDraft = () =>
            Object.entries(useComposerDraftStore.getState().draftThreadsByThreadKey).find(
              ([id, draft]) => !before.has(id) && draft.newThreadWorkstreamId === group,
            );
          try {
            await page
              .getByRole("button", { name: "Collapse Alpha", exact: true })
              .click({ button: "right" });
            await page.getByRole("menuitem", { name: "New thread", exact: true }).click();
            await waitFor(() => expect(startedDraft()).toBeDefined());
            const [, draft] = startedDraft()!;
            arriving = { ...arriving, id: draft.threadId };
            // Project the fake server's first keyless shell and confirmed membership for this draft.
            await act(() =>
              assign({ environmentId: draft.environmentId, id: draft.threadId }, group),
            );
          } finally {
            const started = startedDraft();
            if (started) drafts.clearDraftThread(DraftId.make(started[0]));
          }
        }
        await addThread(arriving);
        const expected = [...pinnedOrder, arriving.id, "active-c", "active-a", "active-b"];
        if (withPins) {
          await waitFor(() => expect(rows(group)).toEqual(expected.slice(0, 5)));
          await page.getByRole("button", { name: `Show 1 more thread in ${label}` }).click();
        }
        await waitFor(() => expect(rows(group)).toEqual(expected));
        await remount();
        await waitFor(() => expect(rows(group)).toEqual(expected));
      },
    );
  },
);

it("keeps a pin above an existing unpinned thread added to a newly created Workstream", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("pin", { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "m" }),
        makeThread("existing"),
      ],
      assignments: {},
      canCreate: true,
    },
    async ({ assign, remount }) => {
      const openAssignment = async (id: string) => {
        const card = row(id).querySelector("[data-sidebar-row]")!;
        await act(() => {
          card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        });
        await page.getByRole("menuitem", { name: "Assign thread", exact: true }).click();
      };
      await openAssignment("pin");
      await page.getByRole("menuitem", { name: "Search or create Workstream…" }).click();
      await page.getByRole("textbox", { name: "Search Workstreams" }).fill("New lane");
      await page.getByRole("button", { name: "Create “New lane” and move" }).click();
      await waitFor(() => expect(rows("created")).toEqual(["pin"]));
      await openAssignment("existing");
      await page.getByRole("menuitemradio", { name: "New lane", exact: true }).click();
      await waitFor(() => expect(rows("created")).toEqual(["pin", "existing"]));
      expect(assign.mock.calls.map(([thread, id]) => [thread.id, id])).toEqual([
        ["pin", "created"],
        ["existing", "created"],
      ]);
      expect(unpins()).toEqual([]);
      expect(activeWrites()).toEqual([]);
      await remount();
      await waitFor(() => expect(rows("created")).toEqual(["pin", "existing"]));
    },
  );
});

it.each([
  { source: null, destination: "alpha", folders: false },
  { source: null, destination: null, folders: true },
  { source: "alpha", destination: "alpha", folders: false },
  { source: "beta", destination: "alpha", folders: false },
])(
  "unpins a dragged thread in the requested active slot (source=$source, destination=$destination)",
  async ({ source, destination, folders }) => {
    await withSidebar(
      {
        threads: [
          makeThread("a1", { activeOrderKey: "m" }),
          makeThread("a2", { activeOrderKey: "t" }),
          makeThread("pin", { pinnedAt: DateTime.makeUnsafe(at), activeOrderKey: "z" }),
        ],
        assignments: {
          ...(destination === null ? {} : { a1: destination, a2: destination }),
          ...(source === null ? {} : { pin: source }),
        },
        folders,
      },
      async ({ assign, finishDrop, replaySavedOrder }) => {
        await waitFor(() =>
          expect(rows(destination)).toEqual(
            source === destination ? ["pin", "a1", "a2"] : ["a1", "a2"],
          ),
        );
        const showedGap = await dropAt(row("pin"), row("a1"), true);
        expect(await finishDrop()).toBe(true);
        expect(assign.mock.calls.map(([thread, id]) => [thread.id, id])).toEqual(
          source === destination ? [] : [["pin", destination]],
        );
        expect(
          dispatchedCommands()
            .filter(({ type }) => type === "thread.unpin" || type === "thread.active.reorder")
            .map(({ type }) => type),
        ).toEqual(["thread.unpin", "thread.active.reorder"]);
        await replaySavedOrder();
        await waitFor(() => expect(rows(destination)).toEqual(["a1", "pin", "a2"]));
        expect(showedGap).toBe(true);
      },
    );
  },
);

it("cancels a card drop when another client unpins the source during the drag", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("a1", { activeOrderKey: "m" }),
        makeThread("a2", { activeOrderKey: "t" }),
        makeThread("b1", { activeOrderKey: "m" }),
        makeThread("pin", { pinnedAt: DateTime.makeUnsafe(at), activeOrderKey: "z" }),
      ],
      assignments: { a1: "alpha", a2: "alpha", b1: "beta", pin: "beta" },
    },
    async ({ assign, unpinSavedThread }) => {
      await waitFor(() => expect(rows("alpha")).toEqual(["a1", "a2"]));
      expect(rows("beta")).toEqual(["pin", "b1"]);
      const { gap, landing } = await previewDropAt(row("pin"), row("a1"), true);
      expect(gap).not.toBeNull();
      await unpinSavedThread("pin");
      await waitFor(() => expect(rows("beta")).toEqual(["b1", "pin"]));
      await act(() => pressAt(document, "pointerup", landing));
      expect(insertion()).toBeNull();
      expect(placements).toEqual([]);
      expect(assign).not.toHaveBeenCalled();
      expect(unpins()).toEqual([]);
      expect(activeWrites()).toEqual([]);
      expect(rows("beta")).toEqual(["b1", "pin"]);
    },
  );
});

it("assigns a dragged pin before ordering it in the destination pinned section", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("pin-a", { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "c" }),
        makeThread("pin-b", { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "m" }),
        makeThread("pin-c", { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "a" }),
        makeThread("active"),
      ],
      assignments: { "pin-a": "alpha", "pin-b": "alpha", "pin-c": "beta", active: "alpha" },
    },
    async ({ assign, replaySavedOrder, remount }) => {
      await waitFor(() => expect(rows("alpha")).toEqual(["pin-a", "pin-b", "active"]));
      const applyAssignment = assign.getMockImplementation()!;
      assign.mockImplementationOnce((...args: Parameters<typeof applyAssignment>) => {
        expect(pinWrites()).toEqual([]);
        return applyAssignment(...args);
      });
      const { gap, landing } = await previewDropAt(row("pin-c"), row("pin-b"), true);
      expect(gap?.nextElementSibling).toBe(
        lane("alpha")?.querySelector("[data-personal-pinned-divider]"),
      );
      await act(() => pressAt(document, "pointerup", landing));
      await waitFor(() => expect(pinWrites().map(({ threadId }) => threadId)).toEqual(["pin-c"]));
      expect(assign.mock.calls.map(([thread, id]) => [thread.id, id])).toEqual([
        ["pin-c", "alpha"],
      ]);
      expect(unpins()).toEqual([]);
      expect(activeWrites()).toEqual([]);
      await replaySavedOrder();
      await remount();
      await waitFor(() => expect(rows("alpha")).toEqual(["pin-a", "pin-b", "pin-c", "active"]));
      expect(rows("beta")).toEqual([]);
    },
  );
});

it.each(["header", "blank list", "pinned header"] as const)(
  "drops onto a pins-only Workstream through its %s using membership only",
  async (target) => {
    const movePin = target === "pinned header";
    await withSidebar(
      {
        threads: [
          makeThread("pin", { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "m" }),
          makeThread(
            "moving",
            movePin ? { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "t" } : {},
          ),
        ],
        assignments: { pin: "alpha", moving: "beta" },
      },
      async ({ assign, finishDrop, remount }) => {
        await waitFor(() => expect(rows("alpha")).toEqual(["pin"]));
        const destination = lane("alpha")!;
        expect(destination.querySelector("[data-personal-pinned-divider]")).toBeNull();
        expect(lane("beta")?.querySelector("[data-personal-pinned-divider]")).toBeNull();
        const list = destination.querySelector<HTMLElement>("[data-personal-thread-list]")!;
        if (target === "blank list") list.style.paddingBottom = "32px";
        const dropTarget = target === "blank list" ? list : destination.querySelector("button")!;
        const fraction = target === "blank list" ? 0.9 : 0.5;
        await beginDrag(row("moving"));
        if (target === "blank list") {
          // Read before the move: the insertion gap then fills this space.
          const { left, top, width, height } = list.getBoundingClientRect();
          expect(document.elementFromPoint(left + width / 2, top + height * fraction)).toBe(list);
        }
        let landing!: PointerEvent;
        await act(() => {
          landing = press(document, "pointermove", dropTarget, fraction);
        });
        if (target === "blank list") expect(insertion()?.previousElementSibling).toBe(row("pin"));
        else expect(insertion()).toBeNull();
        await act(() => pressAt(document, "pointerup", landing));
        expect(await finishDrop()).toBe(true);
        expect(assign.mock.calls.map(([thread, id]) => [thread.id, id])).toEqual([
          ["moving", "alpha"],
        ]);
        expect(pins()).toEqual([]);
        expect(activeWrites()).toEqual([]);
        expect(pinWrites()).toEqual([]);
        expect(unpins()).toEqual([]);
        await remount();
        await waitFor(() => expect(rows("alpha")).toEqual(["pin", "moving"]));
        expect(Boolean(lane("alpha")?.querySelector("[data-personal-pinned-divider]"))).toBe(
          !movePin,
        );
      },
    );
  },
);

it.each([
  { slot: "above the first pin", from: null, source: "card" },
  { slot: "between pins", from: null, source: "card" },
  { slot: "between pins", from: "beta", source: "card" },
  { slot: "between pins", from: "alpha", source: "card" },
  { slot: "between pins", from: null, source: "chat title" },
  { slot: "below the last pin", from: null, source: "card" },
  { slot: "below the last pin", from: null, source: "chat title" },
] as const)(
  "drops an unpinned $source from $from into a Workstream $slot",
  async ({ slot, from, source }) => {
    await withSidebar(
      {
        threads: [
          makeThread("pin-a", { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "c" }),
          makeThread("pin-b", { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "m" }),
          // The chat title fixture drags this thread.
          makeThread("a2"),
        ],
        assignments: {
          "pin-a": "alpha",
          "pin-b": "alpha",
          ...(from === null ? {} : { a2: from }),
        },
      },
      async ({ assign, replaySavedOrder, remount }) => {
        await waitFor(() => expect(rows(from)).toContain("a2"));
        await using title = await render(<PinnedChatTitle />, { router: false, locale: false });
        const dragged = source === "card" ? row("a2") : title.container.querySelector("button")!;
        const below = slot === "below the last pin";
        const neighbor = slot === "above the first pin" ? "pin-a" : "pin-b";
        expect(await dropAt(dragged, row(neighbor), below)).toBe(true);
        const key = slot === "above the first pin" ? [null, "c"] : ["c", "m"];
        await waitFor(() =>
          expect({
            assigned: assign.mock.calls.map(([thread, id]) => [thread.id, id]),
            pinned: pins().map(({ threadId, orderKey }) => [threadId, orderKey]),
          }).toEqual({
            assigned: from === "alpha" ? [] : [["a2", "alpha"]],
            pinned: below ? [] : [["a2", pinOrderKeyBetween(key[0]!, key[1]!)]],
          }),
        );
        expect([...activeWrites(), ...pinWrites(), ...unpins()]).toEqual([]);
        await replaySavedOrder();
        await remount();
        const expected = {
          "above the first pin": ["a2", "pin-a", "pin-b"],
          "between pins": ["pin-a", "a2", "pin-b"],
          "below the last pin": ["pin-a", "pin-b", "a2"],
        }[slot];
        await waitFor(() => expect(rows("alpha")).toEqual(expected));
        expect(Boolean(lane("alpha")?.querySelector("[data-personal-pinned-divider]"))).toBe(below);
      },
    );
  },
);

it("pins at the top when the card covers the first pin and the pointer is on the header's edge", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("pin", { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "m" }),
        makeThread("moving"),
      ],
      assignments: { pin: "alpha" },
    },
    async ({ assign }) => {
      await waitFor(() => expect(rows("alpha")).toEqual(["pin"]));
      const list = lane("alpha")!.querySelector("[data-personal-thread-list]")!;
      await beginDrag(row("moving"));
      const bounds = list.getBoundingClientRect();
      const landing = { clientX: bounds.left + bounds.width / 2, clientY: bounds.top - 2 };
      await act(() => pressAt(document, "pointermove", landing));
      expect(list.contains(document.elementFromPoint(landing.clientX, landing.clientY))).toBe(
        false,
      );
      expect(insertion()?.nextElementSibling).toBe(row("pin"));
      await act(() => pressAt(document, "pointerup", landing));
      await waitFor(() =>
        expect(pins().map(({ threadId, orderKey }) => [threadId, orderKey])).toEqual([
          ["moving", pinOrderKeyBetween(null, "m")],
        ]),
      );
      expect(assign.mock.calls.map(([thread, id]) => [thread.id, id])).toEqual([
        ["moving", "alpha"],
      ]);
    },
  );
});

it.each([null, "alpha"])(
  "unpins the last pin inside the gap below the divider in %s",
  async (group) => {
    await withSidebar(
      {
        threads: [
          makeThread("pin-a", { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "c" }),
          makeThread("pin-b", {
            pinnedAt: DateTime.makeUnsafe(at),
            pinOrderKey: "m",
            activeOrderKey: "z",
          }),
          makeThread("a1", { activeOrderKey: "m" }),
          makeThread("a2", { activeOrderKey: "t" }),
        ],
        assignments: group === null ? {} : { "pin-a": group, "pin-b": group, a1: group, a2: group },
      },
      async ({ assign, finishDrop, replaySavedOrder }) => {
        await waitFor(() => expect(rows(group)).toEqual(["pin-a", "pin-b", "a1", "a2"]));
        const { gap } = await previewDropAt(row("pin-b"), row("a1"));
        if (!gap) throw new Error("Missing insertion gap before the first active thread");
        expect(gap.previousElementSibling).toBe(
          lane(group)?.querySelector("[data-personal-pinned-divider]"),
        );

        let landing!: PointerEvent;
        await act(() => {
          landing = press(document, "pointermove", gap, 0.5);
        });
        expect(insertion()).toBe(gap);
        expect(document.elementFromPoint(landing.clientX, landing.clientY)).toBe(gap);
        await act(() => pressAt(document, "pointerup", landing));

        expect(await finishDrop()).toBe(true);
        expect(assign).not.toHaveBeenCalled();
        expect(unpins().map(({ threadId }) => threadId)).toEqual(["pin-b"]);
        await replaySavedOrder();
        await waitFor(() => {
          expect(readThreadShells().find(({ id }) => id === "pin-b")?.pinnedAt).toBeNull();
          expect(rows(group)).toEqual(["pin-a", "pin-b", "a1", "a2"]);
        });
      },
    );
  },
);

it("keeps the hidden tail behind a window-edge drop and assigns through the collapsed header", async () => {
  const initial = ["a1", "a2", "a3", "a4", "a5", "a6"];
  await withSidebar(
    {
      threads: [
        makeThread("u1", { activeOrderKey: "t" }),
        makeThread("u2", { activeOrderKey: "z" }),
        ...initial.map((id, index) => makeThread(id, { activeOrderKey: "bdfhjl"[index]! })),
      ],
      assignments: Object.fromEntries(initial.map((id) => [id, "alpha"])),
      // The five-row Workstream window stays truncated while its edge is above the bottom shelves.
      viewportHeight: 1200,
    },
    async ({ assign, finishDrop, replaySavedOrder, remount }) => {
      await waitFor(() => expect(rows("alpha")).toEqual(initial.slice(0, 5)));
      expect(await dropAt(row("u1"), row("a5"), true)).toBe(true);
      expect(await finishDrop()).toBe(true);
      await replaySavedOrder();
      const showMore = page.getByRole("button", { name: "Show 2 more threads in Alpha" });
      await showMore.click();
      const expanded = [...initial.slice(0, 5), "u1", "a6"];
      await waitFor(() => expect(rows("alpha")).toEqual(expanded));
      await remount();
      await waitFor(() => expect(rows("alpha")).toEqual(expanded));

      await page.getByRole("button", { name: "Collapse Alpha", exact: true }).click();
      const header = page.getByRole("button", { name: "Expand Alpha", exact: true });
      await expect.element(header).toBeVisible();
      expect(rows("alpha")).toEqual([]);
      expect(await dropAt(row("u2"), header.element() as HTMLElement)).toBe(false);
      expect(await finishDrop()).toBe(true);
      expect(activeWrites().map(({ threadId }) => threadId)).toEqual(["u1"]);
      expect(assign.mock.calls.map(([thread, id]) => [thread.id, id])).toEqual([
        ["u1", "alpha"],
        ["u2", "alpha"],
      ]);
      await header.click();
      await waitFor(() => expect(rows("alpha")).toEqual(initial.slice(0, 5)));
      await page.getByRole("button", { name: "Show 3 more threads in Alpha" }).click();
      await waitFor(() => expect(rows("alpha")).toEqual([...expanded, "u2"]));
    },
  );
});

const settled = { settled: true } as const;
const unsettles = () =>
  dispatchedCommands().flatMap((command) =>
    command.type === "thread.unsettle" ? [command.threadId as string] : [],
  );

/** Shows the settled-threads notice in the app's own toasts and returns a title to drag. */
async function showNotice(ids: readonly string[], onOpen = vi.fn()) {
  const options = (shown: readonly string[]) => {
    const entries = shown.map((id) => ({
      id: `entry-${id}`,
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make(id),
      title: `Notice ${id}`,
      settledAtMs: 1,
      detectedAtMs: 1,
      threadGone: false,
    }));
    const props = { collapsedIds: new Set<string>(), onCollapsedChange: () => {}, onOpen };
    return {
      title: `${shown.length} threads settled`,
      description: entries.length === 1 ? null : "Settled threads",
      timeout: 0,
      data: {
        explicitDismissOnly: true,
        bodyContent:
          entries.length === 1 ? (
            <SingleSettlementToastBody entry={entries[0]!} {...props} />
          ) : undefined,
        expandableContent:
          entries.length === 1 ? undefined : (
            <SettlementNotificationToastContent entries={entries} {...props} />
          ),
        expandableDescriptionTrigger: true,
        expandableLabels: { expand: "Show settled threads", collapse: "Hide settled threads" },
      },
    };
  };
  // The app notices the fixture's settled threads by itself. Show only this notice.
  const controller = getSettlementNotificationController();
  await act(() => controller.dismiss(controller.getSnapshot().visible.map(({ id }) => id)));
  await updateFakeServerConfig((config) => ({
    ...config,
    environment: {
      ...config.environment,
      capabilities: { ...config.environment.capabilities, threadSettlement: true },
    },
  }));
  await waitFor(() => expect(readEnvironmentSupportsSettlement(ENVIRONMENT_ID)).toBe(true));
  let toast!: ReturnType<typeof toastManager.add>;
  await act(() => {
    toast = toastManager.add(options(ids));
    activeNoticeToasts.add(toast);
  });
  if (ids.length > 1) await page.getByRole("button", { name: "Show settled threads" }).click();
  const title = page.getByRole("button", { name: `Notice ${ids[0]}`, exact: true });
  await expect.element(title).toBeVisible();
  // The toast slides in; a press on a moving title would land beside it.
  const element = title.element() as HTMLElement;
  await waitForDragLayout(element);
  return {
    title: element,
    onOpen,
    update: (next: readonly string[]) => act(() => toastManager.update(toast, options(next))),
  };
}

/** The browser sends a click after a release over the pressed title. */
const click = (element: HTMLElement) =>
  act(() =>
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 })),
  );

it.each([{ ids: ["s1"] }, { ids: ["s1", "s2"] }])(
  "drags a settled thread out of a notice listing $ids",
  async ({ ids }) => {
    await withSidebar(
      {
        threads: [makeThread("a1"), makeThread("s1", settled), makeThread("s2", settled)],
        assignments: { a1: "alpha" },
      },
      async ({ assign }) => {
        await waitFor(() => expect(rows("alpha")).toEqual(["a1"]));
        const mention = vi.fn();
        await using screen = await render(<ComposerDropTarget onDrop={mention} />, {
          router: false,
        });
        const { title, onOpen } = await showNotice(ids);

        await dropAt(
          title,
          screen.container.querySelector<HTMLElement>("[data-thread-context-drop]")!,
        );
        expect(mention).toHaveBeenCalledExactlyOnceWith(
          [scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("s1"))],
          expect.any(Function),
        );
        expect(unsettles()).toEqual([]);
        expect(title.isConnected).toBe(true);

        // Released back on the notice.
        const { landing } = await previewDropAt(title, title.closest("li")!, true);
        await act(() =>
          pressAt(document, "pointermove", { ...landing, clientX: 700, clientY: 500 }),
        );
        await act(() => pressAt(document, "pointerup", landing));
        await click(title);
        expect(onOpen).not.toHaveBeenCalled();
        expect(mention).toHaveBeenCalledTimes(1);

        expect((await previewDropAt(title, row("a1"))).gap, "no exact slot is promised").toBeNull();
        expect(lane("alpha")).toHaveAttribute("data-thread-drop-target");
        await act(() => press(document, "pointerup", row("a1"), 0.2));
        await waitFor(() => expect(unsettles()).toEqual(["s1"]));
        expect(assign.mock.calls.map(([thread, id]) => [thread.id, id])).toEqual([["s1", "alpha"]]);
        expect(activeWrites()).toEqual([]);
        expect(dragLive()).toBe(false);

        await act(() => {
          press(title, "pointerdown", title, 0.5);
          press(title, "pointerup", title, 0.5);
        });
        await click(title);
        expect(onOpen).toHaveBeenCalledTimes(1);
      },
    );
  },
);

it("un-settles an older thread dropped on the Workstream it is still assigned to", async () => {
  await withSidebar(
    {
      threads: [makeThread("a1"), makeThread("s1", { olderSettled: true })],
      assignments: { a1: "alpha", s1: "alpha" },
    },
    async ({ assign }) => {
      await waitFor(() => expect(rows("alpha")).toEqual(["a1"]));
      const { title } = await showNotice(["s1"]);
      const loaded = () => readThreadShells().some(({ id }) => id === "s1");
      await waitFor(() => expect(loaded()).toBe(false));
      await beginDrag(title);
      await waitFor(() => expect(loaded()).toBe(true));
      await act(() => pressAt(document, "pointercancel", { clientX: 0, clientY: 0 }));
      await waitFor(() => expect(loaded(), "the drag let go of it").toBe(false));

      await beginDrag(title);
      await waitFor(() => expect(loaded()).toBe(true));
      await act(() => press(document, "pointermove", row("a1"), 0.2));
      await act(() => press(document, "pointerup", row("a1"), 0.2));
      await waitFor(() => expect(unsettles()).toEqual(["s1"]));
      expect(assign).not.toHaveBeenCalled();
    },
  );
});

it("says what was saved when one step of restoring a settled thread fails", async () => {
  await withSidebar(
    {
      threads: [makeThread("a1"), makeThread("s1", settled)],
      assignments: { a1: "alpha" },
      holdCommand: (command) => command.type === "thread.unsettle",
    },
    async ({ assign }) => {
      await waitFor(() => expect(rows("alpha")).toEqual(["a1"]));
      const { title } = await showNotice(["s1"]);
      assign.mockResolvedValueOnce({
        ok: false,
        failure: {
          action: "assign",
          reason: "changed_elsewhere",
          environmentId: ENVIRONMENT_ID,
          dedupeKey: "assign:s1",
        },
      });
      await dropAt(title, row("a1"));
      await expect
        .element(page.getByText("This thread was moved somewhere else. Try again."))
        .toBeInTheDocument();
      expect(unsettles()).toEqual([]);

      await dropAt(title, row("a1"));
      await waitFor(() => expect(unsettles()).toEqual(["s1"]));
      await act(() => rejectPendingCommand("Synthetic refusal"));
      await expect
        .element(page.getByText(/^Workstream assigned, but the thread could not be un-settled/))
        .toBeInTheDocument();
    },
  );
});

it("places a settled thread from its notice in the ordinary lists, with no row for it", async () => {
  await withSidebar(
    {
      threads: [
        makeThread("a1", { activeOrderKey: "g" }),
        makeThread("a2", { activeOrderKey: "t" }),
        makeThread("p1", { pinnedAt: DateTime.makeUnsafe(at), pinOrderKey: "m" }),
        makeThread("s1", settled),
        makeThread("s2", settled),
      ],
      assignments: {},
      workstreamsReady: false,
    },
    async () => {
      await waitFor(() => expect(row("a2", true)).toBeVisible());
      expect(() => row("s1", true)).toThrow();
      const { title } = await showNotice(["s1", "s2"]);
      await dropAt(title, row("a2", true));
      await waitFor(() => expect(activeWrites().map(({ threadId }) => threadId)).toEqual(["s1"]));
      expect(unsettles()).toEqual(["s1"]);
      const { orderKey } = activeWrites()[0]!;
      expect(orderKey > "g" && orderKey < "t").toBe(true);

      await waitFor(() => expect(row("s1", true)).toBeVisible());
      const second = page.getByRole("button", { name: "Notice s2", exact: true });
      await dropAt(second.element() as HTMLElement, row("p1", true), true);
      await waitFor(() => expect(pins().map(({ threadId }) => threadId)).toEqual(["s2"]));
      expect(pins()[0]!.orderKey! > "m").toBe(true);
    },
  );
});

it("ends a notice drag cleanly when the notice changes under it", async () => {
  await withSidebar(
    {
      threads: [makeThread("a1"), makeThread("s1", settled), makeThread("s2", settled)],
      assignments: { a1: "alpha" },
    },
    async ({ assign }) => {
      await waitFor(() => expect(rows("alpha")).toEqual(["a1"]));
      const { title, update } = await showNotice(["s1"]);
      await previewDropAt(title, row("a1"));
      expect(dragLive()).toBe(true);
      await update(["s2", "s1"]);
      expect(title.isConnected).toBe(false);
      expect(dragLive()).toBe(false);
      expect(document.querySelector("[data-thread-context-drag-preview]")).toBeNull();
      expect(document.querySelector("[data-thread-drop-target]")).toBeNull();
      expect(document.documentElement).not.toHaveAttribute("data-thread-notice-drag");
      await act(() => press(document, "pointerup", row("a1"), 0.5));
      expect(assign).not.toHaveBeenCalled();
      expect(unsettles()).toEqual([]);
    },
  );
});

it("drops through the notice onto a composer it covers, but not onto a chat", async () => {
  await withSidebar(
    { threads: [makeThread("a1"), makeThread("s1", settled)], assignments: { a1: "alpha" } },
    async () => {
      const { title } = await showNotice(["s1"]);
      const mention = vi.fn();
      await using screen = await render(<ComposerDropTarget onDrop={mention} />, {
        router: false,
        locale: false,
      });
      const target = screen.container.querySelector<HTMLElement>("[data-thread-context-drop]")!;
      const { left, top, width, height } = title
        .closest('[data-slot="toast-viewport"] > *')!
        .getBoundingClientRect();
      Object.assign(target.style, {
        left: `${left}px`,
        top: `${top}px`,
        width: `${width}px`,
        height: `${height}px`,
      });
      const release = async () => {
        await act(() => startPress(title, title, 0.5));
        await act(() => press(document, "pointermove", target, 0.9));
        await act(() => press(document, "pointerup", target, 0.9));
      };
      await release();
      expect(mention).toHaveBeenCalledTimes(1);
      target.dataset.jonesPaneDrop = "main";
      await release();
      expect(mention).toHaveBeenCalledTimes(1);
      expect(unsettles()).toEqual([]);
    },
  );
});
