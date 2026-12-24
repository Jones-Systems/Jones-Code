/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "../../index.css";
import type { ReactNode } from "react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import type {
  ChangeBatch,
  Item,
  Page,
  ReviewClient,
} from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { ToastProvider } from "../../components/ui/toast";
import { TooltipProvider } from "../../components/ui/tooltip";
import { RemoteAdmissionNotifications } from "./RemoteAdmissionNotifications";
import { installReviewClient, reviewControllerFor } from "./reviewRuntime";
import { admissionFixture } from "./testFixtures";
import { renderRequestsRouter } from "./requestsRouterTestHarness";

const mocks = vi.hoisted(() => ({
  add: vi.fn(),
  close: vi.fn(),
  focusWorkstream: vi.fn(),
}));
let receiver = EnvironmentId.make("review-notifications-initial");
let workstreamState: {
  assignmentsByThreadKey: Map<string, { workstreamId: string }>;
  workstreams: Array<{ id: string; name: string; color: string | null }>;
} = {
  assignmentsByThreadKey: new Map(),
  workstreams: [],
};
vi.mock("../../components/ui/toast", async (original) => ({
  ...(await original<typeof import("../../components/ui/toast")>()),
  toastManager: mocks,
}));
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useThreadShell: () => null,
  useProject: () => null,
}));
let extraEnvironments: Array<{
  environmentId: EnvironmentId;
  label: string;
  displayLabel: string;
}> = [];
vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      { environmentId: receiver, label: "Laptop", displayLabel: "Laptop" },
      ...extraEnvironments,
    ],
  }),
}));
vi.mock("../../state/workstreamsPersonal", async (original) => ({
  ...(await original<typeof import("../../state/workstreamsPersonal")>()),
  usePersonalWorkstreams: () => ({ state: workstreamState }),
}));
vi.mock("../workstreams/workstreamSidebarFocus", () => ({
  requestWorkstreamSidebarFocus: mocks.focusWorkstream,
}));
vi.mock("../../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../../hooks/useSettings")>()),
  useClientSettings: (
    select: (settings: { inAppNotificationsEnabled: boolean; timestampFormat: string }) => unknown,
  ) => select({ inAppNotificationsEnabled: false, timestampFormat: "12-hour" }),
}));
vi.mock("./useAdmission", () => ({
  useAdmission: () => {
    throw new Error("A registered V2 receiver must not use the legacy client");
  },
}));

