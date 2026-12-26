/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "../../index.css";
import type { MainRow, Mains } from "@t3tools/client-runtime/jones/mains";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  DispatcherSlotState,
  DispatcherFailoverOrder,
} from "@t3tools/contracts/jones/dispatcher";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { mergeDispatcherFailoverOrder } from "@t3tools/shared/dispatcherFailoverOrder";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { FastBolt } from "../../components/chat/EffortGlyph";
import { TooltipProvider } from "../../components/ui/tooltip";
import { DispatcherSidebarCard } from "./DispatcherSidebarCard";
import type { DispatcherHost } from "./model";
import {
  readObservedDispatcherSlot,
  retryDispatcherSlot,
  useDispatcherHosts,
  useRotateDispatcher,
} from "./useDispatcherHosts";
import { useMains } from "./useMains";

const failoverRpc = vi.hoisted(() => ({
  read: vi.fn<(call: { environmentId: EnvironmentId }) => Promise<unknown>>(),
  write:
    vi.fn<
      (call: { environmentId: EnvironmentId; input: DispatcherFailoverOrder }) => Promise<unknown>
    >(),
}));
vi.mock("../../state/use-atom-command", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../state/use-atom-command")>();
  return {
    ...original,
    useAtomCommand: <W, A, E>(
      command: Parameters<typeof original.useAtomCommand<A, E, W>>[0],
      options?: Parameters<typeof original.useAtomCommand<A, E, W>>[1],
    ) => {
      const execute = original.useAtomCommand(command, options);
      const mock =
        command.label === "web:get-dispatcher-failover-order"
          ? failoverRpc.read
          : command.label === "web:set-dispatcher-failover-order"
            ? failoverRpc.write
            : undefined;
      return (mock ?? execute) as typeof execute;
    },
  };
});

vi.mock("./useDispatcherHosts", () => ({
  readObservedDispatcherSlot: vi.fn(),
  retryDispatcherSlot: vi.fn(),
  useDispatcherHosts: vi.fn(),
  useRotateDispatcher: vi.fn(),
}));
vi.mock("./useMains", () => ({ useMains: vi.fn(() => null) }));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => null,
  useEnvironmentProviders: () => new Map(),
  useEnvironmentProvidersIgnoringCheckedAt: () => new Map(),
}));

const laptop = EnvironmentId.make("laptop");
const mini = EnvironmentId.make("mini");
const firstThread = ThreadId.make("first");
const nextThread = ThreadId.make("next");
const time = "2026-12-06T00:00:00Z";
const bound = {
  slot: "primary",
  revision: 1,
  binding: {
    threadId: firstThread,
    projectId: ProjectId.make("project"),
    threadCreatedAt: time,
    updatedAt: time,
  },
  previousThreadId: null,
  status: "ready",
  modelSummary: {
    providerInstanceId: ProviderInstanceId.make("codex"),
    model: "Sol",
    effort: "xhigh",
    serviceTier: "ultrafast",
    fastMode: false,
  },
} satisfies DispatcherSlotState;
const rotated = {
  ...bound,
  revision: 2,
  binding: { ...bound.binding, threadId: nextThread },
  previousThreadId: firstThread,
};
const rotate = vi.fn<ReturnType<typeof useRotateDispatcher>>();
const open = vi.fn<(ref: ScopedThreadRef) => void>();
const key = "jones.dispatcher.failover-order";
const card = (activeThread: ScopedThreadRef | null = null) => (
  <DispatcherSidebarCard activeThread={activeThread} onOpenThread={open} />
);
const host = (
  slot: DispatcherSlotState,
  environmentId = laptop,
  extra: Partial<DispatcherHost> = {},
) => ({
  environmentId,
  label: environmentId === laptop ? "MacBook Pro" : "Mac mini (2)",
  available: true,
  canRotate: true,
  slot,
  ...extra,
});

