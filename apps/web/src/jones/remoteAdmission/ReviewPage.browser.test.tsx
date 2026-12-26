/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { act, render } from "../../../test/render";
import { expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  Item,
  Page,
  ReviewClient,
} from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import { TooltipProvider } from "../../components/ui/tooltip";
import { fallBackToLegacyReview, installReviewClient, reviewControllerFor } from "./reviewRuntime";
import { ReviewPage } from "./ReviewPage";
import { renderRequestsRouter } from "./requestsRouterTestHarness";
import { admissionFixture, deferred } from "./testFixtures";
import "../../index.css";

let routedReceiver: EnvironmentId | null = null;
vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  useEnvironments: () => ({
    isReady: true,
    environments: routedReceiver ? [{ environmentId: routedReceiver, displayLabel: "Laptop" }] : [],
  }),
}));
let mockThreadShell: { ref: ScopedThreadRef; hasPendingUserInput: boolean } | null = null;
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useThreadShell: (ref: ScopedThreadRef | null) =>
    ref &&
    mockThreadShell?.ref.environmentId === ref.environmentId &&
    mockThreadShell.ref.threadId === ref.threadId
      ? mockThreadShell
      : null,
}));
vi.mock("../../components/Sidebar.logic", async (original) => ({
  ...(await original<typeof import("../../components/Sidebar.logic")>()),
  resolveThreadStatusPill: () =>
    mockThreadShell
      ? { label: "Waiting", colorClass: "text-amber-600", dotClass: "bg-amber-500", pulse: false }
      : null,
  resolveWorkingStartedAt: () => null,
}));
function setup(receiver: string) {
  const record = admissionFixture();
  const item: Item = {
    record,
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
  const page: Page = {
    revision: "snapshot-1",
    policyRevision: record.envelope.receiverPolicy.revision,
    counts: {
      currentHeldAdmissions: 1,
      blockedHeldAdmissions: 0,
      heldAdmissions: 1,
      inFlightAdmissions: 0,
      failedAdmissions: 0,
      unresolvedAdmissions: 0,
      activeAccessScopes: 1,
      activeThreads: 1,
    },
    records: [item],
    access: [
      {
        id: "access-1",
        generation: 3,
        state: "active",
        title: "Exact destination",
        origin: "Synthetic VPS",
        destinationThreadId: "destination",
        expiresAt: "2026-11-17T15:00:00Z",
      },
    ],
    nextCursor: null,
    recordCount: 1,
  };
  const client: ReviewClient = {
    capabilities: async () => ({
      canDecide: true,
      features: new Set(["reviewV2", "grants", "managedAccess", "grantRestore", "history"]),
    }),
    page: vi.fn(async (view) =>
      view === "access" || view === "inflight" || view === "unresolved"
        ? { ...page, records: [], access: [] }
        : page,
    ),
    lookup: async () => item,
    lookupAccess: vi.fn(async () => {
      throw new Error("Access unavailable");
    }),
    mutate: vi.fn(async () => ({})),
    head: async () => "head",
    changes: vi.fn(),
  };
  const environmentId = EnvironmentId.make(receiver);
  installReviewClient(environmentId, client);
  return { environmentId, client, item, page };
}

it("keeps the V2 controller while a decision is pending or unknown", async () => {
  const f = setup("review-unknown-downgrade");
  const controller = reviewControllerFor(f.environmentId)!;
  const reply = deferred<never>();
  vi.mocked(f.client.mutate).mockReturnValueOnce(reply.promise);
  await controller.load();
  const effect = controller.mutate({
    action: "decide",
    input: { id: f.item.record.id, bindingDigest: f.item.record.bindingDigest, decision: "deny" },
  });
  expect(controller.getSnapshot().pending.size).toBe(1);
  expect(fallBackToLegacyReview(f.environmentId)).toBe(false);
  reply.reject(new Error("reply lost"));
  await effect;
  expect(controller.getSnapshot().uncertain.size).toBe(1);
  expect(fallBackToLegacyReview(f.environmentId)).toBe(false);
  expect(reviewControllerFor(f.environmentId)).toBe(controller);
  expect(f.client.mutate).toHaveBeenCalledTimes(1);
});

it("reports a verified empty V2 inbox separately from a receiver requiring owner access", async () => {
  const f = setup("review-empty-vs-owner");
  vi.mocked(f.client.page).mockResolvedValue({
    ...f.page,
    records: [],
    access: [],
    counts: { ...f.page.counts, currentHeldAdmissions: 0, heldAdmissions: 0 },
  });
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );
  await expect.element(screen.getByText("No requests need review.")).toBeVisible();
  f.client.capabilities = async () => ({ canDecide: false, features: new Set(["reviewV2"]) });
  await act(() => reviewControllerFor(f.environmentId)!.load());
  await expect
    .element(screen.getByText("Review requests on Laptop in its app or signed-in browser."))
    .toBeVisible();
  // Nothing here leads anywhere for this session: no views, no Refresh and no warning.
  expect(screen.getByText("No requests need review.").query()).toBeNull();
  expect(screen.container.querySelector('[aria-label="Request views"]')).toBeNull();
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();
  expect(screen.container.querySelector("button")).toBeNull();
  expect(f.client.mutate).not.toHaveBeenCalled();
});

it("requires fresh exact request readback after the owner connection changes", async () => {
  const f = setup("review-routed-reconnect");
  const controller = reviewControllerFor(f.environmentId)!;
  const replacement = deferred<Item>();
  f.client.lookup = vi.fn(async () => f.item).mockReturnValueOnce(Promise.resolve(f.item));
  vi.mocked(f.client.lookup).mockReturnValueOnce(replacement.promise);
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage
        environmentId={f.environmentId}
        label="Laptop"
        search={{ request: f.item.record.id, binding: f.item.record.bindingDigest }}
      />
    </TooltipProvider>,
  );
  const approve = screen.getByRole("button", { name: "Approve", exact: true });
  await expect.element(approve).toBeVisible();
  await act(() => controller.invalidateConnection());
  expect(approve.query()).toBeNull();
  await act(() => controller.load());
  await expect.element(screen.getByText("Loading exact request…")).toBeVisible();
  expect(approve.query()).toBeNull();
  await act(() => replacement.resolve(f.item));
  await expect.element(approve).toBeVisible();
  expect(f.client.lookup).toHaveBeenCalledTimes(2);
  expect(f.client.mutate).not.toHaveBeenCalled();
});

