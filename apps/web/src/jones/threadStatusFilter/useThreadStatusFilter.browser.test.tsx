import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { secondTick } from "@t3tools/client-runtime/clock";
import * as DateTime from "effect/DateTime";
import { Profiler } from "react";
import {
  __setClientSettingsForTests,
  __resetClientSettingsPersistenceForTests,
  persistClientSettingsPatch,
} from "../../hooks/useSettings";
import { act, fakeTimers, render as renderTest, type Screen } from "../../../test/render";

import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { makeThreadFixture } from "../../test-fixtures";
import { useUiStateStore } from "../../uiStateStore";
import type { SidebarThreadSummary } from "../../types";
import { useThreadStatusSelection } from "./useThreadStatusFilter";
import type { ThreadStatusFilter } from "./model";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { fakeProfile, fakeProfileServer } from "../sidebarProfiles/fakeProfiles.test-support";
import {
  chooseDraftProfile,
  chooseDraftWorkstream,
  readDraftProfileId,
  seedDraftProfile,
  startedThreadProfileId,
} from "../sidebarProfiles/draftProfile";
import {
  bindSidebarProfiles,
  readActiveSidebarProfile,
  readSidebarProfiles,
  registerProfilePager,
  renderListedProfile,
  SELECTED_SIDEBAR_PROFILE_KEY,
  selectSidebarProfile,
  sidebarProfilesController,
  sidebarProfileSwitchAtom,
  stepSidebarProfile,
  useListedSidebarProfileChoice,
} from "../sidebarProfiles/state";

const completed = "2026-10-17T12:00:00.000Z";
const visited = "2026-10-17T11:00:00.000Z";
const thread = makeThreadFixture({
  id: ThreadId.make("selected"),
  environmentId: EnvironmentId.make("first"),
  lastVisitedAt: visited,
  latestRun: {
    runId: "run" as never,
    status: "completed",
    assistantMessageId: null,
    requestedAt: visited,
    startedAt: visited,
    completedAt: completed,
  },
  runtime: null,
});
const key = (row: SidebarThreadSummary) =>
  scopedThreadKey(scopeThreadRef(row.environmentId, row.id));

