import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  personalThreadKey,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { makeThreadFixture } from "../../test-fixtures";
import type { SidebarThreadSummary } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import { useThreadStatusSelection } from "../threadStatusFilter/useThreadStatusFilter";
import {
  personalSharedStatusFilterKey,
  personalStatusFilterKey,
  readPersonalStatusChoice,
  readSharedPersonalStatusChoice,
  usePersonalStatusFilter,
  usePersonalStatusSelection,
  useSharedPersonalStatusFilter,
} from "./personalStatusFilter";

const alphaId = "personal-status-browser-alpha";
const betaId = "personal-status-browser-beta";
const completed = "2099-11-16T12:00:00.000Z";
const visited = "2099-11-16T11:00:00.000Z";
const now = "2099-11-16T12:30:00.000Z";
const key = (thread: SidebarThreadSummary) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

function fixture() {
  const environmentId = EnvironmentId.make("personal-status-browser");
  const make = (id: string, status: "working" | "input" | "done") => {
    const thread = makeThreadFixture({
      environmentId,
      id: ThreadId.make(id),
      lastVisitedAt: visited,
      hasPendingUserInput: status === "input",
      latestRun: {
        runId: RunId.make(`run-${id}`),
        status: "completed",
        assistantMessageId: null,
        requestedAt: visited,
        startedAt: visited,
        completedAt: completed,
      },
      runtime: null,
    });
    return {
      ...thread,
      source: { ...thread.source, latestRunCompletedAt: DateTime.makeUnsafe(completed) },
      runtime:
        status === "working"
          ? {
              status: "running" as const,
              providerName: "Codex",
              providerInstanceId: thread.providerInstanceId,
              activeRunId: null,
              lastError: null,
              updatedAt: completed,
            }
          : null,
    };
  };
  const alphaWorking = make("alpha-working", "working");
  const alphaDone = make("alpha-done", "done");
  const betaInput = make("beta-input", "input");
  const betaDone = make("beta-done", "done");
  const unassigned = make("unassigned-done", "done");
  const threads = [betaDone, alphaWorking, unassigned, betaInput, alphaDone];
  const state: PersonalWorkstreamsState = {
    workstreams: [alphaId, betaId].map((id) => ({
      id,
      name: id,
      lifecycle: "active",
      color: null,
      orderKey: id,
      createdAt: visited,
      updatedAt: completed,
    })),
    assignmentsByThreadKey: new Map(
      [alphaWorking, alphaDone, betaInput, betaDone].map((thread) => [
        personalThreadKey(thread),
        {
          threadId: thread.id,
          workstreamId: thread.id.startsWith("alpha") ? alphaId : betaId,
          revision: 1,
          updatedAt: completed,
        },
      ]),
    ),
    environments: [],
    pendingThreadKeys: new Set(),
    canCreate: false,
  };
  const previous = new Map(
    [
      personalSharedStatusFilterKey,
      personalStatusFilterKey(alphaId),
      personalStatusFilterKey(betaId),
    ].map((storageKey) => [storageKey, localStorage.getItem(storageKey)]),
  );
  const previousVisits = useUiStateStore.getState().threadLastVisitedAtById;
  for (const storageKey of previous.keys()) localStorage.removeItem(storageKey);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  useUiStateStore.setState({ threadLastVisitedAtById: {} });
  return {
    state,
    threads,
    alphaWorking,
    alphaDone,
    betaInput,
    betaDone,
    unassigned,
    [Symbol.dispose]() {
      for (const [storageKey, value] of previous) {
        if (value === null) localStorage.removeItem(storageKey);
        else localStorage.setItem(storageKey, value);
      }
      useUiStateStore.setState({ threadLastVisitedAtById: previousVisits });
      __resetClientSettingsPersistenceForTests();
      vi.restoreAllMocks();
    },
  };
}

type Input = {
  state: PersonalWorkstreamsState;
  threads: readonly SidebarThreadSummary[];
  activeThreadKey?: string;
};
type Preference = ReturnType<typeof usePersonalStatusFilter>;
type SharedPreference = ReturnType<typeof useSharedPersonalStatusFilter>;
const preferences = new Map<string, Preference>();
const sharedPreferences = new Map<"shared", SharedPreference>();

function PreferenceProbe({ id }: { id: string }) {
  preferences.set(id, usePersonalStatusFilter(id));
  return null;
}

function SharedProbe({ ids: groupIds }: { ids: readonly string[] }) {
  sharedPreferences.set("shared", useSharedPersonalStatusFilter(groupIds));
  return null;
}

