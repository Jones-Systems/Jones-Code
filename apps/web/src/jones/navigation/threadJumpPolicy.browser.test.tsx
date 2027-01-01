/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PutPersonalWorkstreamInput } from "@t3tools/contracts/jones/workstreamsPersonal";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { HistorySwipeNavigation } from "~/components/HistorySwipeNavigation";
import { startKeybindingsUpdateToasts } from "~/components/KeybindingsUpdateToast";
import "~/index.css";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "~/components/Sidebar.logic";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { navigateHistory } from "~/navigationHistory";
import { writeLocalStorageValue } from "~/hooks/useLocalStorage";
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
import { readActiveSidebarProfile, selectSidebarProfile } from "../sidebarProfiles/state";
import { personalThreadExpandedKey } from "../workstreams/personalThreadWindow";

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

vi.mock(import("~/navigationHistory"), async (original) => ({
  ...(await original()),
  navigateHistory: vi.fn(),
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
  readonly server: ReturnType<typeof fakeProfileServer>;
  readonly threads?: readonly FakeThread[];
  readonly workstreams?: Parameters<typeof fakeWorkstreams>[1];
  readonly supported?: boolean;
  readonly sidebarProfilesVersion?: number;
  readonly preserveLocalStorage?: boolean;
}) {
  const threads = options.threads ?? ROSTER;
  const resources = new DisposableStack();
  if (!options.preserveLocalStorage) localStorage.clear();
  selectSidebarProfile(null);
  // A set workspace default, so a send does not wait for the project's own file.
  resources.use(installFakeEnvironment(threads, { settings: { defaultThreadEnvMode: "local" } }));
  resources.use(answerRpc("sidebarProfiles.subscribe", options.server.subscribe));
  resources.use(answerRpc("sidebarProfiles.put", options.server.put));
  resources.use(
    answerRpc("workstreamsPersonal.subscribe", () =>
      Stream.concat(
        Stream.succeed(
          fakeWorkstreams(
            ENVIRONMENT_ID,
            options.workstreams ?? [
              { id: "release", name: "Release", threads: ["t-release"] },
              { id: "garden", name: "Garden", threads: ["t-garden"] },
            ],
          ),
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
        ...(options.supported === false
          ? {}
          : { sidebarProfiles: { version: options.sidebarProfilesVersion ?? 1 } }),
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

it("opens the reporting environment's keybinding issue from its toast", async () => {
  await using app = await openApp({
    server: fakeProfileServer(ENVIRONMENT_ID, SEED),
    threads: [OPEN],
  });
  using _toasts = { [Symbol.dispose]: startKeybindingsUpdateToasts(app.router) };
  await expect.element(page.getByText(OPEN.title, { exact: true }).first()).toBeVisible();

  await updateFakeServerConfig((config) => ({
    ...config,
    issues: [
      { kind: "settings.unreadable", message: "Settings read failed." },
      {
        kind: "keybindings.invalid-entry",
        index: 2,
        message: "Invalid entry from an older server.",
      },
    ],
  }));

  await expect.element(page.getByText("Some keybindings were ignored")).toBeVisible();
  await expect.element(page.getByText("Entry 3", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Show in Settings" }).click();

  await vi.waitFor(() =>
    expect(app.router.state.location).toMatchObject({
      pathname: "/settings/keybindings",
      search: { machine: ENVIRONMENT_ID },
      hash: "keybindings-issues",
    }),
  );
  await expect
    .element(page.getByText("This entry is not a valid keybinding.").first())
    .toBeVisible();
  await expect.element(page.getByText("Settings read failed.")).not.toBeInTheDocument();
});

const sidebar = () => document.querySelector<HTMLElement>('[data-slot="sidebar"]');
const bar = () => document.querySelector<HTMLElement>("[data-sidebar-profile-bar]");
const circle = (name: string) =>
  page
    .getByRole("group", { name: "Sidebar profiles" })
    .getByRole("button", { name: new RegExp(`^Show ${name}`) });
const profileName = () => page.getByRole("textbox", { name: "Profile name" });
const profileIconPreview = () => page.getByRole("button", { name: "Choose profile icon" });
const expectProfileGlyph = (button: ReturnType<typeof circle>, glyph: string) =>
  vi.waitFor(() => expect(button.element().querySelector(`svg.lucide-${glyph}`)).not.toBeNull());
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

/** Fingers move, lift, and macOS momentum decays; the next gesture starts after `end`. */
function trackpad() {
  let begin = () => {};
  let end = () => {};
  const bridge = {
    // A chat still loading while the bridge is installed reads it.
    getWindowZoomFactor: () => 1,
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
  const history = vi.mocked(navigateHistory);
  history.mockClear();
  const host = window as { desktopBridge?: unknown };
  host.desktopBridge = bridge;
  const swipes = await render(<HistorySwipeNavigation />, { router: false }).finally(() => {
    delete host.desktopBridge;
  });
  return {
    history: () => ({
      back: history.mock.calls.filter(([direction]) => direction === "back").length,
      forward: history.mock.calls.filter(([direction]) => direction === "forward").length,
    }),
    [Symbol.asyncDispose]: async () => {
      await swipes[Symbol.asyncDispose]();
      spies.dispose();
    },
  };
}

describe("sidebar profiles", () => {
  it("groups All in profile order with flush Workstreams and jumps in the visible order", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      profiles: [
        fakeProfile("home", "Home", "a0"),
        fakeProfile("work", "Work", "a1"),
        fakeProfile("other", "Other", "a2"),
      ],
      workstreams: { release: "work", garden: "home", launch: "work" },
    });
    const workstreams = [
      { id: "release", name: "Release", threads: ["t-release"] },
      { id: "garden", name: "Garden", threads: ["t-garden"] },
      { id: "reading", name: "Reading", threads: ["t-fallback"] },
      { id: "launch", name: "Launch", threads: ["t-launch"] },
    ];
    await using app = await openApp({
      server,
      workstreams,
      threads: [
        OPEN,
        named("t-release", "Release task"),
        named("t-garden", "Garden task"),
        named("t-fallback", "Reading task"),
        named("t-launch", "Launch task"),
      ],
    });
    const order = () =>
      [
        ...activePane()!.querySelectorAll<HTMLElement>(
          "[data-workstream-group-slot], [data-workstream-profile]",
        ),
      ].map((row) => row.dataset.workstreamProfile ?? row.dataset.workstreamGroupSlot);
    await vi.waitFor(() =>
      expect(order()).toEqual([
        "",
        "home",
        "garden",
        "work",
        "release",
        "launch",
        "other",
        "reading",
      ]),
    );
    const bounds = (id: string) =>
      activePane()!.querySelector(`[data-workstream-group-slot="${id}"]`)!.getBoundingClientRect();
    for (const { id } of workstreams) {
      expect(bounds(id).left).toBe(bounds("").left);
      expect(bounds(id).width).toBe(bounds("").width);
    }
    const home = page.getByRole("button", { name: "Home", exact: true });
    await expect.element(home).toHaveAttribute("aria-expanded", "true");
    await userEvent.keyboard("{Meta>}{Shift>}]{/Shift}{/Meta}");
    await vi.waitFor(() => expect(app.path()).toBe(`/${ENVIRONMENT_ID}/t-garden`));
    home.element().focus();
    await userEvent.keyboard("{Space}");
    await expect.element(home).toHaveAttribute("aria-expanded", "false");
    await showsOnly(["Release task"], ["Garden task"]);
    await userEvent.keyboard("{Meta>}{Shift>}]{/Shift}{/Meta}");
    await vi.waitFor(() => expect(app.path()).toBe(`/${ENVIRONMENT_ID}/t-release`));
    await app.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: "t-garden" },
    });
    await expect.element(home).toHaveAttribute("aria-expanded", "true");
    await showsOnly(["Garden task"], []);
  });

  it("remembers a closed profile across mounts and shows its matches and attention mark", async () => {
    const waiting = threadWithQuestion("t-garden", "Which seed?");
    const request = waiting.runtimeRequests![0]!;
    const threads = ROSTER.map((thread) =>
      thread.id === waiting.id
        ? {
            ...waiting,
            title: "Choose garden seeds",
            pendingRuntimeRequest: {
              id: request.id,
              kind: "user_input" as const,
              createdAt: request.createdAt,
            },
          }
        : thread,
    );
    const server = fakeProfileServer(ENVIRONMENT_ID, SEED);
    const home = page.getByRole("button", { name: "Home", exact: true });
    {
      await using _app = await openApp({ server, threads });
      await expect.element(home).toHaveAttribute("aria-expanded", "true");
      home.element().focus();
      await expect.element(home).toHaveFocus();
      await userEvent.keyboard("{Space}");
      await expect.element(home).toHaveAttribute("aria-expanded", "false");
      await expect.element(home).toHaveAccessibleDescription(/1 needs you/);
    }
    await using _app = await openApp({ server, threads, preserveLocalStorage: true });
    await expect.element(home).toHaveAttribute("aria-expanded", "false");
    expect(home.element().querySelector('[data-profile-mark="input"]')).not.toBeNull();
    await showsOnly([], ["Choose garden seeds"]);

    const search = page.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(search, "Choose garden seeds");
    await expect.element(page.getByRole("option", { name: /Choose garden seeds/ })).toBeVisible();
    await userEvent.fill(search, "");
    search.element().blur();
    await expect.element(home).toHaveAttribute("aria-expanded", "false");

    const pill = page.getByRole("button", {
      name: /Double-click within \d+ ms to hide working threads/,
    });
    const cycle = async () => {
      pill.element().focus();
      await userEvent.keyboard("{Enter}");
    };
    await cycle();
    await expect.element(pill).toHaveAccessibleName(/Showing working\./);
    await cycle();
    await expect.element(pill).toHaveAccessibleName(/Showing needs input\./);
    await expect.element(home).toHaveAttribute("aria-expanded", "true");
    await showsOnly(["Choose garden seeds"], ["Release task"]);
    expect(activePane()!.querySelector('[data-workstream-profile="work"]')).toBeNull();
    await cycle();
    await cycle();
    await expect.element(home).toHaveAttribute("aria-expanded", "false");
  });

  it("marks closed headings only for input in their Workstreams", async () => {
    const threads = ROSTER.map((thread) => {
      if (thread.id !== "t-work" && thread.id !== "t-garden") return thread;
      const waiting = threadWithQuestion(thread.id, "Ready?");
      const request = waiting.runtimeRequests![0]!;
      return {
        ...waiting,
        title: thread.title,
        pendingRuntimeRequest: {
          id: request.id,
          kind: "user_input" as const,
          createdAt: request.createdAt,
        },
      };
    });
    await using _app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED), threads });
    const work = page.getByRole("button", { name: "Work", exact: true });
    const home = page.getByRole("button", { name: "Home", exact: true });
    for (const heading of [work, home]) {
      heading.element().focus();
      await userEvent.keyboard("{Space}");
      await expect.element(heading).toHaveAttribute("aria-expanded", "false");
    }

    await showsOnly(["Work loose"], ["Garden task"]);
    const inputMark = '[data-profile-mark="input"]';
    for (const profile of ["Work", "Home"]) {
      await expect.element(circle(profile)).toHaveAccessibleName(/1 needs you/);
      expect(circle(profile).element().querySelector(inputMark)).not.toBeNull();
    }
    expect(work.element().querySelector(inputMark)).toBeNull();
    expect(home.element().querySelector(inputMark)).not.toBeNull();
  });

  it("accepts same-profile drops and refuses a Workstream dragged to another profile", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      ...SEED,
      workstreams: { ...SEED.workstreams, launch: "work" },
    });
    await using _app = await openApp({
      server,
      workstreams: [
        { id: "release", name: "Release", threads: ["t-release"], change: { orderKey: "d" } },
        { id: "garden", name: "Garden", threads: ["t-garden"], change: { orderKey: "m" } },
        { id: "launch", name: "Launch", threads: [], change: { orderKey: "t" } },
      ],
    });
    const header = (id: string) =>
      activePane()?.querySelector<HTMLElement>(
        `[data-workstream-group-slot="${id}"] [data-workstream-header]`,
      );
    await vi.waitFor(() => expect(header("launch")).not.toBeNull());
    const order = () =>
      [...activePane()!.querySelectorAll<HTMLElement>("[data-workstream-group-slot]")].map(
        (slot) => slot.dataset.workstreamGroupSlot,
      );
    const drag = async (target: string) => {
      const dataTransfer = new DataTransfer();
      const targetHeader = header(target)!;
      const clientY = targetHeader.getBoundingClientRect().top + 2;
      const event = (type: string) =>
        new DragEvent(type, { bubbles: true, cancelable: true, clientY, dataTransfer });
      const over = event("dragover");
      await act(() => {
        header("launch")!.dispatchEvent(event("dragstart"));
        targetHeader.dispatchEvent(over);
        targetHeader.dispatchEvent(event("drop"));
      });
      return over.defaultPrevented;
    };
    expect(await drag("garden")).toBe(false);
    expect(order()).toEqual(["", "release", "launch", "garden"]);
    expect(server.profileOf("workstream", "launch")).toBe("work");
    expect(await drag("release")).toBe(true);
    await vi.waitFor(() => expect(order()).toEqual(["", "launch", "release", "garden"]));
  });

  it("limits every sidebar section to the selected profile and shows every profile in All", async () => {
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

  it("keeps the selected profile when a thread of another one opens", async () => {
    await using app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    await userEvent.click(circle("Work"));
    await app.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: "t-home" },
    });
    await expect.element(page.getByText("Answer 0 for t-home.").first()).toBeVisible();
    expect(selected()).toBe("Show Work");
    await showsOnly(["Work loose"], ["Garden"]);
  });

  it.each([
    ["Home loose", "t-home", "Work", "Home"],
    [OPEN.title, OPEN.id, "Work", "All"],
    ["Home loose", "t-home", "All", "All"],
    ["Home loose", "t-home", "Home", "Home"],
  ])("reveals %s (%s) on a title click in %s, selecting %s", async (title, id, from, to) => {
    await using app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    await userEvent.click(circle(from));
    await vi.waitFor(() => expect(selected()).toBe(`Show ${from}`));
    await app.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: id },
    });
    const titleButton = page.getByRole("button", { name: `Focus thread in sidebar: ${title}` });
    await expect.element(titleButton).toBeVisible();
    expect(selected()).toBe(`Show ${from}`);

    await userEvent.click(titleButton);
    await vi.waitFor(() => {
      expect(selected()).toBe(`Show ${to}`);
      const row = activePane()?.querySelector(`[data-sidebar-row="${ENVIRONMENT_ID}:${id}"]`);
      expect(row?.getAttribute("data-thread-focus-highlight")).toBe("true");
    });
    expect(app.path()).toBe(`/${ENVIRONMENT_ID}/${id}`);
  });

  it("switches profiles and expands a collapsed Workstream when its thread title is clicked", async () => {
    await using app = await openApp({ server: fakeProfileServer(ENVIRONMENT_ID, SEED) });
    await userEvent.click(circle("Home"));
    await showsOnly(["Garden task"], ["Release task"]);
    await app.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: "t-garden" },
    });
    const titleButton = page.getByRole("button", { name: "Focus thread in sidebar: Garden task" });
    await expect.element(titleButton).toBeVisible();
    const collapse = page.getByRole("button", { name: "Collapse Garden", exact: true });
    await userEvent.click(collapse);
    await showsOnly(["Garden"], ["Garden task"]);
    await userEvent.click(circle("Work"));
    await showsOnly(["Release task"], ["Garden"]);

    await userEvent.click(titleButton);
    await vi.waitFor(() => {
      expect(selected()).toBe("Show Home");
      expect(collapse.query()?.getAttribute("aria-expanded")).toBe("true");
      const row = activePane()?.querySelector(`[data-sidebar-row="${ENVIRONMENT_ID}:t-garden"]`);
      expect(row?.getAttribute("data-thread-focus-highlight")).toBe("true");
    });
  });

  it("clears search and reveals a snoozed Workstream in another profile on a title click", async () => {
    await using app = await openApp({
      server: fakeProfileServer(ENVIRONMENT_ID, SEED),
      workstreams: [
        { id: "release", name: "Release", threads: ["t-release"] },
        {
          id: "garden",
          name: "Garden",
          threads: ["t-garden"],
          change: {
            snoozedAt: "2026-03-17T19:12:28.000Z",
            snoozedUntil: "2099-01-01T00:00:00.000Z",
          },
        },
      ],
    });
    await userEvent.click(circle("Work"));
    await showsOnly(["Release task"], ["Garden"]);
    await app.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: "t-garden" },
    });
    const search = page.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(search, "Work loose");
    await vi.waitFor(() => expect(activePane()?.hasAttribute("data-profile-search")).toBe(true));
    await userEvent.click(
      page.getByRole("button", { name: "Focus thread in sidebar: Garden task" }),
    );

    await expect.element(search).toHaveValue("");
    await vi.waitFor(() => {
      expect(selected()).toBe("Show Home");
      const row = activePane()?.querySelector('[data-snoozed-workstream-id="garden"]');
      expect(row?.getAttribute("data-thread-focus-highlight")).toBe("true");
    });
  });

  it("creates, renames, reorders and deletes profiles from the row of circles", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID);
    await using _app = await openApp({ server });
    await userEvent.click(page.getByRole("button", { name: "New profile" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Profile name" }), "Work");
    await userEvent.click(page.getByRole("button", { name: "Create", exact: true }));
    await vi.waitFor(() => expect(selected()).toBe("Show Work"));
    await showsOnly(["Release task", "Garden task"], ["Work loose", "Home loose"]);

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

  it("keeps the keyboard inside the editor flow and persists only the saved icon", async () => {
    const bot = { kind: "lucide", name: "bot" } as const;
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      profiles: [
        { ...fakeProfile("system", "System", "n"), icon: bot },
        fakeProfile("review", "Review", "r"),
        {
          ...fakeProfile("future", "Future", "s"),
          icon: { kind: "lucide", name: "icon-from-a-future-release" },
        },
      ],
      threads: { "t-review": "review" },
    });
    await using _app = await openApp({
      server,
      threads: [
        OPEN,
        named("t-review", "Review notes", {
          lastVisitedAt: DateTime.subtract(PINNED_AT, { seconds: 1 }),
        }),
      ],
      sidebarProfilesVersion: 2,
    });
    await page.viewport(1080, 480);
    const currentIcon = () => server.snapshot().profiles[0]?.icon;
    const systemCircle = circle("System");
    await expectProfileGlyph(systemCircle, "bot");
    await expect.element(circle("Review · 1 finished")).toHaveTextContent("R");
    expect(
      circle("Review · 1 finished").element().querySelector('[data-profile-mark="done"]'),
    ).not.toBeNull();
    await expect.element(circle("Future")).toHaveTextContent("F");
    await userEvent.dblClick(systemCircle);
    await expect.element(profileName()).toHaveFocus();
    await userEvent.fill(profileName(), "Systems");
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    await expect.element(profileIconPreview()).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    const search = page.getByRole("searchbox", { name: "Search Lucide icons" });
    await userEvent.fill(search, "tree-deciduous");
    const tree = page.getByRole("button", { name: "Tree Deciduous", exact: true });
    await expect.element(tree).toBeVisible();
    await userEvent.keyboard("{Tab}");
    if (document.activeElement !== tree.element()) await userEvent.keyboard("{Tab}");
    await expect.element(tree).toHaveFocus();
    await userEvent.keyboard("{Space}");
    await expect.element(tree).toHaveAttribute("aria-pressed", "true");
    await userEvent.keyboard("{Tab}{Tab}{Enter}");
    await expect.element(search).not.toBeInTheDocument();
    await expect.element(profileIconPreview()).toHaveFocus();
    await expectProfileGlyph(profileIconPreview(), "tree-deciduous");
    await expect.element(profileName()).toHaveValue("Systems");
    expect(currentIcon()).toEqual(bot);
    await userEvent.click(page.getByRole("button", { name: "Save", exact: true }));
    await expectProfileGlyph(circle("Systems"), "tree-deciduous");
    expect(currentIcon()).toEqual({ kind: "lucide", name: "tree-deciduous" });

    await userEvent.dblClick(circle("Systems"));
    await expect.element(profileName()).toHaveFocus();
    await userEvent.click(profileIconPreview());
    await userEvent.click(page.getByRole("button", { name: "Use first letter" }));
    await expect.element(profileIconPreview()).toHaveFocus();
    await expect.element(profileIconPreview()).toHaveTextContent("S");
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    expect(currentIcon()).toEqual({ kind: "lucide", name: "tree-deciduous" });

    await userEvent.dblClick(circle("Systems"));
    await userEvent.click(profileIconPreview());
    await userEvent.click(page.getByRole("button", { name: "Use first letter" }));
    await userEvent.click(page.getByRole("button", { name: "Save", exact: true }));
    await expect.element(circle("Systems")).toHaveTextContent("S");
    expect(currentIcon()).toBeNull();
  });

  it("allows ordinary edits when the only writable peer cannot store an icon", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID);
    await using _app = await openApp({ server, sidebarProfilesVersion: 1 });
    await page.viewport(1080, 480);
    await userEvent.click(page.getByRole("button", { name: "New profile", exact: true }));
    await expect.element(profileIconPreview()).toBeDisabled();
    await expect
      .element(page.getByText("Connect to a writable environment that supports profile icons."))
      .toBeVisible();
    await userEvent.fill(profileName(), "Office");
    await userEvent.click(page.getByRole("button", { name: "Create", exact: true }));
    await expect.element(circle("Office")).toHaveTextContent("O");
    expect(
      server.snapshot().profiles.find((profile) => profile.name === "Office"),
    ).not.toHaveProperty("icon");
  });

  it("drags across circles without selecting or swiping, then allows a click and keyboard move", async () => {
    const icon = { kind: "lucide", name: "circle-question-mark" } as const;
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      profiles: [...PROFILES, { ...fakeProfile("other", "Other", "a2"), icon }],
    });
    await using _app = await openApp({ server, sidebarProfilesVersion: 2 });
    await vi.waitFor(() =>
      expect(
        circle("Other").element().querySelector("svg.lucide-circle-question-mark"),
      ).not.toBeNull(),
    );
    const { bridge, swipe } = trackpad();
    await using swipes = await renderSwipes(bridge);
    const order = () =>
      [...bar()!.querySelectorAll("[aria-pressed]")].map((el) => el.getAttribute("aria-label"));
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
    await vi.waitFor(() =>
      expect(order()).toEqual(["Show All", "Show Other", "Show Work", "Show Home"]),
    );
    expect(selected()).toBe("Show All");
    expect(page.getByRole("textbox", { name: "Profile name" }).query()).toBeNull();
    expect(swipes.history()).toEqual({ back: 0, forward: 0 });
    expect(server.snapshot().profiles.find(({ id }) => id === "other")).toMatchObject({
      rev: 2,
      icon,
    });
    await userEvent.click(circle("Other"));
    await vi.waitFor(() => expect(selected()).toBe("Show Other"));
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await userEvent.click(page.getByRole("menuitem", { name: "Move right" }));
    await vi.waitFor(() =>
      expect(order()).toEqual(["Show All", "Show Work", "Show Other", "Show Home"]),
    );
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

  it("browses and searches profile Workstreams without moving a draft until a choice is made", async () => {
    const own = [
      { id: "release", name: "Release", threads: ["t-release"] },
      { id: "garden", name: "Garden", threads: ["t-garden"] },
    ];
    const extra = ["Zebra", "apple", "Beta 10", "Beta 2", "Mango"].map((name) => ({
      id: name.toLowerCase().replace(" ", "-"),
      name,
      threads: [],
    }));
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      ...SEED,
      workstreams: {
        ...SEED.workstreams,
        zebra: "work",
        apple: "work",
        "beta-2": "work",
        "beta-10": "home",
      },
    });
    await using _app = await openApp({ server, workstreams: [...own, ...extra] });
    const workstream = () => page.getByRole("button", { name: /^Workstream(:| for new thread)/ });
    const popup = page.getByRole("dialog", { name: "Choose Workstream" });
    const profiles = popup.getByRole("group", { name: "Profiles" });
    const profile = (name: string) => profiles.getByRole("button", { name, exact: true });
    const option = (name: string) => popup.getByRole("option", { name, exact: true });
    const search = popup.getByRole("textbox", { name: "Search Workstreams" });
    const choices = () =>
      popup
        .getByRole("option")
        .elements()
        .map((row) => row.getAttribute("aria-label"));
    await userEvent.click(circle("Work"));
    await userEvent.click(page.getByRole("button", { name: /^New thread/ }).first());
    await expect.element(picker()).toHaveAccessibleName("Profile for new thread: Work");
    expect(workstream().element().getBoundingClientRect().right).toBeLessThan(
      picker().element().getBoundingClientRect().left,
    );

    await userEvent.click(workstream());
    await expect.element(search).toHaveFocus();
    expect(
      profiles
        .getByRole("button")
        .elements()
        .map((row) => row.getAttribute("aria-label")),
    ).toEqual(["Work", "Home"]);
    await expect.element(profile("Work")).toHaveAttribute("aria-pressed", "true");
    await expect.element(profile("Work")).toHaveAccessibleDescription("Open Workstreams 4");
    expect(choices()).toEqual(["apple", "Beta 2", "Release", "Zebra", "Unassigned"]);

    await userEvent.keyboard("{ArrowLeft}{ArrowDown}");
    await expect.element(profile("Home")).toHaveFocus();
    await expect.element(profile("Work")).toHaveAttribute("aria-pressed", "true");
    await userEvent.keyboard("{Enter}{ArrowRight}{ArrowDown}");
    await expect.element(option("Garden")).toHaveFocus();
    expect(choices()).toEqual(["Beta 10", "Garden", "Mango", "Unassigned"]);
    await expect.element(picker()).toHaveAccessibleName("Profile for new thread: Work");
    expect(selected()).toBe("Show Work");

    await search.fill("beta");
    expect(choices()).toEqual(["Beta 2", "Beta 10", "Unassigned"]);
    await expect.element(option("Beta 2")).toHaveAccessibleDescription("Work");
    await expect.element(option("Beta 10")).toHaveAccessibleDescription("Home");
    await search.fill("Mango");
    expect(choices()).toEqual(["Mango", "Unassigned"]);
    await expect.element(option("Mango")).toHaveAccessibleDescription("Home");
    await search.fill("");
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    await expect.element(picker()).toHaveAccessibleName("Profile for new thread: Home");
    expect(selected()).toBe("Show Work");
    await userEvent.click(workstream());
    await expect.element(profile("Home")).toHaveAttribute("aria-pressed", "true");
    await expect.element(option("Garden")).toHaveAttribute("aria-selected", "true");
    await userEvent.keyboard("{Escape}");
    await expect.element(workstream()).toHaveFocus();

    await userEvent.click(picker());
    await userEvent.click(page.getByRole("menuitemradio", { name: "No profile", exact: true }));
    await expect.element(workstream()).toHaveAccessibleName("Workstream for new thread");
    await userEvent.click(workstream());
    await expect.element(profile("Work")).toHaveAttribute("aria-pressed", "true");
    expect(choices()).toEqual(["apple", "Beta 2", "Release", "Zebra", "Unassigned"]);

    await userEvent.click(profile("Home"));
    await expect.element(profile("Home")).toHaveAttribute("aria-pressed", "true");
    await expect.element(picker()).toHaveAccessibleName("Profile for new thread");
    await search.fill("Fresh Workstream");
    await userEvent.click(popup.getByRole("button", { name: "Create “Fresh Workstream”" }));
    await expect.element(workstream()).toHaveAccessibleName("Workstream: Fresh Workstream");
    await vi.waitFor(() => expect(server.workstreamsIn("home")).toHaveLength(3));
    await expect.element(picker()).toHaveAccessibleName("Profile for new thread: Home");
  });

  it("shows a Workstream without a membership under Other in the composer", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      ...SEED,
      profiles: [
        ...PROFILES,
        fakeProfile("other", "Other", "a2"),
        fakeProfile("later", "Later", "a3"),
      ],
    });
    await using _app = await openApp({
      server,
      workstreams: [
        { id: "release", name: "Release", threads: ["t-release"] },
        { id: "reading", name: "Reading list", threads: [] },
      ],
    });
    await userEvent.click(circle("Work"));
    await userEvent.click(page.getByRole("button", { name: /^New thread/ }).first());
    await userEvent.click(page.getByRole("button", { name: "Workstream for new thread" }));

    const popup = page.getByRole("dialog", { name: "Choose Workstream" });
    const other = popup.getByRole("button", { name: "Other", exact: true });
    const later = popup.getByRole("button", { name: "Later", exact: true });
    const reading = popup.getByRole("option", { name: "Reading list", exact: true });
    await expect.element(other).toHaveAccessibleDescription("Open Workstreams 1");
    await expect.element(later).toHaveAccessibleDescription("Open Workstreams 0");
    await userEvent.click(other);
    await expect.element(reading).toBeVisible();

    await popup.getByRole("textbox", { name: "Search Workstreams" }).fill("Reading");
    await expect.element(reading).toHaveAccessibleDescription("Other");
    await userEvent.click(reading);
    await expect.element(picker()).toHaveAccessibleName("Profile for new thread: Other");
    expect(server.profileOf("workstream", "reading")).toBeNull();
  });

  it("creates a Workstream in the selected profile, which the form follows until one is picked", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, SEED);
    await using _app = await openApp({ server });
    const shows = (name: string) =>
      expect
        .element(workstreamProfile())
        .toHaveAccessibleName(`Profile for new Workstream: ${name}`);
    await openWorkstreamForm("Follows");
    await shows("Home");
    await userEvent.click(circle("Work"));
    await shows("Work");
    await userEvent.click(page.getByRole("button", { name: "Create", exact: true }));
    await vi.waitFor(() => expect(server.workstreamsIn("work")).toHaveLength(2));
    await showsOnly(["Follows"], []);

    // A pick outlasts a switch, but not Cancel.
    await userEvent.click(circle("Home"));
    await openWorkstreamForm("Cancelled");
    await pickWorkstreamProfile("Work");
    await userEvent.click(circle("All"));
    await shows("Work");
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    await openWorkstreamForm("Again");
    await shows("Home");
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

  it("creates in the fallback from All without saving an implicit membership", async () => {
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      ...SEED,
      profiles: [...PROFILES, fakeProfile("other", "Other", "a02")],
    });
    await using _app = await openApp({ server });
    const before = server.snapshot().memberships;
    await openWorkstreamForm("Reading list");
    await expect
      .element(workstreamProfile())
      .toHaveAccessibleName("Profile for new Workstream: Other");
    await userEvent.click(workstreamProfile());
    await expect.element(page.getByRole("menuitemradio", { name: "Other" })).toBeVisible();
    expect(page.getByRole("menuitemradio", { name: "No profile" }).query()).toBeNull();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(page.getByRole("button", { name: "Create", exact: true }));
    await showsOnly(["Reading list"], []);
    expect(server.snapshot().memberships).toEqual(before);
    await userEvent.click(circle("Other"));
    await showsOnly(["Reading list"], ["Garden", "Release"]);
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

  it("stays at the same place when the thread at the top edge moves while its profile is parked", async () => {
    const loose = Array.from({ length: 40 }, (_, i) => named(`busy-${i}`, `Busy ${i}`));
    // Keep the Pinned section's spacing in place before moving the edge row into it.
    const pinned = named("already-pinned", "Already pinned", {
      pinnedAt: PINNED_AT,
      pinOrderKey: "t",
    });
    const profileThreads = [pinned, ...loose];
    const threads = [OPEN, ...profileThreads];
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      profiles: PROFILES,
      threads: Object.fromEntries(profileThreads.map((thread) => [thread.id, "work"])),
    });
    await using _app = await openApp({ server, threads, workstreams: [] });
    writeLocalStorageValue(personalThreadExpandedKey(null), true, false, Schema.Boolean);
    const pane = () => sidebar()!.querySelector<HTMLElement>('[data-profile-pane="work"]')!;
    const viewport = () => pane().querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const rows = () => [...pane().querySelectorAll<HTMLElement>("[data-thread-item]")];
    const offset = (row: HTMLElement) =>
      row.getBoundingClientRect().top - viewport().getBoundingClientRect().top;
    const rowOf = (key: string) => rows().find((row) => row.dataset.threadItem === key)!;
    await userEvent.click(circle("Work"));
    await vi.waitFor(() => {
      expect(activePane()).toBe(pane());
      expect(rows()).toHaveLength(profileThreads.length);
      expect(rows()[0]!.dataset.threadItem).toMatch(/:already-pinned$/);
    });

    const edgeRow = rows()[15]!;
    viewport().scrollTop = offset(edgeRow) + 4;
    const top = viewport().scrollTop;
    expect(top).toBeGreaterThan(200);
    expect(Math.abs(offset(edgeRow) + 4)).toBeLessThan(2);
    const edge = edgeRow.dataset.threadItem!;
    const next = rows()[16]!.dataset.threadItem!;
    const before = offset(rowOf(next));
    await userEvent.click(circle("All"));
    await vi.waitFor(() => expect(activePane()?.dataset.profilePane).toBe(""));

    const moved = threads.findIndex((thread) => edge.endsWith(`:${thread.id}`));
    threads[moved] = { ...threads[moved]!, pinnedAt: PINNED_AT, pinOrderKey: "m" };
    await refreshFakeShell();
    await vi.waitFor(() => expect(rows()[0]!.dataset.threadItem).toBe(edge));

    await userEvent.click(circle("Work"));
    await vi.waitFor(() => expect(activePane()).toBe(pane()));
    expect(Math.abs(offset(rowOf(next)) - before)).toBeLessThan(2);
    expect(Math.abs(viewport().scrollTop - top)).toBeLessThan(2);
  });

  it("keeps the visible row when the incoming profile changes during a swipe", async () => {
    const loose = Array.from({ length: 32 }, (_, i) => named(`incoming-${i}`, `Thread ${i}`));
    const inserted = named("during-swipe", "Inserted during swipe", {
      createdAt: DateTime.makeUnsafe("2026-04-01T00:00:00.000Z"),
    });
    const threads = [OPEN, ...loose];
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      profiles: PROFILES,
      threads: Object.fromEntries([...loose, inserted].map((thread) => [thread.id, "work"])),
    });
    await using _app = await openApp({ server, threads, workstreams: [] });
    writeLocalStorageValue(personalThreadExpandedKey(null), true, false, Schema.Boolean);
    const { bridge, begin, end } = trackpad();
    await using _swipes = await renderSwipes(bridge);
    const work = () => sidebar()!.querySelector<HTMLElement>('[data-profile-pane="work"]')!;
    const viewport = (pane: HTMLElement) =>
      pane.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const row = () => work().querySelector<HTMLElement>('[data-thread-item$=":incoming-18"]')!;
    const offset = () =>
      row().getBoundingClientRect().top - viewport(work()).getBoundingClientRect().top;

    await userEvent.click(circle("Work"));
    await vi.waitFor(() => {
      expect(activePane()).toBe(work());
      expect(work().querySelectorAll("[data-thread-item]")).toHaveLength(loose.length);
    });
    viewport(work()).scrollTop += offset() - 160;
    expect(viewport(work()).scrollTop).toBeGreaterThan(200);
    const before = offset();
    await userEvent.click(circle("Home"));
    await vi.waitFor(() => expect(activePane()?.dataset.profilePane).toBe("home"));
    const home = viewport(activePane()!);

    begin();
    wheel(home, -32);
    expect(work().hasAttribute("data-profile-moving")).toBe(true);
    threads.push(inserted);
    await refreshFakeShell();
    await vi.waitFor(() => {
      expect(work().querySelector('[data-thread-item$=":during-swipe"]')).not.toBeNull();
      expect(offset() - before).toBeGreaterThan(2);
    });
    wheel(home, -135);
    end();

    expect(work().hasAttribute("data-profile-hidden")).toBe(false);
    expect(Math.abs(offset() - before)).toBeLessThan(2);
    await vi.waitFor(() => expect(activePane()).toBe(work()));
    expect(Math.abs(offset() - before)).toBeLessThan(2);
  });

  it("switches one profile per swipe over the sidebar, wraps, and leaves history to the thread", async () => {
    const profiles = PROFILES.map((profile) =>
      profile.id === "work"
        ? { ...profile, icon: { kind: "lucide", name: "bot" } as const }
        : profile,
    );
    await using _app = await openApp({
      server: fakeProfileServer(ENVIRONMENT_ID, { ...SEED, profiles }),
      sidebarProfilesVersion: 2,
    });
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
    await vi.waitFor(() =>
      expect(circle("Work").element().querySelector("svg.lucide-bot")).not.toBeNull(),
    );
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