it("clears controls when a previously selected request becomes unavailable", async () => {
  const f = setup("review-exact-unavailable");
  const controller = reviewControllerFor(f.environmentId)!;
  f.client.lookup = vi.fn(async () => f.item);
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage
        environmentId={f.environmentId}
        label="Laptop"
        search={{ request: f.item.record.id, binding: f.item.record.bindingDigest }}
      />
    </TooltipProvider>,
  );
  const approve = screen.getByRole("button", { name: "Approve", exact: true });
  await expect.element(approve).toBeVisible();
  vi.mocked(f.client.page).mockResolvedValue({ ...f.page, revision: "newer", records: [] });
  vi.mocked(f.client.lookup).mockRejectedValue({ code: "item_unavailable" });
  await act(() => controller.load());
  await expect.element(screen.getByText("Exact request unavailable.")).toBeVisible();
  expect(approve.query()).toBeNull();
  expect(screen.getByRole("button", { name: "Deny", exact: true }).query()).toBeNull();
  expect(f.client.mutate).not.toHaveBeenCalled();
});

it("selects cards into the real pane, keeps exact request and thread links separate, and submits duration only on approval", async () => {
  const f = setup("review-browser-exact");
  const record = f.item.record;
  f.item.record = {
    ...record,
    envelope: {
      ...record.envelope,
      payload: {
        params: {
          title: "Inspect synthetic project",
          message: [
            "## Review notes",
            "",
            "[**Open evidence**](t3-file://v1/synthetic/report.txt)",
            "",
            "> [!NOTE]",
            "> Read the synthetic workspace and explain the change.",
          ].join("\n"),
        },
      },
    },
  };
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );
  await expect
    .element(screen.getByRole("button", { name: "Current 1" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(screen.getByRole("button", { name: "Done" })).toBeVisible();
  const exact = screen.container.querySelector<HTMLAnchorElement>(
    '[aria-label="Open exact request"]',
  )!;
  expect(exact.getAttribute("href")).toContain(
    `receiver=${f.environmentId}&request=synthetic-request&binding=${f.item.record.bindingDigest}`,
  );
  expect(
    screen.container.querySelector('[aria-label="Open exact thread"]')?.getAttribute("href"),
  ).toBe(`/${f.environmentId}/destination`);
  await act(() =>
    [...screen.container.querySelectorAll("button")]
      .find((button) => button.textContent?.includes("Inspect synthetic project"))!
      .click(),
  );
  await expect.element(screen.getByText("Review notes", { exact: true })).toBeVisible();
  const preview = screen.container.querySelector(".chat-markdown")!;
  expect(preview.querySelector("p.font-semibold")?.textContent).toBe("Review notes");
  expect(preview.querySelector("strong")?.textContent).toBe("Open evidence");
  expect(preview.textContent).toContain("Open evidence (t3-file://v1/synthetic/report.txt)");
  expect(preview.querySelector("blockquote")?.textContent).toContain("[!NOTE]");
  expect(preview.querySelector("a,img,input,button")).toBeNull();
  expect(f.client.mutate).not.toHaveBeenCalled();
  expect(screen.container.textContent).toContain("1 day");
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
it("keeps access selection local and shows full Choose Duration before an explicit update", async () => {
  const f = setup("review-browser-access");
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );
  await act(() =>
    [...screen.container.querySelectorAll("button")]
      .find((button) => button.textContent?.includes("Exact destination"))!
      .click(),
  );
  expect(screen.container.textContent).toContain("Choose Duration");
  expect(f.client.mutate).not.toHaveBeenCalled();
  const update = [...screen.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Update access",
  )!;
  expect(update.disabled).toBe(true);
  const revoke = [...screen.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Revoke access",
  )!;
  await act(() => revoke.click());
  expect(f.client.mutate).toHaveBeenCalledWith(
    expect.objectContaining({ action: "revoke", id: "access-1", expectedGeneration: 3 }),
  );
});

it("retains focused action targets through a removal and insertion until focus leaves", async () => {
  const f = setup("review-browser-focus-freeze");
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );
  const target = [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Inspect synthetic project"),
  )!;
  await act(() => target.focus());
  const next = {
    ...f.item,
    record: admissionFixture({
      id: "new-arrival",
      envelope: { ...f.item.record.envelope, payload: { params: { title: "New arrival" } } },
    }),
  };
  f.client.page = vi.fn(async (view) => ({
    ...f.page,
    records: view === "current" ? [next] : [],
    access: [],
  }));
  await act(() => reviewControllerFor(f.environmentId)!.load());
  expect(target.isConnected).toBe(true);
  expect(target.getAttribute("aria-disabled")).toBe("true");
  expect(screen.container.textContent).not.toContain("New arrival");
  await act(() =>
    [...screen.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Refresh")!
      .focus(),
  );
  expect(screen.container.textContent).toContain("New arrival");
});

it("opens Manage Access for an exact offpage grant without leaving Requests", async () => {
  const f = setup("review-browser-offpage");
  const access = f.page.access[0]!;
  f.item.blocked = true;
  f.item.accessId = "offpage-grant";
  f.client.page = vi.fn(async (view) => ({
    ...f.page,
    records: view === "current" ? [f.item] : [],
    access: [],
  }));
  f.client.lookupAccess = vi.fn(async () => ({ ...access, id: "offpage-grant" }));
  const before = window.location.href;
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );
  await act(() =>
    [...screen.container.querySelectorAll("button")]
      .find((button) => button.textContent?.includes("Inspect synthetic project"))!
      .click(),
  );
  await act(() =>
    [...screen.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Manage Access")!
      .click(),
  );
  expect(f.client.lookupAccess).toHaveBeenCalledWith("offpage-grant");
  expect(screen.container.textContent).toContain("Choose Duration");
  expect(screen.container.textContent).toContain("Update access");
  expect(window.location.href).toBe(before);
  expect(f.client.mutate).not.toHaveBeenCalled();
});

it.each(["browser", "hash"] as const)(
  "opens exact rows and fences superseded request and access readbacks with %s history",
  async (historyType) => {
    const f = setup(`review-routed-${historyType}`);
    const first = f.item;
    const second = {
      ...first,
      record: admissionFixture({ id: "second", bindingDigest: "b".repeat(64) }),
    };
    const grant = f.page.access[0]!;
    const pending = deferred<Item>();
    f.client.page = vi.fn(async () => ({ ...f.page, records: [first, second] }));
    const lookup = vi.fn(async (id: string, _digest?: string) =>
      id === first.record.id ? pending.promise : second,
    );
    f.client.lookup = lookup;
    f.client.lookupAccess = vi.fn(async () => grant);
    routedReceiver = f.environmentId;
    try {
      await using routed = await renderRequestsRouter(historyType);
      const { screen, router } = routed;
      const clickRequest = (index: number) =>
        act(() => {
          const links = screen.container.querySelectorAll<HTMLElement>(
            '[aria-label="Open exact request"]',
          );
          links[index]!.click();
        });
      const details = screen.getByRole("region", { name: "Request details" });
      const approve = () => screen.getByRole("button", { name: "Approve", exact: true }).query();
      const deny = () => screen.getByRole("button", { name: "Deny", exact: true }).query();
      await expect.element(screen.getByRole("button", { name: "Current 1" })).toBeVisible();
      const mountedSection = screen.container.querySelector('[aria-label="Requests on Laptop"]');
      await clickRequest(0);
      await expect.element(details.getByText("Loading exact request…")).toBeVisible();
      expect(approve()).toBeNull();
      expect(deny()).toBeNull();
      await clickRequest(1);
      await expect
        .element(screen.getByRole("button", { name: "Approve", exact: true }))
        .toBeVisible();
      expect(screen.container.querySelector('[aria-label="Requests on Laptop"]')).toBe(
        mountedSection,
      );
      expect(router.state.location.search).toMatchObject({
        receiver: f.environmentId,
        request: second.record.id,
        binding: second.record.bindingDigest,
      });
      await act(() => pending.resolve(first));
      expect(lookup.mock.calls).toEqual([
        [first.record.id, first.record.bindingDigest],
        [second.record.id, second.record.bindingDigest],
      ]);
      expect(
        screen.container.querySelector("article:has(button[aria-current]) a")?.getAttribute("href"),
      ).toContain("request=second");
      await act(() =>
        router.navigate({
          to: "/requests",
          search: { receiver: f.environmentId, request: second.record.id, binding: "wrong-digest" },
        }),
      );
      await expect.element(details.getByText("Exact request unavailable.")).toBeVisible();
      expect(approve()).toBeNull();
      expect(deny()).toBeNull();
      const grantRead = deferred<typeof grant>();
      vi.mocked(f.client.lookupAccess).mockReturnValueOnce(grantRead.promise);
      await act(() =>
        router.navigate({
          to: "/requests",
          search: { receiver: f.environmentId, access: grant.id },
        }),
      );
      await expect.element(details.getByText("Loading exact access…")).toBeVisible();
      expect(screen.getByRole("button", { name: "Revoke access" }).query()).toBeNull();
      await act(() => grantRead.resolve(grant));
      await expect
        .element(details.getByRole("heading", { name: "Exact destination" }))
        .toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Revoke access" })).toBeVisible();
      await act(() =>
        screen.container.querySelector<HTMLElement>('[aria-label="Open exact thread"]')!.click(),
      );
      await expect
        .element(screen.getByText(`Thread destination on ${f.environmentId}`))
        .toBeVisible();
      expect(f.client.mutate).not.toHaveBeenCalled();
    } finally {
      routedReceiver = null;
    }
  },
);

it("keeps long labels in compact rows and brings selected details into view on narrow screens", async () => {
  const f = setup("review-browser-layout");
  const record = admissionFixture({
    id: "long-operation",
    envelope: {
      ...f.item.record.envelope,
      operation: `t3_extension_${"long_operation_".repeat(12)}`,
    },
  });
  const longItem = { ...f.item, record };
  f.client.lookup = async () => longItem;
  f.client.page = vi.fn(async () => ({ ...f.page, records: [longItem], access: [] }));
  const container = document.createElement("div");
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
    { container },
  );
  const row = container.querySelector("article")!;
  const titleButton = row.querySelector("button")!;
  for (const width of [320, 900, 1440]) {
    container.style.width = `${width}px`;
    expect(titleButton.offsetWidth).toBeGreaterThan(row.offsetWidth / 2);
    expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
    expect(row.offsetHeight).toBeLessThan(144);
  }
  container.style.width = "320px";
  await act(() => titleButton.click());
  await expect.element(screen.getByRole("button", { name: "Back to requests" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Back to requests" }).click();
  expect(titleButton.getBoundingClientRect().width).toBeGreaterThan(0);
});

it("keeps an empty inbox to one message instead of an empty selection pane", async () => {
  const f = setup("review-browser-empty-pane");
  vi.mocked(f.client.page).mockResolvedValue({ ...f.page, records: [], access: [] });
  const container = document.createElement("div");
  container.style.width = "1000px";
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
    { container },
  );
  await expect.element(screen.getByText("No requests need review.")).toBeVisible();
  expect(screen.getByRole("region", { name: "Request details" }).query()).toBeNull();
  vi.mocked(f.client.page).mockResolvedValue(f.page);
  await act(() => reviewControllerFor(f.environmentId)!.load());
  await expect.element(screen.getByRole("region", { name: "Request details" })).toBeVisible();
  await expect.element(screen.getByText("Select a request or access record.")).toBeVisible();
});

it("never presents an unreadable receiver as an empty inbox", async () => {
  const f = setup("review-browser-unreadable");
  vi.mocked(f.client.page).mockRejectedValue(new Error("synthetic transport failure"));
  const container = document.createElement("div");
  container.style.width = "1000px";
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
    { container },
  );
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(screen.getByText("No requests need review.").query()).toBeNull();
  // The selection pane is not rendered visibly, so nothing invites selecting from an unknown list.
  const pane = screen.container.querySelector('[aria-label="Request details"]')!;
  expect(pane.getClientRects()).toHaveLength(0);
  expect(screen.getByRole("region", { name: "Request details" }).query()).toBeNull();
  expect(f.client.mutate).not.toHaveBeenCalled();
});

it("frames a long multiline sender message with its source, destination and one status at 320px", async () => {
  const f = setup("review-browser-long-message");
  const message = [
    "## Synthetic heading",
    "",
    `Unbroken ${"x".repeat(240)}`,
    "",
    "| Column | Value |",
    "| --- | --- |",
    `| alpha | ${"long cell ".repeat(20)} |`,
    "",
    "<b>raw html</b> [link](https://example.invalid/)",
  ].join("\n");
  f.item.record = admissionFixture({
    envelope: {
      ...f.item.record.envelope,
      payload: { params: { title: "Long synthetic request", message } },
    },
  });
  const container = document.createElement("div");
  container.style.width = "320px";
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
    { container },
  );
  await act(() => cardFor(screen.container, "Long synthetic request").click());
  const details = screen.container.querySelector<HTMLElement>('[aria-label="Request details"]')!;
  const body = details.querySelector<HTMLElement>('[aria-label="Message"]')!;
  expect(body.textContent).toContain("Sender-provided · links and HTML are not active");
  // Authored HTML and destinations stay text inside the framed message.
  expect(body.querySelector("b, a")).toBeNull();
  expect(body.textContent).toContain("<b>raw html</b>");
  expect(body.textContent).toContain("(https://example.invalid/)");
  const facts = [...details.querySelectorAll("header dt")].map((node) => node.textContent);
  expect(facts).toEqual(["From", "To", "Operation", "Received"]);
  expect(details.querySelector("header")!.textContent).toContain("synthetic-project");
  // The held status reads once in the detail pane; color never replaces its label.
  expect(details.querySelectorAll("[data-request-tone]")).toHaveLength(1);
  expect(details.querySelector("[data-request-tone]")!.textContent).toBe("Request review");
  expect(details.scrollWidth).toBeLessThanOrEqual(details.clientWidth);
  expect(body.scrollWidth).toBeLessThanOrEqual(body.clientWidth);
  await expect.element(screen.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Deny", exact: true })).toBeVisible();
  expect(f.client.mutate).not.toHaveBeenCalled();
});

it("opens Access at zero active scopes and keeps pending and revoked grants across pages", async () => {
  const f = setup("review-browser-access-pages");
  const pending = {
    ...f.page.access[0]!,
    id: "pending-access",
    title: "Pending destination",
    state: "pending" as const,
  };
  const revoked = {
    ...pending,
    id: "revoked-access",
    title: "Revoked destination",
    state: "revoked" as const,
  };
  f.client.page = vi.fn(async (view, cursor) => ({
    ...f.page,
    counts: { ...f.page.counts, activeAccessScopes: 0 },
    records: view === "current" ? [f.item] : [],
    access: view === "access" ? [cursor ? revoked : pending] : [],
    nextCursor: view === "access" && !cursor ? "access-page-2" : null,
  }));
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );
  const accessView = screen.getByRole("button", { name: "Access 0 active" });
  await accessView.click();
  await expect.element(accessView).toHaveAttribute("aria-pressed", "true");
  await expect.element(screen.getByText("Pending destination")).toBeVisible();
  await screen.getByRole("button", { name: "Load older records" }).click();
  expect(f.client.page).toHaveBeenCalledWith("access", "access-page-2");
  await expect.element(screen.getByText("Pending destination")).toBeVisible();
  await expect.element(screen.getByText("Revoked destination")).toBeVisible();
  expect(screen.container.querySelectorAll('nav button[aria-pressed="true"]')).toHaveLength(1);
});
it("freezes Access targets until keyboard focus leaves the group", async () => {
  const f = setup("review-browser-group-freeze");
  const access = { ...f.page.access[0]!, title: "Pinned active target" };
  let active = [access];
  f.client.page = vi.fn(async (view) => ({
    ...f.page,
    records: view === "current" ? [f.item] : [],
    access: view === "access" ? active : [],
  }));
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );
  await screen.getByRole("button", { name: "Access 1 active" }).click();
  const target = [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Pinned active target"),
  )!;
  await act(() => target.focus());
  active = [{ ...access, id: "new-active", title: "New active target" }];
  await act(() => reviewControllerFor(f.environmentId)!.load("access"));
  expect(target.isConnected).toBe(true);
  expect(target.getAttribute("aria-disabled")).toBe("true");
  expect(screen.container.textContent).not.toContain("New active target");
  await act(() =>
    [...screen.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Refresh")!
      .focus(),
  );
  expect(screen.container.textContent).toContain("New active target");
});

it.each([
  ["not_created", "not_created", "unknown", "Not created"],
  ["unknown", "unknown", "unknown", "Outcome unknown · do not resend"],
  ["refused", "refused", "unknown", "Creation failed"],
  ["created", "confirmed", "available", "Created"],
  ["created", "confirmed", "deleted", "Created then deleted"],
  ["created", "confirmed", "unknown", "Creation confirmed · availability unknown"],
] as const)(
  "shows canonical %s / %s / %s in both the compact card and detail",
  async (outcome, creation, availability, expected) => {
    const f = setup(`review-browser-outcome-${outcome}-${availability}`);
    f.item.record = { ...f.item.record, status: "dispatched" };
    f.page.counts = { ...f.page.counts, currentHeldAdmissions: 0, heldAdmissions: 0 };
    // Deliberately stale flattened state must not override retained canonical evidence.
    f.item.outcome = "awaiting";
    const initialMessage =
      outcome === "not_created" || outcome === "refused" ? "none" : "unconfirmed";
    f.item.launchResult = {
      outcome,
      stages: {
        creation,
        availability,
        initialMessage,
        preparation: "ready",
        providerProgress: "not_started",
      },
      threadId: availability === "available" ? "created-thread" : null,
      recordedAt: "2026-11-17T13:00:00Z",
      reasonCode: "synthetic_creation_evidence",
    };
    await using screen = await render(
      <TooltipProvider>
        <ReviewPage environmentId={f.environmentId} label="Laptop" />
      </TooltipProvider>,
    );
    const card = [...screen.container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Inspect synthetic project"),
    )!;
    expect(card.textContent).toContain(expected);
    expect(card.textContent).not.toContain("Dispatched");
    await act(() => card.click());
    expect(screen.container.textContent!.split(expected).length).toBeGreaterThanOrEqual(3);
    const stages = screen.container.querySelector('[aria-label="Recorded launch stages"]')!;
    expect([...stages.querySelectorAll("dd")].map((node) => node.textContent)).toEqual([
      creation,
      availability,
      "ready",
      initialMessage,
      "not_started",
      "2026-11-17T13:00:00Z",
    ]);
    expect(
      [...screen.container.querySelectorAll("p")].some((node) =>
        node.textContent?.includes("Reason: synthetic creation evidence"),
      ),
    ).toBe(true);
    await act(() =>
      [...screen.container.querySelectorAll("summary")]
        .find((node) => node.textContent === "Bound request details")!
        .click(),
    );
    const bound = JSON.parse(screen.container.querySelector("pre")!.textContent!);
    expect(bound.record.status).toBe("dispatched");
    expect(bound.launchResult).toEqual(f.item.launchResult);
    expect(f.client.mutate).not.toHaveBeenCalled();
  },
);

it("copies exact recovery details and stage evidence without executing recovery or inventing a locator", async () => {
  const f = setup("review-browser-copy-recovery");
  f.item.record = { ...f.item.record, status: "dispatched" };
  f.page.counts = { ...f.page.counts, currentHeldAdmissions: 0, heldAdmissions: 0 };
  f.item.outcome = "unknown";
  f.item.launchResult = {
    outcome: "unknown",
    stages: {
      creation: "unknown",
      availability: "unknown",
      initialMessage: "unconfirmed",
      preparation: "ready",
      providerProgress: "unknown",
    },
    threadId: null,
    recordedAt: "2026-11-17T13:00:00Z",
    reasonCode: "receipt_read_incomplete",
  };
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );
  await act(() =>
    [...screen.container.querySelectorAll("button")]
      .find((button) => button.textContent?.includes("Inspect synthetic project"))!
      .click(),
  );
  await act(() =>
    [...screen.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Copy recovery details")!
      .click(),
  );
  expect(write).toHaveBeenCalledTimes(1);
  const copied = write.mock.calls[0]![0];
  expect(copied).toContain(`Receiver environment ID: ${f.environmentId}`);
  expect(copied).toContain(`Admission ID: ${f.item.record.id}`);
  expect(copied).toContain(
    `${window.location.origin}/requests?receiver=${f.environmentId}&request=${f.item.record.id}&binding=${f.item.record.bindingDigest}`,
  );
  expect(copied).toContain("Outcome unknown · do not resend");
  expect(copied).toContain(JSON.stringify(f.item.launchResult));
  expect(copied).toContain("receipt_read_incomplete");
  expect(copied).toContain("No original-request inspection locator was returned");
  expect(copied).toContain("Review this exact request in the receiving owner's Requests UI");
  expect(copied).toContain("Reading or copying these details executes nothing");
  expect(copied).not.toContain("t3_remote_admission_recovery_status");
  expect(copied).not.toContain("admission-retry:");
  expect(screen.container.textContent).toContain("Recovery details copied");
  expect(f.client.mutate).not.toHaveBeenCalled();
});

it("does not turn a legacy dispatched launch without result evidence into confirmed creation", async () => {
  const f = setup("review-browser-dispatch-without-result");
  f.item.record = { ...f.item.record, status: "dispatched" };
  f.page.counts = { ...f.page.counts, currentHeldAdmissions: 0, heldAdmissions: 0 };
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );
  const card = [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Inspect synthetic project"),
  )!;
  expect(card.textContent).toContain("Dispatch recorded · creation unconfirmed");
  await act(() => card.click());
  expect(screen.container.querySelector('[aria-label="Recorded launch stages"]')).toBeNull();
  expect(screen.container.textContent).toContain("Copy recovery details");
  expect(f.item.record.status).toBe("dispatched");
  expect(f.client.mutate).not.toHaveBeenCalled();
});

it("shows received timestamp on request cards, supports shift-click range selection, and approves via context menu duration submenu", async () => {
  const f = setup("review-browser-bulk-context-menu");
  const makeItem = (id: string, createdAt: string, title: string): Item => {
    const base = admissionFixture();
    return {
      ...f.item,
      record: admissionFixture({
        id,
        bindingDigest: id.padEnd(64, "a"),
        createdAt,
        envelope: {
          ...base.envelope,
          payload: {
            params: {
              title,
              message: title,
            },
            invocation: { client: { label: "Synthetic VPS" } },
            target: { projects: [{ workspaceRoot: "/synthetic/project" }] },
          },
        },
      }),
    };
  };
  const first = makeItem("req-1", "2026-12-02T10:15:00.000Z", "First request");
  const second = makeItem("req-2", "2026-12-02T10:10:00.000Z", "Second request");
  const third = makeItem("req-3", "2026-12-01T14:00:00.000Z", "Third request");
  f.page.records = [first, second, third];
  f.page.access = [];
  f.page.recordCount = 3;
  f.page.counts = { ...f.page.counts, currentHeldAdmissions: 3, heldAdmissions: 3 };
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );

  // Each card renders a received <time> element in the bottom row.
  const times = [...screen.container.querySelectorAll("article time")];
  expect(times.map((el) => el.getAttribute("datetime"))).toEqual([
    "2026-12-02T10:15:00.000Z",
    "2026-12-02T10:10:00.000Z",
    "2026-12-01T14:00:00.000Z",
  ]);

  const cards = [...screen.container.querySelectorAll<HTMLButtonElement>("article button")];
  expect(cards).toHaveLength(3);

  // Click first card, then Shift-click third card to select all 3.
  await act(() => cards[0]!.click());
  await act(() => {
    cards[2]!.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
  });
  expect(screen.container.textContent).toContain("3 requests selected");

  // Right-click one of the selected cards to open the bulk context menu.
  await act(() => {
    cards[1]!.closest("article")!.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 120,
        clientY: 160,
      }),
    );
  });

  const menu = document.body.querySelector('[role="menu"][aria-label="Request actions"]')!;
  expect(menu).not.toBeNull();
  expect(menu.textContent).toContain("Approve all (3)");
  expect(menu.textContent).toContain("Deny all (3)");

  // Open the approval duration submenu and verify exact duration ordering.
  const durationTrigger = menu.querySelector<HTMLButtonElement>(
    'button[aria-label="Choose approval duration"]',
  )!;
  await act(() => durationTrigger.click());
  const submenu = document.body.querySelector('[role="menu"][aria-label="Approval duration"]')!;
  expect(submenu).not.toBeNull();
  const durationLabels = [...submenu.querySelectorAll('[role="menuitem"]')].map(
    (el) => el.textContent,
  );
  expect(durationLabels).toEqual([
    "1 hour",
    "1 day",
    "2 days",
    "3 days",
    "1 week",
    "This request only",
  ]);

  // Pick "2 days" to approve all 3 selected requests with 172800s grant.
  const twoDays = [...submenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (el) => el.textContent === "2 days",
  )!;
  await act(() => twoDays.click());
  await vi.waitFor(() => expect(f.client.mutate).toHaveBeenCalledTimes(3));
  for (const req of [first, second, third]) {
    expect(f.client.mutate).toHaveBeenCalledWith({
      action: "decide",
      input: {
        id: req.record.id,
        bindingDigest: req.record.bindingDigest,
        decision: "approve",
        grant: { durationSeconds: 172800 },
      },
    });
  }
});