function setup(id: string) {
  vi.clearAllMocks();
  workstreamState = { assignmentsByThreadKey: new Map(), workstreams: [] };
  extraEnvironments = [];
  mocks.add.mockImplementation(() => `toast-${mocks.add.mock.calls.length}`);
  receiver = EnvironmentId.make(id);
  const item: Item = {
    record: admissionFixture({ id: `${id}-request` }),
    attempt: "original",
    blocked: false,
    accessId: null,
    grantEligible: true,
    outcome: null,
    availability: "unknown",
    threadId: null,
    messageStage: null,
    reason: null,
    canRetry: false,
    canRecheck: false,
  };
  let records = [item];
  const page = (): Page => ({
    revision: "snapshot-1",
    policyRevision: "synthetic-policy",
    records,
    access: [],
    nextCursor: null,
    recordCount: records.length,
    counts: {
      currentHeldAdmissions: records.length,
      blockedHeldAdmissions: 0,
      heldAdmissions: records.length,
      inFlightAdmissions: 0,
      failedAdmissions: 0,
      unresolvedAdmissions: 0,
      activeAccessScopes: 0,
      activeThreads: 0,
    },
  });
  let deliver: ((batch: ChangeBatch) => void) | undefined;
  const client: ReviewClient = {
    capabilities: async () => ({
      canDecide: true,
      features: new Set(["reviewV2", "grants", "changeFeed"]),
    }),
    page: vi.fn(async (view) => ({ ...page(), records: view === "current" ? records : [] })),
    lookup: async () => item,
    lookupAccess: async () => {
      throw new Error("No access selected");
    },
    mutate: vi.fn(async () => ({})),
    head: vi.fn(async () => "current-head"),
    changes: vi.fn(
      (_after, signal) =>
        new Promise<ChangeBatch>((resolve, reject) => {
          deliver = resolve;
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    ),
  };
  installReviewClient(receiver, client);
  const controller = reviewControllerFor(receiver)!;
  return {
    item,
    client,
    controller,
    setRecords(next: Item[]) {
      records = next;
    },
    deliver(batch: ChangeBatch) {
      if (!deliver) throw new Error("No pending feed read");
      deliver(batch);
    },
  };
}
function body(index: number): ReactNode {
  return mocks.add.mock.calls[index]![0].data.bodyContent;
}

function creationResult(item: Item, outcome: "created" | "unknown"): Item {
  return {
    ...item,
    record: admissionFixture({ id: `${item.record.id}-${outcome}`, status: "dispatched" }),
    outcome,
    ...(outcome === "created"
      ? { availability: "available", threadId: "confirmed-destination" }
      : { reason: "Creation outcome unavailable" }),
  };
}

async function deliverResults(fixture: ReturnType<typeof setup>, results: Item[]) {
  await vi.waitFor(() => expect(fixture.client.changes).toHaveBeenCalled());
  await act(() => fixture.deliver({ cursor: "after-results", revision: "snapshot-2", results }));
  await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
}

async function dismissWhileHoveredAndFocused(button: HTMLButtonElement) {
  await userEvent.hover(button);
  await act(() => button.focus());
  expect(button.matches(":hover")).toBe(true);
  expect(document.activeElement).toBe(button);
  await act(() => button.click());
}

it("renders a solo incoming approval with compact controls and exact-request link", async () => {
  const f = setup("review-notifications-incoming");
  await f.controller.load();
  await using _root = await render(<RemoteAdmissionNotifications />);
  await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
  await using screen = await render(<TooltipProvider>{body(0)}</TooltipProvider>);
  expect(screen.container.textContent).toContain("Approval requested");
  expect(screen.container.querySelector('[aria-label="Dismiss stack"]')).toBeNull();
  expect(
    screen.container.querySelector('[aria-label="Open exact request"]')?.getAttribute("href"),
  ).toBe(
    `/requests?receiver=${receiver}&request=${f.item.record.id}&binding=${f.item.record.bindingDigest}`,
  );
  const duration = screen.container.querySelector<HTMLButtonElement>('[aria-label="Duration"]')!;
  // Flex items blockify inline-flex; this still rejects unstyled browser-default buttons.
  expect(getComputedStyle(duration).display).toBe("flex");
  const buttons = [...screen.container.querySelectorAll("button")];
  const approve = buttons.find((button) => button.textContent === "Approve")!;
  const deny = buttons.find((button) => button.textContent === "Deny")!;
  expect(duration.textContent).toContain("1 day");
  expect(
    Math.abs(approve.getBoundingClientRect().height - deny.getBoundingClientRect().height),
  ).toBeLessThanOrEqual(1);
  const controlSizing = [duration, deny, approve].map((control) => {
    const style = getComputedStyle(control);
    return {
      label: control.textContent,
      height: control.getBoundingClientRect().height,
      minHeight: style.minHeight,
      lineHeight: style.lineHeight,
      fontSize: style.fontSize,
      padding: style.padding,
    };
  });
  expect(
    Math.abs(duration.getBoundingClientRect().height - approve.getBoundingClientRect().height),
    JSON.stringify(controlSizing),
  ).toBeLessThanOrEqual(1);
  expect(screen.container.querySelector('[role="status"]')).toBeNull();
  await act(() =>
    [...screen.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Approve")!
      .click(),
  );
  expect(f.client.mutate).toHaveBeenCalledWith({
    action: "decide",
    input: {
      id: f.item.record.id,
      bindingDigest: f.item.record.bindingDigest,
      decision: "approve",
      grant: { durationSeconds: 86400 },
    },
  });
});

it("keeps a solo approval pinned during arrival and then labels both exact request links", async () => {
  const f = setup("review-notifications-two-approvals");
  await f.controller.load();
  await using _notifications = await render(<RemoteAdmissionNotifications />);
  await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
  await using screen = await render(<TooltipProvider>{body(0)}</TooltipProvider>);
  const first = screen.container.querySelector<HTMLAnchorElement>("article a")!;
  await act(() => first.focus());
  const next = admissionFixture({ id: "another", bindingDigest: "c".repeat(64) });
  f.setRecords([f.item, { ...f.item, record: next }]);
  await act(() => f.controller.load());
  expect(screen.container.querySelectorAll("article")).toHaveLength(1);
  expect(
    screen.container.querySelector('[aria-label="Open exact request"]')?.getAttribute("href"),
  ).toBe(first.getAttribute("href"));
  await act(() => first.blur());
  expect(screen.container.querySelector('[aria-label="Open Requests"]')?.getAttribute("href")).toBe(
    `/requests?receiver=${receiver}`,
  );
  const links = [...screen.container.querySelectorAll('article [aria-label="Open exact request"]')];
  expect(links.map((link) => link.textContent)).toEqual(["Request", "Request"]);
  expect(links.map((link) => link.getAttribute("href")).sort()).toEqual(
    [f.item.record, next]
      .map(
        (record) =>
          `/requests?receiver=${receiver}&request=${record.id}&binding=${record.bindingDigest}`,
      )
      .sort(),
  );
  expect(f.client.mutate).not.toHaveBeenCalled();
});

it("renders a compact solo created thread with short route, Unassigned workstream, and icon-only project", async () => {
  const f = setup("review-notifications-solo-created");
  f.setRecords([]);
  await f.controller.load();
  await using _notifications = await render(<RemoteAdmissionNotifications />);
  const rawRecord = admissionFixture({
    id: `${f.item.record.id}-created`,
    status: "dispatched",
    envelope: {
      ...f.item.record.envelope,
      payload: {
        params: { title: "Laptop settlement evidence and council availability" },
        invocation: { client: { label: "T3 Code · MJones’s Mac mini (2)" } },
        advisory: {
          schemaVersion: "t3.remote-admission-advisory/v1",
          requestContext: {
            schemaVersion: "t3.linked-request-context/v1",
            project: { projectId: "proj-jc", title: "Jones-Code" },
          },
        },
      },
    },
  });
  const created: Item = {
    ...creationResult(f.item, "created"),
    record: rawRecord,
    messageStage: "Initial message accepted",
    reason: "creation_receipt",
  };
  await deliverResults(f, [created]);
  await using screen = await render(<TooltipProvider>{body(0)}</TooltipProvider>);
  expect(screen.container.textContent).not.toContain("Remote thread started");
  expect(screen.container.textContent).not.toContain("T3 Code");
  expect(screen.container.textContent).not.toContain("MJones");
  expect(screen.container.textContent).not.toContain("Jones-Code");
  expect(screen.container.textContent).toContain("Mini");
  expect(screen.container.textContent).toContain("Laptop");
  expect(screen.container.textContent).toContain("Unassigned");
  expect(screen.container.textContent).not.toContain("creation_receipt");
  expect(screen.container.textContent).not.toContain("Initial message accepted");
  expect(screen.container.querySelector('[data-project-label="Jones-Code"]')).not.toBeNull();
  expect(screen.container.querySelector('[aria-label="Dismiss result attention"]')).toBeNull();
  expect(
    screen.container.querySelector('[aria-label="Open exact request"]')?.getAttribute("href"),
  ).toBe(
    `/requests?receiver=${receiver}&request=${created.record.id}&binding=${created.record.bindingDigest}`,
  );
  expect(
    screen.container.querySelector('[aria-label="Open exact thread"]')?.getAttribute("href"),
  ).toBe(`/${receiver}/confirmed-destination`);
});

it("shows the parent workstream, SUB tag, and clickable parent thread link for remote subagents", async () => {
  const f = setup("review-notifications-subagent-b2");
  f.setRecords([]);
  workstreamState = {
    assignmentsByThreadKey: new Map([
      [
        personalThreadKey({
          environmentId: EnvironmentId.make("env-mini"),
          id: ThreadId.make("parent-thread-1"),
        }),
        { workstreamId: "ws-dispatcher" },
      ],
    ]),
    workstreams: [{ id: "ws-dispatcher", name: "Dispatcher", color: "#3b82f6" }],
  };
  await f.controller.load();
  await using _notifications = await render(<RemoteAdmissionNotifications />);
  const delegatedItem: Item = {
    ...creationResult(f.item, "created"),
    record: admissionFixture({
      id: "subagent-created",
      status: "dispatched",
      envelope: {
        ...f.item.record.envelope,
        payload: {
          params: {
            title: "Laptop settlement evidence and council availability",
            delegatedFrom: {
              environmentId: "env-mini",
              threadId: "parent-thread-1",
              title: "Monitor verification & council audit",
            },
          },
          invocation: {
            client: {
              label: "T3 Code · MJones’s Mac mini (2)",
              sessionId: "sess-1",
              remoteOrigin: { environmentId: "env-mini", linkSessionId: "sess-1" },
            },
          },
        },
      },
    }),
  };
  await deliverResults(f, [delegatedItem]);
  await using screen = await render(<TooltipProvider>{body(0)}</TooltipProvider>);
  expect(screen.container.textContent).toContain("Mini");
  expect(screen.container.textContent).toContain("Laptop");
  expect(screen.container.textContent).toContain("Dispatcher");
  expect(screen.container.textContent).toContain("sub");
  expect(screen.container.textContent).not.toContain("Unassigned");
  const parentLink = screen.container.querySelector<HTMLAnchorElement>(
    '[aria-label="Open parent thread"]',
  );
  expect(parentLink?.textContent).toBe("Monitor verification & council audit");
  expect(parentLink?.getAttribute("href")).toBe("/env-mini/parent-thread-1");
  const wsButton = screen.container.querySelector<HTMLButtonElement>(
    '[data-slot="remote-toast-workstream"]',
  )!;
  await act(() => wsButton.click());
  expect(mocks.focusWorkstream).toHaveBeenCalledWith("ws-dispatcher");
});

it("widens a remote creation toast up to the settled-toast width when expanded and narrows back on toggle", async () => {
  await page.viewport(1280, 800);
  const f = setup("review-notifications-widen");
  const { toastManager } = await vi.importActual<typeof import("../../components/ui/toast")>(
    "../../components/ui/toast",
  );
  f.setRecords([]);
  await f.controller.load();
  mocks.add.mockImplementation(toastManager.add);
  mocks.close.mockImplementation(toastManager.close);
  try {
    await using _screen = await render(
      <TooltipProvider>
        <ToastProvider>
          <RemoteAdmissionNotifications />
        </ToastProvider>
      </TooltipProvider>,
    );
    const longTitle =
      "Laptop settlement evidence and council availability across every connected environment and worktree";
    const created: Item = {
      ...creationResult(f.item, "created"),
      record: admissionFixture({
        id: "wide-created",
        status: "dispatched",
        envelope: {
          ...f.item.record.envelope,
          payload: {
            params: { title: longTitle },
            invocation: { client: { label: "T3 Code · MJones’s Mac mini (2)" } },
          },
        },
      }),
    };
    await deliverResults(f, [created]);
    const expandButton = page.getByRole("button", { name: "Expand notification width" });
    await expect.element(expandButton).toBeVisible();
    const toast = expandButton.element().closest<HTMLElement>("[data-position]")!;
    const collapsedWidth = Number.parseFloat(getComputedStyle(toast).width);
    expect(collapsedWidth).toBeLessThanOrEqual(365);

    await expandButton.click();
    const collapseButton = page.getByRole("button", { name: "Collapse notification width" });
    await expect.element(collapseButton).toBeVisible();
    expect(toast.querySelector('[data-slot="toast-expandable-panel"]')).not.toBeNull();
    const expandedWidth = Number.parseFloat(getComputedStyle(toast).width);
    expect(expandedWidth).toBeGreaterThan(collapsedWidth + 80);
    expect(expandedWidth).toBeLessThanOrEqual(725);

    await collapseButton.click();
    await expect.element(expandButton).toBeVisible();
    expect(toast.querySelector('[data-slot="toast-expandable-panel"]')).toBeNull();
    expect(Number.parseFloat(getComputedStyle(toast).width)).toBeCloseTo(collapsedWidth, 0);
  } finally {
    mocks.add.mockReset();
    mocks.close.mockReset();
  }
});

it("keeps failure and first-message warnings readable and aligns request links before dismissal", async () => {
  const f = setup("review-notifications-mixed");
  f.setRecords([]);
  await f.controller.load();
  await using _root = await render(<RemoteAdmissionNotifications />);
  const created: Item = {
    ...creationResult(f.item, "created"),
    reason: "creation_receipt",
    launchResult: {
      outcome: "created",
      threadId: "confirmed-destination",
      recordedAt: "2026-11-17T13:00:00Z",
      reasonCode: "creation_receipt",
      stages: {
        creation: "confirmed",
        availability: "available",
        initialMessage: "refused",
        preparation: "ready",
        providerProgress: "not_started",
      },
    },
  };
  const failed: Item = {
    ...f.item,
    record: admissionFixture({ id: "failed", status: "dispatched" }),
    outcome: "failed",
    reason: "creation_rejected",
  };
  const unknown = { ...creationResult(f.item, "unknown"), reason: "evidence_incomplete" };
  await deliverResults(f, [created, failed, unknown]);
  await using screen = await render(<TooltipProvider>{body(0)}</TooltipProvider>);
  screen.container.style.width = "260px";
  expect(screen.container.textContent).toContain("1 created · 1 failed · 1 unconfirmed");
  expect(screen.container.textContent).toContain("The first message was refused");
  expect(screen.container.textContent).toContain("Creation rejected");
  const warning = screen.getByText("Outcome unconfirmed · do not resend").element();
  expect(warning.scrollWidth).toBeLessThanOrEqual(warning.clientWidth + 1);
  expect(screen.container.textContent).not.toContain("creation_receipt");
  const rows = [...screen.container.querySelectorAll("article")];
  expect(rows).toHaveLength(3);
  for (const [index, item] of [created, failed, unknown].entries()) {
    const row = rows[index]!;
    const arrow = row.querySelector('[aria-label="Open exact request"]')!;
    const dismiss = row.querySelector('[aria-label="Dismiss result attention"]')!;
    const href = `/requests?receiver=${receiver}&request=${item.record.id}&binding=${item.record.bindingDigest}`;
    expect(arrow.getAttribute("href")).toBe(href);
    expect(arrow.textContent).toBe("");
    expect(arrow.getBoundingClientRect().right).toBeLessThanOrEqual(
      dismiss.getBoundingClientRect().left,
    );
    if (item !== created) expect(row.querySelector("a")?.getAttribute("href")).toBe(href);
  }
  expect(f.client.mutate).not.toHaveBeenCalled();
});

it("updates the creation summary immediately after dismissing frozen rows and closes on the last one", async () => {
  const f = setup("review-notifications-dismiss-one-result");
  f.setRecords([]);
  await f.controller.load();
  await using _notifications = await render(<RemoteAdmissionNotifications />);
  await deliverResults(f, [creationResult(f.item, "created"), creationResult(f.item, "unknown")]);
  await using screen = await render(<TooltipProvider>{body(0)}</TooltipProvider>);
  const buttons = screen.container.querySelectorAll<HTMLButtonElement>(
    '[aria-label="Dismiss result attention"]',
  );
  expect(buttons).toHaveLength(2);
  expect(screen.container.textContent).toContain("1 created · 1 unconfirmed");

  await dismissWhileHoveredAndFocused(buttons[0]!);

  expect(buttons[0]!.isConnected).toBe(false);
  expect(buttons[1]!.isConnected).toBe(true);
  expect(screen.container.textContent).toContain("1 unconfirmed");
  expect(screen.container.textContent).not.toContain("1 created");
  expect(mocks.close).not.toHaveBeenCalled();

  await dismissWhileHoveredAndFocused(buttons[1]!);
  expect(screen.container.querySelector("article")).toBeNull();
  expect(mocks.close).toHaveBeenCalledExactlyOnceWith("toast-1");
});

it("removes incoming failures immediately and refills the stack when hover ends", async () => {
  const f = setup("review-notifications-dismiss-incoming-failures");
  f.setRecords(
    ["first", "second", "third", "fourth"].map((id) => ({
      ...f.item,
      record: admissionFixture({ id, category: "evaluation_unavailable" }),
    })),
  );
  await f.controller.load();
  await using _notifications = await render(<RemoteAdmissionNotifications />);
  await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
  await using screen = await render(<TooltipProvider>{body(0)}</TooltipProvider>);
  const buttons = screen.container.querySelectorAll<HTMLButtonElement>(
    '[aria-label="Dismiss request attention"]',
  );
  expect(buttons).toHaveLength(3);
  expect(screen.container.textContent).toContain("4 approvals requested");

  await dismissWhileHoveredAndFocused(buttons[0]!);

  expect(buttons[0]!.isConnected).toBe(false);
  expect(buttons[1]!.isConnected).toBe(true);
  expect(screen.container.querySelectorAll("article")).toHaveLength(2);
  expect(screen.container.textContent).toContain("3 approvals requested");
  expect(mocks.close).not.toHaveBeenCalled();

  await userEvent.hover(screen.getByRole("link", { name: "Open Requests" }));
  const remaining = screen.container.querySelectorAll<HTMLButtonElement>(
    '[aria-label="Dismiss request attention"]',
  );
  expect(remaining).toHaveLength(3);
  for (const button of remaining) await act(() => button.click());
  expect(screen.container.querySelector("article")).toBeNull();
  expect(mocks.close).toHaveBeenCalledExactlyOnceWith("toast-1");
});

it("keeps a background-resolved incoming row pinned until both hover and focus leave", async () => {
  const f = setup("review-notifications-background-resolution");
  await f.controller.load();
  await using _notifications = await render(<RemoteAdmissionNotifications />);
  await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
  await using screen = await render(<TooltipProvider>{body(0)}</TooltipProvider>);
  const title = screen.container.querySelector<HTMLAnchorElement>("article a")!;
  await userEvent.hover(title);
  await act(() => title.focus());

  f.setRecords([]);
  await act(() => f.controller.load());
  expect(screen.container.textContent).toContain("Request updated");
  expect(screen.container.textContent).not.toContain("Approval requested");
  expect(screen.container.textContent).toContain("Resolved · open Request for outcome");
  expect(mocks.close).not.toHaveBeenCalled();

  await userEvent.unhover(title);
  expect(title.isConnected).toBe(true);
  expect(mocks.close).not.toHaveBeenCalled();

  await act(() => title.blur());
  expect(title.isConnected).toBe(false);
  expect(mocks.close).toHaveBeenCalledExactlyOnceWith("toast-1");
});

it("shows one real close button and starts closing as soon as the last result is dismissed", async () => {
  const f = setup("review-notifications-real-toast");
  const { toastManager } = await vi.importActual<typeof import("../../components/ui/toast")>(
    "../../components/ui/toast",
  );
  f.setRecords([]);
  await f.controller.load();
  mocks.add.mockImplementation(toastManager.add);
  mocks.close.mockImplementation(toastManager.close);
  try {
    await using _screen = await render(
      <TooltipProvider>
        <ToastProvider>
          <RemoteAdmissionNotifications />
        </ToastProvider>
      </TooltipProvider>,
    );
    await deliverResults(f, [creationResult(f.item, "created"), creationResult(f.item, "unknown")]);
    const close = page.getByRole("button", { name: "Dismiss notification" });
    await expect.element(close).toBeVisible();
    expect(document.querySelectorAll('[data-slot="toast-close"]')).toHaveLength(1);
    expect(document.querySelector('[aria-label="Dismiss stack"]')).toBeNull();
    const toast = close.element().closest("[data-position]")!;
    const dismissButtons = [
      ...toast.querySelectorAll<HTMLButtonElement>('[aria-label="Dismiss result attention"]'),
    ];
    expect(dismissButtons).toHaveLength(2);

    await dismissWhileHoveredAndFocused(dismissButtons[0]!);
    await dismissWhileHoveredAndFocused(dismissButtons[1]!);

    expect(toast.querySelector("section")).toBeNull();
    expect(toast.hasAttribute("data-ending-style") || !toast.isConnected).toBe(true);
    await expect.poll(() => toast.isConnected).toBe(false);
  } finally {
    mocks.add.mockReset();
    mocks.close.mockReset();
  }
});

it.each(["browser", "hash"] as const)(
  "navigates creation result thread title and per-row exact-request arrows with %s history",
  async (historyType) => {
    const f = setup(`review-notifications-created-${historyType}`);
    f.setRecords([]);
    await f.controller.load();
    await using _root = await render(<RemoteAdmissionNotifications />);
    await vi.waitFor(() => expect(f.client.changes).toHaveBeenCalled());
    const created: Item = {
      ...f.item,
      record: { ...f.item.record, status: "dispatched" },
      outcome: "created",
      availability: "available",
      threadId: "confirmed-destination",
      messageStage: "Initial message accepted",
      reason: "creation_receipt",
    };
    const unknown: Item = {
      ...f.item,
      record: admissionFixture({ id: "unknown-launch", status: "dispatched" }),
      outcome: "unknown",
      reason: "Creation outcome unavailable",
    };
    f.client.lookup = vi.fn(async () => unknown);
    await act(() =>
      f.deliver({ cursor: "after-results", revision: "snapshot-2", results: [created, unknown] }),
    );
    await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
    await using routed = await renderRequestsRouter(historyType, {
      initial: "/",
      alongside: body(0),
    });
    const { screen, router } = routed;
    expect(screen.container.textContent).toContain("1 created · 1 unconfirmed");
    expect(screen.container.textContent).not.toContain("creation_receipt");
    expect(screen.container.textContent).not.toContain("Initial message accepted");
    expect(screen.container.textContent).toContain("Creation outcome unavailable");
    const requestLinks = [
      ...screen.container.querySelectorAll<HTMLAnchorElement>('[aria-label="Open exact request"]'),
    ];
    expect(requestLinks).toHaveLength(2);
    await act(() => requestLinks[1]!.click());
    await vi.waitFor(() =>
      expect(router.state.location).toMatchObject({
        pathname: "/requests",
        search: { receiver, request: unknown.record.id, binding: unknown.record.bindingDigest },
      }),
    );
    await vi.waitFor(() =>
      expect(f.client.lookup).toHaveBeenCalledWith(unknown.record.id, unknown.record.bindingDigest),
    );
    await act(() =>
      screen.container.querySelector<HTMLElement>('[aria-label="Open exact thread"]')!.click(),
    );
    await expect
      .element(screen.getByText(`Thread confirmed-destination on ${receiver}`))
      .toBeVisible();
    expect(f.client.mutate).not.toHaveBeenCalled();
  },
);

it("retains incoming dismissal across remounts and removals, and re-raises for a new immutable request", async () => {
  const f = setup("review-notifications-dismiss");
  await f.controller.load();
  await using root = await render(<RemoteAdmissionNotifications />);
  await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
  await act(() => mocks.add.mock.calls[0]![0].data.onClose());
  await root.unmount();
  await using _again = await render(<RemoteAdmissionNotifications />);
  expect(mocks.add).toHaveBeenCalledTimes(1);
  f.setRecords([]);
  await act(() => f.controller.load());
  expect(mocks.add).toHaveBeenCalledTimes(1);
  f.setRecords([{ ...f.item, record: admissionFixture({ id: "unseen-binding" }) }]);
  await act(() => f.controller.load());
  expect(mocks.add).toHaveBeenCalledTimes(2);
});

it("redacts an already open creation toast when owner review access is lost", async () => {
  const f = setup("review-notifications-owner-lost");
  f.setRecords([]);
  await f.controller.load();
  await using _root = await render(<RemoteAdmissionNotifications />);
  await vi.waitFor(() => expect(f.client.changes).toHaveBeenCalled());
  const result: Item = {
    ...f.item,
    record: { ...f.item.record, status: "dispatched" },
    outcome: "unknown",
    reason: "Private retained creation details",
  };
  await act(() => f.deliver({ cursor: "after-result", revision: "updated", results: [result] }));
  await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
  await using screen = await render(<TooltipProvider>{body(0)}</TooltipProvider>);
  expect(screen.container.textContent).toContain(result.reason);

  const ownerCapabilities = f.client.capabilities;
  f.client.capabilities = async () => ({ canDecide: false, features: new Set(["reviewV2"]) });
  await act(() => f.controller.load());
  expect(mocks.close).toHaveBeenCalledWith("toast-1");
  expect(screen.container.textContent).not.toContain(result.reason);
  expect(screen.container.querySelector('[aria-label="Open exact request"]')).toBeNull();

  f.client.capabilities = ownerCapabilities;
  await act(() => f.controller.load());
  await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(2));
});

it("keeps Deny enabled when evaluator settings revision changed and recovers if toastManager removes the toast", async () => {
  const f = setup("review-notifications-policy-and-remove");
  f.setRecords([
    {
      ...f.item,
      record: admissionFixture({
        id: "stale-policy-req",
        envelope: {
          ...f.item.record.envelope,
          receiverPolicy: { enabled: true, revision: "older-policy", modelSelection: null },
        },
      }),
    },
  ]);
  await f.controller.load();
  await using _root = await render(<RemoteAdmissionNotifications />);
  await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
  await using screen = await render(<TooltipProvider>{body(0)}</TooltipProvider>);
  const buttons = [...screen.container.querySelectorAll("button")];
  const approve = buttons.find((button) => button.textContent === "Approve")!;
  const deny = buttons.find((button) => button.textContent === "Deny")!;
  expect(approve.getAttribute("aria-disabled")).toBe("true");
  expect(deny.getAttribute("aria-disabled")).toBe("false");

  // Simulate toastManager externally removing the toast handle; onRemove should allow re-raising.
  const firstCall = mocks.add.mock.calls[0]![0];
  expect(typeof firstCall.onRemove).toBe("function");
  await act(() => firstCall.onRemove());
  f.setRecords([{ ...f.item, record: admissionFixture({ id: "after-remove-req" }) }]);
  await act(() => f.controller.load());
  await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(2));
});

it("shows live approval delivery outcome and clears the evaluator warning on a pinned Send message toast", async () => {
  const f = setup("review-notifications-send-outcome");
  const sendItem: Item = {
    ...f.item,
    record: admissionFixture({
      id: "eval-failed-send",
      category: "evaluation_unavailable",
      reason: "Evaluator timed out",
      envelope: {
        ...f.item.record.envelope,
        operation: "t3_thread_send",
      },
    }),
  };
  const approved: Item = {
    ...sendItem,
    record: { ...sendItem.record, status: "approved", updatedAt: "2026-11-17T13:01:00Z" },
    outcome: "awaiting",
  };
  const delivered: Item = {
    ...approved,
    record: { ...approved.record, status: "dispatched", updatedAt: "2026-11-17T13:02:00Z" },
    outcome: "succeeded",
    dispatchResult: {
      outcome: "success",
      reasonCode: "dispatched",
      errorCode: null,
      message: null,
    },
  };
  f.setRecords([sendItem]);
  f.client.mutate = vi.fn(async () => {
    f.setRecords([]);
    return { item: approved };
  });
  await f.controller.load();
  await using _root = await render(<RemoteAdmissionNotifications />);
  await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(f.client.changes).toHaveBeenCalled());
  await using screen = await render(<TooltipProvider>{body(0)}</TooltipProvider>);

  // Solo evaluator failures use the toast corner close button rather than a duplicate inline X.
  expect(screen.container.querySelector('[aria-label="Dismiss request attention"]')).toBeNull();
  expect(screen.container.textContent).toContain(
    "Evaluation did not complete. Open the request for recovery actions.",
  );

  const approve = [...screen.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Approve",
  )!;
  await userEvent.hover(approve);
  await act(() => approve.focus());
  await act(() => approve.click());

  expect(screen.container.textContent).toContain("Awaiting confirmation");
  expect(screen.container.textContent).not.toContain("Approval requested");
  expect(screen.container.textContent).not.toContain("Evaluation did not complete");
  expect(screen.container.textContent).not.toContain("Resolved · controls disabled");

  await act(() =>
    f.deliver({ cursor: "after-send", revision: "snapshot-2", results: [delivered] }),
  );
  await vi.waitFor(() => expect(screen.container.textContent).toContain("Message delivered"));
  expect(screen.container.querySelector('[data-request-tone="success"]')?.textContent).toBe(
    "Message delivered",
  );
  expect(screen.container.textContent).not.toContain("Evaluator timed out");
  expect(mocks.close).not.toHaveBeenCalled();
});

