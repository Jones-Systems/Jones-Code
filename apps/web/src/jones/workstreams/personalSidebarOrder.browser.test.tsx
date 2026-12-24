/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import * as DateTime from "effect/DateTime";
import "~/index.css";
import { useAtomValue } from "@effect/atom-react";
import { createMemoryHistory } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import type * as Context from "effect/Context";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import type {
  PersonalThreadRef,
  PersonalRoutedArrivalRef,
  PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import * as Schema from "effect/Schema";
import { AppRoot } from "~/AppRoot";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { usePersonalWorkstreams } from "~/state/workstreamsPersonal";
import { writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { THREAD_STATUS_FILTER_SESSION_KEY } from "../threadStatusFilter/useThreadStatusFilter";
import { personalNamedGroupsHiddenKey } from "./personalSidebarOrder";
import { personalSharedStatusFilterKey, personalStatusFilterKey } from "./personalStatusFilter";
import {
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  refreshFakeShell,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../../test/render";
import { ChatHeader } from "../../components/chat/ChatHeader";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";

const showHeader = vi.hoisted(() => ({ value: false }));
const initialActiveOrderKeys = new Map<string, string>();
vi.mock("~/components/ChatView", () => ({
  default: function TestChatView() {
    const target = useThreadRouteTarget();
    if (!showHeader.value || target?.kind !== "server") return null;
    const { environmentId, threadId } = target.threadRef;
    return (
      <header className="drag-region flex">
        <ChatHeader
          activeThreadEnvironmentId={environmentId}
          activeThreadId={threadId}
          activeThreadTitle={threadId}
          isServerThread
          activeProject={null}
          originTitle={null}
          originDescription={null}
          onOpenOrigin={() => {}}
          rightPanelOpen={false}
          onNewThreadInProject={() => {}}
        />
      </header>
    );
  },
}));
vi.mock(import("~/state/workstreamsPersonal"), async (original) => ({
  ...(await original()),
  usePersonalWorkstreams: vi.fn(),
}));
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
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  return {
    ...actual,
    primaryServerKeybindingsAtom: Atom.make(
      compileResolvedKeybindingsConfig([
        { key: "mod+shift+]", command: "thread.next" },
        { key: "mod+shift+[", command: "thread.previous" },
        { key: "mod+1", command: "thread.jump.1" },
        { key: "mod+6", command: "thread.jump.6" },
        { key: "mod+8", command: "thread.jump.8" },
      ]),
    ),
  };
});

async function withSidebar(
  inspect: (fixture: {
    router: ReturnType<typeof getRouter>;
    rows: () => string[];
    visit: (id: string) => Promise<void>;
    step: (direction: "next" | "previous", expected: string) => Promise<void>;
    setWorking: (id: string, working: boolean) => Promise<void>;
    replaySavedActiveOrder: () => Promise<ReadonlyMap<string, string>>;
    threadIds: readonly string[];
    assign: ReturnType<typeof vi.fn>;
    publishRouted: (...ids: string[]) => Promise<void>;
    acknowledgeRouted: ReturnType<typeof vi.fn>;
  }) => Promise<void>,
  {
    pinnedFixture = false,
    writableFixture = false,
    idleAlphaFixture = false,
    activeOrderFixture = false,
    persistAssignments = false,
    namedPinKeys = new Map<string, string>(),
    authoredAt = new Map<string, string>(),
  } = {},
) {
  const threadIds = [
    "a1",
    "u1",
    "b1",
    "a2",
    "u2",
    ...Array.from({ length: activeOrderFixture ? 2 : 5 }, (_, index) => `a${index + 3}`),
  ];
  const threads = threadIds.map((id) => ({
    ...threadWithHistory(id, 1),
    activeOrderKey: initialActiveOrderKeys.get(id) ?? null,
    ...(authoredAt.has(id)
      ? { latestUserAuthoredMessageAt: DateTime.makeUnsafe(authoredAt.get(id)!) }
      : {}),
    ...((pinnedFixture && !id.startsWith("u")) || namedPinKeys.has(id)
      ? {
          pinnedAt: DateTime.makeUnsafe("2026-11-17T12:00:00Z"),
          pinOrderKey: namedPinKeys.get(id) ?? null,
        }
      : {}),
    runs: threadWithHistory(id, 1).runs.map((run) => ({
      ...run,
      status: "running" as const,
      completedAt: null,
    })),
  }));
  const roster = [
    ...threads.map((thread) =>
      idleAlphaFixture && thread.id.startsWith("a") ? { ...thread, runs: [] } : thread,
    ),
    ...(pinnedFixture
      ? [
          {
            ...threadWithHistory("loose-pin", 1),
            pinnedAt: DateTime.makeUnsafe("2026-11-17T12:00:00Z"),
          },
        ]
      : []),
    { ...threadWithHistory("child", 1), sideChatOf: threads[2]!.id },
  ];
  using _environment = installFakeEnvironment(roster, { activeThreadReorder: true });
  const replaySavedActiveOrder = async () => {
    const keys = new Map(initialActiveOrderKeys);
    for (const command of dispatchedCommands()) {
      if (command.type === "thread.active.reorder") keys.set(command.threadId, command.orderKey);
    }
    for (const [index, thread] of roster.entries()) {
      roster[index] = { ...thread, activeOrderKey: keys.get(thread.id) ?? null };
    }
    await refreshFakeShell();
    return keys;
  };
  const setWorking = async (id: string, working: boolean) => {
    const index = threads.findIndex((thread) => thread.id === id);
    const thread = threads[index]!;
    roster[index] = { ...thread, runs: working ? thread.runs : [] };
    await refreshFakeShell();
  };
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const at = "2026-11-16T12:00:00.000Z";
  const state: PersonalWorkstreamsState = {
    workstreams: ["alpha", "beta"].map((id, index) => ({
      id,
      name: id,
      lifecycle: "active",
      color: null,
      orderKey: index === 0 ? "n" : "t",
      createdAt: at,
      updatedAt: at,
    })),
    environments: [
      { environmentId: ENVIRONMENT_ID, status: "ready", confirmed: true, workstreamCount: 2 },
    ],
    assignmentsByThreadKey: new Map(
      threads
        .filter((thread) => !thread.id.startsWith("u"))
        .map((thread) => [
          personalThreadKey({ environmentId: ENVIRONMENT_ID, id: thread.id }),
          {
            threadId: thread.id,
            workstreamId: thread.id.startsWith("a") ? "alpha" : "beta",
            revision: 1,
            updatedAt: at,
          },
        ]),
    ),
    pendingThreadKeys: new Set(),
    canCreate: writableFixture,
  };
  const unexpectedMutation = vi.fn(async () => {
    throw new Error("Navigation must not mutate Workstreams");
  });
  const workstreamState = Atom.make(state);
  const publishRouted = (...ids: string[]) =>
    act(() => {
      const current = appAtomRegistry.get(workstreamState);
      appAtomRegistry.set(workstreamState, {
        ...current,
        routedUnseenByThreadKey: new Map(
          ids.map((id) => {
            const threadId = ThreadId.make(id);
            const key = personalThreadKey({ environmentId: ENVIRONMENT_ID, id: threadId });
            return [
              key,
              {
                threadId,
                revision: 1,
                routedAt: at,
                workstreamId: id.startsWith("a") ? "alpha" : "beta",
              },
            ];
          }),
        ),
      });
    });
  const acknowledgeRouted = vi.fn(async (arrivals: readonly PersonalRoutedArrivalRef[]) => {
    const current = appAtomRegistry.get(workstreamState);
    const remaining = new Map(current.routedUnseenByThreadKey);
    for (const { environmentId, threadId } of arrivals) {
      remaining.delete(personalThreadKey({ environmentId, id: threadId }));
    }
    appAtomRegistry.set(workstreamState, { ...current, routedUnseenByThreadKey: remaining });
    return { accepted: true };
  });
  const assign = vi.fn(async (thread: PersonalThreadRef, workstreamId: string | null) => {
    if (persistAssignments) {
      const current = appAtomRegistry.get(workstreamState);
      const assignmentsByThreadKey = new Map(current.assignmentsByThreadKey);
      const key = personalThreadKey(thread);
      if (workstreamId === null) assignmentsByThreadKey.delete(key);
      else
        assignmentsByThreadKey.set(key, {
          threadId: thread.id,
          workstreamId,
          revision: 1,
          updatedAt: at,
        });
      appAtomRegistry.set(workstreamState, { ...current, assignmentsByThreadKey });
    }
    return { ok: true as const, value: undefined };
  });
  showHeader.value = writableFixture;
  const controller: ReturnType<typeof usePersonalWorkstreams>["controller"] = {
    state: workstreamState,
    canAssign: () => writableFixture,
    create: unexpectedMutation,
    rename: unexpectedMutation,
    setColor: unexpectedMutation,
    setLifecycle: unexpectedMutation,
    reorder: unexpectedMutation,
    remove: unexpectedMutation,
    assign: writableFixture ? assign : unexpectedMutation,
    createAndAssign: unexpectedMutation,
    setEnvironments: vi.fn(),
    loadCache: vi.fn(),
    dispose: vi.fn(),
    acknowledgeRouted,
  };
  vi.mocked(usePersonalWorkstreams).mockImplementation(function useFixtureWorkstreams() {
    return { controller, state: useAtomValue(workstreamState) };
  });
  sessionStorage.removeItem(THREAD_STATUS_FILTER_SESSION_KEY);
  using _restore = {
    [Symbol.dispose]() {
      showHeader.value = false;
      vi.mocked(usePersonalWorkstreams).mockReset();
      sessionStorage.removeItem(THREAD_STATUS_FILTER_SESSION_KEY);
      for (const key of [
        "jones:workstreams:collapsed:alpha",
        "jones:workstreams:collapsed:beta",
        "jones:workstreams:unassigned-collapsed",
        "jones:workstreams:thread-limit:alpha",
        "jones:workstreams:thread-expanded:alpha",
        "jones:workstreams:thread-limit:beta",
        "jones:workstreams:thread-expanded:beta",
        personalStatusFilterKey("alpha"),
        personalStatusFilterKey("beta"),
        personalNamedGroupsHiddenKey,
        personalSharedStatusFilterKey,
      ])
        localStorage.removeItem(key);
    },
  };
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: !activeOrderFixture && initialActiveOrderKeys.size > 0,
    sidebarWorkingShelfEnabled: false,
    onboardingCompletedAt: at,
  });
  await page.viewport(1400, 1000);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/a1`] }));
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await refreshFakeShell();
  await expect
    .element(page.getByRole("button", { name: "Collapse alpha", exact: true }))
    .toBeVisible();
  const rows = () =>
    [...screen.container.querySelectorAll<HTMLElement>("[data-personal-thread]")].map(
      (row) => JSON.parse(row.dataset.personalThread!)[1] as string,
    );
  await vi.waitFor(
    () =>
      expect(rows()).toHaveLength(
        activeOrderFixture ? threadIds.length : 8 + Number(pinnedFixture),
      ),
    { timeout: 8000 },
  );
  const visit = async (id: string) =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: id },
    });
  const step = async (direction: "next" | "previous", expected: string) => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    await userEvent.keyboard(
      direction === "next"
        ? "{Meta>}{Shift>}]{/Shift}{/Meta}"
        : "{Meta>}{Shift>}[BracketLeft]{/Shift}{/Meta}",
    );
    await vi.waitFor(() =>
      expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${expected}`),
    );
  };
  await inspect({
    router,
    rows,
    visit,
    step,
    setWorking,
    replaySavedActiveOrder,
    threadIds,
    assign,
    publishRouted,
    acknowledgeRouted,
  });
}