it("offers no approval period for a selection that includes a request needing its own approval", async () => {
  const f = setup("review-browser-bulk-once-only");
  const standard = { ...f.item, record: admissionFixture({ id: "standard" }) };
  const risky: Item = {
    ...f.item,
    record: admissionFixture({
      id: "risky",
      bindingDigest: "d".repeat(64),
      category: "out_of_scope",
      reason: "Managed access was revoked.",
    }),
    grantEligible: false,
    evaluator: { verdict: "hold", category: "risky", reason: "It restarts a service." },
  };
  f.page.records = [risky, standard];
  // Access records are listed as cards too; only the two requests belong in this selection.
  f.page.access = [];
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );
  await vi.waitFor(() => expect(screen.container.querySelectorAll("article")).toHaveLength(2));
  const cards = [...screen.container.querySelectorAll<HTMLButtonElement>("article button")];
  await act(() => cards[0]!.click());
  expect(screen.container.textContent).toContain("Screening: It restarts a service.");
  expect(screen.container.querySelector('[aria-label="Duration"]')).toBeNull();
  await act(() => {
    cards[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
  });
  await act(() => {
    cards[1]!
      .closest("article")!
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
  const menu = document.body.querySelector('[role="menu"][aria-label="Request actions"]')!;
  const approveAll = [...menu.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Approve all (2)"),
  )!;
  await act(() => approveAll.click());
  await vi.waitFor(() => expect(f.client.mutate).toHaveBeenCalledTimes(2));
  for (const [input] of vi.mocked(f.client.mutate).mock.calls)
    expect(input).not.toHaveProperty("input.grant");
});

it("clears and denies requests older than a chosen age via the Clear older popover", async () => {
  const f = setup("review-browser-clear-older");
  const recent: Item = {
    ...f.item,
    record: admissionFixture({
      id: "recent-req",
      bindingDigest: "r".repeat(64),
      createdAt: "2099-01-01T00:00:00.000Z",
    }),
  };
  const old: Item = {
    ...f.item,
    record: admissionFixture({
      id: "old-req",
      bindingDigest: "o".repeat(64),
      createdAt: "2020-01-01T00:00:00.000Z",
    }),
  };
  f.page.records = [recent, old];
  f.page.access = [];
  f.page.recordCount = 2;
  f.page.counts = { ...f.page.counts, currentHeldAdmissions: 2, heldAdmissions: 2 };
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );

  const trigger = [...screen.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Clear older…",
  )!;
  await act(() => trigger.click());
  const dialog = screen.container.querySelector(
    '[role="dialog"][aria-label="Clear older requests"]',
  )!;
  expect(dialog).not.toBeNull();
  expect(dialog.textContent).toContain("1 held request older than 1 hour.");

  const confirm = [...dialog.querySelectorAll("button")].find(
    (button) => button.textContent === "Deny older",
  )!;
  await act(() => confirm.click());
  await vi.waitFor(() => expect(f.client.mutate).toHaveBeenCalledTimes(1));
  expect(f.client.mutate).toHaveBeenCalledWith({
    action: "decide",
    input: {
      id: "old-req",
      bindingDigest: "o".repeat(64),
      decision: "deny",
    },
  });
  const status = () => screen.container.querySelector('p[role="status"]')?.textContent;
  await vi.waitFor(() => expect(status()).toBe("Denied 1 request older than 1 hour."));

  // Only the first page can be read now; the older request behind it stays unseen.
  vi.mocked(f.client.page).mockImplementation(async (_view, cursor) => {
    if (cursor) throw new Error("connection lost");
    return { ...f.page, records: [recent], nextCursor: "older" };
  });
  await act(() => reviewControllerFor(f.environmentId)!.load());
  await act(() => trigger.click());
  await act(() =>
    [...screen.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Deny older")!
      .click(),
  );
  await vi.waitFor(() =>
    expect(status()).toBe("No request denied. Not every request could be checked. Try again."),
  );
});

const sendRecord = (id: string, digit: string, threadId = "target-thread") => {
  const base = admissionFixture();
  return admissionFixture({
    id,
    bindingDigest: digit.repeat(64),
    status: "dispatched",
    envelope: {
      ...base.envelope,
      operation: "t3_thread_send",
      target: { ...base.envelope.target, threadId },
      payload: { params: { title: `Message ${id}`, message: `Body of ${id}` } },
    },
  });
};
const archivedFailure = {
  outcome: "failure",
  reasonCode: "send_rejected",
  errorCode: "send_rejected",
  message: "The target thread is archived.",
} as const;
const unknownDispatch = {
  outcome: "unknown",
  reasonCode: "receipt_unavailable",
  errorCode: null,
  message: null,
} as const;
const unresolvedSend = (
  f: ReturnType<typeof setup>,
  id = "unresolved-send",
  digit = "1",
): Item => ({
  ...f.item,
  record: sendRecord(id, digit),
  outcome: "unknown",
  threadId: "target-thread",
  reason: null,
  dispatchResult: unknownDispatch,
  canRecheck: true,
});
const settledFailure = (item: Item): Item => ({
  ...item,
  outcome: "failed",
  reason: archivedFailure.message,
  dispatchResult: archivedFailure,
  canRecheck: false,
});
const cardFor = (container: HTMLElement, title: string) =>
  [...container.querySelectorAll("button")].find((button) => button.textContent?.includes(title))!;

it("shows a failed message as not delivered with its error, and labels the live thread separately", async () => {
  const f = setup("review-browser-send-failed");
  const threadId = "failed-send-target";
  const record = sendRecord("failed-send", "2", threadId);
  Object.assign(f.item, settledFailure({ ...f.item, record, threadId }));
  f.page.counts = { ...f.page.counts, currentHeldAdmissions: 0, heldAdmissions: 0 };
  mockThreadShell = {
    ref: { environmentId: f.environmentId, threadId: ThreadId.make(threadId) },
    hasPendingUserInput: true,
  };
  try {
    await using screen = await render(
      <TooltipProvider>
        <ReviewPage environmentId={f.environmentId} label="Laptop" />
      </TooltipProvider>,
    );
    const card = cardFor(screen.container, "Message failed-send");
    expect(card.textContent).toContain("Message not delivered");
    expect(card.textContent).not.toContain("Dispatched");
    await act(() => card.click());
    const outcome = screen.container.querySelector('[aria-label="Request outcome"]')!;
    expect(outcome.textContent).toContain("Message not delivered");
    expect(outcome.textContent).toContain("The target thread is archived.");
    const dispatch = screen.container.querySelector('[aria-label="Recorded dispatch result"]')!;
    expect(dispatch.textContent).toContain("send_rejected");
    // The live badge is its own labelled block, never part of the historical outcome.
    const live = screen.container.querySelector('[data-thread-status="live"]')!;
    expect(live.textContent).toContain("Target thread now");
    expect(live.textContent).not.toContain("Message not delivered");
    expect(outcome.contains(live)).toBe(false);
    expect(
      [...screen.container.querySelectorAll("button")].some(
        (button) => button.textContent === "Copy recovery details",
      ),
    ).toBe(true);
    expect(
      [...screen.container.querySelectorAll("button")].some(
        (button) => button.textContent === "Recheck",
      ),
    ).toBe(false);
    expect(f.client.mutate).not.toHaveBeenCalled();
  } finally {
    mockThreadShell = null;
  }
});

it("offers Recheck for an unknown message and keeps it usable after an inconclusive answer", async () => {
  const f = setup("review-browser-recheck-inconclusive");
  const diagnosis = {
    reasonCode: "receipt_unavailable",
    contradictions: [],
    observedAt: "2026-12-05T10:00:00Z",
  };
  Object.assign(f.item, unresolvedSend(f));
  f.page.counts = { ...f.page.counts, currentHeldAdmissions: 0, heldAdmissions: 0 };
  f.client.capabilities = async () => ({
    canDecide: true,
    features: new Set(["reviewV2", "recoveredResult"]),
  });
  f.client.mutate = vi.fn(async () => ({ item: f.item, inconclusiveRecheck: { diagnosis } }));
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );
  await act(() => cardFor(screen.container, "Message unresolved-send").click());
  expect(screen.container.textContent).toContain("Delivery unknown · do not resend");
  const recheck = () =>
    [...screen.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Recheck",
    )!;
  expect(recheck().disabled).toBe(false);
  await act(() => recheck().click());
  expect(f.client.mutate).toHaveBeenCalledExactlyOnceWith({
    action: "recheck",
    id: f.item.record.id,
    bindingDigest: f.item.record.bindingDigest,
    commandId: expect.any(String),
  });
  const why = screen.container.querySelector('[aria-label="Why unresolved"]')!;
  expect(why.textContent).toContain("still not conclusive");
  expect(why.textContent).toContain("(receipt_unavailable)");
  // Inconclusive evidence is not an unknown outcome: nothing locks, and the owner may recheck.
  expect(reviewControllerFor(f.environmentId)!.getSnapshot().uncertain.size).toBe(0);
  expect(recheck().disabled).toBe(false);
  await act(() => recheck().click());
  expect(f.client.mutate).toHaveBeenCalledTimes(2);
});

it("explains why an unresolved launch stays unresolved, with each contradiction and its code", async () => {
  const f = setup("review-browser-why-unresolved");
  f.item.record = { ...f.item.record, status: "dispatched" };
  f.page.counts = { ...f.page.counts, currentHeldAdmissions: 0, heldAdmissions: 0 };
  f.item.outcome = "unknown";
  f.item.canRecheck = true;
  f.item.launchResult = {
    outcome: "unknown",
    stages: {
      creation: "unknown",
      availability: "unknown",
      initialMessage: "unconfirmed",
      preparation: "unknown",
      providerProgress: "unknown",
    },
    threadId: null,
    recordedAt: "2026-11-17T13:00:00Z",
    reasonCode: "contradictory_evidence",
  };
  f.item.launchDiagnosis = {
    reasonCode: "contradictory_evidence",
    contradictions: ["both_identities", "project_mismatch"],
    observedAt: "2026-12-05T10:00:00Z",
  };
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );
  await act(() => cardFor(screen.container, "Inspect synthetic project").click());
  const why = screen.container.querySelector('[aria-label="Why unresolved"]')!;
  expect(why.textContent).toContain("(contradictory_evidence)");
  expect(why.textContent).toContain("(both_identities)");
  expect(why.textContent).toContain("(project_mismatch)");
  // Nothing has been rechecked yet, so there is no recheck notice.
  expect(why.textContent).not.toContain("still not conclusive");
  const stages = screen.container.querySelector('[aria-label="Recorded launch stages"]')!;
  expect([...stages.querySelectorAll("dd")].map((node) => node.textContent)).toEqual([
    "unknown",
    "unknown",
    "Not observed",
    "unconfirmed",
    "Not observed",
    "2026-11-17T13:00:00Z",
  ]);
  expect(screen.container.textContent).toContain("not observed again");
});

