/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { SidebarProfilesConnection } from "@t3tools/client-runtime/jones/sidebarProfiles";
import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PutPersonalWorkstreamInput } from "@t3tools/contracts/jones/workstreamsPersonal";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { HistorySwipeNavigation } from "~/components/HistorySwipeNavigation";
import "~/index.css";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "~/components/Sidebar.logic";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  addFakeThread,
  answerRpc,
  deferFakeSends,
  ENVIRONMENT_ID,
  PROJECT_ID,
  installFakeEnvironment,
  refreshFakeShell,
  threadWithHistory,
  threadWithQuestion,
  updateFakeServerConfig,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../../test/render";
import {
  fakeProfile,
  fakeProfileServer,
  fakeWorkstreams,
} from "../sidebarProfiles/fakeProfiles.test-support";
import { readActiveSidebarProfile, selectSidebarProfile } from "../sidebarProfiles/state";

const observed = vi.hoisted(() => ({ rows: vi.fn(), advanceOwners: 0 }));
vi.mock(import("~/components/sidebar/SidebarThreadRow"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    NonSortableThreadRow: (props: Parameters<typeof actual.NonSortableThreadRow>[0]) => {
      observed.rows(props.thread.id);
      return <actual.NonSortableThreadRow {...props} />;
    },
  };
});
vi.mock(import("~/advanceToNextThread"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    registerAdvanceToNextThread: (
      handler: Parameters<typeof actual.registerAdvanceToNextThread>[0],
    ) => {
      observed.advanceOwners++;
      const release = actual.registerAdvanceToNextThread(handler);
      return () => {
        observed.advanceOwners--;
        release();
      };
    },
  };
});

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/jones/hostStatus/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+shift+]", command: "thread.next" },
    { key: "mod+shift+[", command: "thread.previous" },
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+3", command: "thread.jump.3" },
    { key: "mod+shift+9", command: "thread.jump.4" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

it("never shows thread jump hints on Command hold and ignores Command+number thread jumps even with saved keybindings", async () => {
  const threads = [
    threadWithHistory("thread-1", 1),
    threadWithHistory("thread-2", 1),
    threadWithHistory("thread-3", 1),
    threadWithHistory("thread-4", 1),
  ];
  using _environment = installFakeEnvironment(threads);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("jump-policy-draft");
  const draftStore = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => draftStore.clearDraftThread(draftId) };
  draftStore.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("jump-policy-draft-thread"),
  });
  draftStore.setPrompt(draftId, "Draft without jump hint");

  await page.viewport(1400, 900);
  const startPath = `/${ENVIRONMENT_ID}/${threads[0]!.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [startPath] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await expect.element(page.getByText("Thread thread-4").first()).toBeVisible();
  await expect.element(page.getByTestId("sidebar-draft-row")).toBeVisible();

  {
    using _timers = fakeTimers();
    await userEvent.keyboard("{Meta>}");
    try {
      await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS * 3));
      expect(document.querySelectorAll("[data-jump-hint]")).toHaveLength(0);
    } finally {
      await userEvent.keyboard("{/Meta}");
    }
  }

  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  await userEvent.keyboard("{Meta>}1{/Meta}");
  await userEvent.keyboard("{Meta>}2{/Meta}");
  await userEvent.keyboard("{Meta>}3{/Meta}");
  await userEvent.keyboard("{Meta>}{Shift>}9{/Shift}{/Meta}");
  expect(router.history.location.pathname).toBe(startPath);

  await userEvent.keyboard("{Meta>}{Shift>}]{/Shift}{/Meta}");
  await vi.waitFor(() =>
    expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threads[1]!.id}`),
  );
});

const PINNED_AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
const LATER = DateTime.makeUnsafe("2099-01-01T00:00:00.000Z");
const named = (id: string, title: string, change: Partial<FakeThread> = {}): FakeThread => ({
  ...threadWithHistory(id, 1),
  title,
  ...change,
});
const OPEN = named("t-open", "Loose open thread");
const ROSTER: readonly FakeThread[] = [
  OPEN,
  named("t-work", "Work loose"),
  named("t-work-pin", "Work pinned", { pinnedAt: PINNED_AT }),
  named("t-work-settled", "Work settled", { settled: true }),
  named("t-work-snoozed", "Work snoozed", { snoozedUntil: LATER }),
  named("t-release", "Release task"),
  named("t-home", "Home loose"),
  named("t-home-settled", "Home settled", { settled: true }),
  named("t-garden", "Garden task"),
];
const PROFILES = [fakeProfile("work", "Work", "a0"), fakeProfile("home", "Home", "a1")];
const PROFILE_OWNER = EnvironmentId.make("work-profile-owner");
const {
  bindSidebarProfiles,
  readSidebarProfiles,
  SELECTED_SIDEBAR_PROFILE_KEY,
  sidebarProfilesController,
} = await import("../sidebarProfiles/state");
const SEED = {
  profiles: PROFILES,
  workstreams: { release: "work", garden: "home" },
  threads: {
    "t-work": "work",
    "t-work-pin": "work",
    "t-work-settled": "work",
    "t-work-snoozed": "work",
    "t-home": "home",
    "t-home-settled": "home",
  },
};

/** The whole app on one fake environment that stores profiles. */
async function openApp(options: {
  readonly profilesReady?: Promise<void>;
  readonly putProfiles?: ReturnType<typeof fakeProfileServer>["put"];
  readonly workstreamsReady?: Promise<void>;
  readonly server: ReturnType<typeof fakeProfileServer>;
  readonly threads?: readonly FakeThread[];
  readonly workstreams?: Parameters<typeof fakeWorkstreams>[1];
  readonly supported?: boolean;
}) {
  const threads = options.threads ?? ROSTER;
  const resources = new DisposableStack();
  localStorage.clear();
  selectSidebarProfile(null);
  // A set workspace default, so a send does not wait for the project's own file.
  resources.use(installFakeEnvironment(threads, { settings: { defaultThreadEnvMode: "local" } }));
  resources.use(
    answerRpc("sidebarProfiles.subscribe", () =>
      Stream.unwrap(
        Effect.promise(async () => {
          await options.profilesReady;
          return options.server.subscribe();
        }),
      ),
    ),
  );
  resources.use(answerRpc("sidebarProfiles.put", options.putProfiles ?? options.server.put));
  resources.use(
    answerRpc("workstreamsPersonal.subscribe", () =>
      Stream.concat(
        Stream.fromEffect(
          Effect.promise(async () => {
            await options.workstreamsReady;
            return fakeWorkstreams(
              ENVIRONMENT_ID,
              options.workstreams ?? [
                { id: "release", name: "Release", threads: ["t-release"] },
                { id: "garden", name: "Garden", threads: ["t-garden"] },
              ],
            );
          }),
        ),
        Stream.never,
      ),
    ),
  );
  resources.use(
    answerRpc("workstreamsPersonal.put", ({ workstream }: PutPersonalWorkstreamInput) =>
      Effect.succeed({ outcome: "applied", workstream, sequence: 2 }),
    ),
  );
  resources.use(vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel"));
  await updateFakeServerConfig((config) => ({
    ...config,
    environment: {
      ...config.environment,
      capabilities: {
        ...config.environment.capabilities,
        threadPinning: true,
        threadSettlement: true,
        threadSnooze: true,
        workstreamsPersonal: { version: 1 },
        ...(options.supported === false ? {} : { sidebarProfiles: { version: 1 } }),
      },
    },
  }));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 1000);
  const mount = async (path: string) => {
    const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
    await router.load();
    const view = await render(<AppRoot router={router} />, { router: false });
    // A retained connection can still list the previous fixture's threads.
    await refreshFakeShell();
    return { router, view };
  };
  let app = await mount(`/${ENVIRONMENT_ID}/${threads[0]!.id}`);
  return {
    get router() {
      return app.router;
    },
    path: () => app.router.history.location.pathname,
    remount: async () => {
      const path = app.router.history.location.pathname;
      await app.view[Symbol.asyncDispose]();
      app = await mount(path);
    },
    [Symbol.asyncDispose]: async () => {
      await app.view[Symbol.asyncDispose]();
      resources.dispose();
    },
  };
}

const sidebar = () => document.querySelector<HTMLElement>('[data-slot="sidebar"]');
const bar = () => document.querySelector<HTMLElement>("[data-sidebar-profile-bar]");
const circle = (name: string) =>
  page
    .getByRole("group", { name: "Sidebar profiles" })
    .getByRole("button", { name: new RegExp(`^Show ${name}`) });
