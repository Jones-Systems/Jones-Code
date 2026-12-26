/* oxlint-disable t3code/no-mock-soup-in-tests -- The real Sidebar and row need their environment inputs. */
import { act, render as renderTest, type Screen } from "../../../test/render";

import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  personalThreadKey,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import * as Atom from "effect/reactivity/Atom";
import type { ComponentProps, CSSProperties } from "react";
import Sidebar from "../../components/Sidebar";
import { NonSortableThreadRow } from "../../components/sidebar/SidebarThreadRow";
import { DEFAULT_SIDEBAR_ROW_LAYOUT } from "../../components/sidebar/sidebarRowLayout";
import { SidebarProvider } from "../../components/ui/sidebar";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import {
  personalWorkstreamsController,
  usePersonalWorkstreams,
} from "../../state/workstreamsPersonal";
import { makeThreadFixture } from "../../test-fixtures";
import { ThreadStatusFilterPill } from "./ThreadStatusFilterPill";
import {
  THREAD_STATUS_FILTER_SESSION_KEY,
  readSessionThreadStatusFilter,
  useThreadStatusFilter,
} from "./useThreadStatusFilter";
import "~/index.css";

const idle = makeThreadFixture({ id: ThreadId.make("idle"), title: "Idle", runtime: null });
const working = makeThreadFixture({
  id: ThreadId.make("working"),
  title: "Working",
  runtime: {
    status: "running",
    providerName: "Codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    activeRunId: null,
    lastError: null,
    updatedAt: "2026-10-17T12:00:00.000Z",
  },
});
const input = makeThreadFixture({
  id: ThreadId.make("input"),
  title: "Input",
  hasPendingUserInput: true,
});
const done = makeThreadFixture({
  id: ThreadId.make("done"),
  title: "Done",
  runtime: null,
  lastVisitedAt: "2026-10-17T11:00:00.000Z",
  latestRun: {
    runId: "run" as never,
    status: "completed",
    assistantMessageId: null,
    requestedAt: "2026-10-17T11:00:00.000Z",
    startedAt: "2026-10-17T11:00:00.000Z",
    completedAt: "2026-10-17T12:00:00.000Z",
  },
});
let root: Screen;
let container: HTMLDivElement;
function Fixture({
  layout,
  rows = [working, input, done, idle],
  active = idle,
}: {
  layout: "current" | "legacy";
  active?: ReturnType<typeof makeThreadFixture>;
  rows?: ReturnType<typeof makeThreadFixture>[];
}) {
  const state = useThreadStatusFilter(
    rows,
    layout,
    undefined,
    scopedThreadKey(scopeThreadRef(active.environmentId, active.id)),
  );
  return (
    <>
      <ThreadStatusFilterPill
        counts={state.counts}
        filter={state.statusFilter}
        onCycle={state.cycleStatusFilter}
        onHideWorking={state.hideWorkingThreads}
        onRecent={state.showRecentThreads}
      />
      <ul>
        {state.threads.map((row) => (
          <li key={row.id}>{row.title}</li>
        ))}
      </ul>
    </>
  );
}
const button = () => container.querySelector("button")!;
const titles = () => [...container.querySelectorAll("li")].map((row) => row.textContent);
const clickAt = async (timeStamp: number) =>
  await act(async () => {
    const event = new MouseEvent("click", { bubbles: true, detail: 1 });
    Object.defineProperty(event, "timeStamp", { value: timeStamp });
    button().dispatchEvent(event);
  });
