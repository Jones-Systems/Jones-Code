/* oxlint-disable t3code/no-mock-soup-in-tests -- drives the real pane around a stand-in chat */
import "~/index.css";

import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { pausableAtom, usePausedWhileHeld } from "../../state/threadUpdateHold";
import { act, fakeTimers, render } from "../../../test/render";
import {
  CATCH_UP_AFTER_MS,
  HELD_CHECKS_PAUSE_DELAY_MS,
  useCheckoutCatchUp,
} from "./heldPaneChecks";
import { PopoutThreadBody, type usePopoutThreadController } from "./PopoutThreadPane";

const POLL_MS = 1_000;

const harness = vi.hoisted(() => ({
  polls: 0,
  open: 0,
  refreshes: [] as unknown[],
  Chat: (() => null) as () => React.ReactNode,
}));

vi.mock("../../components/ChatView", () => ({ default: () => <harness.Chat /> }));
vi.mock("../../components/ThreadRouteView", () => ({ useOpenThreadFamily: () => undefined }));
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useThreadStatus: () => "live",
}));
vi.mock("../../state/vcs", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../state/vcs")>();
  return {
    ...original,
    vcsEnvironment: {
      ...original.vcsEnvironment,
      refreshStatus: {
        label: "test:refresh-status",
        run: (_registry: unknown, input: unknown) =>
          Effect.sync(() => void harness.refreshes.push(input)),
      },
    },
  };
});

const threadRef = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("pane-thread"));

// Stands in for the Git status, repository and local server subscriptions of the real chat.
const checkAtom = Atom.make((get) => {
  harness.open += 1;
  const timer = setInterval(() => get.setSelf(++harness.polls), POLL_MS);
  get.addFinalizer(() => {
    harness.open -= 1;
    clearInterval(timer);
  });
  return ++harness.polls;
});

harness.Chat = function Chat() {
  const value = useAtomValue(usePausedWhileHeld(checkAtom, threadRef));
  // Two readers of one checkout share its catch-up.
  useCheckoutCatchUp(threadRef.environmentId, "/repo", threadRef);
  useCheckoutCatchUp(threadRef.environmentId, "/repo", threadRef);
  return (
    <>
      <p data-testid="check">{value}</p>
      <textarea aria-label="Draft" />
    </>
  );
};

type Shell = Partial<NonNullable<ReturnType<typeof usePopoutThreadController>["shell"]>>;
const running = { runtime: { status: "running" }, hasPendingApprovals: false } as unknown as Shell;

function Pane(props: { readonly shell: Shell }) {
  const controller = {
    shell: props.shell,
    live: true,
    renderState: "ready",
    panel: {},
    mountDetails: () => undefined,
  } as unknown as ReturnType<typeof usePopoutThreadController>;
  return (
    <PopoutThreadBody
      slot="left"
      threadRef={threadRef}
      controller={controller}
      drop={{ dropThread: () => undefined, dropWorkstream: () => undefined } as never}
    />
  );
}

async function openPane(shell: Shell) {
  Object.assign(harness, { polls: 0, open: 0, refreshes: [] });
  const registry = AtomRegistry.make();
  onTestFinished(() => registry.dispose());
  const ui = (next: Shell) => (
    <RegistryContext.Provider value={registry}>
      <button type="button">Elsewhere</button>
      <Pane shell={next} />
    </RegistryContext.Provider>
  );
  const screen = await render(ui(shell), { router: "/" });
  return Object.assign(screen, { update: (next: Shell) => screen.rerender(ui(next)) });
}

const pollsOver = async (ms: number) => {
  const before = harness.polls;
  await act(() => vi.advanceTimersByTimeAsync(ms));
  return harness.polls - before;
};

async function waitUntilPaused() {
  expect(await pollsOver(HELD_CHECKS_PAUSE_DELAY_MS - 1)).toBeGreaterThan(0);
  expect(harness.open).toBe(1);
  await pollsOver(1);
  expect(harness.open).toBe(0);
}

/** Browser actions advance the fake clock while they settle, so the hold may already have begun. */
async function waitUntilPausedAfterAction() {
  expect(harness.open).toBe(1);
  await pollsOver(HELD_CHECKS_PAUSE_DELAY_MS);
  expect(harness.open).toBe(0);
}

describe("a held pane's background checks", () => {
  it("stop while nobody attends to it, and resume with one refresh on hover", async () => {
    using _timers = fakeTimers();
    await using screen = await openPane(running);
    expect(harness.open).toBe(1);
    await waitUntilPaused();
    expect(await pollsOver(CATCH_UP_AFTER_MS)).toBe(0);
    expect(harness.refreshes).toEqual([]);

    const before = harness.polls;
    await userEvent.hover(screen.getByTestId("check"));
    await expect.poll(() => harness.open).toBe(1);
    // It read at once, before any poll interval passed.
    expect(harness.polls).toBe(before + 1);
    await expect.element(screen.getByTestId("check")).toHaveTextContent(String(before + 1));
    expect(harness.refreshes).toEqual([
      { environmentId: "env", input: { cwd: "/repo", omitResult: true } },
    ]);
    expect(await pollsOver(HELD_CHECKS_PAUSE_DELAY_MS * 2)).toBe(20);

    // A short pause resubscribes without another refresh.
    await userEvent.hover(screen.getByRole("button", { name: "Elsewhere" }));
    await waitUntilPausedAfterAction();
    await userEvent.hover(screen.getByTestId("check"));
    await expect.poll(() => harness.open).toBe(1);
    expect(harness.refreshes).toHaveLength(1);
  });

  it("resume on focus and keep the unsent draft", async () => {
    using _timers = fakeTimers();
    await using screen = await openPane(running);
    const draft = screen.getByRole("textbox", { name: "Draft" });
    await userEvent.fill(draft, "not sent yet");
    await userEvent.click(screen.getByRole("button", { name: "Elsewhere" }));
    await waitUntilPausedAfterAction();
    await expect.element(draft).toHaveValue("not sent yet");

    await act(() => (draft.element() as HTMLTextAreaElement).focus());
    await expect.poll(() => harness.open).toBe(1);
    await expect.element(draft).toHaveValue("not sent yet");
  });

  it.each([
    ["an approval", { ...running, hasPendingApprovals: true }],
    ["a question", { ...running, hasPendingUserInput: true }],
    ["a finished turn", { ...running, runtime: { status: "idle" } } as unknown as Shell],
  ])("resume for %s without a hover", async (_name, next) => {
    using _timers = fakeTimers();
    await using screen = await openPane(running);
    await waitUntilPaused();
    await screen.update(next);
    expect(harness.open).toBe(1);
    expect(await pollsOver(HELD_CHECKS_PAUSE_DELAY_MS * 2)).toBe(20);
  });
});