function useFixture() {
  const previous = localStorage.getItem(key);
  localStorage.removeItem(key);
  vi.mocked(useDispatcherHosts).mockReturnValue({ hosts: [host(bound)], isReady: true });
  vi.mocked(useRotateDispatcher).mockReturnValue(rotate);
  rotate.mockReset().mockResolvedValue({ kind: "result", result: AsyncResult.success(rotated) });
  open.mockReset();
  vi.mocked(useMains).mockReset().mockReturnValue(null);
  vi.mocked(retryDispatcherSlot).mockReset();
  vi.mocked(readObservedDispatcherSlot).mockReset().mockReturnValue(undefined);
  return {
    [Symbol.dispose]() {
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    },
  };
}

it("opens the active thread and reuses the Composer's two-bolt Ultrafast mark", async () => {
  using _fixture = useFixture();
  await using screen = await render(
    <>
      {card({ environmentId: laptop, threadId: firstThread })}
      <div data-composer-bolt>
        <FastBolt ultra />
      </div>
    </>,
  );
  const body = screen.getByRole("button", { name: /Dispatcher MacBook Pro/ });
  await expect.element(body).toHaveAttribute("aria-current", "page");
  await expect.element(screen.getByText("MacBook Pro · Sol xhigh")).toBeVisible();
  await expect.element(screen.getByText("Ready", { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.locator.getByRole("img", { name: "Ultrafast" })).toBeVisible();
  const icons = (selector: string) =>
    Array.from(screen.container.querySelectorAll(selector), (icon) => icon.outerHTML);
  expect(icons('[aria-label="Ultrafast"] svg')).toEqual(icons("[data-composer-bolt] svg"));
  expect(icons('[aria-label="Ultrafast"] svg')).toHaveLength(2);
  expect(screen.container.querySelector("[data-dispatcher-beam]")).toHaveClass("text-success");
  await userEvent.click(body);
  expect(open).toHaveBeenCalledExactlyOnceWith({ environmentId: laptop, threadId: firstThread });
});

it.each([
  { serviceTier: "priority", fastMode: false },
  { serviceTier: null, fastMode: true },
] as const)("reuses the single Composer bolt for Fast settings %j", async (speed) => {
  using _fixture = useFixture();
  vi.mocked(useDispatcherHosts).mockReturnValue({
    hosts: [host({ ...bound, modelSummary: { ...bound.modelSummary, ...speed } })],
    isReady: true,
  });
  await using screen = await render(card());
  await expect.element(screen.getByRole("img", { name: "Fast", exact: true })).toBeVisible();
  expect(
    screen.container.querySelectorAll('[aria-label="Fast"] svg[data-composer-control-icon]'),
  ).toHaveLength(1);
  await expect
    .element(screen.getByRole("img", { name: "Ultrafast", exact: true }))
    .not.toBeInTheDocument();
});

it.each([
  ["routing", undefined, "Routing…", "text-info"],
  ["needs_reset", "run_failed", "Failure", "text-destructive"],
  ["needs_reset", "thread_unavailable", "Needs reset", "text-destructive"],
  ["needs_reset", "checkout_unavailable", "Needs checkout", "text-destructive"],
] as const)(
  "renders %s / %s with the actual label and color",
  async (status, issueReason, label, color) => {
    using _fixture = useFixture();
    vi.mocked(useDispatcherHosts).mockReturnValue({
      hosts: [
        host({
          ...bound,
          status,
          ...(issueReason ? { issueReason } : {}),
          modelSummary: {
            ...bound.modelSummary,
            model: "Neon",
            effort: "High",
            serviceTier: "default",
          },
        }),
      ],
      isReady: true,
    });
    await using screen = await render(card());
    const beam = screen.container.querySelector("[data-dispatcher-beam]")!;
    expect(beam).toHaveClass(color);
    expect(beam.className).not.toMatch(/warning|amber|yellow/);
    await expect.element(screen.getByText(label)).toHaveClass(color);
    await expect.element(screen.getByRole("img", { name: /Fast/i })).not.toBeInTheDocument();
  },
);

it.each(["ready", "routing"] as const)(
  "confirms a %s rotation, then uses the new binding",
  async (status) => {
    using _fixture = useFixture();
    vi.mocked(useDispatcherHosts).mockReturnValue({
      hosts: [host({ ...bound, status })],
      isReady: true,
    });
    await using screen = await render(card());
    const rotateButton = screen.getByRole("button", { name: "Start new dispatcher thread" });
    await userEvent.click(rotateButton);
    await expect.element(page.getByText("Previous history stays in your threads.")).toBeVisible();
    expect(rotate).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    expect(rotate).not.toHaveBeenCalled();
    await userEvent.click(rotateButton);
    await userEvent.click(page.getByRole("button", { name: "Start new thread", exact: true }));
    expect(rotate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        environmentId: laptop,
        input: { expectedRevision: 1, clientRequestId: expect.any(String) },
      }),
    );
    await vi.waitFor(() =>
      expect(open).toHaveBeenCalledWith({ environmentId: laptop, threadId: nextThread }),
    );
    await userEvent.click(screen.getByRole("button", { name: /Dispatcher MacBook Pro/ }));
    expect(open.mock.calls).toEqual([
      [{ environmentId: laptop, threadId: nextThread }],
      [{ environmentId: laptop, threadId: nextThread }],
    ]);
  },
);

