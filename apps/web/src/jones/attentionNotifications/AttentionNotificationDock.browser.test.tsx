/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const focusWorkstream = vi.hoisted(() => vi.fn());
const workstream = vi.hoisted(() => ({ name: "Dispatcher" }));

vi.mock(import("./AttentionInputBody"), () => ({
  AttentionInputBody: (({
    entry,
    contextOpen,
  }: {
    entry: { title: string };
    contextOpen: boolean;
  }) => (
    <div data-testid="input-body" data-context-open={contextOpen}>
      Question for {entry.title}
    </div>
  )) as never,
}));
vi.mock(import("../../components/ProjectFavicon"), () => ({
  ProjectFavicon: (() => <span data-testid="project-favicon" />) as never,
}));
vi.mock(import("../workstreams/workstreamSidebarFocus"), () => ({
  requestWorkstreamSidebarFocus: focusWorkstream,
}));
vi.mock(import("../../hooks/useSettings"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    useClientSettings: ((select: (settings: object) => unknown) =>
      original.useClientSettings((settings) =>
        select({ ...settings, timestampFormat: "24-hour" }),
      )) as never,
  };
});
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadShell: ((ref: { threadId: string } | null) =>
    ref === null
      ? null
      : {
          projectId: "project-1",
          title: `Thread ${ref.threadId}`,
          pullRequests: ref.threadId === "a" ? [pullRequest] : [],
        }) as never,
  useQuietThreadVisibleTurnItems: ((ref: { threadId: string }) =>
    ref.threadId === "a" ? [{ item: { id: "m1", type: "assistant_message" } }] : []) as never,
  useProject: ((ref: unknown) =>
    ref === null ? null : { id: "project-1", title: "Jones" }) as never,
}));
vi.mock(import("../../state/workstreamsPersonal"), async (importOriginal) => ({
  ...(await importOriginal()),
  usePersonalWorkstreams: (() => ({
    state: {
      assignmentsByThreadKey: new Map([
        [
          personalThreadKey({ environmentId: env, id: ThreadId.make("a") }),
          { workstreamId: "ws-1" },
        ],
      ]),
      workstreams: [{ id: "ws-1", name: workstream.name, color: "#3b82f6" }],
    },
  })) as never,
}));
vi.mock(import("@t3tools/client-runtime/thread-pull-requests"), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveThreadCurrentPullRequestLink: ((links: ReadonlyArray<unknown>) =>
    links[0] ?? null) as never,
}));
vi.mock(import("../../lib/openPullRequestLink"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOpenPrLink: (() => openPullRequest) as never,
}));

import { render, stubGlobal, type Screen } from "../../../test/render";
import "~/index.css";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentPresentations } from "../../state/presentation";
import { environmentThreadShells } from "../../state/threads";
import { makeThreadFixture } from "../../test-fixtures";
import { AttentionRequestHeader } from "./AttentionCardChrome";
import { AttentionNotificationCoordinator } from "./AttentionNotificationCoordinator";
import { quietAllThreadShellsAtom } from "./useAttentionStack";
import { AttentionNotificationDock, type AttentionTombstone } from "./AttentionNotificationDock";
import type { AttentionEntry } from "./attentionStack";
import { getAnswerDraftStore } from "./attentionStores";

const env = EnvironmentId.make("env-1");
const pullRequest = { number: 42, url: "https://github.com/acme/app/pull/42" };
const openPullRequest = vi.fn();

function inputEntry(threadId: string, title = `Thread ${threadId}`): AttentionEntry {
  return {
    kind: "input",
    key: `${env}:request-${threadId}`,
    environmentId: env,
    threadId: ThreadId.make(threadId),
    requestId: `request-${threadId}`,
    title,
    projectId: ProjectId.make("project-1"),
    waitingSince: "2026-12-01T10:00:00.000Z",
  };
}

function holdEntry(): AttentionEntry {
  return {
    kind: "destructive",
    key: `${env}:hold-1`,
    environmentId: env,
    threadId: ThreadId.make("hold-thread"),
    requestId: "hold-1",
    title: "Clean up disk",
    projectId: ProjectId.make("project-1"),
    waitingSince: "2026-12-01T12:00:00.000Z",
    batch: {
      id: "batch-1",
      shortTitle: "Clean up disk",
      origin: { kind: "manual", device: "MacBook" },
      items: [{ id: "i1", label: "Old caches", sizeBytes: 1024 * 1024 * 1024 }],
    },
  };
}

