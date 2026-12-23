import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { HistorySwipeNavigation } from "~/components/HistorySwipeNavigation";
import "~/index.css";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  answerRpc,
  deferFakeSends,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  refreshFakeShell,
  threadWithHistory,
  threadWithQuestion,
  updateFakeServerConfig,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { fakeProfile, fakeProfileServer, fakeWorkstreams } from "./fakeProfiles.test-support";
import { selectSidebarProfile } from "./state";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the socket is the only fake layer of the real app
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
  readonly supported?: boolean;
}) {
  const threads = options.threads ?? ROSTER;
  const resources = new DisposableStack();
  localStorage.clear();
  selectSidebarProfile(null);
  // A set workspace default, so a send does not wait for the project's own file.
  resources.use(installFakeEnvironment(threads, { settings: { defaultThreadEnvMode: "local" } }));
  resources.use(answerRpc("sidebarProfiles.subscribe", options.server.subscribe));
  resources.use(answerRpc("sidebarProfiles.put", options.server.put));
  resources.use(
    answerRpc("workstreamsPersonal.subscribe", () =>
      Stream.concat(
        Stream.succeed(
          fakeWorkstreams(ENVIRONMENT_ID, [
            { id: "release", name: "Release", threads: ["t-release"] },
            { id: "garden", name: "Garden", threads: ["t-garden"] },
          ]),
        ),
        Stream.never,
      ),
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
    circle(name).element().querySelector("[data-profile-mark]")?.getAttribute("data-profile-mark");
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
  const { bridge, swipe } = trackpad();
  await using swipes = await renderSwipes(bridge);
  swipe(listRow(), -1);
  expect(swipes.history()).toEqual({ back: 1, forward: 0 });
});