it("confirms recovering a failure and replays the same request on the original host after failover", async () => {
  using _fixture = useFixture();
  const failure = host({ ...bound, status: "needs_reset", issueReason: "run_failed" });
  vi.mocked(useDispatcherHosts).mockReturnValue({
    hosts: [failure, host(bound, mini)],
    isReady: true,
  });
  rotate.mockRejectedValueOnce(new Error("lost connection"));
  await using screen = await render(card());
  await expect.element(screen.getByText(/Mac mini \(2\) · Sol/)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Dispatcher hosts" }));
  await userEvent.click(page.getByRole("button", { name: /MacBook Pro Needs reset/ }));
  await userEvent.click(screen.getByRole("button", { name: "Start new dispatcher thread" }));
  await expect.element(page.getByText(/isn't working\. A new one takes over/)).toBeVisible();
  expect(rotate).not.toHaveBeenCalled();
  await userEvent.click(page.getByRole("button", { name: "Start new thread", exact: true }));
  await expect.element(screen.getByText(/rotation.*unconfirmed/i)).toBeVisible();
  expect(rotate).toHaveBeenCalledTimes(1);
  vi.mocked(useDispatcherHosts).mockReturnValue({
    hosts: [{ ...failure, available: false }, host(bound, mini)],
    isReady: true,
  });
  await screen.rerender(card());
  await expect.element(screen.getByText(/Mac mini \(2\) · Sol/)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(rotate.mock.calls[1]?.[0]).toEqual(rotate.mock.calls[0]?.[0]);
  expect(open).toHaveBeenCalledExactlyOnceWith({ environmentId: laptop, threadId: nextThread });
});

it("keeps another host rotatable while an offline host holds an unconfirmed rotation", async () => {
  using _fixture = useFixture();
  const failure = host({ ...bound, status: "needs_reset", issueReason: "run_failed" });
  vi.mocked(useDispatcherHosts).mockReturnValue({
    hosts: [failure, host(bound, mini)],
    isReady: true,
  });
  rotate.mockRejectedValueOnce(new Error("lost connection"));
  await using screen = await render(card());
  await userEvent.click(screen.getByRole("button", { name: "Dispatcher hosts" }));
  await userEvent.click(page.getByRole("button", { name: /MacBook Pro Needs reset/ }));
  await userEvent.click(screen.getByRole("button", { name: "Start new dispatcher thread" }));
  await userEvent.click(page.getByRole("button", { name: "Start new thread", exact: true }));
  await expect.element(screen.getByText(/rotation on MacBook Pro.*unconfirmed/i)).toBeVisible();

  vi.mocked(useDispatcherHosts).mockReturnValue({
    hosts: [{ ...failure, available: false }, host(bound, mini)],
    isReady: true,
  });
  await screen.rerender(card());
  await expect.element(screen.getByText(/Mac mini \(2\) · Sol/)).toBeVisible();
  const start = screen.getByRole("button", { name: "Start new dispatcher thread" });
  await expect.element(start).toBeEnabled();
  await userEvent.click(start);
  await userEvent.click(page.getByRole("button", { name: "Start new thread" }));
  await vi.waitFor(() => expect(rotate).toHaveBeenCalledTimes(2));
  expect(rotate.mock.calls[1]?.[0]).toMatchObject({ environmentId: mini });
  expect(open).toHaveBeenCalledExactlyOnceWith({ environmentId: mini, threadId: nextThread });
  // The offline host's replay is still offered.
  await expect.element(screen.getByText(/rotation on MacBook Pro.*unconfirmed/i)).toBeVisible();
});

it("dismisses an unconfirmed rotation and lets the host rotate again", async () => {
  using _fixture = useFixture();
  rotate.mockRejectedValueOnce(new Error("lost connection"));
  await using screen = await render(card());
  const start = screen.getByRole("button", { name: "Start new dispatcher thread" });
  await userEvent.click(start);
  await userEvent.click(page.getByRole("button", { name: "Start new thread" }));
  await expect.element(screen.getByText(/rotation.*unconfirmed/i)).toBeVisible();
  await expect.element(start).toBeDisabled();
  await userEvent.click(
    screen.getByRole("button", { name: "Dismiss unconfirmed rotation on MacBook Pro" }),
  );
  await expect.element(screen.getByText(/rotation.*unconfirmed/i)).not.toBeInTheDocument();
  await expect.element(start).toBeEnabled();
  expect(rotate).toHaveBeenCalledTimes(1);
});

it("does not open a replayed rotation's thread once the slot has moved past it", async () => {
  using _fixture = useFixture();
  vi.mocked(readObservedDispatcherSlot).mockReturnValue({ ...rotated, revision: 3 });
  await using screen = await render(card());
  await userEvent.click(screen.getByRole("button", { name: "Start new dispatcher thread" }));
  await userEvent.click(page.getByRole("button", { name: "Start new thread" }));
  await vi.waitFor(() => expect(rotate).toHaveBeenCalledTimes(1));
  await expect
    .element(screen.getByRole("button", { name: "Start new dispatcher thread" }))
    .toBeEnabled();
  expect(open).not.toHaveBeenCalled();
});

it("starts from the card body when the slot is unbound and explains an unavailable host", async () => {
  using _fixture = useFixture();
  const unbound = host({ ...bound, status: "unbound", binding: null, modelSummary: null });
  vi.mocked(useDispatcherHosts).mockReturnValue({ hosts: [unbound], isReady: true });
  await using screen = await render(card());
  await userEvent.click(screen.getByRole("button", { name: /Dispatcher Set up/ }));
  expect(rotate).toHaveBeenCalledTimes(1);
  vi.mocked(useDispatcherHosts).mockReturnValue({
    hosts: [{ ...unbound, available: false, slot: undefined, readiness: "unsupported" }],
    isReady: true,
  });
  await screen.rerender(card());
  await expect
    .element(screen.getByRole("button", { name: "Start new dispatcher thread" }))
    .toBeDisabled();
  const body = screen.getByRole("button", { name: /Dispatcher Unavailable/ });
  await expect.element(body).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(body);
  await expect.element(page.getByText("Dispatcher failover order")).toBeVisible();
  await expect.element(page.getByText("Dispatcher slots unavailable")).toBeVisible();
  await expect.element(body).toHaveAttribute("aria-expanded", "true");
  expect(rotate).toHaveBeenCalledTimes(1);
});

it("recovers a failed slot subscription from the card and the host list", async () => {
  using _fixture = useFixture();
  const failed = {
    ...host(bound),
    available: true,
    slot: undefined,
    readiness: "failed" as const,
  };
  const loading = { ...host(bound, mini), slot: undefined, readiness: "loading" as const };
  vi.mocked(useDispatcherHosts).mockReturnValue({ hosts: [failed, loading], isReady: true });
  await using screen = await render(card());
  await expect
    .element(screen.getByRole("button", { name: "Start new dispatcher thread" }))
    .not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Retry dispatcher connection" }));
  expect(retryDispatcherSlot).toHaveBeenCalledExactlyOnceWith(laptop);

  // The failed preferred host releases failover; the next host is still connecting.
  await userEvent.click(screen.getByRole("button", { name: /Dispatcher Checking… Mac mini/ }));
  await expect.element(page.getByText("Subscription failed")).toBeVisible();
  await expect.element(page.getByText("Checking dispatcher")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Retry MacBook Pro" }));
  expect(vi.mocked(retryDispatcherSlot).mock.calls).toEqual([[laptop], [laptop]]);
  await expect
    .element(page.getByRole("button", { name: "Retry Mac mini (2)" }))
    .not.toBeInTheDocument();

  vi.mocked(useDispatcherHosts).mockReturnValue({
    hosts: [host(bound), loading],
    isReady: true,
  });
  await screen.rerender(card());
  await expect
    .element(screen.getByRole("button", { name: "Start new dispatcher thread" }))
    .toBeEnabled();
  await expect
    .element(screen.getByRole("button", { name: "Retry dispatcher connection" }))
    .not.toBeInTheDocument();
});

it("waits for a connecting preferred host instead of flipping to a secondary", async () => {
  using _fixture = useFixture();
  const connecting = { ...host(bound), slot: undefined, readiness: "loading" as const };
  vi.mocked(useDispatcherHosts).mockReturnValue({
    hosts: [connecting, host(bound, mini)],
    isReady: true,
  });
  await using screen = await render(card());
  await expect
    .element(screen.getByRole("button", { name: /Dispatcher Checking… MacBook Pro/ }))
    .toBeVisible();
  await expect.element(screen.getByText(/Mac mini \(2\) · Sol/)).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Start new dispatcher thread" }))
    .toBeDisabled();

  vi.mocked(useDispatcherHosts).mockReturnValue({
    hosts: [host(bound), host(bound, mini)],
    isReady: true,
  });
  await screen.rerender(card());
  await expect.element(screen.getByText(/MacBook Pro · Sol/)).toBeVisible();

  vi.mocked(useDispatcherHosts).mockReturnValue({
    hosts: [{ ...connecting, readiness: "failed" as const }, host(bound, mini)],
    isReady: true,
  });
  await screen.rerender(card());
  await expect.element(screen.getByText(/Mac mini \(2\) · Sol/)).toBeVisible();
});

it("starts a fresh thread from the card body when the bound thread is unavailable", async () => {
  using _fixture = useFixture();
  vi.mocked(useDispatcherHosts).mockReturnValue({
    hosts: [host({ ...bound, status: "needs_reset", issueReason: "thread_unavailable" })],
    isReady: true,
  });
  await using screen = await render(card());
  await userEvent.click(screen.getByRole("button", { name: /Dispatcher Needs reset/ }));
  expect(rotate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ environmentId: laptop, input: expect.anything() }),
  );
  expect(open).not.toHaveBeenCalledWith({ environmentId: laptop, threadId: firstThread });
});

it("inspects another host and persists the edited automatic priority across remounts", async () => {
  using _fixture = useFixture();
  vi.mocked(useDispatcherHosts).mockReturnValue({
    hosts: [host(bound), host(bound, mini)],
    isReady: true,
  });
  {
    await using screen = await render(card());
    await userEvent.click(screen.getByRole("button", { name: "Dispatcher hosts" }));
    await userEvent.click(page.getByRole("button", { name: /^Mac mini \(2\) Ready/ }));
    await expect.element(screen.getByText(/Mac mini \(2\) · Sol/)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Follow failover order" }));
    await expect.element(screen.getByText(/MacBook Pro · Sol/)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Move Mac mini (2) up" }));
    await expect.element(screen.getByText(/Mac mini \(2\) · Sol/)).toBeVisible();
  }
  await using next = await render(card());
  await expect.element(next.getByText(/Mac mini \(2\) · Sol/)).toBeVisible();
});

it("catches up a partitioned host at the same revision and increments only on a priority edit", async () => {
  using _fixture = useFixture();
  const losing = { environmentIds: [laptop, mini], revision: 7, updatedAt: time };
  const winning = { ...losing, environmentIds: [mini, laptop] };
  localStorage.setItem(key, JSON.stringify(losing));
  const peers = new Map<EnvironmentId, DispatcherFailoverOrder>([
    [laptop, losing],
    [mini, winning],
  ]);
  failoverRpc.read.mockImplementation(async ({ environmentId }) =>
    AsyncResult.success(peers.get(environmentId) ?? null),
  );
  failoverRpc.write.mockReset().mockImplementation(async ({ environmentId, input }) => {
    const result = mergeDispatcherFailoverOrder(peers.get(environmentId), [input])!;
    peers.set(environmentId, result);
    return AsyncResult.success(result);
  });
  vi.mocked(useDispatcherHosts).mockReturnValue({
    hosts: [host(bound, laptop, { syncGeneration: 1 }), host(bound, mini, { syncGeneration: 1 })],
    isReady: true,
  });
  await using screen = await render(card());
  await expect.poll(() => peers.get(laptop)).toEqual(winning);
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(winning);
  expect(failoverRpc.write).toHaveBeenCalledExactlyOnceWith(
    { environmentId: laptop, input: winning },
    expect.anything(),
  );
  await userEvent.click(screen.getByRole("button", { name: "Dispatcher hosts" }));
  await userEvent.click(page.getByRole("button", { name: "Move MacBook Pro up" }));
  await expect.poll(() => [...peers.values()].map(({ revision }) => revision)).toEqual([8, 8]);
  expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
    environmentIds: [laptop, mini],
    revision: 8,
  });
});

it("retries a transient peer write failure and reconciles again on window focus", async () => {
  using _fixture = useFixture();
  using _timers = fakeTimers();
  const cached = { environmentIds: [mini, laptop], revision: 4, updatedAt: time };
  const stale = { ...cached, environmentIds: [laptop, mini], revision: 3 };
  localStorage.setItem(key, JSON.stringify(cached));
  const peers = new Map<EnvironmentId, DispatcherFailoverOrder>([[laptop, stale]]);
  failoverRpc.read
    .mockReset()
    .mockImplementation(async ({ environmentId }) =>
      AsyncResult.success(peers.get(environmentId) ?? null),
    );
  failoverRpc.write
    .mockReset()
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("transient"))))
    .mockImplementation(async ({ environmentId, input }) => {
      const result = mergeDispatcherFailoverOrder(peers.get(environmentId), [input])!;
      peers.set(environmentId, result);
      return AsyncResult.success(result);
    });
  vi.mocked(useDispatcherHosts).mockReturnValue({
    hosts: [host(bound, laptop, { syncGeneration: 1 })],
    isReady: true,
  });
  await using _screen = await render(card());
  await expect.poll(() => failoverRpc.write.mock.calls.length).toBe(1);
  expect(peers.get(laptop)).toEqual(stale);
  // The bounded retry converges without a new connection generation.
  await act(() => vi.advanceTimersByTimeAsync(999));
  expect(failoverRpc.write).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(peers.get(laptop)).toEqual(cached);
  expect(failoverRpc.write).toHaveBeenCalledTimes(2);

  // Another client edits the peer; focusing the window reconciles without a reconnect.
  const remote = { ...cached, environmentIds: [laptop, mini], revision: 5 };
  peers.set(laptop, remote);
  window.dispatchEvent(new Event("focus"));
  await expect.poll(() => JSON.parse(localStorage.getItem(key)!)).toEqual(remote);
});