const INTERVAL_MS = 30_000;

/** A check that counts its polls, and polls only while something reads it. */
function polledCheck(options: { readonly loadsAfterMs?: number } = {}) {
  const counts = { polls: 0, subscriptions: 0, open: 0 };
  const source = Atom.make<AsyncResult.AsyncResult<number>>((get) => {
    counts.subscriptions += 1;
    counts.open += 1;
    const poll = () => {
      counts.polls += 1;
      get.setSelf(AsyncResult.success(counts.polls, { waiting: true }));
    };
    const first = setTimeout(poll, options.loadsAfterMs ?? 0);
    const interval = setInterval(poll, INTERVAL_MS);
    get.addFinalizer(() => {
      counts.open -= 1;
      clearTimeout(first);
      clearInterval(interval);
    });
    return AsyncResult.initial(true);
  });
  return { counts, source };
}

function checkReader(source: Atom.Atom<AsyncResult.AsyncResult<number>>) {
  const registry = AtomRegistry.make();
  onTestFinished(() => registry.dispose());
  const paused = Atom.make<string | null>(null);
  registry.mount(paused);
  const atom = pausableAtom(paused, "thread", source);
  const shown: Array<number | null> = [];
  registry.subscribe(atom, (result) => shown.push(AsyncResult.getOrElse(result, () => null)), {
    immediate: true,
  });
  return {
    registry,
    shown,
    value: () => AsyncResult.getOrElse(registry.get(atom), () => null),
    pause: (threadKey: string | null) => registry.set(paused, threadKey),
  };
}

describe("a pausable check", () => {
  it("stops polling while paused and reads again at once after", async () => {
    using _timers = fakeTimers();
    const { counts, source } = polledCheck();
    const { pause, value, shown } = checkReader(source);
    vi.advanceTimersByTime(INTERVAL_MS * 20);
    expect(counts).toEqual({ polls: 21, subscriptions: 1, open: 1 });

    pause("thread");
    // The registry drops an unread check in its own task.
    await expect.poll(() => counts.open).toBe(0);
    vi.advanceTimersByTime(INTERVAL_MS * 20);
    expect(counts).toEqual({ polls: 21, subscriptions: 1, open: 0 });
    expect(value()).toBe(21);

    pause(null);
    vi.advanceTimersByTime(0);
    expect(counts).toEqual({ polls: 22, subscriptions: 2, open: 1 });
    expect(value()).toBe(22);
    // Never blank in between.
    expect(shown.slice(1)).not.toContain(null);

    vi.advanceTimersByTime(INTERVAL_MS);
    expect(value()).toBe(23);
    pause("thread");
    await expect.poll(() => counts.open).toBe(0);
    vi.advanceTimersByTime(INTERVAL_MS * 5);
    expect(counts).toEqual({ polls: 23, subscriptions: 2, open: 0 });
  });

  it("loads a check that opens paused, then pauses it", async () => {
    using _timers = fakeTimers();
    const { counts, source } = polledCheck({ loadsAfterMs: 500 });
    const { pause, value } = checkReader(source);
    pause("thread");
    expect(value()).toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    expect(value()).toBe(1);
    await expect.poll(() => counts.open).toBe(0);
    vi.advanceTimersByTime(INTERVAL_MS * 10);
    expect(counts).toEqual({ polls: 1, subscriptions: 1, open: 0 });
  });

  it("leaves the check running for another reader, and catches up from it", () => {
    using _timers = fakeTimers();
    const { counts, source } = polledCheck();
    const { pause, registry, value } = checkReader(source);
    vi.advanceTimersByTime(0);
    const stopMainChat = registry.mount(source);
    pause("thread");
    vi.advanceTimersByTime(INTERVAL_MS * 3);
    expect(counts).toEqual({ polls: 4, subscriptions: 1, open: 1 });
    expect(value()).toBe(1);

    pause(null);
    expect(value()).toBe(4);
    stopMainChat();
    expect(counts.open).toBe(1);
  });

  it("does not pause another thread's checks", () => {
    using _timers = fakeTimers();
    const { counts, source } = polledCheck();
    const { pause } = checkReader(source);
    pause("side-chat");
    vi.advanceTimersByTime(INTERVAL_MS * 3);
    expect(counts).toEqual({ polls: 4, subscriptions: 1, open: 1 });
  });
});