function startFailureEntry(
  overrides: Partial<Extract<AttentionEntry, { kind: "start_failure" }>> = {},
): AttentionEntry {
  return {
    kind: "start_failure",
    key: `${env}:run-1`,
    environmentId: env,
    threadId: ThreadId.make("b"),
    requestId: "run-1",
    title: "Thread b",
    projectId: ProjectId.make("project-1"),
    waitingSince: "2026-12-01T10:00:00.000Z",
    delivery: "not_sent",
    reason: "Codex is not signed in.",
    ...overrides,
  };
}

/** Each test builds its dock first, which also starts it from clean spies. */
function dock(overrides: Partial<Parameters<typeof AttentionNotificationDock>[0]> = {}) {
  focusWorkstream.mockClear();
  openPullRequest.mockReset();
  return (
    <AttentionNotificationDock
      entries={[inputEntry("a"), inputEntry("b")]}
      surface="dock"
      onOpenThread={vi.fn()}
      onTogglePopout={vi.fn()}
      onHide={vi.fn()}
      {...overrides}
    />
  );
}

/** The card header's thread title; the queue bar's pills carry the same text. */
function titleButton(screen: Screen) {
  return page.elementLocator(
    screen.container.querySelector<HTMLElement>('[data-slot="attention-thread-title"]')!,
  );
}

it("checks snooze only once for the question shared by the dock and pop-out", async () => {
  using _minute = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2026-12-01T10:00");
  using _channel = stubGlobal("BroadcastChannel", undefined);
  const other = EnvironmentId.make("env-2");
  const waiting = makeThreadFixture({ environmentId: env, id: ThreadId.make("waiting") });
  const question = presentThreadShell(env, {
    ...waiting.source,
    pendingRuntimeRequest: {
      kind: "user_input",
      id: RuntimeRequestId.make("question"),
      createdAt: waiting.source.createdAt,
    },
  });
  const unrelated = Array.from({ length: 60 }, (_, index) => {
    const environmentId = index % 2 === 0 ? env : other;
    const thread = makeThreadFixture({ environmentId, id: ThreadId.make(`busy-${index}`) });
    return presentThreadShell(environmentId, { ...thread.source, status: "running" });
  });
  const snoozeReads: ThreadId[] = [];
  const shells = [...unrelated, question].map((shell) => ({
    ...shell,
    get snoozedUntil() {
      snoozeReads.push(shell.id);
      return shell.snoozedUntil;
    },
  }));
  const seeded = { skipInitialRun: true };
  const registry = AtomRegistry.make({
    initialValues: [
      // Keep connection discovery from replacing the seeded shells during the browser clicks.
      [connectionAtomRuntime.layer, Layer.effectContext(Effect.never), seeded],
      [environmentCatalog.catalogValueAtom, { isReady: true, entries: new Map() }, seeded],
      [environmentCatalog.networkStatusValueAtom, "online", seeded],
      [environmentPresentations.presentationsAtom, new Map(), seeded],
      [environmentThreadShells.threadShellsAtom, shells, seeded],
    ],
  });
  try {
    registry.mount(connectionAtomRuntime);
    registry.mount(environmentCatalog.catalogValueAtom);
    registry.mount(environmentCatalog.networkStatusValueAtom);
    registry.mount(environmentPresentations.presentationsAtom);
    registry.mount(environmentThreadShells.threadShellsAtom);
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <AttentionNotificationCoordinator />
      </RegistryContext.Provider>,
    );
    const surfaces = () =>
      Array.from(
        screen.container.querySelectorAll<HTMLElement>('[data-slot="attention-dock"]'),
        (element) => element.dataset.surface,
      );
    expect(surfaces()).toEqual(["dock"]);
    expect(snoozeReads).toEqual([question.id]);
    await screen.getByRole("button", { name: "Pop out" }).click();
    expect(surfaces()).toEqual(["popout"]);
    await screen.getByRole("button", { name: "Dock back" }).click();
    expect(surfaces()).toEqual(["dock"]);
  } finally {
    registry.dispose();
    getAnswerDraftStore().remove(`${env}:waiting:question`);
  }
});