function Selection({ state, threads, activeThreadKey }: Input) {
  const global = useThreadStatusSelection(threads, "done", "current", now, activeThreadKey);
  const { threads: selected } = usePersonalStatusSelection(
    threads,
    state,
    global.threads,
    now,
    activeThreadKey,
  );
  return (
    <>
      {state.workstreams.map(({ id }) => (
        <PreferenceProbe key={id} id={id} />
      ))}
      <SharedProbe ids={state.workstreams.map(({ id }) => id)} />
      <output>{JSON.stringify(selected.map((thread) => thread.id))}</output>
    </>
  );
}

const visible = (container: HTMLElement) =>
  JSON.parse(container.querySelector("output")!.textContent!) as string[];
const ids = (...threads: SidebarThreadSummary[]) => threads.map((thread) => thread.id);
const setFilter = (id: string, filter: Parameters<Preference["setFilter"]>[0]) =>
  act(() => preferences.get(id)!.setFilter(filter));
const setShared = (filter: Parameters<SharedPreference["setFilter"]>[0]) =>
  act(() => sharedPreferences.get("shared")!.setFilter(filter));

describe("personal status selection subscriptions", () => {
  it("combines independent overrides, clears to inherit and persists through remount", async () => {
    using f = fixture();
    await using screen = await render(<Selection {...f} />, { router: false });
    expect(visible(screen.container)).toEqual(ids(f.betaDone, f.unassigned, f.alphaDone));
    await setFilter(alphaId, "working");
    await setFilter(betaId, "input");
    expect(visible(screen.container)).toEqual(ids(f.alphaWorking, f.unassigned, f.betaInput));
    await screen.rerender(null);
    await screen.rerender(<Selection {...f} />);
    expect(visible(screen.container)).toEqual(ids(f.alphaWorking, f.unassigned, f.betaInput));
    await setFilter(alphaId, (selected) => (selected === "working" ? null : "working"));
    // Clearing keeps a cleared record (not a removed key) so it can outrank an older shared choice.
    expect(readPersonalStatusChoice(alphaId)).toEqual({ filter: null, rev: 0 });
    expect(readPersonalStatusChoice(betaId)).toEqual({ filter: "input", rev: 0 });
    expect(visible(screen.container)).toEqual(ids(f.unassigned, f.betaInput, f.alphaDone));
  });

  it("updates external storage, assignments and the set of extant groups without changing hook count", async () => {
    using f = fixture();
    await using screen = await render(<Selection {...f} />, { router: false });
    await act(() => {
      localStorage.setItem(personalStatusFilterKey(alphaId), '"working"');
      window.dispatchEvent(new StorageEvent("storage", { key: personalStatusFilterKey(alphaId) }));
    });
    expect(visible(screen.container)).toEqual(ids(f.betaDone, f.alphaWorking, f.unassigned));
    const assignments = new Map(f.state.assignmentsByThreadKey);
    const assignment = assignments.get(personalThreadKey(f.alphaWorking))!;
    assignments.set(personalThreadKey(f.alphaWorking), { ...assignment, workstreamId: betaId });
    await screen.rerender(
      <Selection {...f} state={{ ...f.state, assignmentsByThreadKey: assignments }} />,
    );
    expect(visible(screen.container)).toEqual(ids(f.betaDone, f.unassigned));
    await screen.rerender(<Selection {...f} state={{ ...f.state, workstreams: [] }} />);
    expect(visible(screen.container)).toEqual(ids(f.betaDone, f.unassigned, f.alphaDone));
    await screen.rerender(<Selection {...f} />);
    expect(visible(screen.container)).toEqual(ids(f.betaDone, f.alphaWorking, f.unassigned));
    await act(() => {
      localStorage.setItem(personalStatusFilterKey(alphaId), "malformed");
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });
    expect(visible(screen.container)).toEqual(ids(f.betaDone, f.unassigned, f.alphaDone));
  });

  it.each(["done", "input"] as const)(
    "retains positive %s routes and resets when the local selection changes",
    async (filter) => {
      using f = fixture();
      const thread =
        filter === "done" ? f.alphaDone : { ...f.alphaDone, hasPendingUserInput: true };
      const input = { ...f, threads: [thread], activeThreadKey: key(thread) };
      await using screen = await render(<Selection {...input} />, { router: false });
      await setFilter(alphaId, filter);
      expect(visible(screen.container)).toEqual(ids(thread));
      const acknowledged = { ...thread, lastVisitedAt: completed, hasPendingUserInput: false };
      await screen.rerender(<Selection {...input} threads={[acknowledged]} />);
      expect(visible(screen.container)).toEqual(ids(thread));
      await setFilter(alphaId, filter === "done" ? "hide-done" : "hide-input");
      expect(visible(screen.container)).toEqual(ids(thread));
      await setFilter(alphaId, filter);
      expect(visible(screen.container)).toEqual([]);
    },
  );

  it("removes snoozed input from a work stream's local filter and restores it on wake", async () => {
    using f = fixture();
    const thread = { ...f.alphaDone, hasPendingUserInput: true, pendingUserInputAt: visited };
    const input = { ...f, threads: [thread], activeThreadKey: key(thread) };
    await using screen = await render(<Selection {...input} />, { router: false });
    await setFilter(alphaId, "input");
    expect(visible(screen.container)).toEqual(ids(thread));
    await screen.rerender(
      <Selection
        {...input}
        threads={[{ ...thread, snoozedAt: completed, snoozedUntil: "2100-01-01T00:00:00.000Z" }]}
      />,
    );
    expect(visible(screen.container)).toEqual([]);
    await screen.rerender(<Selection {...input} />);
    expect(visible(screen.container)).toEqual(ids(thread));
  });

  it("uses upstream activity-window classification and preserves Hide working outside that window", async () => {
    using f = fixture();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      threadActivityWindowEnabled: true,
      threadActivityWindowAmount: 1,
      threadActivityWindowUnit: "minutes",
    });
    await using screen = await render(<Selection {...f} />, { router: false });
    await setFilter(alphaId, "working");
    expect(visible(screen.container)).toEqual([]);
    await setFilter(alphaId, "hide-working");
    expect(visible(screen.container)).toEqual(ids(f.alphaDone));
    await setFilter(alphaId, "hide-done");
    expect(visible(screen.container)).toEqual(ids(f.alphaWorking, f.alphaDone));
  });
});