async function setupTest(): Promise<AsyncDisposable> {
  let initialized = false;
  let ownedContainer: HTMLDivElement | undefined;
  async function cleanup() {
    const screen = initialized ? root : undefined;
    try {
      await act(async () => screen?.unmount());
    } finally {
      try {
        await screen?.[Symbol.asyncDispose]();
      } finally {
        ownedContainer?.remove();
        window.sessionStorage.removeItem(THREAD_STATUS_FILTER_SESSION_KEY);
        vi.unstubAllGlobals();
      }
    }
  }
  try {
    window.sessionStorage.removeItem(THREAD_STATUS_FILTER_SESSION_KEY);
    ownedContainer = container = document.createElement("div");
    document.body.append(container);
    root = await renderTest(null, { container: container, router: false });
    initialized = true;

    return { [Symbol.asyncDispose]: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

describe.each(["current", "legacy"] as const)("%s status shortcut", (layout) => {
  it("applies the first click immediately, hides working on double click, shows recent on triple click, consumes a fourth click and resets", async () => {
    await using _fixture = await setupTest();
    const pinnedDone = { ...done, pinnedAt: "2026-10-17T11:30:00.000Z" };
    const pinnedIdle = { ...idle, pinnedAt: "2026-10-17T11:20:00.000Z" };
    const rows = [working, input, pinnedDone, pinnedIdle];
    await act(async () => await root.rerender(<Fixture layout={layout} rows={rows} />));
    const target = button();
    const bounds = target.getBoundingClientRect();
    expect(getComputedStyle(target).cursor).toBe("pointer");
    for (const segment of target.querySelectorAll("span"))
      expect(getComputedStyle(segment).cursor).toBe("pointer");
    await clickAt(1000);
    expect(titles()).toEqual(["Working"]);
    await clickAt(1250);
    expect(titles()).toEqual(["Input", "Done", "Idle"]);
    expect(button()).toBe(target);
    expect(target.getBoundingClientRect().toJSON()).toEqual(bounds.toJSON());
    expect(target.getAttribute("aria-label")).toContain(
      "1 working, 1 needs input, 1 done. Showing Hide working.",
    );
    const workingNumber = [...target.querySelectorAll("span")].find((node) =>
      node.classList.contains("line-through"),
    )!;
    expect(getComputedStyle(workingNumber).textDecorationLine).toContain("line-through");
    await clickAt(1400);
    expect(titles()).toEqual(["Working", "Input", "Done", "Idle"]);
    expect(target.textContent).toBe("Recent");
    expect(target.getAttribute("aria-label")).toContain(
      "1 working, 1 needs input, 1 done. Showing recent. Next: all threads.",
    );
    await clickAt(1500);
    expect(target.textContent).toBe("Recent");
    expect(window.sessionStorage.getItem(THREAD_STATUS_FILTER_SESSION_KEY)).toBe('"recent"');
    await clickAt(1751);
    expect(titles()).toEqual(["Working", "Input", "Done", "Idle"]);
    expect(target.getAttribute("aria-label")).toContain("Showing all threads.");
  });
  it("counts Waiting on the first click, hides it on double click, and restores roster order", async () => {
    await using _fixture = await setupTest();
    const waiting = makeThreadFixture({
      ...done,
      id: ThreadId.make("waiting"),
      title: "Waiting",
      runtime: { ...working.runtime!, status: "idle" },
      pendingBackgroundTasks: [{ taskId: "monitor", kind: "monitor" }],
    });
    const approval = makeThreadFixture({
      ...waiting,
      id: ThreadId.make("approval"),
      title: "Approval",
      hasPendingApprovals: true,
    });
    const waitingInput = {
      ...waiting,
      ...input,
      runtime: waiting.runtime,
      pendingBackgroundTasks: waiting.pendingBackgroundTasks,
    };
    const rows = [done, waiting, approval, idle, working, waitingInput];
    await act(async () => await root.rerender(<Fixture layout={layout} rows={rows} />));
    await clickAt(1000);
    expect(titles()).toEqual(["Waiting", "Working"]);
    expect(button().getAttribute("aria-label")).toContain(
      "2 working, 2 needs input, 1 done. Showing working.",
    );
    await clickAt(1200);
    expect(titles()).toEqual(["Done", "Approval", "Idle", "Input"]);
    await clickAt(1501);
    expect(titles()).toEqual(rows.map((row) => row.title));
    expect(button().getAttribute("aria-label")).toContain("Showing all threads.");
  });
  it("removes the selected input row and counts down to zero when snoozed, then restores it on wake", async () => {
    await using _fixture = await setupTest();
    const question = { ...input, pendingUserInputAt: "2026-01-01T00:00:00.000Z" };
    await act(
      async () =>
        await root.rerender(<Fixture layout={layout} rows={[question]} active={question} />),
    );
    await clickAt(1000);
    await clickAt(1500);
    expect(titles()).toEqual(["Input"]);
    const snoozed = {
      ...question,
      snoozedAt: "2026-01-02T00:00:00.000Z",
      snoozedUntil: "2099-01-01T00:00:00.000Z",
    };
    await act(
      async () =>
        await root.rerender(<Fixture layout={layout} rows={[snoozed]} active={snoozed} />),
    );
    expect(titles()).toEqual([]);
    expect(button().getAttribute("aria-label")).toContain("0 needs input");
    await act(
      async () =>
        await root.rerender(<Fixture layout={layout} rows={[question]} active={question} />),
    );
    expect(titles()).toEqual(["Input"]);
    expect(button().getAttribute("aria-label")).toContain("1 needs input");
  });
  it("cycles at 251 ms even if the operating system would group the clicks", async () => {
    await using _fixture = await setupTest();
    await act(async () => await root.rerender(<Fixture layout={layout} />));
    await clickAt(1000);
    await clickAt(1251);
    expect(titles()).toEqual(["Input"]);
  });
  it("keeps Enter and Space on the ordinary cycle and breaks the pointer sequence", async () => {
    await using _fixture = await setupTest();
    await act(async () => await root.rerender(<Fixture layout={layout} />));
    await clickAt(1000);
    button().focus();
    await userEvent.keyboard("{Enter}");
    expect(titles()).toEqual(["Input"]);
    await userEvent.keyboard(" ");
    expect(titles()).toEqual(["Done"]);
    await clickAt(1100);
    expect(titles()).toEqual(["Working", "Input", "Done", "Idle"]);
  });
  it("supports P2 pinned style showing the pin accent alongside live counts", async () => {
    await using _fixture = await setupTest();
    await act(
      async () =>
        await root.rerender(
          <ThreadStatusFilterPill
            counts={{ working: 4, input: 2, done: 9 }}
            filter="pinned"
            onCycle={() => {}}
            boardAppearance={{ statusPillPinnedStyle: "counts" }}
          />,
        ),
    );
    const target = button();
    expect(target.querySelector("[data-status-pill-pinned-prefix]")).not.toBeNull();
    expect(target.querySelector("[data-status-pill-pinned-badge]")).toBeNull();
    expect(target.textContent).toBe("429");
    expect(target.querySelectorAll("[data-status-pill-dot]")).toHaveLength(3);
  });
  it("shows the total beside the status counts and names it in every view", async () => {
    await using _fixture = await setupTest();
    const pill = (filter: "all" | "recent", total: number) => (
      <ThreadStatusFilterPill
        counts={{ working: 4, input: 2, done: 9 }}
        total={total}
        filter={filter}
        onCycle={() => {}}
      />
    );
    await act(async () => await root.rerender(pill("all", 128)));
    const segments = [
      ...button().querySelectorAll("[data-status-pill-total], [data-status-pill-count]"),
    ];
    expect(segments.map((node) => node.textContent)).toEqual(["128", "4", "2", "9"]);
    expect(button().getAttribute("aria-label")).toContain(
      "128 unsettled threads. 4 working, 2 needs input, 9 done.",
    );
    await act(async () => await root.rerender(pill("recent", 1)));
    expect(button().textContent).toBe("Recent");
    expect(button().getAttribute("aria-label")).toContain("1 unsettled thread. 4 working");
  });
  it("still opens a stored pinned filter", async () => {
    await using _fixture = await setupTest();
    window.sessionStorage.setItem(THREAD_STATUS_FILTER_SESSION_KEY, '"pinned"');
    const pinnedIdle = { ...idle, pinnedAt: "2026-10-17T11:20:00.000Z" };
    const pinnedWorking = { ...pinnedIdle, ...working, pinnedAt: pinnedIdle.pinnedAt };
    await act(
      async () =>
        await root.rerender(<Fixture layout={layout} rows={[input, pinnedWorking, pinnedIdle]} />),
    );
    expect(titles()).toEqual(["Working", "Idle"]);
    expect(button().textContent).toBe("Pinned");
  });
  it("persists status filter in sessionStorage and ignores unknown values", async () => {
    await using _fixture = await setupTest();
    await act(async () => await root.rerender(<Fixture layout={layout} />));
    await clickAt(1000);
    expect(titles()).toEqual(["Working"]);
    expect(window.sessionStorage.getItem(THREAD_STATUS_FILTER_SESSION_KEY)).toBe('"working"');

    // Unmount and remount to simulate a same-window reload or UI variation swap.
    await act(async () => await root.rerender(null));
    await act(async () => await root.rerender(<Fixture layout={layout} />));
    expect(titles()).toEqual(["Working"]);

    // Unknown or corrupt values from another variation fall back safely to "all".
    window.sessionStorage.setItem(THREAD_STATUS_FILTER_SESSION_KEY, '"experimental-future-mode"');
    expect(readSessionThreadStatusFilter()).toBe("all");
    window.sessionStorage.setItem(THREAD_STATUS_FILTER_SESSION_KEY, "{not-json");
    expect(readSessionThreadStatusFilter()).toBe("all");
  });
});

// Recent rows name their Workstream.
const environmentId = EnvironmentId.make("recent-workstream-fixture");
const at = "2026-01-01T00:00:00.000Z";
const LONG_NAME = "Agents - Workflow, Models & Coordination";
const BADGE_STORAGE_KEY = `jones:thread-board-environment-badge:v1:${environmentId}`;

const fixtures = vi.hoisted(() => ({ device: true }));
const devicePresentation = (id: EnvironmentId) =>
  fixtures.device
    ? {
        environmentId: id,
        label: "Laptop",
        displayLabel: "Laptop",
        entry: { target: { label: "Laptop" } },
        serverConfig: null,
        connection: { phase: "available" },
      }
    : null;
const devicePresentationAtom = Atom.make<ReturnType<typeof devicePresentation>>(
  devicePresentation(environmentId),
).pipe(Atom.keepAlive);
const syncDevice = () => {
  appAtomRegistry.set(devicePresentationAtom, devicePresentation(environmentId));
};
const thread = makeThreadFixture({
  environmentId,
  id: ThreadId.make("recent-workstream-thread"),
  title: "Fix the settings page",
  branch: null,
  worktreePath: null,
  pullRequests: [
    {
      host: "github.com",
      repository: "example/repo",
      number: 1234,
      url: "https://github.com/example/repo/pull/1234",
      source: "manual",
      linkedAt: at,
      stack: null,
      snapshot: null,
    },
  ],
});

vi.mock("../../hooks/useSupportsMultiplePullRequests", () => ({
  useSupportsMultiplePullRequests: () => true,
}));
vi.mock(import("../../state/environments"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironment: ((id) =>
      id === null ? null : devicePresentation(id)) as typeof actual.useEnvironment,
  };
});
vi.mock(import("../../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationAtom: (() => devicePresentationAtom) as never,
    },
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useThreadShell: () => null,
}));
vi.mock(import("../../state/workstreamsPersonal"), async (original) => ({
  ...(await original()),
  usePersonalWorkstreams: vi.fn(),
}));
vi.mock(import("../navigation/steadySidebar"), async (original) => ({
  ...(await original()),
  useSteadySidebarThreads: () => [thread],
  sidebarRowsAreHeld: () => false,
}));
vi.mock("../../components/sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function clientState(filter: "all" | "recent" = "all"): Disposable {
  sessionStorage.setItem(THREAD_STATUS_FILTER_SESSION_KEY, JSON.stringify(filter));
  // The Sidebar's default appearance hides a recognized machine's name behind its icon.
  localStorage.setItem(BADGE_STORAGE_KEY, JSON.stringify({ display: "icon-and-name" }));
  return {
    [Symbol.dispose]: () => {
      fixtures.device = true;
      syncDevice();
      sessionStorage.removeItem(THREAD_STATUS_FILTER_SESSION_KEY);
      localStorage.removeItem(BADGE_STORAGE_KEY);
    },
  };
}