it("shows failed, unknown, and denied outcomes clearly without misstating multi-row counts", async () => {
  const f = setup("review-notifications-outcomes-multi");
  const makeSend = (id: string, digestChar: string): Item => ({
    ...f.item,
    record: admissionFixture({
      id,
      bindingDigest: digestChar.repeat(64),
      envelope: { ...f.item.record.envelope, operation: "t3_thread_send" },
    }),
  });
  const first = makeSend("send-fail", "a");
  const second = makeSend("send-deny", "b");
  let live = [first, second];
  f.setRecords(live);
  f.client.mutate = vi.fn<ReviewClient["mutate"]>(async (input) => {
    if (input.action !== "decide") return {};
    if (input.input.id === first.record.id) {
      live = live.filter((entry) => entry.record.id !== first.record.id);
      f.setRecords(live);
      return {
        item: {
          ...first,
          record: { ...first.record, status: "dispatched", updatedAt: "2026-11-17T13:02:00Z" },
          outcome: "failed",
          dispatchResult: {
            outcome: "failure",
            reasonCode: "thread_archived",
            errorCode: "thread_archived",
            message: "Target thread is archived.",
          },
        },
      };
    }
    live = live.filter((entry) => entry.record.id !== second.record.id);
    f.setRecords(live);
    return {
      item: {
        ...second,
        record: { ...second.record, status: "denied", updatedAt: "2026-11-17T13:03:00Z" },
        outcome: null,
      },
    };
  });
  await f.controller.load();
  await using _root = await render(<RemoteAdmissionNotifications />);
  await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
  await using screen = await render(<TooltipProvider>{body(0)}</TooltipProvider>);

  const rows = () => [...screen.container.querySelectorAll("article")];
  const firstApprove = [...rows()[0]!.querySelectorAll("button")].find(
    (button) => button.textContent === "Approve",
  )!;
  await userEvent.hover(firstApprove);
  await act(() => firstApprove.focus());
  await act(() => firstApprove.click());

  expect(screen.container.textContent).toContain("1 approval requested");
  expect(rows()[0]!.querySelector('[data-request-tone="error"]')?.textContent).toBe(
    "Message not delivered",
  );
  expect(rows()[0]!.textContent).toContain("Target thread is archived.");

  const secondDeny = [...rows()[1]!.querySelectorAll("button")].find(
    (button) => button.textContent === "Deny",
  )!;
  await act(() => secondDeny.click());

  expect(screen.container.textContent).toContain("Requests updated");
  expect(screen.container.textContent).not.toContain("0 approvals requested");
  expect(rows()[1]!.querySelector('[data-request-tone="neutral"]')?.textContent).toBe("Denied");
});

it("keeps an unconfirmed lost decision marked unknown even if reload drops the row from held", async () => {
  const f = setup("review-notifications-lost-reply");
  f.client.mutate = vi.fn(async () => {
    f.setRecords([]);
    throw new Error("connection lost");
  });
  await f.controller.load();
  await using _root = await render(<RemoteAdmissionNotifications />);
  await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
  await using screen = await render(<TooltipProvider>{body(0)}</TooltipProvider>);

  const approve = [...screen.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Approve",
  )!;
  await userEvent.hover(approve);
  await act(() => approve.focus());
  await act(() => approve.click());

  expect(screen.container.textContent).toContain("Outcome unknown");
  expect(screen.container.textContent).toContain("Outcome unknown · do not resend");
  expect(screen.container.textContent).not.toContain("Resolved · open Request for outcome");
});