describe("shared Workstreams status choice", () => {
  it("follows the latest change across the shared choice and each group, and survives remount", async () => {
    using f = fixture();
    await using screen = await render(<Selection {...f} />, { router: false });
    expect(visible(screen.container)).toEqual(ids(f.betaDone, f.unassigned, f.alphaDone));
    await setShared("working");
    expect(visible(screen.container)).toEqual(ids(f.alphaWorking, f.unassigned));
    await setFilter(alphaId, "done");
    expect(visible(screen.container)).toEqual(ids(f.unassigned, f.alphaDone));
    await setShared("input");
    expect(visible(screen.container)).toEqual(ids(f.unassigned, f.betaInput));
    await screen.rerender(null);
    await screen.rerender(<Selection {...f} />);
    expect(visible(screen.container)).toEqual(ids(f.unassigned, f.betaInput));
    expect(readSharedPersonalStatusChoice()).toEqual({ filter: "input", rev: 2 });
  });

  it("sends only the cleared group to the global filter and never revives older choices", async () => {
    using f = fixture();
    await using screen = await render(<Selection {...f} />, { router: false });
    await setShared("working");
    await setFilter(alphaId, null);
    // Alpha follows the global Done filter; Beta still follows the shared Working choice.
    expect(visible(screen.container)).toEqual(ids(f.unassigned, f.alphaDone));
    await setFilter(alphaId, "input");
    await setShared("input");
    await setShared(null);
    expect(readSharedPersonalStatusChoice()).toEqual({ filter: null, rev: 3 });
    expect(visible(screen.container)).toEqual(ids(f.betaDone, f.unassigned, f.alphaDone));
    await setFilter(alphaId, "working");
    expect(visible(screen.container)).toEqual(ids(f.betaDone, f.alphaWorking, f.unassigned));
  });

  it("lets a pre-revision group value apply until a later shared choice replaces it", async () => {
    using f = fixture();
    localStorage.setItem(personalStatusFilterKey(alphaId), '"working"');
    await using screen = await render(<Selection {...f} />, { router: false });
    expect(visible(screen.container)).toEqual(ids(f.betaDone, f.alphaWorking, f.unassigned));
    await setShared("input");
    expect(visible(screen.container)).toEqual(ids(f.unassigned, f.betaInput));
    expect(JSON.parse(localStorage.getItem(personalStatusFilterKey(alphaId))!)).toBe("working");
  });

  it("applies the shared choice to a group that appears later and to a deleted group's threads as Unassigned", async () => {
    using f = fixture();
    const onlyAlpha = { ...f.state, workstreams: f.state.workstreams.slice(0, 1) };
    await using screen = await render(<Selection {...f} state={onlyAlpha} />, { router: false });
    await setShared("working");
    // Beta is absent, so its threads are Unassigned and follow the global Done filter.
    expect(visible(screen.container)).toEqual(ids(f.betaDone, f.alphaWorking, f.unassigned));
    await screen.rerender(<Selection {...f} />);
    expect(visible(screen.container)).toEqual(ids(f.alphaWorking, f.unassigned));
    await screen.rerender(<Selection {...f} state={onlyAlpha} />);
    expect(visible(screen.container)).toEqual(ids(f.betaDone, f.alphaWorking, f.unassigned));
  });

  it("updates from a shared-key storage event, including from another tab", async () => {
    using f = fixture();
    await using screen = await render(<Selection {...f} />, { router: false });
    await act(() => {
      localStorage.setItem(
        personalSharedStatusFilterKey,
        JSON.stringify({ filter: "working", rev: 1 }),
      );
      window.dispatchEvent(new StorageEvent("storage", { key: personalSharedStatusFilterKey }));
    });
    expect(visible(screen.container)).toEqual(ids(f.alphaWorking, f.unassigned));
    await act(() => {
      localStorage.setItem(
        personalSharedStatusFilterKey,
        JSON.stringify({ filter: "input", rev: 2 }),
      );
      window.dispatchEvent(new StorageEvent("storage", { key: personalSharedStatusFilterKey }));
    });
    expect(visible(screen.container)).toEqual(ids(f.unassigned, f.betaInput));
    await act(() => {
      localStorage.setItem(personalSharedStatusFilterKey, "malformed");
      window.dispatchEvent(new StorageEvent("storage", { key: personalSharedStatusFilterKey }));
    });
    expect(visible(screen.container)).toEqual(ids(f.betaDone, f.unassigned, f.alphaDone));
  });

  it.each(["done", "input"] as const)(
    "retains the routed thread under a shared %s choice and resets when the choice changes",
    async (filter) => {
      using f = fixture();
      const thread =
        filter === "done" ? f.alphaDone : { ...f.alphaDone, hasPendingUserInput: true };
      const input = { ...f, threads: [thread], activeThreadKey: key(thread) };
      await using screen = await render(<Selection {...input} />, { router: false });
      await setShared(filter);
      expect(visible(screen.container)).toEqual(ids(thread));
      const acknowledged = { ...thread, lastVisitedAt: completed, hasPendingUserInput: false };
      await screen.rerender(<Selection {...input} threads={[acknowledged]} />);
      expect(visible(screen.container)).toEqual(ids(thread));
      await setShared(filter === "done" ? "hide-done" : "hide-input");
      expect(visible(screen.container)).toEqual(ids(thread));
      await setShared(filter);
      expect(visible(screen.container)).toEqual([]);
    },
  );

  it("filters named workstreams to pinned unsettled unsnoozed threads under a shared pinned choice", async () => {
    using f = fixture();
    const pinnedAlpha = { ...f.alphaWorking, pinnedAt: visited };
    const pinnedBetaSettled = {
      ...f.betaInput,
      pinnedAt: visited,
      settledOverride: "settled" as const,
    };
    const pinnedBetaSnoozed = {
      ...f.betaDone,
      pinnedAt: visited,
      snoozedAt: completed,
      snoozedUntil: "2100-01-01T00:00:00.000Z",
    };
    const threads = [pinnedBetaSnoozed, pinnedAlpha, f.unassigned, pinnedBetaSettled, f.alphaDone];
    await using screen = await render(<Selection {...f} threads={threads} />, { router: false });
    await setShared("pinned");
    // Named groups show only active pinned threads; Unassigned still follows the global Done filter.
    expect(visible(screen.container)).toEqual(ids(pinnedAlpha, f.unassigned));
    await setShared(null);
    expect(visible(screen.container)).toEqual(ids(f.unassigned, f.alphaDone));
  });

  it("returns the globalVisibleThreads reference directly when no personal filter is active and shares one window storage listener", async () => {
    using f = fixture();
    function IdentityProbe({
      state,
      threads,
    }: {
      state: PersonalWorkstreamsState;
      threads: readonly SidebarThreadSummary[];
    }) {
      const global = useThreadStatusSelection(threads, "done", "current", now);
      const { threads: selected } = usePersonalStatusSelection(threads, state, global.threads, now);
      return (
        <output data-same={String(Object.is(selected, global.threads))}>{selected.length}</output>
      );
    }
    const addSpy = vi.spyOn(window, "addEventListener");
    try {
      await using screen = await render(<IdentityProbe {...f} />, { router: false });
      expect(screen.container.querySelector("output")?.dataset.same).toBe("true");
      const storageAdds = addSpy.mock.calls.filter(([event]) => event === "storage");
      // Shared registry attaches at most one window storage listener across all subscribed keys.
      expect(storageAdds.length).toBeLessThanOrEqual(1);
    } finally {
      addSpy.mockRestore();
    }
  });
});