it("shows the first request's card with its identity and question", async () => {
  await using screen = await render(dock());
  await expect.element(screen.getByTestId("input-body")).toHaveTextContent("Question for Thread a");
  await expect.element(titleButton(screen)).toHaveTextContent("Thread a");
  // The favicon leads the header's identity, ahead of the title.
  const header = screen.container.querySelector('[data-slot="attention-header"]')!;
  expect(header.querySelector('[data-testid="project-favicon"]')).not.toBeNull();
  expect(
    header
      .querySelector('[data-testid="project-favicon"]')!
      .compareDocumentPosition(header.querySelector('[data-slot="attention-thread-title"]')!) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

it("opens the question's context from the header, and starts the next question closed", async () => {
  await using screen = await render(dock());
  const body = () => screen.getByTestId("input-body").element().getAttribute("data-context-open");
  const toggle = screen.getByRole("button", { name: "Context", exact: true });
  expect(toggle.element().closest('[data-slot="attention-header"]')).not.toBeNull();
  expect(body()).toBe("false");
  await toggle.click();
  expect(body()).toBe("true");

  // Thread b has no earlier message, so it has no pill to open.
  await screen.getByRole("button", { name: "Thread b", exact: true }).click();
  await expect.element(screen.getByTestId("input-body")).toHaveTextContent("Question for Thread b");
  expect(body()).toBe("false");
  expect(screen.container.querySelector('[data-slot="attention-context-toggle"]')).toBeNull();
});

it("says when each kind of request came in, and offers Context only for a question", async () => {
  for (const entry of [inputEntry("a"), holdEntry(), startFailureEntry()]) {
    await using screen = await render(dock({ entries: [entry] }));
    const time = screen.container.querySelector<HTMLTimeElement>(
      '[data-slot="attention-asked-at"]',
    );
    expect(time?.dateTime).toBe(entry.waitingSince);
    expect(screen.container.querySelector('[data-slot="attention-context-toggle"]') !== null).toBe(
      entry.kind === "input",
    );
  }
});

it("opens the thread from its title and the workstream from its chip", async () => {
  const onOpenThread = vi.fn();
  await using screen = await render(dock({ onOpenThread }));
  await titleButton(screen).click();
  expect(onOpenThread).toHaveBeenCalledWith(expect.objectContaining({ requestId: "request-a" }));

  await screen.getByRole("button", { name: "Focus workstream Dispatcher in sidebar" }).click();
  expect(focusWorkstream).toHaveBeenCalledWith("ws-1");
});

it("shows the linked pull request apart from the title and opens it", async () => {
  await using screen = await render(dock());
  const badge = screen.getByRole("button", { name: "Open pull request #42" });
  await expect.element(badge).toBeVisible();
  await badge.click();
  expect(openPullRequest).toHaveBeenCalledOnce();
  expect(openPullRequest.mock.calls[0]![1]).toBe(pullRequest.url);
});

it("opens the thread after opening its pull request in the right panel, and not otherwise", async () => {
  const onOpenThread = vi.fn();
  await using screen = await render(dock({ onOpenThread }));
  const badge = screen.getByRole("button", { name: "Open pull request #42" });

  openPullRequest.mockReturnValue(true);
  await badge.click();
  expect(onOpenThread).toHaveBeenCalledOnce();
  expect(onOpenThread).toHaveBeenCalledWith(expect.objectContaining({ requestId: "request-a" }));

  // An external, modified or middle click, or in-app opening turned off: the thread stays put.
  onOpenThread.mockClear();
  openPullRequest.mockReturnValue(false);
  await badge.click();
  expect(openPullRequest).toHaveBeenCalledTimes(2);
  expect(onOpenThread).not.toHaveBeenCalled();
});

it("omits the pull request badge when the thread has none", async () => {
  await using screen = await render(dock({ entries: [inputEntry("b")] }));
  expect(screen.container.querySelector('[data-slot="attention-pr-badge"]')).toBeNull();
});

it("puts pop-out, hide and minimize in the header with minimize farthest right", async () => {
  await using screen = await render(dock());
  const controls = [
    ...screen.container.querySelectorAll(
      '[data-slot="attention-popout"], [data-slot="attention-hide"], [data-slot="attention-minimize"]',
    ),
  ].map((element) => element.getAttribute("data-slot"));
  expect(controls).toEqual(["attention-popout", "attention-hide", "attention-minimize"]);
  await expect
    .element(
      screen.getByRole("button", { name: "Hide from notifications (stays pending in thread)" }),
    )
    .toBeVisible();
});

it("hides a request from the stack without answering it", async () => {
  const onHide = vi.fn();
  await using screen = await render(dock({ onHide }));
  await screen
    .getByRole("button", { name: "Hide from notifications (stays pending in thread)" })
    .click();
  expect(onHide).toHaveBeenCalledWith(expect.objectContaining({ requestId: "request-a" }));
});

it("offers Pop out in the dock and Dock back in the pop-out, and nothing when it cannot", async () => {
  await using inDock = await render(dock());
  await expect.element(inDock.getByRole("button", { name: "Pop out" })).toBeVisible();
  const onTogglePopout = vi.fn();
  const onHide = vi.fn();
  await using inPopout = await render(dock({ surface: "popout", onTogglePopout, onHide }));
  await expect.element(inPopout.getByRole("button", { name: "Dock back" })).toBeVisible();
  await inPopout.getByRole("button", { name: "Close pop-out" }).click();
  expect(onTogglePopout).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ requestId: "request-a" }),
  );
  expect(onHide).not.toHaveBeenCalled();
  await using without = await render(dock({ onTogglePopout: undefined }));
  expect(without.container.querySelector('[data-slot="attention-popout"]')).toBeNull();
});