it("updates a focused row's outcome live while keeping its pinned position", async () => {
  const f = setup("review-browser-frozen-live");
  const first = unresolvedSend(f, "first-send", "3");
  const second = unresolvedSend(f, "second-send", "4");
  let rows: Item[] = [first, second];
  f.page.counts = { ...f.page.counts, currentHeldAdmissions: 0, heldAdmissions: 0 };
  f.client.page = vi.fn(async (view) => ({
    ...f.page,
    records: view === "current" ? rows : [],
    access: [],
  }));
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );
  const order = () =>
    [...screen.container.querySelectorAll("article")].map((article) => article.textContent ?? "");
  expect(order()).toHaveLength(2);
  await act(() => cardFor(screen.container, "Message first-send").focus());
  const arrival: Item = { ...unresolvedSend(f, "new-arrival", "5") };
  rows = [
    arrival,
    settledFailure(second),
    {
      ...first,
      outcome: "succeeded",
      dispatchResult: {
        outcome: "success",
        reasonCode: "dispatched",
        errorCode: null,
        message: null,
      },
      canRecheck: false,
    },
  ];
  await act(() => reviewControllerFor(f.environmentId)!.load());
  const pinned = order();
  expect(pinned).toHaveLength(2);
  expect(pinned[0]).toContain("Message first-send");
  expect(pinned[0]).toContain("Message delivered");
  expect(pinned[1]).toContain("Message second-send");
  expect(pinned[1]).toContain("Message not delivered");
  expect(screen.container.textContent).not.toContain("new-arrival");
  await act(() =>
    [...screen.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Refresh")!
      .focus(),
  );
  expect(order()[0]).toContain("Message new-arrival");
});