it("keeps a priority edit made before any host answered over an older remote revision", async () => {
  using _fixture = useFixture();
  const cached = { environmentIds: [laptop, mini], revision: 2, updatedAt: time };
  const remote = { ...cached, revision: 5 };
  localStorage.setItem(key, JSON.stringify(cached));
  const peers = new Map<EnvironmentId, DispatcherFailoverOrder>([[laptop, remote]]);
  const answer = Promise.withResolvers<void>();
  failoverRpc.read.mockReset().mockImplementation(async ({ environmentId }) => {
    await answer.promise;
    return AsyncResult.success(peers.get(environmentId) ?? null);
  });
  failoverRpc.write.mockReset().mockImplementation(async ({ environmentId, input }) => {
    const result = mergeDispatcherFailoverOrder(peers.get(environmentId), [input])!;
    peers.set(environmentId, result);
    return AsyncResult.success(result);
  });
  vi.mocked(useDispatcherHosts).mockReturnValue({
    hosts: [host(bound, laptop, { syncGeneration: 1 }), host(bound, mini)],
    isReady: true,
  });
  await using screen = await render(card());
  await userEvent.click(screen.getByRole("button", { name: "Dispatcher hosts" }));
  await userEvent.click(page.getByRole("button", { name: "Move Mac mini (2) up" }));
  answer.resolve();
  await expect.poll(() => peers.get(laptop)?.revision).toBe(6);
  expect(peers.get(laptop)?.environmentIds).toEqual([mini, laptop]);
  expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
    environmentIds: [mini, laptop],
    revision: 6,
  });
});