it("toggles pop-out for the shown request", async () => {
  const onTogglePopout = vi.fn();
  await using screen = await render(dock({ onTogglePopout }));
  await screen.getByRole("button", { name: "Pop out" }).click();
  expect(onTogglePopout).toHaveBeenCalledWith(expect.objectContaining({ requestId: "request-a" }));
});

it("minimizes to one row with the waiting count and expands again", async () => {
  await using screen = await render(dock());
  await screen.getByRole("button", { name: "Minimize" }).click();

  const bar = screen.container.querySelector('[data-slot="attention-minimized"]')!;
  expect(bar).not.toBeNull();
  expect(bar.textContent).toContain("Thread a");
  expect(bar.textContent).toContain("Dispatcher");
  expect(bar.textContent).toContain("#42");
  expect(screen.container.querySelector('[data-slot="attention-waiting-count"]')?.textContent).toBe(
    "1 waiting",
  );
  expect(screen.container.querySelector('[data-testid="input-body"]')).toBeNull();

  await screen.getByRole("button", { name: "Expand" }).click();
  await expect.element(screen.getByTestId("input-body")).toBeVisible();
  expect(screen.container.querySelector('[data-slot="attention-minimized"]')).toBeNull();
});

it("counts only the other waiting requests in the minimized bar, and omits the count when none wait", async () => {
  const count = (screen: Screen) =>
    screen.container.querySelector('[data-slot="attention-waiting-count"]');
  await using screen = await render(dock({ entries: [inputEntry("a")] }));
  await screen.getByRole("button", { name: "Minimize" }).click();
  expect(screen.container.querySelector('[data-slot="attention-minimized"]')).not.toBeNull();
  expect(count(screen)).toBeNull();

  await screen.rerender(dock({ entries: [inputEntry("a"), inputEntry("b")] }));
  expect(count(screen)?.textContent).toBe("1 waiting");

  await screen.rerender(dock({ entries: [inputEntry("a"), inputEntry("b"), inputEntry("c")] }));
  expect(count(screen)?.textContent).toBe("2 waiting");

  await screen.rerender(dock({ entries: [inputEntry("a")] }));
  expect(count(screen)).toBeNull();
});

it("keeps the thread title, workstream and pull request clickable while minimized", async () => {
  const onOpenThread = vi.fn();
  await using screen = await render(dock({ onOpenThread }));
  await screen.getByRole("button", { name: "Minimize" }).click();
  const bar = screen.container.querySelector('[data-slot="attention-minimized"]')!;
  expect(bar).not.toBeNull();

  await titleButton(screen).click();
  expect(onOpenThread).toHaveBeenCalledOnce();
  expect(onOpenThread).toHaveBeenCalledWith(expect.objectContaining({ requestId: "request-a" }));

  await screen.getByRole("button", { name: "Focus workstream Dispatcher in sidebar" }).click();
  expect(focusWorkstream).toHaveBeenCalledWith("ws-1");
  expect(onOpenThread).toHaveBeenCalledOnce();

  // The pull request opens in the thread's right panel, so the thread opens with it.
  onOpenThread.mockClear();
  openPullRequest.mockReturnValue(true);
  await screen.getByRole("button", { name: "Open pull request #42" }).click();
  expect(openPullRequest).toHaveBeenCalledOnce();
  expect(openPullRequest.mock.calls[0]![1]).toBe(pullRequest.url);
  expect(onOpenThread).toHaveBeenCalledOnce();
  expect(onOpenThread).toHaveBeenCalledWith(expect.objectContaining({ requestId: "request-a" }));

  onOpenThread.mockClear();
  openPullRequest.mockReturnValue(false);
  await screen.getByRole("button", { name: "Open pull request #42" }).click();
  expect(openPullRequest).toHaveBeenCalledTimes(2);
  expect(onOpenThread).not.toHaveBeenCalled();
});