const label = (root: ParentNode) =>
  root.querySelector<HTMLElement>("[data-jones-recent-workstream]");
const bar = (root: ParentNode) => root.querySelector("[data-jones-recent-workstream-bar]");
const deviceName = (root: ParentNode) =>
  root.querySelector<HTMLElement>("[data-jones-device-label]");
const surface = (root: ParentNode) =>
  root.querySelector<HTMLElement>("[data-jones-sidebar-card-surface]")!;

function setPersonalState(names: Record<string, string>, assigned: string | null) {
  const state: PersonalWorkstreamsState = {
    workstreams: Object.entries(names).map(([id, name]) => ({
      id,
      name,
      lifecycle: "active",
      color: null,
      orderKey: id,
      createdAt: at,
      updatedAt: at,
    })),
    environments: [{ environmentId, status: "ready", confirmed: true, workstreamCount: 1 }],
    assignmentsByThreadKey: new Map(
      assigned === null
        ? []
        : [
            [
              personalThreadKey(thread),
              { threadId: thread.id, workstreamId: assigned, revision: 1, updatedAt: at },
            ],
          ],
    ),
    pendingThreadKeys: new Set(),
    canCreate: false,
    canSnooze: false,
  };
  vi.mocked(usePersonalWorkstreams).mockReturnValue({
    state,
    controller: { ...personalWorkstreamsController, state: Atom.make(state) },
  });
}