const activePane = () => sidebar()!.querySelector<HTMLElement>("[data-profile-pane]:not([inert])");
const listed = (title: string) => activePane()?.textContent.includes(title) === true;
const selected = () =>
  bar()?.querySelector('[aria-pressed="true"]')?.getAttribute("aria-label") ?? null;
const showsOnly = (shown: readonly string[], hidden: readonly string[]) =>
  vi.waitFor(() => {
    expect(shown.filter((title) => !listed(title))).toEqual([]);
    expect(hidden.filter(listed)).toEqual([]);
  });

const picker = () => page.getByRole("button", { name: /^Profile for new thread/ });
async function send(text: string, delivery: ReturnType<typeof deferFakeSends>) {
  const sent = delivery.requests.length;
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard(`${text}{Enter}`);
  await vi.waitFor(() => expect(delivery.requests.length).toBe(sent + 1));
  const request = delivery.requests[sent]!;
  await request.commit();
  request.acknowledge();
  return (request.payload as { readonly threadId: string }).threadId;
}

const openThread = (app: Awaited<ReturnType<typeof openApp>>, threadId: string) =>
  app.router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId },
  });

const savedProfile = () => localStorage.getItem(SELECTED_SIDEBAR_PROFILE_KEY);

function openOtherProfileWindow() {
  const frame = document.createElement("iframe");
  frame.hidden = true;
  document.body.append(frame);
  return {
    storage: frame.contentWindow!.localStorage,
    [Symbol.dispose]: () => frame.remove(),
  };
}

const threadMembership = (threadId: ThreadId) =>
  readSidebarProfiles().profileIdByThreadKey.get(
    personalThreadKey({ environmentId: ENVIRONMENT_ID, id: threadId }),
  );

/** Replaces only the profile subscription sessions. The shell and Workstreams remain attached. */
function bindProfileSessions(
  server: ReturnType<typeof fakeProfileServer>,
  connected: boolean,
  includePeer = false,
) {
  const session = (environmentId: EnvironmentId, live: boolean): SidebarProfilesConnection => ({
    environmentId,
    generation: live ? "profile-test-live" : "profile-test-offline",
    connected: live,
    capable: true,
    writable: live,
  });
  const client = {
    "sidebarProfiles.subscribe": server.subscribe,
    "sidebarProfiles.put": server.put,
  } as unknown as WsRpcProtocolClient;
  bindSidebarProfiles(
    [session(ENVIRONMENT_ID, connected), ...(includePeer ? [session(PROFILE_OWNER, false)] : [])],
    ({ environmentId }) => (environmentId === ENVIRONMENT_ID && connected ? client : undefined),
  );
}

const workstreamProfile = () => page.getByRole("button", { name: /^Profile for new Workstream/ });
async function openWorkstreamForm(name: string) {
  await userEvent.click(page.getByRole("button", { name: "New Workstream", exact: true }));
  await userEvent.fill(page.getByRole("textbox", { name: "Workstream name" }), name);
}
async function pickWorkstreamProfile(name: string) {
  await userEvent.click(workstreamProfile());
  await userEvent.click(page.getByRole("menuitemradio", { name, exact: true }));
  await expect
    .element(workstreamProfile())
    .toHaveAccessibleName(`Profile for new Workstream: ${name}`);
}

const wheel = (target: Element, deltaX: number, deltaY = 0) =>
  target.dispatchEvent(
    new WheelEvent("wheel", { deltaX, deltaY, bubbles: true, composed: true, cancelable: true }),
  );
const listRow = () => activePane()!.querySelector('[data-slot="scroll-area-viewport"] *')!;
const listViewport = () =>
  activePane()!.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
const profileLabel = () =>
  sidebar()?.querySelector("[data-sidebar-profile-label]")?.textContent ?? "";

/** Fingers move, lift, and macOS momentum decays; the next gesture starts after `end`. */
function trackpad() {
  let begin = () => {};
  let end = () => {};
  const bridge = {
    // A chat still loading while the bridge is installed reads it.
    getWindowZoomFactor: () => 1,
    onMenuAction: () => () => {},
    onTrackpadScrollBegin: (listener: () => void) => ((begin = listener), () => {}),
    onTrackpadScrollEnd: (listener: () => void) => ((end = listener), () => {}),
  };
  const gesture = (target: Element, deltas: ReadonlyArray<readonly [number, number]>) => {
    begin();
    for (const [deltaX, deltaY] of deltas) wheel(target, deltaX, deltaY);
    end();
  };
  const momentum = Array.from({ length: 24 }, (_, index) => 48 * 0.85 ** index);
  return {
    bridge,
    begin: () => begin(),
    end: () => end(),
    gesture,
    swipe: (target: Element, sign: 1 | -1) =>
      gesture(
        target,
        [20, 45, 60, 50, ...momentum].map((delta) => [sign * delta, 0] as const),
      ),
  };
}

/** The desktop app mounts this; its listener is on the window. */
async function renderSwipes(bridge: unknown) {
  const spies = new DisposableStack();
  spies.use(vi.spyOn(Navigation.prototype, "canGoBack", "get").mockReturnValue(true));
  spies.use(vi.spyOn(Navigation.prototype, "canGoForward", "get").mockReturnValue(true));
  const back = spies.use(vi.spyOn(window.history, "back").mockImplementation(() => {}));
  const forward = spies.use(vi.spyOn(window.history, "forward").mockImplementation(() => {}));
  const host = window as { desktopBridge?: unknown };
  host.desktopBridge = bridge;
  const swipes = await render(<HistorySwipeNavigation />, { router: false }).finally(() => {
    delete host.desktopBridge;
  });
  return {
    history: () => ({ back: back.mock.calls.length, forward: forward.mock.calls.length }),
    [Symbol.asyncDispose]: async () => {
      await swipes[Symbol.asyncDispose]();
      spies.dispose();
    },
  };
}