it("reads a selected request again after it leaves the tab and names where it moved", async () => {
  const f = setup("review-browser-moved-tab");
  const unresolved = unresolvedSend(f, "moving-send", "6");
  let current: Item = unresolved;
  const listed = (view: string) =>
    (view === "unresolved" && current === unresolved) || (view === "done" && current !== unresolved)
      ? [current]
      : [];
  f.client.page = vi.fn(async (view) => ({ ...f.page, records: listed(view), access: [] }));
  f.client.lookup = vi.fn(async () => current);
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );
  await screen.getByRole("button", { name: /^Unresolved/ }).click();
  await act(() => cardFor(screen.container, "Message moving-send").click());
  const details = screen.getByRole("region", { name: "Request details" });
  await expect.element(details.getByText("Delivery unknown · do not resend")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Moved to");
  // The receiver settles the send while the owner is still looking at it.
  current = settledFailure(unresolved);
  await act(() => reviewControllerFor(f.environmentId)!.load());
  await expect.element(details.getByText("Moved to Done")).toBeVisible();
  await expect.element(details.getByText("Message not delivered")).toBeVisible();
  expect(f.client.lookup).toHaveBeenLastCalledWith(
    unresolved.record.id,
    unresolved.record.bindingDigest,
  );
  await details.getByRole("button", { name: "Show Done" }).click();
  await expect
    .element(screen.getByRole("button", { name: "Done" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(details.getByText("Message not delivered")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Moved to");
  expect(f.client.mutate).not.toHaveBeenCalled();
});

it("shows the observed outcome on a pinned Current inbox row after approval removes it from held", async () => {
  const f = setup("review-browser-pinned-outcome");
  const sendItem: Item = {
    ...f.item,
    record: admissionFixture({
      id: "pinned-send",
      envelope: {
        ...f.item.record.envelope,
        operation: "t3_thread_send",
        payload: {
          params: {
            title: "Deliver pinned inbox message",
            message: "Deliver pinned inbox message",
          },
        },
      },
    }),
  };
  const delivered: Item = {
    ...sendItem,
    record: { ...sendItem.record, status: "dispatched", updatedAt: "2026-11-17T13:02:00Z" },
    outcome: "succeeded",
    dispatchResult: {
      outcome: "success",
      reasonCode: "dispatched",
      errorCode: null,
      message: null,
    },
  };
  let heldRecords = [sendItem];
  f.client.page = vi.fn(async (view) => ({
    ...f.page,
    records: view === "current" ? heldRecords : [],
    counts: { ...f.page.counts, currentHeldAdmissions: heldRecords.length },
  }));
  f.client.mutate = vi.fn(async () => {
    heldRecords = [];
    return { item: delivered };
  });
  await using screen = await render(
    <TooltipProvider>
      <ReviewPage environmentId={f.environmentId} label="Laptop" />
    </TooltipProvider>,
  );
  const rowButton = cardFor(screen.container, "Deliver pinned inbox message");
  await act(() => rowButton.focus());
  await act(() =>
    reviewControllerFor(f.environmentId)!.mutate({
      action: "decide",
      input: {
        id: sendItem.record.id,
        bindingDigest: sendItem.record.bindingDigest,
        decision: "approve",
      },
    }),
  );
  const rowArticle = rowButton.closest("article")!;
  expect(rowArticle.querySelector('[data-request-tone="success"]')?.textContent).toBe(
    "Message delivered",
  );
  expect(rowArticle.textContent).not.toContain("Resolved · refresh for current state");
});