type Input = {
  threads: SidebarThreadSummary[];
  layout: "current" | "legacy";
  filter: ThreadStatusFilter;
  selected: string | null;
};
function Selection(props: Input) {
  const selection = useThreadStatusSelection(
    props.threads,
    props.filter,
    props.layout,
    undefined,
    props.selected,
  );
  const secondPass = useThreadStatusSelection(
    props.threads,
    props.filter,
    props.layout,
    undefined,
    props.selected,
  );
  return (
    <>
      <output>{JSON.stringify(selection.counts)}</output>
      <ul>
        {selection.threads.map((row) => (
          <li key={key(row)}>{key(row)}</li>
        ))}
      </ul>
      <ol>
        {secondPass.threads.map((row) => (
          <li key={key(row)}>{key(row)}</li>
        ))}
      </ol>
    </>
  );
}
let root: Screen;
let container: HTMLDivElement;
let input: Input;
const render = async (updates: Partial<Input> = {}) => {
  input = { ...input, ...updates };
  return await act(async () => await root.rerender(<Selection {...input} />));
};
const visible = () => [...container.querySelectorAll("ul li")].map((row) => row.textContent);
async function setupTest(): Promise<AsyncDisposable> {
  let initialized = false;
  async function cleanup() {
    const screen = initialized ? root : undefined;
    try {
      await act(async () => screen?.unmount());
    } finally {
      try {
        await screen?.[Symbol.asyncDispose]();
      } finally {
        vi.restoreAllMocks();
        __resetClientSettingsPersistenceForTests();
        vi.unstubAllGlobals();
      }
    }
  }
  try {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    useUiStateStore.setState({ threadLastVisitedAtById: {} });
    container = document.createElement("div");
    root = await renderTest(null, { container: container, router: false });
    initialized = true;
    input = { threads: [thread], layout: "current", filter: "done", selected: key(thread) };

    return { [Symbol.asyncDispose]: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

describe.each(["current", "legacy"] as const)("%s active status-filter retention", (layout) => {
  it("counts and positively filters only roots while keeping children reachable in All", async () => {
    await using _fixture = await setupTest();
    const working: SidebarThreadSummary = {
      ...thread,
      id: ThreadId.make("working"),
      runtime: {
        status: "running",
        providerName: "Codex",
        providerInstanceId: thread.providerInstanceId,
        activeRunId: null,
        lastError: null,
        updatedAt: completed,
      },
      pendingBackgroundTasks: [{ taskId: "monitor", kind: "monitor" }],
    };
    const inputThread = { ...thread, id: ThreadId.make("input"), hasPendingUserInput: true };
    const roots = [working, inputThread, thread];
    const children = roots.flatMap((root) => [
      ...(["subagent", "fork"] as const).map((relationshipToParent) => ({
        ...root,
        id: ThreadId.make(`${root.id}-${relationshipToParent}`),
        lineage: { rootThreadId: root.id, parentThreadId: root.id, relationshipToParent },
      })),
      {
        ...root,
        id: ThreadId.make(`${root.id}-delegated`),
        delegatedFrom: {
          environmentId: EnvironmentId.make("unlisted"),
          threadId: root.id,
          title: "Parent",
        },
      },
    ]);
    const roster = [...roots, ...children];
    await render({ layout, threads: roster, filter: "all", selected: null });
    const counts = () => container.querySelector("output")?.textContent;
    expect(counts()).toBe('{"working":1,"input":1,"done":1}');
    expect(visible()).toEqual(roster.map(key));
    for (const [filter, root] of [
      ["working", working],
      ["input", inputThread],
      ["done", thread],
    ] as const) {
      await render({ filter });
      expect(visible()).toEqual([key(root)]);
      expect(counts()).toBe('{"working":1,"input":1,"done":1}');
    }
    await render({ filter: "hide-working" });
    expect(visible()).toEqual(roster.filter((row) => !row.pendingBackgroundTasks?.length).map(key));
    await render({ filter: "done", threads: children, selected: key(children[0]!) });
    expect(counts()).toBe('{"working":0,"input":0,"done":0}');
    expect(visible()).toEqual([]);
  });
  it("drops retained status rows when they become children", async () => {
    await using _fixture = await setupTest();
    await render({ layout });
    expect(visible()).toEqual([key(thread)]);
    await render({
      threads: [
        {
          ...thread,
          lineage: {
            rootThreadId: ThreadId.make("parent"),
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "fork",
          },
        },
      ],
    });
    expect(visible()).toEqual([]);
    expect(container.querySelector("output")?.textContent).toBe('{"working":0,"input":0,"done":0}');
  });
  it("retains a selected completion after its read watermark changes, with actual counts", async () => {
    await using _fixture = await setupTest();
    await render({ layout });
    expect(visible()).toEqual([key(thread)]);
    await render({ threads: [{ ...thread, lastVisitedAt: completed }] });
    expect(visible()).toEqual([key(thread)]);
    expect(container.querySelector("ol li")?.textContent).toBe(key(thread));
    expect(container.querySelector("output")?.textContent).toBe('{"working":0,"input":0,"done":0}');
    await render({ selected: null });
    expect(visible()).toEqual([]);
  });
  it("retains Needs Input through a response, and resets on filter change", async () => {
    await using _fixture = await setupTest();
    await render({ layout, filter: "input", threads: [{ ...thread, hasPendingUserInput: true }] });
    await render({ threads: [{ ...thread, lastVisitedAt: completed }] });
    expect(visible()).toEqual([key(thread)]);
    await render({ filter: "all" });
    await render({ filter: "input" });
    expect(visible()).toEqual([]);
  });
  it("never retains a nonqualifying selection or the same ID in a different environment", async () => {
    await using _fixture = await setupTest();
    await render({ layout, threads: [{ ...thread, lastVisitedAt: completed }] });
    expect(visible()).toEqual([]);
    await render({ threads: [thread] });
    await render({ threads: [{ ...thread, lastVisitedAt: completed }] });
    expect(visible()).toEqual([key(thread)]);
    await render({ selected: key({ ...thread, environmentId: EnvironmentId.make("other") }) });
    expect(visible()).toEqual([]);
  });
  it("drops a removed scoped row and does not revive its old retention when it returns", async () => {
    await using _fixture = await setupTest();
    await render({ layout });
    await render({ threads: [] });
    expect(visible()).toEqual([]);
    await render({ threads: [{ ...thread, lastVisitedAt: completed }] });
    expect(visible()).toEqual([]);
  });
  it("preserves a completion read through the local compatibility watermark", async () => {
    await using _fixture = await setupTest();
    const legacyThread = { ...thread };
    delete legacyThread.lastVisitedAt;
    await render({ layout, threads: [legacyThread] });
    await act(async () =>
      useUiStateStore.setState({ threadLastVisitedAtById: { [key(thread)]: visited } }),
    );
    expect(visible()).toEqual([key(thread)]);
    await act(async () =>
      useUiStateStore.setState({ threadLastVisitedAtById: { [key(thread)]: completed } }),
    );
    expect(visible()).toEqual([key(thread)]);
  });
});

describe.each(["current", "legacy"] as const)("%s activity window selection", (layout) => {
  it.each([false, true])(
    "removes settled threads from status counts and filters (activity window: %s)",
    async (enabled) => {
      await using _fixture = await setupTest();
      using _timers = fakeTimers();
      vi.setSystemTime(new Date(completed));
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        threadActivityWindowEnabled: enabled,
      });

      const done = {
        ...thread,
        source: { ...thread.source, latestRunCompletedAt: DateTime.makeUnsafe(completed) },
      };
      const settledInput = {
        ...done,
        id: ThreadId.make("settled-input"),
        settledOverride: "settled" as const,
        hasPendingUserInput: true,
      };
      const counts = () => JSON.parse(container.querySelector("output")!.textContent!);
      await render({ layout, threads: [done, settledInput] });
      expect(counts()).toEqual({ working: 0, input: 0, done: 1 });
      expect(visible()).toEqual([key(done)]);

      const settledDone = { ...done, settledOverride: "settled" as const };
      await render({ threads: [settledDone, settledInput] });
      expect(counts()).toEqual({ working: 0, input: 0, done: 0 });
      expect(visible()).toEqual([]);
      await render({ filter: "all" });
      expect(visible()).toEqual([key(done), key(settledInput)]);

      await render({
        filter: "done",
        threads: [{ ...settledDone, settledOverride: "active" }, settledInput],
      });
      expect(counts()).toEqual({ working: 0, input: 0, done: 1 });
      expect(visible()).toEqual([key(done)]);
    },
  );

  it("renders when a snooze ends, not on every second before that", async () => {
    await using _fixture = await setupTest();
    using _timers = fakeTimers();
    vi.setSystemTime(new Date("2026-10-17T15:00:00.000Z"));
    const snoozed = {
      ...thread,
      hasPendingUserInput: true,
      pendingUserInputAt: visited,
      snoozedAt: completed,
      snoozedUntil: "2026-10-17T15:00:20.500Z",
    };
    const onRender = vi.fn();
    await act(async () =>
      root.rerender(
        <Profiler id="selection" onRender={onRender}>
          <Selection threads={[snoozed]} layout={layout} filter="input" selected={null} />
        </Profiler>,
      ),
    );
    expect(visible()).toEqual([]);

    onRender.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(onRender, "renders while nothing changed").not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(visible()).toEqual([key(thread)]);
  });

  it("updates settings, includes read Done, preserves All and Hide working, then expires the active row", async () => {
    await using _fixture = await setupTest();
    using _timers = fakeTimers();
    vi.setSystemTime(new Date("2026-10-17T15:00:00.000Z"));
    const read = {
      ...thread,
      lastVisitedAt: completed,
      source: { ...thread.source, latestRunCompletedAt: DateTime.makeUnsafe(completed) },
    };
    const staleWorking = {
      ...thread,
      id: ThreadId.make("stale-working"),
      runtime: {
        status: "running" as const,
        providerName: "Codex",
        providerInstanceId: thread.providerInstanceId,
        activeRunId: null,
        lastError: null,
        updatedAt: completed,
      },
    };
    await render({ layout, threads: [read, staleWorking] });
    expect(visible()).toEqual([]);
    await act(async () => {
      await persistClientSettingsPatch({ threadActivityWindowEnabled: true }, async () => {});
    });
    expect(visible()).toEqual([key(thread)]);
    expect(container.querySelector("output")?.textContent).toBe('{"working":0,"input":0,"done":1}');
    await render({ filter: "all" });
    expect(visible()).toEqual([key(thread), key(staleWorking)]);
    await render({ filter: "hide-working" });
    expect(visible()).toEqual([key(thread)]);
    expect(container.querySelector("output")?.textContent).toBe('{"working":0,"input":0,"done":1}');
    await render({ filter: "done" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(visible()).toEqual([]);
    await act(async () => {
      await persistClientSettingsPatch({ threadActivityWindowAmount: 4 }, async () => {});
    });
    expect(visible()).toEqual([key(thread)]);
    await act(async () => {
      await persistClientSettingsPatch({ threadActivityWindowAmount: 1 }, async () => {});
    });
    expect(visible()).toEqual([]);
  });
  it("drops acknowledged Input retention at expiry and when the window changes", async () => {
    await using _fixture = await setupTest();
    using _timers = fakeTimers();
    vi.setSystemTime(new Date("2026-10-17T14:00:00.000Z"));
    await act(async () => {
      await persistClientSettingsPatch({ threadActivityWindowEnabled: true }, async () => {});
    });
    await render({ layout, filter: "input", threads: [{ ...thread, hasPendingUserInput: true }] });
    expect(visible()).toEqual([key(thread)]);
    await render({ threads: [thread] });
    expect(visible()).toEqual([key(thread)]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(visible()).toEqual([]);
    await render({
      threads: [
        { ...thread, hasPendingUserInput: true, latestUserMessageAt: "2026-10-17T14:01:00.000Z" },
      ],
    });
    expect(visible()).toEqual([key(thread)]);
    await render({ threads: [{ ...thread, latestUserMessageAt: "2026-10-17T14:01:00.000Z" }] });
    expect(visible()).toEqual([key(thread)]);
    await act(async () => {
      await persistClientSettingsPatch({ threadActivityWindowUnit: "days" }, async () => {});
    });
    expect(visible()).toEqual([]);
  });
});

const MINI = "mini" as EnvironmentId;
const [WORK, HOME, LAB] = [
  fakeProfile("work", "Work", "a0"),
  fakeProfile("home", "Home", "a1"),
  fakeProfile("lab", "Lab", "a2"),
];
let generation = 0;

/** Connects to `server` as a new session would. */
function connect(server: ReturnType<typeof fakeProfileServer>, capable = true) {
  const client = {
    "sidebarProfiles.subscribe": server.subscribe,
    "sidebarProfiles.put": server.put,
  } as unknown as WsRpcProtocolClient;
  bindSidebarProfiles(
    [{ environmentId: MINI, generation: ++generation, connected: true, capable, writable: true }],
    () => client,
  );
}
async function connected(...args: Parameters<typeof connect>) {
  connect(...args);
  await vi.waitFor(() =>
    expect(readSidebarProfiles().profiles.map(({ name }) => name)).toEqual(args[0].names()),
  );
}
const active = () => readActiveSidebarProfile()?.name ?? "All";

/** No connection, no stored choice, and All selected; the same again when the test ends. */
function freshProfiles(): Disposable {
  const reset = () => {
    bindSidebarProfiles([], () => undefined);
    localStorage.clear();
    selectSidebarProfile(null);
  };
  reset();
  return { [Symbol.dispose]: reset };
}

describe("sidebar profile state", () => {
  describe("the selected profile", () => {
    it("is remembered, and reads as All while unknown or after deletion", async () => {
      using _profiles = freshProfiles();
      await connected(fakeProfileServer(MINI, { profiles: [WORK, HOME] }));
      selectSidebarProfile("home");
      expect(active()).toBe("Home");
      expect(localStorage.getItem(SELECTED_SIDEBAR_PROFILE_KEY)).toBe("home");

      // Before the profiles have loaded the choice waits instead of being dropped.
      localStorage.removeItem("jones.sidebar-profiles.snapshot.v1:mini");
      bindSidebarProfiles([], () => undefined);
      expect(active()).toBe("All");
      await connected(fakeProfileServer(MINI, { profiles: [WORK, HOME] }));
      expect(active()).toBe("Home");

      expect(await sidebarProfilesController.remove("home")).toMatchObject({ ok: true });
      expect(active()).toBe("All");
    });

    it("shows the last known profiles while an environment reconnects", async () => {
      using _profiles = freshProfiles();
      await connected(fakeProfileServer(MINI, { profiles: [WORK] }));
      selectSidebarProfile("work");
      bindSidebarProfiles(
        [
          {
            environmentId: MINI,
            generation: "off",
            connected: false,
            capable: true,
            writable: true,
          },
        ],
        () => undefined,
      );
      expect(active()).toBe("Work");
    });

    it("steps through All and the profiles and wraps at both ends", async () => {
      using _profiles = freshProfiles();
      await connected(fakeProfileServer(MINI, { profiles: [WORK, HOME, LAB] }));
      const walk = (direction: "back" | "forward") =>
        Array.from({ length: 5 }, () => {
          stepSidebarProfile(direction);
          return active();
        });
      expect(walk("forward")).toEqual(["Work", "Home", "Lab", "All", "Work"]);
      expect(walk("back")).toEqual(["All", "Lab", "Home", "Work", "All"]);
      // Wrapping keeps the direction of the gesture for the slide.
      expect(appAtomRegistry.get(sidebarProfileSwitchAtom).direction).toBe("back");
    });

    it("holds the roster's choice until its prepared pane is on screen", async () => {
      using _profiles = freshProfiles();
      await connected(fakeProfileServer(MINI, { profiles: [WORK, HOME] }));
      selectSidebarProfile("work");
      function ListedChoice() {
        return <span data-choice={useListedSidebarProfileChoice()} />;
      }
      const commits = vi.fn();
      await using view = await renderTest(
        <AppAtomRegistryProvider>
          <Profiler id="listed-profile-choice" onRender={commits}>
            <ListedChoice />
          </Profiler>
        </AppAtomRegistryProvider>,
        { router: false, locale: false },
      );
      const choice = () =>
        view.container.querySelector<HTMLElement>("[data-choice]")!.dataset.choice;
      const before = choice();
      expect(before).toMatch(/^\d+$/);
      const unregister = registerProfilePager({ currentId: () => "work", show: () => true });
      try {
        commits.mockClear();
        await act(() => selectSidebarProfile("home"));
        expect(active()).toBe("Home");
        expect(commits).not.toHaveBeenCalled();
        await act(renderListedProfile);
        expect(choice()).toBe(String(Number(before) + 1));
      } finally {
        unregister();
        await act(renderListedProfile);
      }
    });

    it("is All with an environment that does not support profiles", async () => {
      using _profiles = freshProfiles();
      const server = fakeProfileServer(MINI, { profiles: [WORK] });
      connect(server, false);
      expect(readSidebarProfiles()).toMatchObject({
        supported: false,
        canEdit: false,
        profiles: [],
      });
      expect(await sidebarProfilesController.create({ name: "New", color: null })).toMatchObject({
        ok: false,
      });
      expect(server.names()).toEqual(["Work"]);
    });
  });

  describe("a new thread's profile", () => {
    const draftId = DraftId.make("draft-profile");
    const session = () => useComposerDraftStore.getState().getDraftSession(draftId)!;
    async function openDraft() {
      const profiles = freshProfiles();
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(MINI, ProjectId.make("p")), draftId, {
          threadId: "thread-new" as ThreadId,
        });
      chooseDraftWorkstream(draftId, null);
      await connected(
        fakeProfileServer(MINI, {
          profiles: [WORK, HOME],
          workstreams: { release: "work", garden: "home" },
        }),
      );
      return profiles;
    }

    it("starts as the selected profile and drops a Workstream left from another one", async () => {
      using _draft = await openDraft();
      chooseDraftWorkstream(draftId, "garden");
      selectSidebarProfile("work");
      seedDraftProfile(draftId, undefined);
      expect(readDraftProfileId(draftId)).toBe("work");
      expect(session().newThreadWorkstreamId ?? null).toBeNull();
      expect(startedThreadProfileId(session())).toBe("work");

      selectSidebarProfile(null);
      seedDraftProfile(draftId, undefined);
      expect(readDraftProfileId(draftId)).toBeNull();
    });

    it("follows a chosen Workstream, whose profile needs no separate save", async () => {
      using _draft = await openDraft();
      selectSidebarProfile("work");
      seedDraftProfile(draftId, "garden");
      chooseDraftWorkstream(draftId, "garden");
      expect(readDraftProfileId(draftId)).toBe("home");
      expect(startedThreadProfileId(session())).toBeNull();
      // Taking the Workstream away again keeps its profile.
      chooseDraftWorkstream(draftId, null);
      expect(startedThreadProfileId(session())).toBe("home");
    });

    it("follows a switch while the draft is untouched, but not once it has text or its own choice", async () => {
      using _draft = await openDraft();
      seedDraftProfile(draftId, undefined);
      selectSidebarProfile("work");
      expect(readDraftProfileId(draftId)).toBe("work");
      chooseDraftProfile(draftId, "home");
      selectSidebarProfile(null);
      expect(readDraftProfileId(draftId)).toBe("home");
      chooseDraftProfile(draftId, null);
      useComposerDraftStore.getState().setPrompt(draftId, "Fix the total");
      selectSidebarProfile("work");
      expect(readDraftProfileId(draftId)).toBeNull();
      useComposerDraftStore.getState().setPrompt(draftId, "");
    });

    it("keeps a Workstream of the chosen profile and clears any other", async () => {
      using _draft = await openDraft();
      chooseDraftWorkstream(draftId, "release");
      chooseDraftProfile(draftId, "work");
      expect(session().newThreadWorkstreamId).toBe("release");
      chooseDraftProfile(draftId, "home");
      expect(session().newThreadWorkstreamId ?? null).toBeNull();
      expect(readDraftProfileId(draftId)).toBe("home");
    });
  });

  it("does not subscribe to secondTick when no thread has a snooze wake deadline", async () => {
    await using _fixture = await setupTest();
    const secondSpy = vi.spyOn(secondTick, "subscribe");
    try {
      await render({ layout: "current", threads: [thread], filter: "all", selected: null });
      expect(secondSpy).not.toHaveBeenCalled();

      await render({
        threads: [
          {
            ...thread,
            snoozedAt: completed,
            snoozedUntil: "2099-01-01T00:00:00.000Z",
          },
        ],
      });
      expect(secondSpy).toHaveBeenCalled();
    } finally {
      secondSpy.mockRestore();
    }
  });
});
