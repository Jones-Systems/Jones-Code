/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { act, render as renderTest, type Screen, fakeTimers } from "../../../test/render";

import { RegistryContext } from "@effect/atom-react";
import { expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { claimThreadOpen } from "@t3tools/client-runtime/state/thread-search";
import {
  personalThreadKey,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { makeThreadFixture } from "../../test-fixtures";
import { useUiStateStore } from "../../uiStateStore";
import type { SidebarThreadSummary } from "../../types";

const state = vi.hoisted(() => ({
  thread: null as SidebarThreadSummary | null,
  visit: vi.fn(),
  acknowledgeRouted: vi.fn(),
}));
vi.mock(
  import("../../state/workstreamsPersonal"),
  () =>
    ({
      personalWorkstreamsController: {
        get state() {
          return workstreams;
        },
        acknowledgeRouted: state.acknowledgeRouted,
      },
    }) as never,
);
vi.mock(import("../../state/entities"), () => ({ useThreadShell: () => state.thread }) as never);
vi.mock(import("../../state/threads"), () => ({ threadEnvironment: { visit: {} } }) as never);
vi.mock(
  import("../../state/use-atom-command"),
  () => ({ useAtomCommand: () => state.visit }) as never,
);
vi.mock(
  import("../../connection/catalog"),
  () =>
    ({
      environmentCatalog: {
        sessionGenerationAtom: (environmentId: string) => sessionGeneration(environmentId),
      },
    }) as never,
);
// The HTML preview theme mount rides along with the watermark wrapper; these tests exercise only the dwell leaf.
vi.mock(
  import("../../hooks/useHtmlRenderTheme"),
  () => ({ useThreadHtmlPreviewTheme: () => undefined }) as never,
);
import { ThreadVisitWatermark } from "../../components/chat/ThreadVisitWatermark";

// Each test's registry owns the connection sessions its environments have seen.
const sessionGeneration = Atom.family((_environmentId: string) =>
  Atom.make(0).pipe(Atom.keepAlive),
);
// Kept alive so an arrival published before the view mounts survives until its first subscriber.
const workstreams = Atom.make<PersonalWorkstreamsState>({
  workstreams: [],
  environments: [],
  assignmentsByThreadKey: new Map(),
  pendingThreadKeys: new Set<string>(),
  canCreate: false,
}).pipe(Atom.keepAlive);

const updatedAt = "2026-10-17T12:00:00.000Z";
const thread = makeThreadFixture({
  id: ThreadId.make("viewed"),
  environmentId: EnvironmentId.make("first"),
  updatedAt,
  lastVisitedAt: "2026-10-17T11:00:00.000Z",
});
const routedThread = { ...thread, id: ThreadId.make("routed-viewed"), lastVisitedAt: updatedAt };
const arrival = {
  threadId: routedThread.id,
  workstreamId: "routed-to",
  revision: 2,
  routedAt: updatedAt,
};
const publishRoutedArrival = async () =>
  await act(() =>
    registry.update(workstreams, (current) => ({
      ...current,
      routedUnseenByThreadKey: new Map([[personalThreadKey(routedThread), arrival]]),
    })),
  );
let root: Screen;
let registry = AtomRegistry.make();
const render = async (next = thread) =>
  await act(async () => {
    state.thread = next;
    await root.rerender(
      <RegistryContext.Provider value={registry}>
        <ThreadVisitWatermark threadRef={scopeThreadRef(next.environmentId, next.id)} />
      </RegistryContext.Provider>,
    );
  });
const advance = async (ms: number) => await act(async () => vi.advanceTimersByTime(ms));
const reconnect = async (environmentId: EnvironmentId) =>
  await act(async () =>
    registry.update(sessionGeneration(environmentId), (generation) => generation + 1),
  );
async function setupTest(): Promise<AsyncDisposable> {
  let testTimers: Disposable | undefined;
  let initialized = false;
  async function cleanup() {
    const screen = initialized ? root : undefined;
    try {
      await act(async () => screen?.unmount());
    } finally {
      try {
        await screen?.[Symbol.asyncDispose]();
      } finally {
        registry.dispose();
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        testTimers?.[Symbol.dispose]();
      }
    }
  }
  try {
    testTimers = fakeTimers();
    vi.setSystemTime(new Date(updatedAt));
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    state.visit.mockReset().mockResolvedValue(AsyncResult.success(undefined));
    state.acknowledgeRouted.mockReset().mockResolvedValue({ accepted: true });
    useUiStateStore.setState({ threadLastVisitedAtById: {} });
    registry = AtomRegistry.make();
    root = await renderTest(null, { container: document.createElement("div"), router: false });
    initialized = true;

    return { [Symbol.asyncDispose]: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

it("does not acknowledge a routed arrival when navigating away before three seconds", async () => {
  await using _fixture = await setupTest();
  await publishRoutedArrival();
  await render(routedThread);
  await advance(2999);
  await render({ ...routedThread, id: ThreadId.make("after-quick-tap") });
  await advance(3000);
  expect(state.acknowledgeRouted).not.toHaveBeenCalled();
});

it("starts a new focused dwell when an arrival appears on an already read thread", async () => {
  await using _fixture = await setupTest();
  await render(routedThread);
  await advance(4000);
  await publishRoutedArrival();
  await advance(2999);
  expect(state.acknowledgeRouted).not.toHaveBeenCalled();
  await advance(1);
  expect(state.acknowledgeRouted).toHaveBeenCalledExactlyOnceWith([
    { environmentId: thread.environmentId, ...arrival },
  ]);
  expect(state.visit).not.toHaveBeenCalled();
});

it("restarts the routed dwell after hiding or blurring the thread view", async () => {
  await using _fixture = await setupTest();
  await publishRoutedArrival();
  await render(routedThread);
  await advance(2000);
  const visibility = vi.spyOn(document, "visibilityState", "get");
  visibility.mockReturnValue("hidden");
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  await advance(3000);
  visibility.mockReturnValue("visible");
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  await advance(2000);
  await act(() => window.dispatchEvent(new Event("blur")));
  await advance(3000);
  await act(() => window.dispatchEvent(new Event("focus")));
  await advance(2999);
  expect(state.acknowledgeRouted).not.toHaveBeenCalled();
  await advance(1);
  expect(state.acknowledgeRouted).toHaveBeenCalledOnce();
});

it("waits until 3000 continuous visible milliseconds before dispatching the visit", async () => {
  await using _fixture = await setupTest();
  await render();
  await advance(2999);
  expect(state.visit).not.toHaveBeenCalled();
  await advance(1);
  expect(state.visit).toHaveBeenCalledExactlyOnceWith({
    environmentId: thread.environmentId,
    input: { threadId: thread.id, visitedAt: updatedAt, opened: true },
  });
});
it("cancels rapid navigation and gives the same thread ID in another environment a fresh dwell", async () => {
  await using _fixture = await setupTest();
  await render();
  await advance(2000);
  const next = { ...thread, environmentId: EnvironmentId.make("second") };
  await render(next);
  await advance(2999);
  expect(state.visit).not.toHaveBeenCalled();
  await advance(1);
  expect(state.visit).toHaveBeenCalledExactlyOnceWith({
    environmentId: next.environmentId,
    input: { threadId: next.id, visitedAt: updatedAt, opened: true },
  });
});
it("does not restart initial dwell for streaming updates and dispatches the newest watermark", async () => {
  await using _fixture = await setupTest();
  // An earlier open already sent this thread's open, so its visit is a plain watermark advance.
  claimThreadOpen(thread.environmentId, thread.id, Date.parse(updatedAt));
  await render();
  await advance(1000);
  await render({ ...thread, updatedAt: "2026-10-17T12:00:01.000Z" });
  await advance(1000);
  await render({ ...thread, updatedAt: "2026-10-17T12:00:02.000Z" });
  await advance(1000);
  expect(state.visit).toHaveBeenCalledExactlyOnceWith({
    environmentId: thread.environmentId,
    input: { threadId: thread.id, visitedAt: "2026-10-17T12:00:02.000Z" },
  });
});
it("cancels hidden or unfocused viewing and starts a fresh foreground dwell", async () => {
  await using _fixture = await setupTest();
  await render();
  await advance(2000);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  await advance(5000);
  expect(state.visit).not.toHaveBeenCalled();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  await advance(2000);
  await act(async () => window.dispatchEvent(new Event("blur")));
  await advance(5000);
  expect(state.visit).not.toHaveBeenCalled();
  await act(async () => window.dispatchEvent(new Event("focus")));
  await advance(2999);
  expect(state.visit).not.toHaveBeenCalled();
  await advance(1);
  expect(state.visit).toHaveBeenCalledTimes(1);
});
it("applies the same dwell to older servers' local watermark", async () => {
  await using _fixture = await setupTest();
  const legacyThread = { ...thread };
  delete legacyThread.lastVisitedAt;
  await render(legacyThread);
  const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  await advance(2999);
  expect(useUiStateStore.getState().threadLastVisitedAtById[key]).toBeUndefined();
  await advance(1);
  expect(useUiStateStore.getState().threadLastVisitedAtById[key]).toBe(updatedAt);
  expect(state.visit).not.toHaveBeenCalled();
});
it("retries a rejected visit, with its open, once after the session reconnects", async () => {
  await using _fixture = await setupTest();
  // A thread no earlier case opened, so its first visit carries the open.
  const reconnected = { ...thread, id: ThreadId.make("reconnected") };
  const streamed = "2026-10-17T12:00:01.000Z";
  state.visit.mockResolvedValueOnce(AsyncResult.failure(Cause.fail("disconnected")));
  await render(reconnected);
  await advance(3000);
  await render({ ...reconnected, updatedAt: streamed });
  await advance(30_000);
  expect(state.visit).toHaveBeenCalledTimes(1);
  await reconnect(reconnected.environmentId);
  await reconnect(reconnected.environmentId);
  await advance(30_000);
  expect(state.visit.mock.calls).toEqual([
    [
      {
        environmentId: reconnected.environmentId,
        input: { threadId: reconnected.id, visitedAt: updatedAt, opened: true },
      },
    ],
    [
      {
        environmentId: reconnected.environmentId,
        input: { threadId: reconnected.id, visitedAt: streamed, opened: true },
      },
    ],
  ]);
});