const sidebar = () => (
  <AppAtomRegistryProvider>
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>
  </AppAtomRegistryProvider>
);

it("names the thread's Workstream in Recent, and follows a rename, a move and an unassignment", async () => {
  using _state = clientState("recent");
  setPersonalState({ a: "App Flow Setup", b: "Billing" }, "a");
  await using screen = await renderTest(sidebar());
  await expect.element(screen.getByText("Fix the settings page").first()).toBeVisible();
  expect(label(screen.container)?.textContent).toBe("App Flow Setup");
  expect(surface(screen.container).getAttribute("aria-label")).toContain(", App Flow Setup");

  setPersonalState({ a: "App Setup", b: "Billing" }, "a");
  await screen.rerender(sidebar());
  expect(label(screen.container)?.textContent).toBe("App Setup");

  setPersonalState({ a: "App Setup", b: "Billing" }, "b");
  await screen.rerender(sidebar());
  expect(label(screen.container)?.textContent).toBe("Billing");

  setPersonalState({ a: "App Setup", b: "Billing" }, null);
  await screen.rerender(sidebar());
  expect(label(screen.container)).toBeNull();
  expect(bar(screen.container)).toBeNull();
  expect(deviceName(screen.container)?.textContent).toBe("Laptop");
});

it("leaves the Workstream off rows outside Recent", async () => {
  using _state = clientState();
  setPersonalState({ a: "App Flow Setup" }, "a");
  await using screen = await renderTest(sidebar());
  await expect.element(screen.getByText("Fix the settings page").first()).toBeVisible();
  expect(deviceName(screen.container)?.textContent).toBe("Laptop");
  expect(label(screen.container)).toBeNull();
  expect(surface(screen.container).getAttribute("aria-label")).not.toContain("App Flow Setup");
});