describe("sidebar profiles", () => {
  it("limits every sidebar section to the selected profile and leaves All unchanged", async () => {
    await using app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    const work = ["Work loose", "Work pinned", "Release"];
    const home = ["Home loose", "Garden"];
    await showsOnly([...work, ...home, "Loose open thread"], []);
    expect(selected()).toBe("Show All");
    const shelfCounts = () =>
      [...activePane()!.querySelectorAll("button")]
        .map((button) => button.textContent!.trim())
        .filter((text) => /^(Settled|Snoozed)/.test(text));
    await vi.waitFor(() => expect(shelfCounts().join()).toMatch(/Settled.*2/));

    await userEvent.click(circle("Work"));
    await showsOnly(work, [...home, "Loose open thread"]);
    expect(shelfCounts().join()).toMatch(/Settled.*1/);
    expect(shelfCounts().join()).toMatch(/Snoozed.*1/);

    await userEvent.click(circle("Home"));
    await showsOnly(home, [...work, "Loose open thread"]);
    await vi.waitFor(() => expect(shelfCounts().join()).not.toMatch(/Snoozed/));
    // The open thread belongs to no profile and stays open.
    expect(app.path()).toBe(`/${ENVIRONMENT_ID}/${OPEN.id}`);

    await userEvent.click(circle("All"));
    await showsOnly([...work, ...home, "Loose open thread"], []);
  });

  it("finishes only the latest roster when another profile interrupts a large switch", async () => {
    const groups = Array.from({ length: 16 }, (_, index) => ({
      id: `group-${index}`,
      name: `Group [${index}]`,
      threads: [`member-${index}`],
    }));
    const work = groups.slice(0, 8);
    const home = groups.slice(8);
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      profiles: PROFILES,
      workstreams: Object.fromEntries(
        groups.map(({ id }, index) => [id, index < 8 ? "work" : "home"]),
      ),
    });
    await using _app = await openApp({
      server,
      threads: [OPEN, ...groups.map(({ threads, id }) => named(threads[0]!, `Member of ${id}`))],
      workstreams: groups,
    });
    const titles = (items: typeof groups) => items.map(({ name }) => name);
    await showsOnly(titles(groups), []);
    await userEvent.click(circle("Work"));
    await showsOnly(titles(work), titles(home));
    await userEvent.click(circle("Home"));
    await vi.waitFor(() => expect(listed(home[0]!.name)).toBe(true));
    await userEvent.click(circle("Work"));
    await showsOnly(titles(work), titles(home));
    await userEvent.click(circle("All"));
    await showsOnly(titles(groups), []);
    const slots = [...activePane()!.querySelectorAll("[data-workstream-group-slot]")];
    expect(slots.map((slot) => slot.getAttribute("data-workstream-group-slot")).sort()).toEqual(
      ["", ...groups.map(({ id }) => id)].sort(),
    );
  });

  it("reveals an opened thread without changing the saved profile", async () => {
    await using app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    await userEvent.click(circle("Work"));

    await openThread(app, "t-garden");
    await expect.element(page.getByText("Answer 0 for t-garden.").first()).toBeVisible();
    await showsOnly(["Home loose", "Garden"], ["Release", "Work loose"]);
    expect(selected()).toBe("Show Home");
    expect(savedProfile()).toBe("work");

    await userEvent.click(circle("Work"));
    expect(selected()).toBe("Show Work");
    await showsOnly(["Work loose"], ["Garden"]);
    expect(app.path()).toBe(`/${ENVIRONMENT_ID}/t-garden`);

    await openThread(app, OPEN.id);
    await showsOnly(["Loose open thread", "Work loose"], ["Home loose", "Garden"]);
    expect(selected()).toBe("Show Work");

    await userEvent.click(circle("All"));
    await openThread(app, "t-home");
    await expect.element(page.getByText("Answer 0 for t-home.").first()).toBeVisible();
    await showsOnly(["Home loose", "Work loose"], []);
    expect(selected()).toBe("Show All");
  });

  it("keeps the open row visible in an unprofiled Workstream", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      ...SEED,
      workstreams: { release: "work" },
    });
    await using app = await openApp({ server });
    await userEvent.click(circle("Work"));
    await showsOnly(["Release task"], ["Garden task"]);

    await openThread(app, "t-garden");
    await showsOnly(["Garden task", "Release task"], ["Home loose", "Loose open thread"]);
    expect(selected()).toBe("Show Work");
    expect(savedProfile()).toBe("work");
  });

  it("keeps the saved profile until the opened thread's Workstream snapshot arrives", async () => {
    const ready = Promise.withResolvers<void>();
    await using app = await openApp({
      server: fakeProfileServer(ENVIRONMENT_ID, SEED),
      workstreamsReady: ready.promise,
    });
    await userEvent.click(circle("Work"));
    await openThread(app, "t-garden");
    await expect.element(page.getByText("Answer 0 for t-garden.").first()).toBeVisible();
    await vi.waitFor(() => expect(selected()).toBe("Show Work"));
    expect(savedProfile()).toBe("work");

    ready.resolve();
    // During the prepared switch, the previous All pane can still satisfy the row checks.
    await vi.waitFor(() => {
      expect(selected()).toBe("Show Home");
      expect(activePane()?.dataset.profilePane).toBe("home");
      expect(listed("Garden task")).toBe(true);
      expect(listed("Work loose")).toBe(false);
    });
    expect(savedProfile()).toBe("work");
  });

  it("keeps the open row in the selected profile while a loose thread's membership is pending", async () => {
    const ready = Promise.withResolvers<void>();
    await using app = await openApp({
      server: fakeProfileServer(ENVIRONMENT_ID, SEED),
      profilesReady: ready.promise,
    });
    await vi.waitFor(() => expect(readSidebarProfiles().supported).toBe(true));
    act(() =>
      sidebarProfilesController.loadCache(
        fakeProfileServer(ENVIRONMENT_ID, {
          profiles: PROFILES,
          threads: { "t-work": "work" },
        }).snapshot(),
      ),
    );
    await userEvent.click(circle("Work"));
    await openThread(app, "t-home");
    await expect.element(page.getByText("Answer 0 for t-home.").first()).toBeVisible();
    await showsOnly(["Home loose", "Work loose"], ["Garden"]);
    expect(selected()).toBe("Show Work");
    expect(savedProfile()).toBe("work");

    ready.resolve();
    await showsOnly(["Home loose"], ["Work loose"]);
    expect(selected()).toBe("Show Home");
    expect(savedProfile()).toBe("work");
  });

  it("reveals a new thread when inherited membership arrives after its shell on live subscriptions", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, SEED);
    const fork = named("t-fork", "New fork");
    const other = named("t-other", "Another loose thread");
    await using app = await openApp({ server, threads: [...ROSTER, other] });
    await userEvent.click(circle("Work"));
    await showsOnly(["Release task", "Work loose"], ["Home loose", other.title]);
    await addFakeThread(fork);
    await openThread(app, fork.id);
    await expect.element(page.getByText("Answer 0 for t-fork.").first()).toBeVisible();
    const waiting = {
      circle: selected(),
      saved: savedProfile(),
      open: listed(fork.title),
      other: listed(other.title),
    };

    server.commitThreadMembership(fork.id, "home");
    await vi.waitFor(() => expect(selected()).toBe("Show Home"));
    expect(waiting).toEqual({ circle: "Show Work", saved: "work", open: true, other: false });
    await showsOnly([fork.title, "Home loose"], ["Work loose", other.title]);
    expect(savedProfile()).toBe("work");
  });

  it.each(["before", "with"])(
    "reveals membership arriving %s the thread shell",
    async (arrival) => {
      const server = fakeProfileServer(ENVIRONMENT_ID, SEED);
      const fork = named("t-fork", "New fork");
      await using app = await openApp({ server });
      await userEvent.click(circle("Work"));
      await showsOnly(["Release task"], [fork.title]);

      if (arrival === "before") {
        server.commitThreadMembership(fork.id, "home");
        await vi.waitFor(() => expect(threadMembership(fork.id)).toBe("home"));
        await addFakeThread(fork);
      } else {
        await act(async () => {
          server.commitThreadMembership(fork.id, "home");
          await addFakeThread(fork);
        });
      }
      await openThread(app, fork.id);
      await showsOnly([fork.title, "Home loose"], ["Work loose"]);
      expect(selected()).toBe("Show Home");
      expect(savedProfile()).toBe("work");
    },
  );

  it("uses the saved choice when remounting, with a reveal only for the open route", async () => {
    await using app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    await userEvent.click(circle("Work"));
    await openThread(app, "t-home");
    await showsOnly(["Home loose"], ["Work loose"]);

    await app.remount();
    await showsOnly(["Home loose"], ["Work loose"]);
    expect(selected()).toBe("Show Home");
    expect(savedProfile()).toBe("work");

    await openThread(app, "t-work");
    await app.remount();
    await showsOnly(["Work loose"], ["Home loose"]);
    expect(selected()).toBe("Show Work");
    expect(savedProfile()).toBe("work");
  });

  it("reveals only the latest route when an earlier thread's membership arrives", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, SEED);
    const fork = named("t-fork", "New fork");
    await using app = await openApp({ server, threads: [...ROSTER, fork] });
    await userEvent.click(circle("Work"));
    await openThread(app, fork.id);
    await openThread(app, "t-work");
    server.commitThreadMembership(fork.id, "home");
    await vi.waitFor(() => expect(threadMembership(fork.id)).toBe("home"));
    await showsOnly(["Work loose"], [fork.title, "Home loose"]);
    expect(selected()).toBe("Show Work");
    expect(savedProfile()).toBe("work");
  });

  it.each(["before", "after"])(
    "honors a Work re-selection %s the open thread's shell arrives",
    async (timing) => {
      const server = fakeProfileServer(ENVIRONMENT_ID, SEED);
      const fork = named("t-fork", "New fork");
      await using app = await openApp({ server });
      await userEvent.click(circle("Work"));
      await openThread(app, fork.id);
      if (timing === "after") {
        await addFakeThread(fork);
        await showsOnly([fork.title], ["Home loose"]);
      }
      await userEvent.click(circle("Work"));
      if (timing === "before") await addFakeThread(fork);
      await expect.element(page.getByText("Answer 0 for t-fork.").first()).toBeVisible();
      server.commitThreadMembership(fork.id, "home");
      await vi.waitFor(() => expect(threadMembership(fork.id)).toBe("home"));
      await showsOnly(["Work loose"], [fork.title, "Home loose"]);
      expect(selected()).toBe("Show Work");
      expect(savedProfile()).toBe("work");

      await openThread(app, "t-home");
      await showsOnly([fork.title, "Home loose"], ["Work loose"]);
      expect(selected()).toBe("Show Home");
      // Picking the revealed circle now makes it the saved choice.
      await userEvent.click(circle("Home"));
      expect(savedProfile()).toBe("home");
      await openThread(app, "t-work");
      await showsOnly(["Work loose"], ["Home loose"]);
      expect(savedProfile()).toBe("home");
    },
  );

  it("reveals cached thread membership while offline and keeps it through reconnect", async () => {
    const ready = Promise.withResolvers<void>();
    const server = fakeProfileServer(ENVIRONMENT_ID, SEED);
    await using app = await openApp({ server, profilesReady: ready.promise });
    await showsOnly(["Release task", "Home loose"], []);
    act(() => {
      bindProfileSessions(server, false);
      sidebarProfilesController.loadCache(server.snapshot());
    });
    await userEvent.click(circle("Work"));
    await openThread(app, "t-home");
    await expect.element(page.getByText("Answer 0 for t-home.").first()).toBeVisible();
    expect(threadMembership(ThreadId.make("t-home"))).toBe("home");
    const offline = { circle: selected(), visible: listed("Home loose"), saved: savedProfile() };

    act(() => bindProfileSessions(server, true));
    await vi.waitFor(() => expect(readSidebarProfiles().canEdit).toBe(true));
    await showsOnly(["Home loose"], ["Work loose"]);
    expect(offline).toEqual({ circle: "Show Home", visible: true, saved: "work" });
    expect(savedProfile()).toBe("work");
  });

  it("keeps revealing the open thread when the saved profile's environment returns", async () => {
    const ready = Promise.withResolvers<void>();
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      profiles: [PROFILES[1]!],
      threads: { "t-home": "home" },
    });
    const peer = fakeProfileServer(PROFILE_OWNER, { profiles: [PROFILES[0]!] });
    await using app = await openApp({ server, profilesReady: ready.promise });
    await showsOnly(["Release task", "Home loose"], []);
    act(() => {
      bindProfileSessions(server, false, true);
      sidebarProfilesController.loadCache(peer.snapshot());
    });
    await userEvent.click(circle("Work"));
    await openThread(app, "t-home");
    await expect.element(page.getByText("Answer 0 for t-home.").first()).toBeVisible();
    act(() => bindProfileSessions(server, true));
    await vi.waitFor(() => expect(threadMembership(ThreadId.make("t-home"))).toBe("home"));
    expect(readSidebarProfiles().profiles.map(({ name }) => name)).toEqual(["Home"]);
    await showsOnly(["Home loose"], []);

    act(() => {
      bindProfileSessions(server, true, true);
      sidebarProfilesController.loadCache(peer.snapshot());
    });
    await showsOnly(["Home loose"], ["Work loose"]);
    expect(selected()).toBe("Show Home");
    expect(savedProfile()).toBe("work");
  });

  it("keeps a manual profile choice made while the open thread's environment is filtered out", async () => {
    await using app = await openApp({
      server: fakeProfileServer(ENVIRONMENT_ID, SEED),
    });
    await updateFakeServerConfig((config) => ({
      ...config,
      environment: {
        ...config.environment,
        platform: { ...config.environment.platform, machine: "mac-mini" },
      },
    }));
    const mini = page.getByRole("button", { name: "Show Mini threads" });
    await userEvent.click(circle("Work"));
    await showsOnly(["Work loose"], ["Home loose"]);
    await userEvent.click(mini);
    await showsOnly([], ["Work loose"]);
    await openThread(app, "t-home");
    await expect.element(page.getByText("Answer 0 for t-home.").first()).toBeVisible();

    // Re-selecting the same profile is still an explicit choice.
    await userEvent.click(circle("Work"));
    await userEvent.click(mini);
    await showsOnly(["Work loose"], ["Home loose"]);
    expect(selected()).toBe("Show Work");
  });

  it("creates, renames, reorders and deletes profiles from the row of circles", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID);
    await using _app = await openApp({ server });
    await userEvent.click(page.getByRole("button", { name: "New profile" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Profile name" }), "Work");
    await userEvent.click(page.getByRole("button", { name: "Create", exact: true }));
    await vi.waitFor(() => expect(selected()).toBe("Show Work"));
    await expect.element(page.getByText("No threads in Work yet")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "New profile" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Profile name" }), "Writing");
    await userEvent.click(page.getByRole("button", { name: "Create", exact: true }));
    await vi.waitFor(() => expect(selected()).toBe("Show Writing"));
    const fill = (name: string) =>
      (circle(name).element() as HTMLElement).style.getPropertyValue("--tw-ring-color");
    expect(circle("Work").element().textContent).toBe(circle("Writing").element().textContent);
    expect(fill("Work")).not.toBe(fill("Writing"));

    await userEvent.dblClick(circle("Writing"));
    const name = page.getByRole("textbox", { name: "Profile name" });
    await expect.element(name).toHaveValue("Writing");
    await userEvent.fill(name, "Personal");
    await userEvent.click(page.getByRole("button", { name: "Save", exact: true }));
    await vi.waitFor(() => expect(server.names()).toEqual(["Work", "Personal"]));

    const order = () => [...bar()!.querySelectorAll("[aria-pressed]")].map((el) => el.textContent);
    expect(order()).toEqual(["All", "W", "P"]);
    await userEvent.click(circle("Personal"), { button: "right" });
    await userEvent.click(page.getByRole("menuitem", { name: "Move left" }));
    await vi.waitFor(() => expect(order()).toEqual(["All", "P", "W"]));

    await userEvent.click(circle("Personal"), { button: "right" });
    await userEvent.click(page.getByRole("menuitem", { name: "Delete profile…" }));
    await userEvent.click(page.getByRole("alertdialog").getByRole("button").last());
    await vi.waitFor(() => expect(server.names()).toEqual(["Work"]));
    expect(selected()).toBe("Show All");
    await showsOnly(["Work loose", "Garden", "Loose open thread"], []);
  });

  it("keeps a newer saved choice when the previous profile's deletion finishes", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, SEED);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    using removal = vi.spyOn(sidebarProfilesController, "remove");
    await using app = await openApp({
      server,
      putProfiles: (input) => {
        if (!input.profiles.some(({ id, deletedAt }) => id === "work" && deletedAt !== null))
          return server.put(input);
        return Effect.promise(() => {
          started.resolve();
          return finish.promise;
        }).pipe(Effect.andThen(server.put(input)));
      },
    });
    await userEvent.click(circle("Work"));
    await openThread(app, "t-home");
    await showsOnly(["Home loose"], ["Work loose"]);
    expect(savedProfile()).toBe("work");

    await userEvent.click(circle("Work"), { button: "right" });
    await userEvent.click(page.getByRole("menuitem", { name: "Delete profile…" }));
    await userEvent.click(page.getByRole("alertdialog").getByRole("button").last());
    try {
      await started.promise;
      await userEvent.click(circle("Home"));
      expect(savedProfile()).toBe("home");
    } finally {
      finish.resolve();
    }
    await expect(removal.mock.results[0]!.value).resolves.toMatchObject({ ok: true });
    expect(server.names()).toEqual(["Home"]);
    expect(savedProfile()).toBe("home");
    await showsOnly(["Home loose"], ["Work loose"]);
  });

  it.each([
    ["before deletion starts", "before"],
    ["while deletion is pending", "during"],
    ["after deletion finishes", "after"],
    ["while reconnecting before deletion", "reconnect"],
  ] as const)("preserves the profile another window saves %s", async (_label, when) => {
    const server = fakeProfileServer(ENVIRONMENT_ID, SEED);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const put: typeof server.put = (input) =>
      Effect.promise(() => {
        started.resolve();
        return finish.promise;
      }).pipe(Effect.andThen(server.put(input)));
    using removal = vi.spyOn(sidebarProfilesController, "remove");
    await using _app = await openApp({ server, putProfiles: put });
    await userEvent.click(circle("Work"));
    await showsOnly(["Work loose"], ["Home loose"]);

    using otherWindow = openOtherProfileWindow();
    const { storage } = otherWindow;
    expect(storage).not.toBe(localStorage);
    expect(storage.getItem(SELECTED_SIDEBAR_PROFILE_KEY)).toBe("work");
    const chooseHome = () => storage.setItem(SELECTED_SIDEBAR_PROFILE_KEY, "home");
    if (when === "before") chooseHome();
    if (when === "reconnect") {
      await act(() => bindProfileSessions(server, false));
      expect(readSidebarProfiles().canEdit).toBe(false);
      chooseHome();
      await act(() => bindProfileSessions({ ...server, put }, true));
      await vi.waitFor(() => expect(readSidebarProfiles().canEdit).toBe(true));
    }

    await userEvent.click(circle("Work"), { button: "right" });
    await userEvent.click(page.getByRole("menuitem", { name: "Delete profile…" }));
    await userEvent.click(page.getByRole("alertdialog").getByRole("button").last());
    try {
      await started.promise;
      if (when === "during") chooseHome();
    } finally {
      finish.resolve();
    }
    await expect(removal.mock.results[0]!.value).resolves.toMatchObject({ ok: true });
    expect(server.names()).toEqual(["Home"]);

    if (when === "after") {
      expect(savedProfile()).toBeNull();
      chooseHome();
    } else {
      expect(savedProfile()).toBe("home");
      expect(readActiveSidebarProfile()?.id).toBe("home");
      await showsOnly(["Home loose"], ["Work loose"]);
      expect(selected()).toBe("Show Home");
    }
    expect(savedProfile()).toBe("home");
  });

  it("drags across circles without selecting or swiping, then allows a click and keyboard move", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      profiles: [...PROFILES, fakeProfile("other", "Other", "a2")],
    });
    await using _app = await openApp({ server });
    await expect.element(circle("Other")).toBeVisible();
    const { bridge, swipe } = trackpad();
    await using swipes = await renderSwipes(bridge);
    const order = () => [...bar()!.querySelectorAll("[aria-pressed]")].map((el) => el.textContent);
    const start = circle("Other").element() as HTMLElement;
    const target = circle("Work").element();
    const from = start.getBoundingClientRect();
    const to = target.getBoundingClientRect();
    const pointer = (type: string, x: number) =>
      start.dispatchEvent(
        new PointerEvent(type, {
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
          button: 0,
          buttons: type === "pointerup" ? 0 : 1,
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: from.y + from.height / 2,
        }),
      );
    pointer("pointerdown", from.x + from.width / 2);
    pointer("pointermove", from.x);
    await vi.waitFor(() =>
      expect(bar()!.querySelector("[data-sidebar-profile-dragging]")).not.toBeNull(),
    );
    swipe(listRow(), 1);
    expect(readActiveSidebarProfile()).toBeNull();
    pointer("pointermove", to.x + to.width / 2);
    await vi.waitFor(() => expect(target.getBoundingClientRect().x).toBeGreaterThan(to.x + 4));
    pointer("pointerup", to.x + to.width / 2);
    start.click();
    await vi.waitFor(() => expect(order()).toEqual(["All", "O", "W", "H"]));
    expect(selected()).toBe("Show All");
    expect(swipes.history()).toEqual({ back: 0, forward: 0 });
    expect(server.snapshot().profiles.find(({ id }) => id === "other")?.rev).toBe(2);
    await userEvent.click(circle("Other"));
    await vi.waitFor(() => expect(selected()).toBe("Show Other"));
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await userEvent.click(page.getByRole("menuitem", { name: "Move right" }));
    await vi.waitFor(() => expect(order()).toEqual(["All", "W", "O", "H"]));
    expect(selected()).toBe("Show Other");
  });

  it("leaves an overflowing circle row available for horizontal scrolling", async () => {
    const profiles = Array.from({ length: 16 }, (_, index) =>
      fakeProfile(`id-${index}`, `Profile ${index}`, `a${index.toString(36)}`),
    );
    await using _app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, { profiles }) });
    await expect.element(circle("All")).toBeVisible();
    const { bridge, swipe } = trackpad();
    await using swipes = await renderSwipes(bridge);
    const row = bar()!.querySelector<HTMLElement>('[role="group"]')!;
    expect(row.scrollWidth).toBeGreaterThan(row.clientWidth);
    swipe(circle("All").element(), 1);
    expect(readActiveSidebarProfile()).toBeNull();
    expect(swipes.history()).toEqual({ back: 0, forward: 0 });
    swipe(listRow(), -1);
    await vi.waitFor(() => expect(row.scrollLeft).toBeGreaterThan(0));
    expect(selected()).toBe("Show Profile 15");
  });

  it("marks a profile whose thread needs an answer until that profile is open", async () => {
    const waiting = threadWithQuestion("t-home", "Which color?");
    const pendingRuntimeRequest = {
      id: waiting.runtimeRequests![0]!.id,
      kind: "user_input" as const,
      createdAt: waiting.runtimeRequests![0]!.createdAt,
    };
    await using _app = await openApp({
      server: fakeProfileServer(ENVIRONMENT_ID, SEED),
      threads: ROSTER.map((thread) =>
        thread.id === waiting.id
          ? { ...waiting, title: "Home loose", pendingRuntimeRequest }
          : thread,
      ),
    });
    const mark = (name: string) =>
      circle(name)
        .element()
        .querySelector("[data-profile-mark]")
        ?.getAttribute("data-profile-mark");
    await vi.waitFor(() => expect(mark("Home")).toBe("input"));
    expect(mark("Work")).toBeUndefined();
    await expect.element(circle("Home")).toHaveAccessibleName("Show Home · 1 needs you");
    await userEvent.click(circle("Home"));
    await vi.waitFor(() => expect(mark("Home")).toBeUndefined());
  });

  it("moves a loose thread from its menu; a Workstream's thread follows the Workstream", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, SEED);
    await using _app = await openApp({ server });
    const row = (title: string) => page.elementLocator(activePane()!).getByText(title).first();
    const moveToProfile = page.getByRole("menuitem", { name: /^Move to profile/ });
    // Rows ignore presses for a moment after the list moves.
    const openMenu = (title: string) =>
      vi.waitFor(
        async () => {
          await userEvent.click(row(title), { button: "right" });
          await expect.element(moveToProfile, { timeout: 400 }).toBeVisible();
        },
        { timeout: 6_000 },
      );
    await openMenu("Loose open thread");
    await userEvent.click(moveToProfile);
    await userEvent.click(page.getByRole("menuitemradio", { name: "Home", exact: true }));
    await vi.waitFor(() => expect(server.profileOf("thread", OPEN.id)).toBe("home"));

    await openMenu("Release");
    await userEvent.click(moveToProfile);
    await userEvent.click(page.getByRole("menuitemradio", { name: "Home", exact: true }));
    await vi.waitFor(() => expect(server.profileOf("workstream", "release")).toBe("home"));
    await userEvent.click(circle("Home"));
    await showsOnly(["Loose open thread", "Release", "Garden"], ["Work loose"]);
  });

  it("starts a thread in the selected profile, or in another one chosen before sending", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, SEED);
    await using _app = await openApp({ server });
    using delivery = deferFakeSends();
    await userEvent.click(circle("Work"));
    await userEvent.click(page.getByRole("button", { name: /^New thread/ }).first());
    await expect.element(picker()).toHaveAccessibleName("Profile for new thread: Work");
    const first = await send("First", delivery);
    await vi.waitFor(() => expect(server.profileOf("thread", first)).toBe("work"));

    await userEvent.click(page.getByRole("button", { name: /^New thread/ }).first());
    await userEvent.click(picker());
    await userEvent.click(page.getByRole("menuitemradio", { name: "Home" }));
    await expect.element(picker()).toHaveAccessibleName("Profile for new thread: Home");
    expect(selected()).toBe("Show Work");
    // The save fails after the thread starts: the thread stays, and the owner can try again.
    server.rejectWrites(true);
    const second = await send("Second", delivery);
    await expect
      .element(page.getByText("Thread started, but it was not added to Home"))
      .toBeVisible();
    expect(server.profileOf("thread", second)).toBeNull();
    server.rejectWrites(false);
    await userEvent.click(page.getByRole("button", { name: "Try again" }));
    await vi.waitFor(() => expect(server.profileOf("thread", second)).toBe("home"));
  });

  it("creates a Workstream in the selected profile, which the form follows until one is picked", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, SEED);
    await using _app = await openApp({ server });
    const shows = (name: string) =>
      expect
        .element(workstreamProfile())
        .toHaveAccessibleName(`Profile for new Workstream: ${name}`);
    await openWorkstreamForm("Follows");
    await shows("No profile");
    await userEvent.click(circle("Work"));
    await shows("Work");
    await userEvent.click(page.getByRole("button", { name: "Create", exact: true }));
    await vi.waitFor(() => expect(server.workstreamsIn("work")).toHaveLength(2));
    await showsOnly(["Follows"], []);

    // A pick outlasts a switch, but not Cancel.
    await openWorkstreamForm("Cancelled");
    await pickWorkstreamProfile("Home");
    await userEvent.click(circle("All"));
    await shows("Home");
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    await openWorkstreamForm("Again");
    await shows("No profile");
  });

  it("puts a Workstream in the profile picked for it and offers to show it there", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, SEED);
    await using _app = await openApp({ server });
    await userEvent.click(circle("Work"));
    await openWorkstreamForm("Orchard");
    await pickWorkstreamProfile("Home");
    // The save fails after the Workstream exists; one error offers the picked profile again.
    server.rejectWrites(true);
    await userEvent.click(page.getByRole("button", { name: "Create", exact: true }));
    const failure = page.getByText("Orchard was not moved to the profile");
    await expect.element(failure).toBeVisible();
    expect(page.getByRole("button", { name: "Try again" }).elements()).toHaveLength(1);
    expect(page.getByText("Orchard was created in Home").query()).toBeNull();
    server.rejectWrites(false);
    await userEvent.click(page.getByRole("button", { name: "Try again" }));
    await vi.waitFor(() => expect(server.workstreamsIn("home")).toHaveLength(2));
    expect(server.workstreamsIn("work")).toEqual(["release"]);
    await expect.element(page.getByText("Orchard was created in Home")).toBeVisible();
    expect(selected()).toBe("Show Work");
    expect(listed("Orchard")).toBe(false);
    await userEvent.click(page.getByRole("button", { name: "Show Home", exact: true }).last());
    await vi.waitFor(() => expect(selected()).toBe("Show Home"));
    await showsOnly(["Orchard"], []);
  });

  it("defaults a new Workstream to the displayed profile and shows it there", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, SEED);
    using assignment = vi.spyOn(sidebarProfilesController, "assignWorkstreams");
    await using app = await openApp({ server });
    await userEvent.click(circle("Work"));
    await openThread(app, "t-home");
    await showsOnly(["Home loose"], ["Work loose"]);

    await openWorkstreamForm("Orchard");
    await expect
      .element(workstreamProfile())
      .toHaveAccessibleName("Profile for new Workstream: Home");
    await userEvent.click(page.getByRole("button", { name: "Create", exact: true }));
    await showsOnly(["Orchard"], ["Work loose"]);
    await expect(assignment.mock.results[0]!.value).resolves.toMatchObject({ ok: true });
    expect(server.workstreamsIn("home")).toHaveLength(2);
    expect(page.getByText("Orchard was created in Home").query()).toBeNull();
    expect(savedProfile()).toBe("work");
  });

  it("offers to show a Workstream created outside the displayed profile", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, SEED);
    await using app = await openApp({ server });
    await userEvent.click(circle("Work"));
    await openThread(app, "t-home");
    await showsOnly(["Home loose"], ["Work loose"]);

    await openWorkstreamForm("Invoices");
    await pickWorkstreamProfile("Work");
    await userEvent.click(page.getByRole("button", { name: "Create", exact: true }));
    await expect.element(page.getByText("Invoices was created in Work")).toBeVisible();
    await showsOnly(["Home loose"], ["Invoices"]);
    await userEvent.click(page.getByRole("button", { name: "Show Work", exact: true }).last());
    await showsOnly(["Invoices"], ["Home loose"]);
    expect(app.path()).toBe(`/${ENVIRONMENT_ID}/t-home`);
  });

  it("leaves a Workstream without a profile when No profile is picked", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, SEED);
    await using _app = await openApp({ server });
    await userEvent.click(circle("Work"));
    const before = server.snapshot().memberships;
    await openWorkstreamForm("Unfiled");
    await pickWorkstreamProfile("No profile");
    await userEvent.click(page.getByRole("button", { name: "Create", exact: true }));
    await expect.element(page.getByText("Unfiled was created without a profile")).toBeVisible();
    expect(server.snapshot().memberships).toEqual(before);
    await userEvent.click(page.getByRole("button", { name: "Show All", exact: true }).last());
    await vi.waitFor(() => expect(selected()).toBe("Show All"));
    await showsOnly(["Unfiled"], []);
  });

  it("has one advance owner and only updates cards belonging to the changed thread", async () => {
    const threads = [...ROSTER];
    await using app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED), threads });
    await expect.element(circle("Home")).toBeVisible();
    await vi.waitFor(
      () => expect(sidebar()!.querySelectorAll("[data-profile-pane]")).toHaveLength(3),
      { timeout: 5000 },
    );
    expect(observed.advanceOwners).toBe(1);
    const release = threads.findIndex((thread) => thread.id === "t-release");
    observed.rows.mockClear();
    threads[release] = { ...threads[release]!, title: "Release updated" };
    await refreshFakeShell();
    await showsOnly(["Release updated"], ["Release task"]);
    expect(observed.rows.mock.calls.map(([id]) => id)).toContain("t-release");
    expect(observed.rows.mock.calls.map(([id]) => id)).not.toContain("t-garden");
    expect(new Set(observed.rows.mock.calls.map(([id]) => id))).toEqual(new Set(["t-release"]));
    await userEvent.click(circle("Work"));
    await showsOnly(["Release updated"], ["Garden task"]);
    expect(observed.advanceOwners).toBe(1);
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    await userEvent.keyboard("{Meta>}{Shift>}]{/Shift}{/Meta}");
    await vi.waitFor(() => expect(app.path()).toMatch(/\/t-(work|release)/));
  });

  it("prepares both neighbours, keeps only one list interactive and follows a short swipe back", async () => {
    await using _app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    await showsOnly(["Release", "Garden"], []);
    const { bridge, begin, end } = trackpad();
    await using _swipes = await renderSwipes(bridge);
    await expect.element(circle("Home")).toBeVisible();
    await vi.waitFor(
      () => expect(sidebar()!.querySelectorAll("[data-profile-pane]")).toHaveLength(3),
      { timeout: 5000 },
    );
    const all = activePane()!;
    const work = sidebar()!.querySelector<HTMLElement>('[data-profile-pane="work"]')!;
    const home = sidebar()!.querySelector<HTMLElement>('[data-profile-pane="home"]')!;
    const row = work.querySelector<HTMLElement>('[data-thread-item$=":t-release"]')!;
    expect(row.textContent).toContain("Release task");
    expect(home.textContent).toContain("Garden task");
    const ids = Array.from(sidebar()!.querySelectorAll("[id]"), (n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    const checkOwner = (owner: HTMLElement) => {
      expect(activePane()).toBe(owner);
      expect(sidebar()!.querySelectorAll("[data-thread-title-sidebar]")).toHaveLength(1);
      expect(owner.querySelector("[data-thread-title-sidebar]")).not.toBeNull();
      for (const pane of [all, work, home]) {
        expect(pane.inert).toBe(pane !== owner);
        expect(pane.getAttribute("aria-hidden")).toBe(pane !== owner ? "true" : null);
        if (pane !== owner) {
          pane.querySelector("button")!.focus();
          expect(pane.contains(document.activeElement)).toBe(false);
        }
      }
    };
    checkOwner(all);
    const viewport = (pane: HTMLElement) =>
      pane.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    begin();
    wheel(viewport(all), 32);
    expect(viewport(all).style.translate).toBe("-32px");
    expect(viewport(work).style.translate).toContain("100% - 32px");
    expect(getComputedStyle(viewport(work)).visibility).toBe("visible");
    end();
    await vi.waitFor(() => expect(viewport(work).style.translate).toBe(""));
    expect(viewport(all).style.translate).toBe("");
    checkOwner(all);
    begin();
    wheel(viewport(all), -40);
    expect(viewport(home).style.translate).toContain("-100%");
    end();
    await userEvent.click(circle("Work"));
    // The rest of the sidebar follows once the list is on screen.
    await vi.waitFor(() => checkOwner(work));
    expect(work.querySelector('[data-thread-item$=":t-release"]')).toBe(row);
    expect(
      sidebar()!.querySelectorAll(
        '[data-profile-pane]:not([inert]) [data-thread-item$=":t-release"]',
      ),
    ).toHaveLength(1);
  });

  it("slides to a prepared list before the sidebar renders, also when switches overlap", async () => {
    await using _app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    await showsOnly(["Release", "Garden"], []);
    const { bridge, begin, end } = trackpad();
    await using _swipes = await renderSwipes(bridge);
    await vi.waitFor(
      () => expect(sidebar()!.querySelectorAll("[data-profile-pane]")).toHaveLength(3),
      { timeout: 5000 },
    );
    const pane = (id: string) =>
      sidebar()!.querySelector<HTMLElement>(`[data-profile-pane="${id}"]`)!;
    const viewport = (host: HTMLElement) =>
      host.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const shown = () => sidebar()!.querySelector("[data-profile-pane]:not([data-profile-hidden])");
    const shield = sidebar()!.querySelector<HTMLElement>("[data-profile-shield]")!;
    const rendered = (host: HTMLElement) =>
      host.querySelector("[data-thread-title-sidebar]") !== null;
    const swipe = (from: HTMLElement, distance: number) => {
      begin();
      wheel(viewport(from), distance);
      end();
    };
    const [all, work, home] = [pane(""), pane("work"), pane("home")];

    // No awaits: nothing here may depend on a React render.
    swipe(all, 130);
    expect(shown()).toBe(work);
    expect(shield.hidden).toBe(false);
    expect(viewport(work).getAnimations()).toHaveLength(1);
    expect(rendered(all)).toBe(true);
    swipe(work, 130);
    expect(shown()).toBe(home);
    expect(readActiveSidebarProfile()?.id).toBe("home");
    expect(rendered(all)).toBe(true);
    await vi.waitFor(() => expect(rendered(home)).toBe(true));
    expect(rendered(work)).toBe(false);
    expect(activePane()).toBe(home);
    expect(shield.hidden).toBe(true);

    // Away and straight back leaves the first list usable.
    swipe(home, -130);
    swipe(work, 130);
    expect(shown()).toBe(home);
    await vi.waitFor(() => expect(shield.hidden).toBe(true));
    expect(activePane()).toBe(home);
    expect(home.getAttribute("aria-hidden")).toBeNull();
    expect(rendered(home)).toBe(true);
    expect(work.inert).toBe(true);
  });

  it("restores the same visible thread after a click, a hidden insertion and a pane eviction, and clamps on shrink", async () => {
    const profiles = Array.from({ length: 6 }, (_, i) =>
      fakeProfile("scroll-" + i, "List " + i, "a" + i),
    );
    const groups = Array.from({ length: 18 }, (_, i) => ({
      id: "scroll-group-" + i,
      name: "Section " + i,
      threads: ["scroll-item-" + i],
    }));
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      profiles,
      workstreams: Object.fromEntries(groups.map((g) => [g.id, "scroll-0"])),
    });
    const threads = [OPEN, ...groups.map((g, i) => named(g.threads[0]!, "Visible " + i))];
    await using app = await openApp({ server, threads, workstreams: groups });
    await showsOnly(["Visible 17"], []);
    const { bridge, swipe } = trackpad();
    await using _swipes = await renderSwipes(bridge);
    const open = async (name: string, id: string) => {
      await userEvent.click(circle(name));
      await vi.waitFor(() => expect(activePane()?.dataset.profilePane).toBe(id));
    };
    const viewport = () =>
      activePane()!.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const target = () =>
      viewport().querySelector<HTMLElement>('[data-thread-item$=":scroll-item-8"]')!;
    const offset = () =>
      target().getBoundingClientRect().top - viewport().getBoundingClientRect().top;
    await open("List 0", "scroll-0");
    await vi.waitFor(() => expect(viewport().scrollTop).toBe(0));
    const first = viewport();
    first.scrollTop = offset() + 4;
    const top = first.scrollTop;
    expect(top).toBeGreaterThan(200);
    const before = offset();
    await open("All", "");
    viewport().scrollTop = 111;
    await open("List 0", "scroll-0");
    expect(viewport()).toBe(first);
    expect(viewport().scrollTop).toBe(top);
    await open("All", "");
    expect(viewport().scrollTop).toBe(111);
    // Grow a group above the visible row while the list is parked.
    const prior = first.querySelector<HTMLElement>(
      '[data-workstream-group-slot="scroll-group-0"]',
    )!;
    prior.style.paddingTop = "120px";
    swipe(listRow(), 1);
    await vi.waitFor(() => expect(activePane()?.dataset.profilePane).toBe("scroll-0"));
    expect(Math.abs(offset() - before)).toBeLessThan(2);
    expect(viewport().scrollTop).toBeGreaterThan(top);
    await open("List 3", "scroll-3");
    expect(first.isConnected).toBe(false);
    await open("List 0", "scroll-0");
    expect(viewport()).not.toBe(first);
    expect(Math.abs(offset() - before)).toBeLessThan(2);
    // An external route to a thread above this viewport overrides the bookmark.
    await app.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: "scroll-item-0" },
    });
    await vi.waitFor(() => {
      const bounds = viewport().getBoundingClientRect();
      // Route reveal scrolls the focusable row. Its outer list item also has
      // two pixels of spacing above and below the card.
      const row = viewport()
        .querySelector<HTMLElement>('[data-sidebar-row$=":scroll-item-0"][aria-current="page"]')!
        .getBoundingClientRect();
      expect(row.height).toBeGreaterThan(0);
      expect(Math.round(row.top)).toBeGreaterThanOrEqual(Math.round(bounds.top));
      expect(Math.round(row.bottom)).toBeLessThanOrEqual(Math.round(bounds.bottom));
    });
    viewport().scrollTop = top;
    const short = viewport();
    await open("All", "");
    for (const slot of short.querySelectorAll<HTMLElement>("[data-workstream-group-slot]"))
      slot.hidden = true;
    await open("List 0", "scroll-0");
    expect(viewport().scrollTop).toBe(0);
  });

  it("switches one profile per swipe over the sidebar, wraps, and leaves history to the thread", async () => {
    await using _app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    await vi.waitFor(() => expect(circle("Home").query()).not.toBeNull());
    const { bridge, swipe } = trackpad();
    await using swipes = await renderSwipes(bridge);

    for (const [sign, expected] of [
      [1, "Work"],
      [1, "Home"],
      [1, "All"],
      [-1, "Home"],
      [-1, "Work"],
    ] as const) {
      swipe(listRow(), sign);
      await vi.waitFor(() => expect(selected()).toBe(`Show ${expected}`));
    }
    expect(swipes.history()).toEqual({ back: 0, forward: 0 });

    const thread = document.querySelector('[data-slot="sidebar-inset"]')!;
    swipe(thread, -1);
    expect(swipes.history()).toEqual({ back: 1, forward: 0 });
    expect(selected()).toBe("Show Work");
  });

  it("slides both panes on reveal and on a swipe back while the conversation stays open", async () => {
    await using app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    await userEvent.click(circle("Work"));
    await showsOnly(["Work loose"], ["Home loose"]);
    using animate = vi.spyOn(Element.prototype, "animate");
    const slides = () =>
      animate.mock.calls.flatMap(([frames], index) => {
        const viewport = animate.mock.contexts[index];
        if (
          !(viewport instanceof HTMLElement) ||
          viewport.dataset.slot !== "scroll-area-viewport" ||
          !Array.isArray(frames)
        )
          return [];
        return [
          { id: viewport.closest<HTMLElement>("[data-profile-pane]")?.dataset.profilePane, frames },
        ];
      });

    await openThread(app, "t-home");
    await showsOnly(["Home loose"], ["Work loose"]);
    await vi.waitFor(() => expect(profileLabel()).toBe("Home"));
    expect(slides()).toEqual([
      { id: "work", frames: [{ translate: "0px" }, { translate: "-100%" }] },
      { id: "home", frames: [{ translate: "100%" }, { translate: "0%" }] },
    ]);
    await vi.waitFor(() => expect(sidebar()!.querySelector("[data-profile-moving]")).toBeNull());
    animate.mockClear();

    const { bridge, swipe } = trackpad();
    await using swipes = await renderSwipes(bridge);
    swipe(listRow(), -1);
    await showsOnly(["Work loose"], ["Home loose"]);
    await vi.waitFor(() => expect(profileLabel()).toBe("Work"));
    expect(slides().map(({ id, frames }) => ({ id, end: frames.at(-1) }))).toEqual([
      { id: "home", end: { translate: "100%" } },
      { id: "work", end: { translate: "0%" } },
    ]);
    expect(swipes.history()).toEqual({ back: 0, forward: 0 });
    expect(savedProfile()).toBe("work");
    expect(app.path()).toBe(`/${ENVIRONMENT_ID}/t-home`);
    await expect.element(page.getByText("Answer 0 for t-home.").first()).toBeVisible();
  });

  it("saves the already displayed profile without sliding the list or replaying its label", async () => {
    await using app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    await userEvent.click(circle("Work"));
    await openThread(app, "t-home");
    await showsOnly(["Home loose"], ["Work loose"]);
    await vi.waitFor(() => expect(profileLabel()).toBe(""), { timeout: 2000 });
    using slide = vi.spyOn(listViewport(), "animate");

    await userEvent.click(circle("Home"));
    expect(savedProfile()).toBe("home");
    expect(selected()).toBe("Show Home");
    expect(slide).not.toHaveBeenCalled();
    expect(profileLabel()).toBe("");
  });

  it("slides to a profile beyond the prepared neighbors", async () => {
    const profiles = [
      ...PROFILES,
      ...Array.from({ length: 5 }, (_, index) =>
        fakeProfile(`other-${index}`, `Other ${index}`, `a${index + 2}`),
      ),
    ];
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      ...SEED,
      profiles,
      threads: { ...SEED.threads, "t-home": "other-1" },
    });
    await using app = await openApp({ server });
    await userEvent.click(circle("Work"));
    await showsOnly(["Work loose"], ["Home loose"]);
    expect(sidebar()!.querySelector('[data-profile-pane="other-1"]')).toBeNull();
    using outgoing = vi.spyOn(listViewport(), "animate");

    await openThread(app, "t-home");
    await showsOnly(["Home loose"], ["Work loose"]);
    expect(outgoing).toHaveBeenCalledOnce();
    expect(selected()).toBe("Show Other 1");
    expect(savedProfile()).toBe("work");
    expect(sidebar()!.querySelectorAll("[data-profile-pane]").length).toBeLessThanOrEqual(5);
  });

  it("keeps the displayed circle highlighted during a search", async () => {
    await using app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    await userEvent.click(circle("Work"));
    await openThread(app, "t-home");
    await showsOnly(["Home loose"], ["Work loose"]);
    using slide = vi.spyOn(listViewport(), "animate");

    const search = page.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(search, "loose");
    const results = page.getByRole("listbox", { name: "Thread search results" });
    await expect.element(results).toBeVisible();
    expect(selected()).toBe("Show Home");
    await expect.element(results.getByRole("option", { name: /Home loose/ })).toBeVisible();
    expect(results.getByRole("option", { name: /Work loose/ }).query()).toBeNull();
    await userEvent.keyboard("{Escape}{Escape}");
    await showsOnly(["Home loose"], ["Work loose"]);
    expect(selected()).toBe("Show Home");
    expect(slide).not.toHaveBeenCalled();
    expect(savedProfile()).toBe("work");
  });

  it("switches at the threshold once per gesture, even on a fast second swipe, and defers history to release", async () => {
    await using _app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    await expect.element(circle("Home")).toBeVisible();
    const { bridge, begin, end } = trackpad();
    await using swipes = await renderSwipes(bridge);
    await vi.waitFor(
      () => expect(sidebar()!.querySelectorAll("[data-profile-pane]")).toHaveLength(3),
      { timeout: 5000 },
    );
    // The list on screen, which changes before the sidebar renders for it.
    const shown = () =>
      sidebar()!.querySelector<HTMLElement>(
        '[data-profile-pane]:not([data-profile-hidden]) [data-slot="scroll-area-viewport"]',
      )!;
    let viewport = shown();
    const track = () => {
      viewport = shown();
      begin();
      wheel(viewport, 20);
      expect(viewport.style.translate).not.toBe("");
      wheel(viewport, 99);
    };
    track();
    expect(readActiveSidebarProfile()).toBeNull();
    wheel(viewport, 1);
    expect(readActiveSidebarProfile()?.id).toBe("work");
    for (const delta of [150, 130, 95, 80, 68, 57, 48, 0]) wheel(viewport, delta);
    end();
    expect(readActiveSidebarProfile()?.id).toBe("work");
    track();
    wheel(viewport, 12);
    expect(readActiveSidebarProfile()?.id).toBe("home");
    end();
    await vi.waitFor(() => expect(selected()).toBe("Show Home"));
    begin();
    wheel(document.querySelector('[data-slot="sidebar-inset"]')!, -131);
    expect(swipes.history()).toEqual({ back: 0, forward: 0 });
    end();
    expect(swipes.history()).toEqual({ back: 1, forward: 0 });
  });

  it("follows fingers that turn back without lifting, and takes a moving list from where it is", async () => {
    await using _app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    await expect.element(circle("Home")).toBeVisible();
    const { bridge, begin, end } = trackpad();
    await using swipes = await renderSwipes(bridge);
    await vi.waitFor(
      () => expect(sidebar()!.querySelectorAll("[data-profile-pane]")).toHaveLength(3),
      { timeout: 5000 },
    );
    const shown = () =>
      sidebar()!.querySelector<HTMLElement>(
        '[data-profile-pane]:not([data-profile-hidden]) [data-slot="scroll-area-viewport"]',
      )!;
    const drag = (...deltas: number[]) => {
      for (const delta of deltas) wheel(shown(), delta);
    };
    const profile = () => readActiveSidebarProfile()?.id ?? null;
    const left = () => shown().getBoundingClientRect().left;

    begin();
    drag(20, 60, 60);
    expect(profile()).toBe("work");
    // Momentum and a small recoil of lifting fingers leave the switch alone.
    drag(40, 20, 8, -12, -10);
    expect(profile()).toBe("work");
    // One switch per turn, however far each goes.
    drag(4, -20, -60, -60, -60, -60);
    expect(profile()).toBeNull();
    drag(50, 50, 50);
    expect(profile()).toBe("work");
    end();
    await vi.waitFor(() => expect(selected()).toBe("Show Work"));

    // Turning before the threshold pulls in the neighbour on the other side.
    begin();
    drag(20, 40, -60, -30);
    expect(shown().style.translate).toBe("30px");
    drag(-60, -40);
    expect(profile()).toBeNull();
    end();
    await vi.waitFor(() => expect(sidebar()!.querySelector("[data-profile-moving]")).toBeNull());

    begin();
    drag(20, 110);
    end();
    expect(profile()).toBe("work");
    for (const animation of sidebar()!.getAnimations({ subtree: true })) {
      if (
        !(animation.effect as KeyframeEffect).target?.matches('[data-slot="scroll-area-viewport"]')
      )
        continue;
      animation.pause();
      animation.currentTime = 30;
    }
    const before = left();
    expect(before).toBeGreaterThan(sidebar()!.getBoundingClientRect().left + 20);
    begin();
    drag(-10);
    expect(left()).toBeCloseTo(before + 10, 0);
    drag(-120);
    expect(profile()).toBeNull();
    end();
    await vi.waitFor(() => expect(selected()).toBe("Show All"));
    expect(shown().style.translate).toBe("");
    expect(swipes.history()).toEqual({ back: 0, forward: 0 });
  });

  it("keeps the profile label but skips finger tracking and slides with reduced motion", async () => {
    await using _app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    await expect.element(circle("Home")).toBeVisible();
    const { bridge, begin, end } = trackpad();
    await using _swipes = await renderSwipes(bridge);
    const original = window.matchMedia.bind(window);
    using _query = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) =>
        original(query === "(prefers-reduced-motion: reduce)" ? "all" : query),
      );
    const viewport = sidebar()!.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    using animate = vi.spyOn(viewport, "animate");
    begin();
    wheel(viewport, 25);
    expect(viewport.style.translate).toBe("");
    wheel(viewport, 100);
    end();
    await vi.waitFor(() =>
      expect(sidebar()!.querySelector("[data-sidebar-profile-label]")?.textContent).toBe("Work"),
    );
    expect(animate).not.toHaveBeenCalled();
  });

  it("ignores vertical scrolling and short swipes over the sidebar", async () => {
    await using _app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    await vi.waitFor(() => expect(circle("Home").query()).not.toBeNull());
    const { bridge, gesture } = trackpad();
    await using swipes = await renderSwipes(bridge);
    gesture(listRow(), [[-5, 3], ...Array.from({ length: 30 }, () => [-4, 15] as const)]);
    gesture(listRow(), [
      [20, 0],
      [40, 0],
    ]);
    expect(selected()).toBe("Show All");
    expect(swipes.history()).toEqual({ back: 0, forward: 0 });
  });

  it.each([
    ["there are no profiles", true, true],
    ["the server does not support profiles", false, false],
  ])("keeps today's sidebar and history swipe while %s", async (_case, supported, offersCreate) => {
    const server = fakeProfileServer(ENVIRONMENT_ID);
    await using _app = await openApp({ server, supported });
    await showsOnly(["Work loose", "Garden", "Loose open thread"], []);
    await vi.waitFor(() => expect(bar() !== null).toBe(offersCreate));
    expect(page.getByRole("button", { name: /^Profile for new thread/ }).query()).toBeNull();
    await openWorkstreamForm("Plain");
    expect(workstreamProfile().query()).toBeNull();
    const { bridge, swipe } = trackpad();
    await using swipes = await renderSwipes(bridge);
    swipe(listRow(), -1);
    expect(swipes.history()).toEqual({ back: 1, forward: 0 });
  });
});