it("migrates a legacy order, explains an unregistered host, and links to connection setup", async () => {
  using _fixture = useFixture();
  localStorage.setItem(key, JSON.stringify([laptop, mini]));
  await using screen = await render(card());
  await userEvent.click(screen.getByRole("button", { name: "Dispatcher hosts" }));
  await expect.element(page.getByText("Not connected on this device")).toBeVisible();
  await expect
    .element(page.getByRole("link", { name: "Connect", exact: true }))
    .toHaveAttribute("href", "/settings/connections");
  await expect.element(page.getByText("Ready", { exact: true })).toBeVisible();
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
    environmentIds: [laptop, mini],
    revision: 1,
    updatedAt: "1970-01-01T00:00:00.000Z",
  });
  await userEvent.click(page.getByRole("button", { name: "Move mini up" }));
  expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
    environmentIds: [mini, laptop],
    revision: 2,
  });
  await expect
    .element(screen.getByRole("button", { name: /Dispatcher MacBook Pro/ }))
    .toBeEnabled();
});

it("shows active and standby backing thread names on hover and in the failover menu", async () => {
  using _fixture = useFixture();
  const laptopBound: DispatcherSlotState = {
    ...bound,
    binding: { ...bound.binding, threadTitle: "Dispatcher-12/15" },
  };
  const miniBound: DispatcherSlotState = {
    ...bound,
    binding: { ...bound.binding, threadId: nextThread, threadTitle: "Dispatcher-12/10" },
  };
  vi.mocked(useDispatcherHosts).mockReturnValue({
    hosts: [host(laptopBound, laptop), host(miniBound, mini)],
    isReady: true,
  });
  await using screen = await render(
    <TooltipProvider delay={0}>
      {card({ environmentId: mini, threadId: nextThread })}
    </TooltipProvider>,
  );
  const body = screen.getByRole("button", { name: /Dispatcher MacBook Pro/ });
  // Highlighting stays active even when viewing a standby host's hidden backing thread.
  await expect.element(body).toHaveAttribute("aria-current", "page");
  await userEvent.hover(body);
  await expect.element(page.getByText("Backing thread: Dispatcher-12/15")).toBeVisible();
  await expect.element(page.getByText("Standby (Mac mini (2)): Dispatcher-12/10")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Dispatcher hosts" }));
  await expect.element(page.getByText("Dispatcher-12/15", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Dispatcher-12/10", { exact: true })).toBeVisible();
});

const now = Date.parse("2026-12-06T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const mainRow = (name: string, fields: Partial<MainRow> = {}): MainRow => ({
  key: name,
  name,
  state: "green",
  doubt: null,
  lastSeenRed: false,
  action: null,
  threadRef: { environmentId: mini, threadId: ThreadId.make(`watch-${name}`) },
  runUrl: null,
  failure: null,
  redSince: null,
  asOf: minutesAgo(125),
  checkedAt: minutesAgo(4),
  ...fields,
});
const brokenMains = (count: number): Mains => ({
  tone: "red",
  red: [
    mainRow("atlas", {
      state: "red",
      action: "needs_you",
      failure: "Server tests",
      redSince: minutesAgo(185),
    }),
    ...Array.from({ length: count - 1 }, (_, index) =>
      mainRow(`beacon-${index}`, { state: "red", action: "diagnosing" }),
    ),
  ],
  unknown: [mainRow("comet", { state: "unknown", doubt: "disconnected" })],
  green: [mainRow("delta", { threadRef: null, runUrl: "https://github.com/acme/delta/runs/1" })],
  oldestAsOf: minutesAgo(125),
  lastCheckedAt: minutesAgo(4),
});

it("lists every watched main and opens the thread watching it", async () => {
  using _fixture = useFixture();
  using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
  vi.setSystemTime(now);
  await using screen = await render(card());
  await expect.element(screen.getByRole("button", { name: /^Mains/ })).not.toBeInTheDocument();

  vi.mocked(useMains).mockReturnValue(brokenMains(2));
  // A new parent remounts the card: with unchanged props, its icon would not read the mock again.
  await screen.rerender(<div>{card()}</div>);
  const icon = screen.getByRole("button", {
    name: "Mains: 2 broken, 1 green, 1 can't be checked. Oldest result 2h ago",
  });
  await userEvent.click(icon);
  await expect.element(page.getByText("2 broken", { exact: true })).toBeVisible();
  const rows = page.getByRole("dialog").getByRole("listitem");
  expect(rows.elements().map((row) => row.textContent)).toEqual([
    "atlasNeeds youServer tests · red 3h · as of 2h agoOpen thread",
    "beacon-0Diagnosingred · as of 2h agoOpen thread",
    "cometCan't check · computer not connected · last result 2h agoOpen thread",
    "deltaGreen as of 2h agoOpen the run on GitHub",
  ]);
  await expect
    .element(page.getByRole("link", { name: /delta/ }))
    .toHaveAttribute("href", "https://github.com/acme/delta/runs/1");
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(icon).toHaveFocus();

  await userEvent.click(icon);
  await userEvent.click(page.getByRole("button", { name: /atlas/ }));
  expect(open).toHaveBeenCalledExactlyOnceWith({
    environmentId: mini,
    threadId: ThreadId.make("watch-atlas"),
  });
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("keeps the narrowest card's title whole and its icons one size whatever the count", async () => {
  using _fixture = useFixture();
  vi.mocked(useMains).mockReturnValue(brokenMains(12));
  await using screen = await render(<div style={{ width: 192 }}>{card()}</div>);
  await expect.element(screen.getByText("9+")).toBeVisible();
  const root = screen.container.querySelector("[data-dispatcher-sidebar]")!;
  const sizes = Array.from(root.querySelectorAll("button"))
    .slice(-3)
    .map((button) => button.offsetWidth);
  expect(sizes).toEqual([24, 24, 24]);
  const title = screen.getByText("Dispatcher", { exact: true }).element();
  expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth);
  expect(root.scrollWidth).toBeLessThanOrEqual(192);
});