function rowProps(
  overrides: Partial<ComponentProps<typeof NonSortableThreadRow>> = {},
): ComponentProps<typeof NonSortableThreadRow> {
  const noop = () => undefined;
  const instanceId = thread.modelSelection.instanceId;
  return {
    thread,
    variant: "card",
    variantAction: "settle",
    settlementSupported: false,
    snoozeSupported: false,
    pinningSupported: false,
    multiplePullRequestsSupported: true,
    isPinned: false,
    dropVerb: null,
    dragOverPinned: false,
    sweepAction: null,
    snoozedUntil: null,
    wokeAt: null,
    isActive: false,
    isRouteThread: false,
    readOpensPullRequestsInRightPanel: () => false,
    jumpLabel: null,
    environmentLabel: "Laptop",
    environmentMachine: "laptop" satisfies EnvironmentMachineKind,
    recentWorkstreamName: "App Flow Setup",
    project: null,
    projectDisplayName: null,
    providerEntryByInstanceId: new Map([
      [
        instanceId,
        {
          instanceId,
          driverKind: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          models: [],
        } as never,
      ],
    ]),
    timestampFormat: "locale",
    onThreadClick: noop,
    onThreadActivate: noop,
    onStartRename: noop,
    onRenameTitleChange: noop,
    onCommitRename: noop,
    onCancelRename: noop,
    isRenaming: false,
    renamingTitle: "",
    onContextMenu: noop,
    onSettle: noop,
    onActionSweepStart: noop,
    onUnsettle: noop,
    onSnooze: noop,
    onUnsnooze: noop,
    onUnpin: noop,
    onAcknowledgeWoke: noop,
    ...overrides,
  };
}
const row = (overrides: Partial<ComponentProps<typeof NonSortableThreadRow>> = {}, width = 300) => (
  <AppAtomRegistryProvider>
    <ul data-jones-thread-board style={{ width } as CSSProperties}>
      <NonSortableThreadRow {...rowProps(overrides)} />
    </ul>
  </AppAtomRegistryProvider>
);
const truncated = (element: HTMLElement) => element.scrollWidth > element.clientWidth;

