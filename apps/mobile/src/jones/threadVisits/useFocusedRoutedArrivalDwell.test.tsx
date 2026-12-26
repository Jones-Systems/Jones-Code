/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { RegistryContext, useAtomMount } from "@effect/atom-react";
import {
  personalThreadKey,
  type PersonalRoutedArrivalRef,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { appThreadOpens, claimThreadOpen } from "@t3tools/client-runtime/state/thread-search";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { createMobileThreadVisitTracker } from "./tracker";
import { useFocusedRoutedArrivalDwell } from "./useFocusedRoutedArrivalDwell";

const mocks = vi.hoisted(() => ({
  active: true,
  appStateListeners: new Set<() => void>(),
  acknowledgeRouted: vi.fn(async (_arrivals: readonly PersonalRoutedArrivalRef[]) => ({
    accepted: true,
  })),
}));
vi.mock("../../connection/catalog", () => ({
  environmentCatalog: { sessionGenerationAtom: () => generation },
}));
vi.mock("../../features/workstreams/usePersonalMobileBinding", () => ({
  usePersonalMobileBinding: () => ({ binding, state }),
}));
vi.mock("../../lib/appState", () => ({
  isAppActive: () => mocks.active,
  subscribeAppState: (listener: () => void) => {
    mocks.appStateListeners.add(listener);
    return () => mocks.appStateListeners.delete(listener);
  },
}));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [ref] }) }));

const environmentId = EnvironmentId.make("mobile-routed-dwell");
const threadId = ThreadId.make("recently-visited");
const ref = { environmentId, threadId };
const routedAt = "2026-12-05T20:00:00.000Z";
const arrival = { threadId, routedAt, revision: 3, workstreamId: "delivery" };
const state: PersonalWorkstreamsState = {
  workstreams: [],
  environments: [],
  assignmentsByThreadKey: new Map(),
  pendingThreadKeys: new Set(),
  routedUnseenByThreadKey: new Map([[personalThreadKey({ environmentId, id: threadId }), arrival]]),
  canCreate: false,
};
const binding = { controller: { acknowledgeRouted: mocks.acknowledgeRouted } };
const generation = Atom.make(0);

function setup() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: Date.parse(routedAt) });
  mocks.active = true;
  mocks.acknowledgeRouted.mockClear();
  claimThreadOpen(environmentId, threadId, Date.parse(routedAt));
  const registry = AtomRegistry.make();
  const root = createRoot(document.createElement("div"));
  const visit = vi.fn(() => Effect.void);
  const shell = Atom.make({
    environmentId,
    id: threadId,
    updatedAt: routedAt,
    lastVisitedAt: routedAt,
    latestRun: null,
    wokeAt: null,
  });
  const visitTracker = createMobileThreadVisitTracker({
    threadOpens: appThreadOpens,
    threadShellAtom: () => shell,
    sessionGenerationAtom: () => generation,
    visit: { label: "visited-thread", run: visit },
  });

  function Detail({ focused }: { readonly focused: boolean }) {
    useAtomMount(visitTracker(focused && mocks.active ? ref : null));
    useFocusedRoutedArrivalDwell(ref, focused);
    return null;
  }
  const render = (focused = true) => {
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <Detail focused={focused} />
        </RegistryContext.Provider>,
      ),
    );
  };
  return {
    render,
    advance: (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms)),
    visit,
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("acknowledges exactly after three focused seconds even if the visit watermark is already current", async () => {
  using detail = setup();
  detail.render();
  await detail.advance(2_999);
  expect(mocks.acknowledgeRouted).not.toHaveBeenCalled();
  await detail.advance(1);
  expect(mocks.acknowledgeRouted.mock.calls).toEqual([[[{ environmentId, ...arrival }]]]);
  expect(detail.visit).not.toHaveBeenCalled();
  await detail.advance(6_000);
  expect(mocks.acknowledgeRouted).toHaveBeenCalledTimes(1);
});

it("cancels when the thread screen unmounts before three seconds", async () => {
  {
    using detail = setup();
    detail.render();
    await detail.advance(2_999);
  }
  await vi.advanceTimersByTimeAsync(3_000);
  expect(mocks.acknowledgeRouted).not.toHaveBeenCalled();
});

function setAppActive(active: boolean) {
  mocks.active = active;
  for (const listener of mocks.appStateListeners) listener();
}

it.each(["blur", "background"] as const)("starts a fresh dwell after %s", async (loss) => {
  using detail = setup();
  detail.render();
  await detail.advance(2_000);
  if (loss === "background") setAppActive(false);
  else detail.render(false);
  await detail.advance(3_000);
  expect(mocks.acknowledgeRouted).not.toHaveBeenCalled();

  if (loss === "background") setAppActive(true);
  else detail.render();
  await detail.advance(2_999);
  expect(mocks.acknowledgeRouted).not.toHaveBeenCalled();
  await detail.advance(1);
  expect(mocks.acknowledgeRouted).toHaveBeenCalledTimes(1);
});