it("lays out Unassigned before named Workstreams and traverses that order both ways", async () => {
  await withSidebar(async ({ rows, visit, step }) => {
    const header = page.getByRole("button", { name: "Hide all Workstreams", exact: true });
    const unassigned = page.getByRole("button", { name: "Collapse Unassigned", exact: true });
    const firstNamed = page.getByRole("button", { name: "Collapse alpha", exact: true });
    expect(header.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      unassigned.element().getBoundingClientRect().top,
    );
    expect(unassigned.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      firstNamed.element().getBoundingClientRect().top,
    );
    const order = rows();
    expect(order.slice(0, 2).sort()).toEqual(["u1", "u2"]);
    expect(order.slice(2, 7).every((id) => id.startsWith("a"))).toBe(true);
    expect(order[7]).toBe("b1");
    await visit(order[0]!);
    for (const id of order.slice(1)) await step("next", id);
    for (const id of order.slice(0, -1).reverse()) await step("previous", id);
  });
});

it("collapses and reopens just the named Workstream from its left color bar", async () => {
  await withSidebar(async ({ rows }) => {
    const initial = rows();
    const rail = page.getByRole("button", {
      name: "Toggle alpha from the color bar",
      exact: true,
    });
    await rail.click();
    await vi.waitFor(() => expect(rows()).toEqual(initial.filter((id) => !id.startsWith("a"))));
    await expect.element(rail).toHaveAttribute("aria-expanded", "false");
    await rail.click();
    await vi.waitFor(() => expect(rows()).toEqual(initial));
  });
});