const layouts = [
  ["default", {}],
  ["custom", { layout: DEFAULT_SIDEBAR_ROW_LAYOUT }],
] as const;

it.each(layouts)(
  "%s layout: keeps the card height, the short name and the badges when space is tight",
  async (_name, layout) => {
    using _state = clientState();
    await using screen = await renderTest(row({ ...layout, recentWorkstreamName: null }));
    const root = screen.container;
    const height = surface(root).getBoundingClientRect().height;
    expect(bar(root)).toBeNull();

    await screen.rerender(row(layout));
    expect(surface(root).getBoundingClientRect().height).toBe(height);
    expect(truncated(deviceName(root)!)).toBe(false);
    expect(truncated(label(root)!)).toBe(false);
    const barBox = bar(root)!.getBoundingClientRect();
    expect([barBox.width, barBox.height]).toEqual([1, 11]);
    expect(barBox.left).toBeGreaterThan(deviceName(root)!.getBoundingClientRect().right);
    expect(barBox.right).toBeLessThan(label(root)!.getBoundingClientRect().left);
    expect(getComputedStyle(label(root)!).color).toBe(getComputedStyle(deviceName(root)!).color);
    expect(getComputedStyle(label(root)!).fontSize).toBe(
      getComputedStyle(deviceName(root)!).fontSize,
    );

    for (const isRoutedUnseen of [false, true]) {
      await screen.rerender(
        row({ ...layout, recentWorkstreamName: LONG_NAME, isRoutedUnseen }, 230),
      );
      expect(surface(root).getBoundingClientRect().height).toBe(height);
      // The Routed pill leaves so little that both names shorten; without it the short one stays whole.
      if (!isRoutedUnseen) expect(truncated(deviceName(root)!)).toBe(false);
      expect(truncated(label(root)!)).toBe(true);
      const badge = root.querySelector('[aria-label*="PR #1234"]')!.getBoundingClientRect();
      const edge = root
        .querySelector("[data-jones-sidebar-card-content]")!
        .getBoundingClientRect().right;
      expect(badge.width).toBeGreaterThan(20);
      expect(badge.right).toBeLessThan(edge);
      const before = isRoutedUnseen
        ? root.querySelector("[data-jones-routed-pill]")!
        : label(root)!;
      expect(before.getBoundingClientRect().right).toBeLessThanOrEqual(badge.left);
      expect(label(root)!.getBoundingClientRect().right).toBeLessThanOrEqual(badge.left);
    }
  },
);