it("lists every waiting request in the queue bar with a counter, and switches on click", async () => {
  await using screen = await render(
    dock({ entries: [inputEntry("a"), inputEntry("b"), inputEntry("c")] }),
  );
  const counter = () =>
    screen.container.querySelector('[data-slot="attention-queue-counter"]')?.textContent;
  expect(counter()).toBe("1/3");
  expect(screen.container.querySelectorAll('[data-slot="attention-pill"]')).toHaveLength(3);

  await screen.getByRole("button", { name: "Thread c" }).click();
  await expect.element(screen.getByTestId("input-body")).toHaveTextContent("Question for Thread c");
  expect(counter()).toBe("3/3");
});

it("shows no queue bar for a single request", async () => {
  await using screen = await render(dock({ entries: [inputEntry("a")] }));
  expect(screen.container.querySelector('[data-slot="attention-queue"]')).toBeNull();
});

it("pins a destructive hold first in the queue and draws its pill in a quiet rose with a warning mark", async () => {
  await using screen = await render(
    dock({ entries: [holdEntry(), inputEntry("a"), inputEntry("b")] }),
  );
  const pills = [...screen.container.querySelectorAll<HTMLElement>('[data-slot="attention-pill"]')];
  expect(pills.map((pill) => pill.dataset.kind)).toEqual(["destructive", "input", "input"]);

  const hold = pills[0]!;
  expect(hold.className).toContain("border-error/32");
  expect(hold.className).toMatch(/\bbg-error/);
  expect(hold.querySelector('[data-slot="attention-pill-warning"]')).not.toBeNull();
  expect(pills[1]!.className).not.toContain("error");
  expect(pills[1]!.querySelector('[data-slot="attention-pill-warning"]')).toBeNull();
});

it("names batches from one thread and warns when a destructive request is waiting behind a minimized question", async () => {
  const hold = holdEntry();
  if (hold.kind !== "destructive") throw new Error("Missing destructive fixture");
  const other = {
    ...hold,
    key: "env:hold-2",
    requestId: "hold-2",
    batch: { ...hold.batch, id: "batch-2", shortTitle: "Laptop" },
  };
  await using screen = await render(dock({ entries: [hold, other, inputEntry("a")] }));
  expect(
    [...screen.container.querySelectorAll('[data-slot="attention-pill"]')].map(
      (pill) => pill.textContent,
    ),
  ).toEqual(["Clean up disk", "Laptop", "Thread a"]);
  await screen.getByRole("button", { name: "Thread a" }).click();
  await screen.getByRole("button", { name: "Minimize" }).click();
  await expect
    .element(screen.getByRole("img", { name: "Destructive approval pending" }))
    .toBeVisible();
});

it("offers a quick hide on input pills only", async () => {
  const onHide = vi.fn();
  await using screen = await render(
    dock({ entries: [holdEntry(), inputEntry("a"), inputEntry("b")], onHide }),
  );
  expect(screen.container.querySelectorAll('[data-slot="attention-pill-hide"]')).toHaveLength(2);
  // The control appears only while its pill is pointed at.
  await screen.getByRole("button", { name: "Thread b", exact: true }).hover();
  await screen.getByRole("button", { name: "Hide Thread b from notifications" }).click();
  expect(onHide).toHaveBeenCalledWith(expect.objectContaining({ requestId: "request-b" }));
});

it("shows a destructive hold's own card, with the shared header", async () => {
  await using screen = await render(dock({ entries: [holdEntry()] }));
  await expect.element(screen.getByText("DESTRUCTIVE")).toBeVisible();
  expect(
    screen.container.querySelector('[data-slot="attention-header"][data-tone="destructive"]'),
  ).not.toBeNull();
  expect(screen.container.querySelector('[data-testid="input-body"]')).toBeNull();
  await expect.element(screen.getByRole("button", { name: "Approve 1 of 1" })).toBeDisabled();
});

it("says a saved answer did not start the agent, and offers the thread and Dismiss but no resend", async () => {
  const onOpenThread = vi.fn();
  const onHide = vi.fn();
  const entry = startFailureEntry();
  await using screen = await render(dock({ entries: [entry], onOpenThread, onHide }));
  const card = screen.container.querySelector<HTMLElement>('[data-kind="start_failure"]')!;
  expect(card.textContent).toContain("Your answer was saved, but the agent did not start.");
  expect(card.textContent).toContain("Codex is not signed in.");
  expect(
    Array.from(card.querySelectorAll("button"), (button) => button.ariaLabel ?? button.textContent),
  ).toEqual(["Thread b", "Dismiss", "Minimize", "Open thread"]);
  await screen.getByRole("button", { name: "Open thread" }).click();
  expect(onOpenThread).toHaveBeenCalledWith(entry);
  await screen.getByRole("button", { name: "Dismiss" }).click();
  expect(onHide).toHaveBeenCalledWith(entry);
});