it("places drafts beneath the Workstreams header and visits them before Unassigned", async () => {
  await withSidebar(async ({ router, rows, visit, step }) => {
    const draftId = DraftId.make("workstreams-draft");
    const store = useComposerDraftStore.getState();
    using _draft = { [Symbol.dispose]: () => store.clearDraftThread(draftId) };
    await act(() => {
      store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make("workstreams-draft-thread"),
      });
      store.setPrompt(draftId, "Draft for the next workstream");
    });

    const header = page.getByRole("button", { name: "Hide all Workstreams", exact: true });
    const draft = page.getByTestId("sidebar-draft-row");
    const unassigned = page.getByRole("button", { name: "Collapse Unassigned", exact: true });
    await expect.element(draft).toBeVisible();
    const bounds = draft.element().getBoundingClientRect();
    expect(header.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(bounds.top);
    expect(bounds.bottom).toBeLessThanOrEqual(unassigned.element().getBoundingClientRect().top);

    const firstThread = rows()[0]!;
    await visit(firstThread);
    await userEvent.keyboard("{Meta>}{Shift>}[BracketLeft]{/Shift}{/Meta}");
    await vi.waitFor(() => expect(router.history.location.pathname).toBe(`/draft/${draftId}`));
    await expect.element(draft).toHaveAttribute("aria-current", "page");
    await step("next", firstThread);
    await userEvent.keyboard("{Meta>}1{/Meta}");
    expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${firstThread}`);

    await act(() => (header.element() as HTMLButtonElement).focus());
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByRole("button", { name: "Show all Workstreams", exact: true }))
      .toBeVisible();
    await expect.element(draft).toBeVisible();
  });
});

it("keeps sidebar drafts visible across every status filter without showing an empty state", async () => {
  await withSidebar(async ({ router, rows }) => {
    const promptDraftId = DraftId.make("status-filter-prompt-draft");
    const retainedDraftId = DraftId.make("status-filter-retained-draft");
    const store = useComposerDraftStore.getState();
    using _drafts = {
      [Symbol.dispose]() {
        store.clearDraftThread(promptDraftId);
        store.clearDraftThread(retainedDraftId);
      },
    };
    await act(() => {
      store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), promptDraftId, {
        threadId: ThreadId.make("status-filter-prompt-thread"),
        createdAt: "2026-11-17T12:00:00.000Z",
      });
      store.setPrompt(promptDraftId, "Draft stays visible under status filters");
      store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), retainedDraftId, {
        threadId: ThreadId.make("status-filter-retained-thread"),
        createdAt: "2026-11-17T12:01:00.000Z",
      });
      store.retainDraftThread(retainedDraftId);
    });

    const pill = page.getByRole("button", {
      name: /Double-click within \d+ ms to hide working threads/,
    });
    const draftRows = page.getByTestId("sidebar-draft-row");
    const clickPillAt = async (timeStamp: number) =>
      act(() => {
        // The press tells the shift guard that the user moved the rows, so it keeps the next click.
        for (const type of ["pointerdown", "pointerup"]) {
          pill.element().dispatchEvent(new PointerEvent(type, { bubbles: true }));
        }
        const event = new MouseEvent("click", { bubbles: true, detail: 1 });
        Object.defineProperty(event, "timeStamp", { value: timeStamp });
        pill.element().dispatchEvent(event);
      });

    await expect.element(draftRows.nth(0)).toBeVisible();
    await expect.element(draftRows.nth(1)).toBeVisible();

    // Single-click cycles: working -> needs input -> done -> all.
    await clickPillAt(1000);
    await expect.element(pill).toHaveAccessibleName(/Showing working\./);
    await expect.element(draftRows.nth(0)).toBeVisible();
    await expect.element(draftRows.nth(1)).toBeVisible();

    await clickPillAt(2000);
    await expect.element(pill).toHaveAccessibleName(/Showing needs input\./);
    await vi.waitFor(() => expect(rows()).toEqual([]));
    await expect.element(draftRows.nth(0)).toBeVisible();
    await expect.element(draftRows.nth(1)).toBeVisible();
    await expect.element(page.getByText("No threads yet")).not.toBeInTheDocument();

    await clickPillAt(3000);
    await expect.element(pill).toHaveAccessibleName(/Showing done\./);
    await expect.element(draftRows.nth(0)).toBeVisible();
    await expect.element(draftRows.nth(1)).toBeVisible();
    await expect.element(page.getByText("No threads yet")).not.toBeInTheDocument();

    // Double-click switches to Hide working; triple-click switches to Recent.
    await clickPillAt(4000);
    await clickPillAt(4100);
    await expect.element(pill).toHaveAccessibleName(/Showing Hide working\./);
    await vi.waitFor(() => expect(rows()).toEqual([]));
    await expect.element(draftRows.nth(0)).toBeVisible();
    await expect.element(draftRows.nth(1)).toBeVisible();
    await expect.element(page.getByText("No threads yet")).not.toBeInTheDocument();

    await clickPillAt(4200);
    await expect.element(pill).toHaveAccessibleName(/Showing recent\./);
    await expect.element(draftRows.nth(0)).toBeVisible();
    await expect.element(draftRows.nth(1)).toBeVisible();
    await expect.element(page.getByText("No threads yet")).not.toBeInTheDocument();

    // Return to Hide working and confirm clicking a draft row still navigates to it.
    await clickPillAt(5000);
    await clickPillAt(5100);
    await expect.element(pill).toHaveAccessibleName(/Showing Hide working\./);
    await userEvent.click(draftRows.nth(1));
    await vi.waitFor(() =>
      expect(router.history.location.pathname).toBe(`/draft/${promptDraftId}`),
    );
    await expect.element(draftRows.nth(1)).toHaveAttribute("aria-current", "page");

    // Thread search hides drafts while searching, then restores them under Hide working.
    const searchInput = page.getByRole("combobox", { name: "Search threads" });
    await searchInput.fill("missing query");
    await expect.element(draftRows.first()).not.toBeInTheDocument();
    await searchInput.fill("");
    await expect.element(draftRows.nth(0)).toBeVisible();
    await expect.element(draftRows.nth(1)).toBeVisible();
  });
});

// The user wrote last in b1, then a7, u1, a3, a1, u2, a2, a5, a4 and a6: across groups and pins.
const recentOrder = ["b1", "a7", "u1", "a3", "a1", "u2", "a2", "a5", "a4", "a6"];
const recentAuthoredAt = new Map(
  recentOrder.map((id, index) => [id, `2026-11-17T12:${String(30 - index)}:00.000Z`]),
);
const flatRows = () =>
  [...document.querySelectorAll<HTMLElement>("[data-thread-item]")].map((row) =>
    row.dataset.threadItem!.split(":").at(-1),
  );

it("lists every thread by the user's latest message on triple-click and traverses that order", async () => {
  await withSidebar(
    async ({ visit, step }) => {
      const pill = page.getByRole("button", {
        name: /Double-click within \d+ ms to hide working threads/,
      });
      const clickAt = async (target: Element, timeStamp: number) =>
        act(() => {
          const event = new MouseEvent("click", { bubbles: true, detail: 1 });
          Object.defineProperty(event, "timeStamp", { value: timeStamp });
          target.dispatchEvent(event);
        });
      for (const at of [1000, 1100, 1200]) await clickAt(pill.element(), at);
      await expect.element(pill).toHaveAccessibleName(/Showing recent\./);
      await vi.waitFor(() => expect(flatRows()).toEqual(recentOrder));
      expect(document.querySelector("[data-native-workstream]")).toBeNull();
      await expect.element(page.getByText("Unassigned", { exact: true })).not.toBeInTheDocument();

      await visit(recentOrder[0]!);
      for (const id of recentOrder.slice(1, 4)) await step("next", id);
      await step("previous", recentOrder[2]!);

      await clickAt(pill.element(), 3000);
      await expect.element(pill).toHaveAccessibleName(/Showing all threads\./);
      await expect
        .element(page.getByRole("button", { name: "Collapse alpha", exact: true }))
        .toBeVisible();

      // A Workstreams pill opens the same view and leaves its own filter as it was.
      const shared = document.querySelector(
        '[data-personal-status-surface="header"] [data-status-pill-segment="done"]',
      )!;
      for (const at of [5000, 5100, 5200]) await clickAt(shared, at);
      await expect.element(pill).toHaveAccessibleName(/Showing recent\./);
      await vi.waitFor(() => expect(flatRows()).toEqual(recentOrder));
      expect(localStorage.getItem(personalSharedStatusFilterKey)).toBeNull();
    },
    { authoredAt: recentAuthoredAt, namedPinKeys: new Map([["a2", "n"]]) },
  );
});

it("traverses overflow and collapsed routed rows and finds a hidden anchor before overflow", async () => {
  await withSidebar(async ({ rows, visit, step, publishRouted }) => {
    await userEvent.click(page.getByRole("button", { name: "Show 2 more threads in alpha" }));
    const alpha = rows().filter((id) => id.startsWith("a"));
    await userEvent.click(page.getByRole("button", { name: "Show only 5 threads in alpha" }));
    await userEvent.click(page.getByRole("button", { name: "Collapse beta", exact: true }));
    await publishRouted(alpha[6]!, "b1");
    expect(rows().slice(2)).toEqual([...alpha.slice(0, 5), alpha[6], "b1"]);
    await visit(alpha[5]!);
    await step("previous", alpha[6]!);
    await step("next", "b1");
    await step("previous", alpha[6]!);
  });
});

it("keeps routed arrivals on title double-click rename and dismisses them on committed minimize", async () => {
  await withSidebar(
    async ({ publishRouted, rows, acknowledgeRouted }) => {
      await publishRouted("a1");
      using _timers = fakeTimers();
      // Focus restoration on Escape can show a tooltip with the same name as the title.
      const title = page
        .getByTestId("personal-workstream-title")
        .and(page.getByText("alpha", { exact: true }));
      await userEvent.dblClick(title);
      const editor = page.getByRole("textbox", { name: "Workstream name", exact: true });
      expect(editor.element()).toBeTruthy();
      await act(() => vi.advanceTimersByTime(500));
      expect(acknowledgeRouted).not.toHaveBeenCalled();
      await userEvent.keyboard("{Escape}");
      expect(rows()).toContain("a1");
      await userEvent.click(title);
      expect(acknowledgeRouted).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTime(500));
      expect(acknowledgeRouted).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({ threadId: "a1", workstreamId: "alpha", revision: 1 }),
      ]);
      expect(rows().some((id) => id.startsWith("a"))).toBe(false);
    },
    { writableFixture: true },
  );
});

it("expands around a selected peek and clears its retention on the next minimize", async () => {
  await withSidebar(async ({ publishRouted, rows, visit, acknowledgeRouted }) => {
    const toggle = async (action: "Collapse" | "Expand") =>
      await act(() => {
        const button = page
          .getByRole("button", { name: `${action} alpha`, exact: true })
          .element() as HTMLButtonElement;
        button.click();
      });
    await toggle("Collapse");
    await publishRouted("a7");
    await visit("a7");
    await toggle("Expand");
    expect(acknowledgeRouted).not.toHaveBeenCalled();
    expect(rows()).toContain("a7");
    await publishRouted();
    expect(rows()).toContain("a7");
    await toggle("Collapse");
    expect(rows()).not.toContain("a7");
  });
});

it("skips collapsed groups in traversal and numeric jumps", async () => {
  await withSidebar(async ({ router, rows, visit, step }) => {
    const order = rows();
    await visit(order[0]!);
    // Click the title's gesture layer rather than the background toggle beneath it.
    await userEvent.click(page.getByText("beta", { exact: true }));
    expect(rows()).toEqual(order.slice(0, -1));
    await visit("child");
    await step("previous", order[6]!);
    await visit("b1");
    await step("previous", order[6]!);
    await userEvent.click(page.getByText("beta", { exact: true }));
    await step("next", "b1");
    await userEvent.click(page.getByRole("button", { name: "Collapse Unassigned", exact: true }));
    expect(rows()).toEqual(order.slice(2));
    await userEvent.keyboard("{Meta>}1{/Meta}");
    expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/b1`);
    await userEvent.click(page.getByRole("button", { name: "Expand Unassigned", exact: true }));
    expect(rows()).toEqual(order);
    await userEvent.keyboard("{Meta>}1{/Meta}");
    expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/b1`);
  });
});

it("leaves hidden Workstream rows out of traversal and numeric jumps, keeping only the routed row as an anchor", async () => {
  await withSidebar(async ({ router, rows, visit, step }) => {
    const order = rows();
    const pathname = () => router.history.location.pathname;
    const clickDisclosureArrow = async (name: string) => {
      const disclosure = page.getByRole("button", { name, exact: true });
      const button = disclosure.element();
      const bounds = button.getBoundingClientRect();
      const arrow = button.querySelector("svg")!.getBoundingClientRect();
      await userEvent.click(disclosure, {
        position: { x: arrow.left + arrow.width / 2 - bounds.left, y: bounds.height / 2 },
      });
    };
    await clickDisclosureArrow("Hide all Workstreams");
    await vi.waitFor(() => expect([...rows()].sort()).toEqual(["u1", "u2"]));
    const unassigned = rows();
    // The route starts on a hidden Workstream row: it anchors the step but no other hidden row does.
    await step("previous", unassigned[1]!);
    await step("previous", unassigned[0]!);
    await step("next", unassigned[1]!);
    await visit("b1");
    await step("previous", unassigned[1]!);
    await userEvent.keyboard("{Meta>}1{/Meta}");
    expect(pathname()).toBe(`/${ENVIRONMENT_ID}/${unassigned[1]}`);
    await userEvent.keyboard("{Meta>}6{/Meta}");
    expect(pathname()).toBe(`/${ENVIRONMENT_ID}/${unassigned[1]}`);
    await clickDisclosureArrow("Show all Workstreams");
    await vi.waitFor(() => expect(rows()).toEqual(order));
    await step("next", order[2]!);
  });
});

it("indents real Workstream thread rows by 8 px and leaves Unassigned rows flush", async () => {
  await withSidebar(async () => {
    const list = (label: string) =>
      document.querySelector<HTMLElement>(`[data-personal-thread-list][aria-label="${label}"]`)!;
    const offset = (label: string) =>
      list(label).querySelector("[data-personal-thread]")!.getBoundingClientRect().left -
      list(label).getBoundingClientRect().left;
    for (const label of ["alpha threads", "beta threads"]) {
      expect(getComputedStyle(list(label)).paddingLeft).toBe("8px");
      expect(offset(label)).toBeCloseTo(8, 1);
    }
    expect(getComputedStyle(list("Unassigned threads")).paddingLeft).toBe("0px");
    expect(offset("Unassigned threads")).toBeCloseTo(0, 1);
  });
});

it("honors saved active order in Workstreams and Unassigned with project folders enabled", async () => {
  initialActiveOrderKeys.set("a1", "z");
  initialActiveOrderKeys.set("u1", "z");
  using _clearOrder = { [Symbol.dispose]: () => initialActiveOrderKeys.clear() };
  await withSidebar(async ({ rows }) => {
    await userEvent.click(
      page.getByRole("button", { name: "Show 2 more threads in alpha", exact: true }),
    );
    expect(rows().slice(0, 2)).toEqual(["u2", "u1"]);
    expect(
      rows()
        .filter((id) => id.startsWith("a"))
        .at(-1),
    ).toBe("a1");
  });
});

it("uses local Workstream status overrides for rendered rows, traversal and numeric jumps", async () => {
  await withSidebar(async ({ router, rows, visit, step }) => {
    const setWorking = (id: string) =>
      writeLocalStorageValue(
        personalStatusFilterKey(id),
        "working",
        "working",
        Schema.Literals(["working"]),
      );
    setWorking("alpha");
    const globalFilter = page.getByRole("button", { name: /Showing all threads\. Next:/ });
    await userEvent.click(globalFilter);
    await userEvent.keyboard("{Enter}{Enter}");
    await vi.waitFor(() => {
      expect(rows()).toHaveLength(5);
      expect(rows().every((id) => id.startsWith("a"))).toBe(true);
    });
    const alphaOrder = rows();
    await visit(alphaOrder[0]!);
    await step("next", alphaOrder[1]!);
    setWorking("beta");
    await vi.waitFor(() => expect(rows()).toEqual([...alphaOrder, "b1"]));
    await visit(alphaOrder[4]!);
    await step("next", "b1");
    await step("previous", alphaOrder[4]!);
    await userEvent.keyboard("{Meta>}6{/Meta}");
    expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${alphaOrder[4]}`);
  });
});