it.each(layouts)(
  "%s layout: draws no leading bar when the device is partly or wholly missing",
  async (_name, layout) => {
    using _state = clientState();
    localStorage.setItem(BADGE_STORAGE_KEY, JSON.stringify({ display: "name-only" }));
    await using nameOnly = await renderTest(row(layout));
    expect(nameOnly.container.querySelector("[data-jones-device-icon]")).toBeNull();
    expect(deviceName(nameOnly.container)?.textContent).toBe("Laptop");
    expect(bar(nameOnly.container)).not.toBeNull();
    await nameOnly.unmount();

    localStorage.setItem(BADGE_STORAGE_KEY, JSON.stringify({ display: "icon-only" }));
    await using iconOnly = await renderTest(row(layout));
    expect(deviceName(iconOnly.container)).toBeNull();
    expect(bar(iconOnly.container)?.previousElementSibling?.matches("svg, span")).toBe(true);
    expect(label(iconOnly.container)?.textContent).toBe("App Flow Setup");
    expect(surface(iconOnly.container).getAttribute("aria-label")).toContain(
      ", Laptop, App Flow Setup",
    );
    await iconOnly.unmount();

    fixtures.device = false;
    syncDevice();
    await using absent = await renderTest(row({ ...layout, environmentLabel: null }));
    expect(label(absent.container)?.textContent).toBe("App Flow Setup");
    expect(bar(absent.container)).toBeNull();
  },
);

it("keeps the Workstream when a custom layout hides the environment, without growing the card", async () => {
  using _state = clientState();
  const bottom = DEFAULT_SIDEBAR_ROW_LAYOUT.bottom.filter((token) => token.id !== "environment");
  for (const layout of [
    { ...DEFAULT_SIDEBAR_ROW_LAYOUT, bottom },
    { ...DEFAULT_SIDEBAR_ROW_LAYOUT, bottom: [], keepLines: [] },
  ]) {
    await using screen = await renderTest(row({ layout, recentWorkstreamName: null }));
    const height = surface(screen.container).getBoundingClientRect().height;
    await screen.rerender(row({ layout, recentWorkstreamName: LONG_NAME }));
    expect(label(screen.container)?.textContent).toBe(LONG_NAME);
    expect(bar(screen.container)).toBeNull();
    expect(surface(screen.container).getBoundingClientRect().height).toBe(height);
    const title = screen.container.querySelector("[data-jones-thread-title]")!;
    expect(title.getBoundingClientRect().width).toBeGreaterThan(80);
  }
});

it("shows the full name in the hover card", async () => {
  using _state = clientState();
  await using screen = await renderTest(row({ recentWorkstreamName: LONG_NAME }, 230));
  await userEvent.hover(surface(screen.container));
  await vi.waitFor(() => {
    const matches = [...document.querySelectorAll("div")].filter(
      (element) => element.textContent === LONG_NAME && !screen.container.contains(element),
    );
    expect(matches.length).toBeGreaterThan(0);
  });
});