it("asks the user to check the thread when the agent may already have the answer", async () => {
  await using screen = await render(
    dock({
      entries: [startFailureEntry({ delivery: "unconfirmed", reason: undefined }), inputEntry("a")],
    }),
  );
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent(
      "Your answer was saved, but the agent did not confirm that it started. Check the thread before sending it again.",
    );
  expect(
    screen.container.querySelector('[data-slot="attention-pill-hide"]')?.getAttribute("aria-label"),
  ).toBe("Dismiss Thread b");
});

it("does not swap the card when a new request arrives, even one that sorts first", async () => {
  await using screen = await render(dock({ entries: [inputEntry("a"), inputEntry("b")] }));
  await expect.element(screen.getByTestId("input-body")).toHaveTextContent("Question for Thread a");

  await screen.rerender(dock({ entries: [holdEntry(), inputEntry("a"), inputEntry("b")] }));
  await expect.element(screen.getByTestId("input-body")).toHaveTextContent("Question for Thread a");
  expect(screen.container.querySelector('[data-slot="attention-queue-counter"]')?.textContent).toBe(
    "2/3",
  );
});

it("advances to the next newer request when the shown one leaves, then falls back to the most recent prior one at the end", async () => {
  const a = inputEntry("a");
  const b = inputEntry("b");
  const c = inputEntry("c");
  const d = inputEntry("d");
  await using screen = await render(dock({ entries: [a, b, c, d] }));
  // Skip a and b, start at c.
  await screen.getByRole("button", { name: "Thread c" }).click();
  await expect.element(screen.getByTestId("input-body")).toHaveTextContent("Question for Thread c");

  // Completing c advances forward to d rather than jumping back to skipped a or b.
  await screen.rerender(dock({ entries: [a, b, d] }));
  await expect.element(screen.getByTestId("input-body")).toHaveTextContent("Question for Thread d");

  // Completing the last entry d has no newer entries left, so it falls back to the most recent prior one (b).
  await screen.rerender(dock({ entries: [a, b] }));
  await expect.element(screen.getByTestId("input-body")).toHaveTextContent("Question for Thread b");

  // Completing b moves to the last remaining prior entry (a).
  await screen.rerender(dock({ entries: [a] }));
  await expect.element(screen.getByTestId("input-body")).toHaveTextContent("Question for Thread a");
});

it("renders nothing when nothing waits", async () => {
  await using screen = await render(dock({ entries: [] }));
  expect(screen.container.querySelector('[data-slot="attention-dock"]')).toBeNull();
});

it("keeps a minimized stack minimized when another request arrives", async () => {
  await using screen = await render(dock({ entries: [inputEntry("a")] }));
  await screen.getByRole("button", { name: "Minimize" }).click();
  await screen.rerender(dock({ entries: [inputEntry("a"), inputEntry("b")] }));
  expect(screen.container.querySelector('[data-slot="attention-minimized"]')).not.toBeNull();
  expect(screen.container.querySelector('[data-slot="attention-waiting-count"]')?.textContent).toBe(
    "1 waiting",
  );
});