it("keeps next, previous and numeric jumps aligned with truncated and expanded rows", async () => {
  await withSidebar(async ({ router, rows, visit, step, threadIds }) => {
    const order = rows().slice(2);
    expect(order.slice(0, 5).every((id) => id.startsWith("a"))).toBe(true);
    expect(order[5]).toBe("b1");
    await visit(order[4]!);
    await step("next", "b1");
    await step("previous", order[4]!);
    const hiddenAlpha = threadIds.find((id) => id.startsWith("a") && !order.includes(id))!;
    await visit(hiddenAlpha);
    await step("next", "b1");
    await visit(hiddenAlpha);
    await step("previous", order[4]!);
    await userEvent.keyboard("{Meta>}8{/Meta}");
    expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${order[4]}`);
    await userEvent.click(
      page.getByRole("button", { name: "Show 2 more threads in alpha", exact: true }),
    );
    const expandedOrder = rows().slice(2);
    expect(expandedOrder).toHaveLength(8);
    await visit(expandedOrder[4]!);
    await step("next", expandedOrder[5]!);
    await step("next", expandedOrder[6]!);
    await step("next", "b1");
    await userEvent.click(
      page.getByRole("button", { name: "Show only 5 threads in alpha", exact: true }),
    );
    await step("previous", order[4]!);
  });
});

it("steps from the open thread's former position when it starts working and its row disappears", async () => {
  await withSidebar(
    async ({ router, rows, visit, step, setWorking }) => {
      writeLocalStorageValue(
        personalStatusFilterKey("alpha"),
        "hide-working",
        "hide-working",
        Schema.Literals(["hide-working"]),
      );
      const alphaRows = () => rows().filter((id) => id.startsWith("a"));
      await vi.waitFor(() => expect(alphaRows()).toHaveLength(5));
      const before = alphaRows();
      const current = before[4]!;

      for (const direction of ["next", "previous"] as const) {
        await visit(current);
        await vi.waitFor(() => expect(alphaRows()).toEqual(before));
        await setWorking(current, true);
        await vi.waitFor(() => {
          expect(alphaRows()).toHaveLength(5);
          expect(alphaRows()).not.toContain(current);
        });
        expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${current}`);
        // The sixth row moves into the five-row window when the active row disappears.
        const expected = direction === "next" ? alphaRows()[4]! : before[3]!;
        await step(direction, expected);
        await setWorking(current, false);
        await vi.waitFor(() => expect(alphaRows()).toEqual(before));
      }
    },
    { idleAlphaFixture: true },
  );
});

