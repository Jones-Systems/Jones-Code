/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "../../index.css";
import type { ReactNode } from "react";
import { EnvironmentId } from "@t3tools/contracts";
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

const mocks = vi.hoisted(() => ({ add: vi.fn(), close: vi.fn() }));
let receiver = EnvironmentId.make("review-notifications-initial");
vi.mock("../../components/ui/toast", async (original) => ({
  ...(await original<typeof import("../../components/ui/toast")>()),
  toastManager: mocks,
}));
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useThreadShell: () => null,
  useProject: () => null,
}));
vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  useEnvironments: () => ({
    environments: [{ environmentId: receiver, label: "Laptop", displayLabel: "Laptop" }],
  }),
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

it("collapses an incoming row independently and uses compact controls and an exact-request arrow", async () => {
  const f = setup("review-notifications-incoming");
  await f.controller.load();
  await using _root = await render(<RemoteAdmissionNotifications />);
  await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
  await using screen = await render(<TooltipProvider>{body(0)}</TooltipProvider>);
  const title = screen.container.querySelector<HTMLButtonElement>("article button[aria-expanded]")!;
  expect(screen.container.textContent).toContain("1 incoming approval request");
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
  await act(() => title.click());
  expect(title.getAttribute("aria-expanded")).toBe("false");
  expect(screen.container.querySelector('[aria-label="Duration"]')).toBeNull();
  expect(f.client.mutate).not.toHaveBeenCalled();
  await act(() => title.click());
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

it("removes the last creation result and closes the toast while its row is hovered and focused", async () => {
  const f = setup("review-notifications-dismiss-last-result");
  f.setRecords([]);
  await f.controller.load();
  await using _notifications = await render(<RemoteAdmissionNotifications />);
  await deliverResults(f, [creationResult(f.item, "unknown")]);
  await using screen = await render(<TooltipProvider>{body(0)}</TooltipProvider>);
  expect(screen.container.querySelector('[aria-label="Dismiss stack"]')).toBeNull();

  await dismissWhileHoveredAndFocused(
    screen.getByRole("button", { name: "Dismiss result attention" }).element() as HTMLButtonElement,
  );

  expect(screen.container.querySelector("article")).toBeNull();
  expect(screen.container.textContent).not.toContain("Thread creation results");
  expect(mocks.close).toHaveBeenCalledExactlyOnceWith("toast-1");
});

it("updates the creation summary immediately after dismissing one frozen row", async () => {
  const f = setup("review-notifications-dismiss-one-result");
  f.setRecords([]);
  await f.controller.load();
  await using _notifications = await render(<RemoteAdmissionNotifications />);
  await deliverResults(f, [creationResult(f.item, "created"), creationResult(f.item, "unknown")]);
  await using screen = await render(<TooltipProvider>{body(0)}</TooltipProvider>);
  const buttons = screen.container.querySelectorAll<HTMLButtonElement>(
    '[aria-label="Dismiss result attention"]',
  );
  expect(screen.container.textContent).toContain("1 thread created · 1 unknown");

  await dismissWhileHoveredAndFocused(buttons[0]!);

  expect(buttons[0]!.isConnected).toBe(false);
  expect(buttons[1]!.isConnected).toBe(true);
  expect(screen.container.textContent).toContain("1 unknown");
  expect(screen.container.textContent).not.toContain("1 thread created");
  expect(mocks.close).not.toHaveBeenCalled();

  await act(() => buttons[1]!.click());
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
  expect(screen.container.textContent).toContain("4 incoming approval requests");

  await dismissWhileHoveredAndFocused(buttons[0]!);

  expect(buttons[0]!.isConnected).toBe(false);
  expect(buttons[1]!.isConnected).toBe(true);
  expect(screen.container.querySelectorAll("article")).toHaveLength(2);
  expect(screen.container.textContent).toContain("3 incoming approval requests");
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
  const title = screen.container.querySelector<HTMLButtonElement>("article button[aria-expanded]")!;
  await userEvent.hover(title);
  await act(() => title.focus());

  f.setRecords([]);
  await act(() => f.controller.load());
  expect(screen.container.textContent).toContain("Resolved · controls disabled");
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
    await deliverResults(f, [creationResult(f.item, "unknown")]);
    const close = page.getByRole("button", { name: "Dismiss notification" });
    await expect.element(close).toBeVisible();
    expect(document.querySelectorAll('[data-slot="toast-close"]')).toHaveLength(1);
    expect(document.querySelector('[aria-label="Dismiss stack"]')).toBeNull();
    const toast = close.element().closest("[data-position]")!;
    const dismiss = toast.querySelector<HTMLButtonElement>(
      '[aria-label="Dismiss result attention"]',
    )!;

    await dismissWhileHoveredAndFocused(dismiss);

    expect(toast.querySelector("section")).toBeNull();
    expect(toast.hasAttribute("data-ending-style") || !toast.isConnected).toBe(true);
    await expect.poll(() => toast.isConnected).toBe(false);
  } finally {
    mocks.add.mockReset();
    mocks.close.mockReset();
  }
});

it.each(["browser", "hash"] as const)(
  "navigates creation result arrows with %s history",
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
    expect(screen.container.textContent).toContain("1 thread created · 1 unknown");
    const titles = [
      ...screen.container.querySelectorAll<HTMLButtonElement>("article button[aria-expanded]"),
    ];
    await act(() => titles[0]!.click());
    expect(screen.container.textContent).not.toContain("Initial message accepted");
    expect(screen.container.textContent).toContain("Creation outcome unavailable");
    expect(titles[1]!.getAttribute("aria-expanded")).toBe("true");
    await act(() =>
      screen.container.querySelector<HTMLElement>('[aria-label="Open exact request"]')!.click(),
    );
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
