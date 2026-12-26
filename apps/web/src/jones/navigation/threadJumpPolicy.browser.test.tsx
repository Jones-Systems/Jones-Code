/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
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
import { selectSidebarProfile } from "../sidebarProfiles/state";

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
  readonly workstreamsReady?: Promise<void>;
  readonly server: ReturnType<typeof fakeProfileServer>;
  readonly threads?: readonly FakeThread[];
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
  resources.use(answerRpc("sidebarProfiles.put", options.server.put));
  resources.use(
    answerRpc("workstreamsPersonal.subscribe", () =>
      Stream.concat(
        Stream.fromEffect(
          Effect.promise(async () => {
            await options.workstreamsReady;
            return fakeWorkstreams(ENVIRONMENT_ID, [
              { id: "release", name: "Release", threads: ["t-release"] },
              { id: "garden", name: "Garden", threads: ["t-garden"] },
            ]);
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
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  // A retained connection still lists the previous test's threads.
  await refreshFakeShell();
  return {
    router,
    path: () => router.history.location.pathname,
    [Symbol.asyncDispose]: async () => {
      await app[Symbol.asyncDispose]();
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
const listed = (title: string) => sidebar()?.textContent.includes(title) === true;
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
const listRow = () => sidebar()!.querySelector('[data-slot="scroll-area-viewport"] *')!;

/** Fingers move, lift, and macOS momentum decays; the next gesture starts after `end`. */
function trackpad() {
  let begin = () => {};
  let end = () => {};
  const bridge = {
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
      [...sidebar()!.querySelectorAll("button")]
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

  it("reveals an opened thread in its Workstream's profile or in All", async () => {
    await using app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    await userEvent.click(circle("Work"));
    const open = (threadId: string) =>
      app.router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId },
      });

    await open("t-garden");
    await expect.element(page.getByText("Answer 0 for t-garden.").first()).toBeVisible();
    await showsOnly(["Home loose", "Garden"], ["Release", "Work loose"]);
    expect(selected()).toBe("Show Home");

    await userEvent.click(circle("Work"));
    await showsOnly(["Work loose"], ["Garden"]);
    expect(selected()).toBe("Show Work");
    expect(app.path()).toBe(`/${ENVIRONMENT_ID}/t-garden`);

    await open(OPEN.id);
    await showsOnly(["Loose open thread", "Work loose", "Home loose"], []);
    expect(selected()).toBe("Show All");

    await open("t-home");
    await expect.element(page.getByText("Answer 0 for t-home.").first()).toBeVisible();
    expect(selected()).toBe("Show All");
  });

  it("keeps the saved profile until the opened thread's Workstream snapshot arrives", async () => {
    const { SELECTED_SIDEBAR_PROFILE_KEY } = await import("../sidebarProfiles/state");
    const ready = Promise.withResolvers<void>();
    await using app = await openApp({
      server: fakeProfileServer(ENVIRONMENT_ID, SEED),
      workstreamsReady: ready.promise,
    });
    await userEvent.click(circle("Work"));
    await openThread(app, "t-garden");
    await expect.element(page.getByText("Answer 0 for t-garden.").first()).toBeVisible();
    const savedWhileWaiting = localStorage.getItem(SELECTED_SIDEBAR_PROFILE_KEY);

    ready.resolve();
    expect(savedWhileWaiting).toBe("work");
    await showsOnly(["Garden task"], ["Work loose"]);
    expect(selected()).toBe("Show Home");
  });

  it("keeps the saved profile until a loose thread's live profile snapshot arrives", async () => {
    const { readSidebarProfiles, SELECTED_SIDEBAR_PROFILE_KEY, sidebarProfilesController } =
      await import("../sidebarProfiles/state");
    const ready = Promise.withResolvers<void>();
    await using app = await openApp({
      server: fakeProfileServer(ENVIRONMENT_ID, SEED),
      profilesReady: ready.promise,
    });
    await vi.waitFor(() => expect(readSidebarProfiles().supported).toBe(true));
    act(() =>
      sidebarProfilesController.loadCache(
        fakeProfileServer(ENVIRONMENT_ID, { profiles: PROFILES }).snapshot(),
      ),
    );
    await userEvent.click(circle("Work"));
    await openThread(app, "t-home");
    await expect.element(page.getByText("Answer 0 for t-home.").first()).toBeVisible();
    const savedWhileWaiting = localStorage.getItem(SELECTED_SIDEBAR_PROFILE_KEY);

    ready.resolve();
    expect(savedWhileWaiting).toBe("work");
    await showsOnly(["Home loose"], ["Work loose"]);
    expect(selected()).toBe("Show Home");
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
    const row = (title: string) => page.elementLocator(sidebar()!).getByText(title).first();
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