it("shows each pin once in its lane and starts traversal with the Unassigned pin", async () => {
  await withSidebar(
    async ({ rows, visit, step, router }) => {
      expect(rows()).toHaveLength(9);
      expect(rows()[0]).toBe("loose-pin");
      const findPin = () =>
        [...document.querySelectorAll<HTMLElement>("li[data-thread-item]")].filter((row) =>
          row.dataset.threadItem?.includes("loose-pin"),
        );
      await vi.waitFor(() => expect(findPin()).toHaveLength(1));
      expect(
        findPin()[0]!.closest("[data-native-workstream]")?.getAttribute("data-native-workstream"),
      ).toBe("null");
      expect(document.querySelector('[data-testid="sidebar-pinned-header"]')).toBeNull();
      await expect
        .element(page.getByRole("button", { name: "Show 2 more threads in alpha", exact: true }))
        .toBeVisible();
      await visit("loose-pin");
      await step("next", rows()[1]!);
      await userEvent.keyboard("{Meta>}1{/Meta}");
      expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${rows()[1]}`);
    },
    { pinnedFixture: true },
  );
});

it("uses the same pins-first order for the named window and keyboard navigation", async () => {
  initialActiveOrderKeys.set("a1", "0c");
  using _clearOrder = { [Symbol.dispose]: () => initialActiveOrderKeys.clear() };
  await withSidebar(
    async ({ rows, visit, step }) => {
      const alphaRows = () => rows().filter((id) => id.startsWith("a"));
      expect(alphaRows()).toEqual(["a7", "a6", "a2", "a3", "a4"]);
      await visit("a6");
      await step("next", "a2");
      await step("previous", "a6");
      await userEvent.click(
        page.getByRole("button", { name: "Show 2 more threads in alpha", exact: true }),
      );
      expect(alphaRows()).toEqual(["a7", "a6", "a2", "a3", "a4", "a5", "a1"]);
      await visit("a4");
      await step("next", "a5");
      await step("next", "a1");
      await userEvent.click(
        page.getByRole("button", { name: "Show only 5 threads in alpha", exact: true }),
      );
      expect(alphaRows()).toEqual(["a7", "a6", "a2", "a3", "a4"]);
    },
    {
      namedPinKeys: new Map([
        ["a6", "m"],
        ["a7", "c"],
      ]),
    },
  );
});

it("offers single-thread actions from the header even when Workstream filters hide a selected thread", async () => {
  await withSidebar(
    async ({ rows, visit, assign }) => {
      const threadId = rows().find((id) => id.startsWith("a"))!;
      await visit(threadId);
      const row = page.getByTestId("sidebar-row-card").filter({ hasText: threadId });
      const header = page.getByRole("button", { name: `Thread actions for ${threadId}` });
      const previousSelection = useThreadSelectionStore.getState();
      using _selection = {
        [Symbol.dispose]: () =>
          useThreadSelectionStore.setState({
            selectedThreadKeys: previousSelection.selectedThreadKeys,
            anchorThreadKey: previousSelection.anchorThreadKey,
          }),
      };
      const setFilter = (filter: "working" | "hide-working") =>
        writeLocalStorageValue(
          personalStatusFilterKey("alpha"),
          filter,
          filter,
          Schema.Literals(["working", "hide-working"]),
        );
      // A single-thread menu offers Rename: the header labels it "Rename thread", a row "Rename…".
      const assignToBeta = async (trigger: typeof header, renameLabel = "Rename thread") => {
        const previousCalls = assign.mock.calls.length;
        await userEvent.click(trigger, { button: "right", timeout: 3000 });
        await expect
          .element(page.getByRole("menuitem", { name: renameLabel, exact: true }), {
            timeout: 3000,
          })
          .toBeVisible();
        await userEvent.click(page.getByRole("menuitem", { name: "Assign thread" }), {
          timeout: 3000,
        });
        await userEvent.click(page.getByRole("menuitemradio", { name: "beta", exact: true }), {
          timeout: 3000,
        });
        await vi.waitFor(() => {
          expect(assign).toHaveBeenCalledTimes(previousCalls + 1);
          expect(assign).toHaveBeenLastCalledWith(
            expect.objectContaining({ id: threadId }),
            "beta",
          );
        });
      };

      await assignToBeta(header);
      setFilter("working");
      await expect.element(row).toBeVisible();
      await expect
        .element(
          page.getByRole("list", { name: "alpha threads" }).getByTestId("sidebar-row-card").first(),
        )
        .toHaveAccessibleName(new RegExp(`^Thread ${threadId}, Working`));
      await assignToBeta(row, "Rename…");
      await userEvent.click(row, { modifiers: ["Meta"] });
      await userEvent.click(row, { button: "right" });
      await expect
        .element(page.getByRole("menuitem", { name: "Settle (1)", exact: true }))
        .toBeVisible();
      await userEvent.keyboard("{Escape}");
      await assignToBeta(header);

      setFilter("hide-working");
      await vi.waitFor(() => expect(rows()).not.toContain(threadId));
      await assignToBeta(header);
      await userEvent.click(header, { button: "right" });
      await userEvent.click(page.getByRole("menuitem", { name: "Rename thread", exact: true }));
      await expect.element(page.getByRole("textbox", { name: "Thread title" })).toBeVisible();
      await userEvent.keyboard("{Escape}");

      await page.getByRole("combobox", { name: "Search threads" }).fill("synthetic search");
      await expect
        .element(page.getByRole("list", { name: "beta threads" }))
        .not.toBeInTheDocument();
      await assignToBeta(header);
      expect(assign).toHaveBeenCalledTimes(5);
    },
    { writableFixture: true },
  );
});

it("rejects a leading move across a keyless sibling excluded by the status filter", async () => {
  initialActiveOrderKeys.set("a3", "m");
  initialActiveOrderKeys.set("a4", "t");
  using _clearOrder = { [Symbol.dispose]: () => initialActiveOrderKeys.clear() };
  const options = { activeOrderFixture: true, idleAlphaFixture: true, writableFixture: true };
  await withSidebar(async ({ rows, setWorking, replaySavedActiveOrder }) => {
    const alphaOrder = () => rows().filter((id) => id.startsWith("a"));
    expect(alphaOrder()).toEqual(["a1", "a2", "a3", "a4"]);
    await setWorking("a2", true);
    writeLocalStorageValue(
      personalStatusFilterKey("alpha"),
      "hide-working",
      "hide-working",
      Schema.Literals(["hide-working"]),
    );
    await vi.waitFor(() => expect(alphaOrder()).toEqual(["a1", "a3", "a4"]));
    const row = (id: string) =>
      [...document.querySelectorAll<HTMLElement>("[data-personal-thread]")].find(
        (entry) => entry.dataset.personalThread === JSON.stringify([ENVIRONMENT_ID, id]),
      )!;
    const press = (target: EventTarget, type: string, element: Element, fraction: number) => {
      const bounds = element.getBoundingClientRect();
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          isPrimary: true,
          button: 0,
          buttons: type === "pointerup" ? 0 : 1,
          clientX: bounds.left + bounds.width / 2,
          clientY: bounds.top + bounds.height * fraction,
        }),
      );
    };
    const moved = row("a4");
    const neighbor = row("a1");
    await act(() => {
      press(moved, "pointerdown", moved, 0.5);
      press(document, "pointermove", neighbor, 0.2);
    });
    const gap = document.querySelector("[data-personal-thread-insertion]")!;
    expect(gap?.nextElementSibling).toBe(neighbor);
    await act(() => press(document, "pointerup", gap, 0.5));
    await expect
      .element(page.getByText("Thread can't be placed here", { exact: true }))
      .toBeVisible();
    expect(dispatchedCommands().filter(({ type }) => type === "thread.active.reorder")).toEqual([]);
    await replaySavedActiveOrder();
    await vi.waitFor(() => expect(alphaOrder()).toEqual(["a1", "a3", "a4"]));
  }, options);
  await withSidebar(async ({ rows }) => {
    expect(rows().filter((id) => id.startsWith("a"))).toEqual(["a1", "a2", "a3", "a4"]);
  }, options);
});

it.each(["menu", "drag"] as const)(
  "moves a Shift-selected range together through the %s and keeps other threads in place",
  async (gesture) => {
    using _selection = {
      [Symbol.dispose]: () => useThreadSelectionStore.getState().clearSelection(),
    };
    await withSidebar(
      async ({ assign }) => {
        const keyOf = (id: string) =>
          personalThreadKey({ environmentId: ENVIRONMENT_ID, id: ThreadId.make(id) });
        const rowSelector = (id: string) => `[data-personal-thread=${CSS.escape(keyOf(id))}]`;
        const thread = (id: string) =>
          page.elementLocator(
            document.querySelector(`${rowSelector(id)} [data-testid="sidebar-row-card"]`)!,
          );
        await userEvent.click(thread("u1"));
        await userEvent.click(thread("u2"), { modifiers: ["Shift"] });
        expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(
          new Set(
            ["u1", "u2"].map((id) =>
              scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, ThreadId.make(id))),
            ),
          ),
        );
        if (gesture === "menu") {
          await userEvent.click(thread("u2"), { button: "right" });
          await userEvent.click(
            page.getByRole("menuitem", { name: "Assign threads (2)", exact: true }),
          );
          await userEvent.click(page.getByRole("menuitemradio", { name: "beta", exact: true }));
        } else {
          const source = thread("u2").element().closest("[data-personal-thread]")!;
          const destination = page
            .getByRole("button", { name: "Collapse beta", exact: true })
            .element();
          const pointer = (target: EventTarget, type: string, element: Element) => {
            const { left, top, width, height } = element.getBoundingClientRect();
            target.dispatchEvent(
              new PointerEvent(type, {
                bubbles: true,
                cancelable: true,
                pointerId: 1,
                isPrimary: true,
                button: 0,
                buttons: type === "pointerup" ? 0 : 1,
                clientX: left + width / 2,
                clientY: top + height / 2,
              }),
            );
          };
          await act(() => {
            pointer(source, "pointerdown", source);
            pointer(document, "pointermove", destination);
          });
          expect(destination.closest("[data-thread-drop-target]")).not.toBeNull();
          expect(
            document.querySelector("[data-thread-context-drag-preview]")?.textContent ?? "",
          ).toContain("+1");
          expect(assign).not.toHaveBeenCalled();
          await act(() => pointer(document, "pointerup", destination));
        }
        const inGroup = (name: string, id: string) =>
          page.getByRole("list", { name }).element().querySelector(rowSelector(id));
        await vi.waitFor(() => {
          for (const id of ["u1", "u2", "b1"]) expect(inGroup("beta threads", id)).not.toBeNull();
        });
        expect(inGroup("alpha threads", "a1")).not.toBeNull();
        expect(assign.mock.calls.map(([moved, id]) => [moved.id, id])).toEqual(
          expect.arrayContaining([
            ["u1", "beta"],
            ["u2", "beta"],
          ]),
        );
        expect(assign).toHaveBeenCalledTimes(2);
      },
      { writableFixture: true, persistAssignments: true },
    );
  },
);