it("tells the user a request was answered elsewhere and lets them copy their draft", async () => {
  const writeText = vi.fn(async () => undefined);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const onDismissTombstone = vi.fn();
  const tombstone: AttentionTombstone = {
    key: "env-1:request-z",
    title: "Thread z",
    text: "my half-typed answer",
  };
  try {
    await using screen = await render(
      dock({ entries: [], tombstones: [tombstone], onDismissTombstone }),
    );
    const note = screen.container.querySelector('[data-slot="attention-tombstone"]')!;
    expect(note.textContent).toContain("Answered elsewhere");
    await screen.getByRole("button", { name: "Copy my draft" }).click();
    expect(writeText).toHaveBeenCalledWith("my half-typed answer");
    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();

    await screen.getByRole("button", { name: "Dismiss" }).click();
    expect(onDismissTombstone).toHaveBeenCalledWith("env-1:request-z");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("floats at the bottom right, at the top right for the in-page pop-out, and fills a window of its own", async () => {
  const slot = (screen: { container: HTMLElement }) =>
    screen.container.querySelector<HTMLElement>('[data-slot="attention-dock"]')!.className;
  await using floating = await render(dock());
  expect(slot(floating)).toContain("bottom-4");
  await using top = await render(dock({ layout: "floating-top" }));
  expect(slot(top)).toContain("top-12");
  await using fill = await render(dock({ layout: "fill" }));
  expect(slot(fill)).not.toContain("fixed");
  expect(slot(fill)).toContain("h-full");
});

const LONG_NAME = "A workstream whose name is far longer than any card could show on one line";

/** A minute as `minuteTick` reports it, from a local wall-clock time. */
const minute = (date: Date) => date.toISOString().slice(0, 16);
const asked = new Date(2026, 11, 11, 15, 42);

function useWorkstreamName(name: string): Disposable {
  const previous = workstream.name;
  workstream.name = name;
  return { [Symbol.dispose]: () => void (workstream.name = previous) };
}

function askedEntry(threadId: string, waitingSince: string | null = asked.toISOString()) {
  return { ...inputEntry(threadId), waitingSince };
}

/** The header alone, at a card width. Thread a has a workstream and a pull request; b has neither. */
function header(props: Partial<Parameters<typeof AttentionRequestHeader>[0]> = {}, width = 448) {
  return (
    <div style={{ width }}>
      <AttentionRequestHeader
        entry={askedEntry("a")}
        poppedOut={false}
        onTogglePopout={vi.fn()}
        onHide={vi.fn()}
        onMinimize={vi.fn()}
        onOpenThread={vi.fn()}
        contextToggle={<button data-slot="attention-context-toggle">Context</button>}
        {...props}
      />
    </div>
  );
}

const slot = (screen: Screen, name: string) =>
  screen.container.querySelector<HTMLElement>(`[data-slot="${name}"]`);
const box = (screen: Screen, name: string) => slot(screen, name)!.getBoundingClientRect();

it.each([448, 288])(
  "keeps workstream, Context and time on one row under the controls at %ipx, truncating the workstream",
  async (width) => {
    using _minute = vi
      .spyOn(minuteTick, "getSnapshot")
      .mockReturnValue(minute(new Date(2027, 0, 2, 9, 0)));
    using _workstream = useWorkstreamName(LONG_NAME);
    await using screen = await render(header({}, width));

    const details = slot(screen, "attention-header-details")!;
    expect([...details.children].map((child) => child.getAttribute("data-slot"))).toEqual([
      "attention-workstream",
      "attention-context-toggle",
      "attention-asked-at",
    ]);
    const [chip, context, time, minimize] = [
      box(screen, "attention-workstream"),
      box(screen, "attention-context-toggle"),
      box(screen, "attention-asked-at"),
      box(screen, "attention-minimize"),
    ];
    expect(chip.width).toBeGreaterThan(0);
    expect(chip.right).toBeLessThanOrEqual(context.left);
    expect(context.right).toBeLessThanOrEqual(time.left);
    expect(time.right).toBeCloseTo(minimize.right, 0);
    expect(time.top).toBeGreaterThanOrEqual(minimize.bottom);

    const label = slot(screen, "attention-asked-at")!;
    expect(label.textContent).toBe("Dec 11, 2026, 15:42");
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    expect(time.height).toBeLessThan(24);
    const name = slot(screen, "attention-workstream")!.querySelector(".truncate")!;
    expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
  },
);

it("keeps the time on the right when nothing else is on its row", async () => {
  await using screen = await render(header({ entry: askedEntry("b"), contextToggle: null }));
  expect(slot(screen, "attention-header-details")!.children).toHaveLength(1);
  expect(box(screen, "attention-asked-at").right).toBeCloseTo(
    box(screen, "attention-minimize").right,
    0,
  );
});

it.each([null, "not a date"])("shows no time when the request has %s for one", async (since) => {
  await using screen = await render(header({ entry: askedEntry("b", since), contextToggle: null }));
  expect(slot(screen, "attention-asked-at")).toBeNull();
  // The row goes away with its last item rather than leaving a gap.
  expect(getComputedStyle(slot(screen, "attention-header-details")!).display).toBe("none");
});

it("changes from the time to the date when midnight passes, and gives the full date on hover", async () => {
  let current = minute(new Date(2026, 11, 11, 23, 59));
  const listeners = new Set<() => void>();
  using _minute = vi.spyOn(minuteTick, "getSnapshot").mockImplementation(() => current);
  using _subscribe = vi.spyOn(minuteTick, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  });
  await using screen = await render(header());
  const time = slot(screen, "attention-asked-at") as HTMLTimeElement;
  expect(time.textContent).toBe("15:42");
  expect(time.dateTime).toBe(asked.toISOString());

  current = minute(new Date(2026, 11, 12, 0, 0));
  for (const listener of listeners) listener();
  await expect.poll(() => time.textContent).toBe("Dec 11, 15:42");

  await page.elementLocator(time).hover();
  await expect.element(page.getByText("Asked at 15:42, 11th December 2026")).toBeVisible();
});

it("keeps quietAllThreadShellsAtom stable on streaming-only ticks, retains tag-hidden threads, and skips minuteTick when unsnoozed", async () => {
  const env = EnvironmentId.make("env-quiet-all");
  const visible = makeThreadFixture({
    environmentId: env,
    id: ThreadId.make("visible"),
    title: "Visible",
    runtime: {
      status: "running",
      activeRunId: RunId.make("run-visible"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: null,
      updatedAt: "2026-12-25T11:59:00Z",
    },
  });
  const tagHidden = makeThreadFixture({
    environmentId: env,
    id: ThreadId.make("tag-hidden"),
    title: "Hidden by tag",
  });
  const hiddenSource = { ...tagHidden.source, tags: ["hidden"] };
  let currentShells = [
    { ...visible, source: { ...visible.source, itemCount: 1, visibleItemCount: 1 } },
    { ...tagHidden, source: hiddenSource },
  ];
  const readSpy = vi
    .spyOn(environmentThreadShells.threadShellsAtom, "read")
    .mockImplementation(() => currentShells);
  const seeded = { skipInitialRun: true };
  const registry = AtomRegistry.make({
    initialValues: [
      [connectionAtomRuntime.layer, Layer.effectContext(Effect.never), seeded],
      [environmentCatalog.catalogValueAtom, { isReady: true, entries: new Map() }, seeded],
      [environmentCatalog.networkStatusValueAtom, "online", seeded],
      [environmentPresentations.presentationsAtom, new Map(), seeded],
    ],
  });
  const minuteSpy = vi.spyOn(minuteTick, "subscribe");
  try {
    registry.mount(connectionAtomRuntime);
    registry.mount(environmentCatalog.catalogValueAtom);
    registry.mount(environmentCatalog.networkStatusValueAtom);
    registry.mount(environmentPresentations.presentationsAtom);
    registry.mount(environmentThreadShells.threadShellsAtom);

    const emissions = vi.fn();
    const stop = registry.subscribe(quietAllThreadShellsAtom, emissions);
    try {
      const before = registry.get(quietAllThreadShellsAtom);
      expect(before.map((shell) => shell.id)).toEqual([visible.id, tagHidden.id]);

      // Streaming-only changes on a running shell must not invalidate quietAllThreadShellsAtom.
      currentShells = [
        {
          ...visible,
          source: {
            ...visible.source,
            itemCount: 4,
            visibleItemCount: 4,
            updatedAt: DateTime.makeUnsafe("2026-12-25T12:00:00Z"),
          },
        },
        { ...tagHidden, source: hiddenSource },
      ];
      registry.refresh(environmentThreadShells.threadShellsAtom);
      expect(registry.get(quietAllThreadShellsAtom)).toBe(before);
      expect(emissions).not.toHaveBeenCalled();

      // Timestamp updates on a non-running shell (e.g. failure-edge updatedAt) must propagate.
      currentShells = [
        currentShells[0]!,
        {
          ...tagHidden,
          source: {
            ...hiddenSource,
            updatedAt: DateTime.makeUnsafe("2026-12-25T12:05:00Z"),
          },
        },
      ];
      registry.refresh(environmentThreadShells.threadShellsAtom);
      expect(emissions).toHaveBeenCalledTimes(1);
      expect(
        DateTime.toEpochMillis(registry.get(quietAllThreadShellsAtom)[1]!.source.updatedAt),
      ).toBe(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-25T12:05:00Z")));

      // Non-streaming changes (e.g. title rename) still propagate through quietAllThreadShellsAtom.
      currentShells = [
        {
          ...visible,
          title: "Renamed",
          source: { ...visible.source, title: "Renamed" },
        },
        currentShells[1]!,
      ];
      registry.refresh(environmentThreadShells.threadShellsAtom);
      expect(emissions).toHaveBeenCalledTimes(2);
      expect(registry.get(quietAllThreadShellsAtom)[0]?.title).toBe("Renamed");

      // Mounting coordinator with no snoozed shells must not subscribe to minuteTick.
      minuteSpy.mockClear();
      await using _screen = await render(
        <RegistryContext.Provider value={registry}>
          <AttentionNotificationCoordinator />
        </RegistryContext.Provider>,
      );
      expect(minuteSpy).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  } finally {
    readSpy.mockRestore();
    minuteSpy.mockRestore();
    registry.dispose();
  }
});
