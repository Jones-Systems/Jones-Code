/* oxlint-disable t3code/no-mock-soup-in-tests -- The real Sidebar and row need their environment inputs. */
import "../../index.css";
import { Atom } from "effect/reactivity";
import {
  EnvironmentId,
  ProviderDriverKind,
  type EnvironmentMachineKind,
  ThreadId,
} from "@t3tools/contracts";
import {
  personalThreadKey,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { ComponentProps, CSSProperties } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import Sidebar from "../../components/Sidebar";
import { NonSortableThreadRow } from "../../components/sidebar/SidebarThreadRow";
import { DEFAULT_SIDEBAR_ROW_LAYOUT } from "../../components/sidebar/sidebarRowLayout";
import { SidebarProvider } from "../../components/ui/sidebar";
import {
  personalWorkstreamsController,
  usePersonalWorkstreams,
} from "../../state/workstreamsPersonal";
import { makeThreadFixture } from "../../test-fixtures";
import { THREAD_STATUS_FILTER_SESSION_KEY } from "../threadStatusFilter/useThreadStatusFilter";

const environmentId = EnvironmentId.make("recent-workstream-fixture");
const at = "2026-01-01T00:00:00.000Z";
const LONG_NAME = "Agents - Workflow, Models & Coordination";
const BADGE_STORAGE_KEY = `jones:thread-board-environment-badge:v1:${environmentId}`;

const fixtures = vi.hoisted(() => ({ device: true }));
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
      fixtures.device
        ? {
            environmentId: id,
            label: "Laptop",
            displayLabel: "Laptop",
            serverConfig: null,
            connection: { phase: "available" },
          }
        : null) as typeof actual.useEnvironment,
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
  <SidebarProvider>
    <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
  </SidebarProvider>
);

it("names the thread's Workstream in Recent, and follows a rename, a move and an unassignment", async () => {
  using _state = clientState("recent");
  setPersonalState({ a: "App Flow Setup", b: "Billing" }, "a");
  await using screen = await render(sidebar());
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
  await using screen = await render(sidebar());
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
    snoozeWakeLabelText: null,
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
  <ul data-jones-thread-board style={{ width } as CSSProperties}>
    <NonSortableThreadRow {...rowProps(overrides)} />
  </ul>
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
    await using screen = await render(row({ ...layout, recentWorkstreamName: null }));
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
    await using nameOnly = await render(row(layout));
    expect(nameOnly.container.querySelector("[data-jones-device-icon]")).toBeNull();
    expect(deviceName(nameOnly.container)?.textContent).toBe("Laptop");
    expect(bar(nameOnly.container)).not.toBeNull();
    await nameOnly.unmount();

    localStorage.setItem(BADGE_STORAGE_KEY, JSON.stringify({ display: "icon-only" }));
    await using iconOnly = await render(row(layout));
    expect(deviceName(iconOnly.container)).toBeNull();
    expect(bar(iconOnly.container)?.previousElementSibling?.matches("svg, span")).toBe(true);
    expect(label(iconOnly.container)?.textContent).toBe("App Flow Setup");
    expect(surface(iconOnly.container).getAttribute("aria-label")).toContain(
      ", Laptop, App Flow Setup",
    );
    await iconOnly.unmount();

    fixtures.device = false;
    await using absent = await render(row({ ...layout, environmentLabel: null }));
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
    await using screen = await render(row({ layout, recentWorkstreamName: null }));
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
  await using screen = await render(row({ recentWorkstreamName: LONG_NAME }, 230));
  await userEvent.hover(surface(screen.container));
  await vi.waitFor(() => {
    const matches = [...document.querySelectorAll("div")].filter(
      (element) => element.textContent === LONG_NAME && !screen.container.contains(element),
    );
    expect(matches.length).toBeGreaterThan(0);
  });
});
