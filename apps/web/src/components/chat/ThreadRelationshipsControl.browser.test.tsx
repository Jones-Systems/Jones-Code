import "~/index.css";
import { EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadFamily } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  // Streamed text reaches only the live projection.
  streamedText: "",
  streamListeners: new Set<() => void>(),
  commandSucceeds: false,
  relatedShells: [] as unknown[],
  hiddenThreadKeys: new Set<string>(),
  remoteShells: new Map<string, { title: string }>(),
  remoteListeners: new Set<() => void>(),
  connectedEnvironment: null as EnvironmentId | null,
  family: null as OrchestrationV2ThreadFamily | null,
  familyQuery: {},
  providers: new Map<EnvironmentId, ReadonlyArray<ServerProvider>>(),
  threadTitles: {} as Record<string, string>,
  threadTitlesLookup: "settled" as "settled" | "pending" | "failed",
  archivedThreads: [] as unknown[],
  connectedEnvironments: new Set<string>(),
  peerNamesByEnvironment: new Map<string, ReadonlyMap<string, string>>(),
}));

function subscribeRemote(listener: () => void) {
  state.remoteListeners.add(listener);
  return () => state.remoteListeners.delete(listener);
}

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) =>
    atom === null
      ? { data: null, isSuccess: false, isPending: false }
      : atom === state.familyQuery || state.threadTitlesLookup === "settled"
        ? {
            data: atom === state.familyQuery ? state.family : state.threadTitles,
            isSuccess: true,
            isPending: false,
            error: null,
          }
        : {
            data: null,
            isSuccess: false,
            isPending: state.threadTitlesLookup === "pending",
            error: state.threadTitlesLookup === "failed" ? "Lookup failed" : null,
          }) as never,
}));

vi.mock(import("../../state/orchestration"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      threadFamily: () => state.familyQuery as never,
    },
  };
});

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => false) as never,
}));

vi.mock(import("../../state/entities"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await original()),
    useThreadProjection: ((ref: unknown) => {
      useSyncExternalStore(
        (listener) => {
          state.streamListeners.add(listener);
          return () => state.streamListeners.delete(listener);
        },
        () => state.streamedText,
      );
      return ref === null ? null : { projection: state.projection };
    }) as never,
    useQuietThreadShell: (ref) =>
      useSyncExternalStore(subscribeRemote, () =>
        ref === null
          ? null
          : (state.remoteShells.get(`${ref.environmentId}/${ref.threadId}`) ?? null),
      ) as never,
    useQuietThreadShellSelector: ((
      ref: { environmentId: EnvironmentId; threadId: ThreadId } | null,
      select: (shell: { title: string } | null) => unknown,
    ) =>
      useSyncExternalStore(subscribeRemote, () =>
        select(
          ref === null
            ? null
            : ((state.remoteShells.get(`${ref.environmentId}/${ref.threadId}`) as {
                title: string;
              } | null) ?? null),
        ),
      )) as never,
    useQuietThreadProjection: ((ref: unknown) =>
      ref === null ? null : { projection: state.projection }) as never,
    useThreadRelationshipShells: (() =>
      state.projection === null
        ? []
        : [(state.projection as { thread: unknown }).thread, ...state.relatedShells]) as never,
    useProjects: (() => []) as never,
    useHiddenThreadKeys: () => state.hiddenThreadKeys,
    useAnyEnvironmentHiding: (() => false) as never,
    // `useAtomValue` is stubbed to false above, so the real hook would not return a set.
    useReopenedRemoteTasks: (() => new Set()) as never,
    useExcludedSubagentIds: () => null,
    useThreadOutline: ((ref: unknown) =>
      ref === null ? null : { projection: state.projection }) as never,
    useThreadHasSubagents: (() => false) as never,
  };
});
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: [] })) as never,
  useEnvironment: ((id: string | null) =>
    id !== null && (id === state.connectedEnvironment || state.connectedEnvironments.has(id))
      ? { label: id, connection: { phase: "connected" } }
      : null) as never,
  useEnvironmentLabel: ((id: string | null) =>
    id !== null && (id === state.connectedEnvironment || state.connectedEnvironments.has(id))
      ? id
      : null) as never,
  useEnvironmentConnected: ((id: string | null) =>
    id !== null &&
    (id === state.connectedEnvironment || state.connectedEnvironments.has(id))) as never,
  useEnvironmentProviders: (() => new Map()) as never,
  useEnvironmentProvidersIgnoringCheckedAt: (() => new Map()) as never,
}));
vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkedEnvironments: ((via: string | null) =>
    (via === null ? undefined : state.peerNamesByEnvironment.get(via)) ?? new Map()) as never,
}));
vi.mock(import("../../lib/archivedThreadsState"), () => ({
  useArchivedThreadSnapshots: (() => ({
    snapshots: [{ environmentId: "environment", snapshot: { threads: state.archivedThreads } }],
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async () =>
    state.commandSucceeds
      ? AsyncResult.success(undefined)
      : AsyncResult.failure(Cause.fail(new Error("Connection lost")))) as never,
}));

vi.mock(import("../../jones/linkedThreads/useLinkedThreads"), () => ({
  useLinkedThreads: () => ({
    links: [],
    relations: [],
    snapshots: new Map(),
    environments: [],
    errors: [],
    offline: [],
    answering: new Set(),
    shells: [],
    loading: false,
    incomplete: false,
    truncated: false,
    visible: false,
    canLink: false,
    canCopy: false,
    hasSuccessor: false,
    canAccept: () => false,
    canUnlink: () => false,
    onExpand: () => {},
    link: async () => false,
    unlink: async () => false,
    accept: async () => false,
  }),
}));

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";

import { render as renderBase, act } from "../../../test/render";

// The Jones composition starts collapsed; these scenarios exercise the upstream lineage actions.
async function render(...args: Parameters<typeof renderBase>) {
  const screen = await renderBase(...args);
  const toggle = screen.container.querySelector<HTMLButtonElement>(
    'button[aria-label="Linked threads"]',
  );
  if (toggle?.getAttribute("aria-expanded") === "false") await act(() => toggle.click());
  return screen;
}
import { isMacPlatform } from "../../lib/utils";
import { fakeTimers } from "../../../test/render";
import { useRightPanelStore, selectThreadRightPanelState } from "../../rightPanelStore";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ToastProvider } from "../ui/toast";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("fork");

function setup() {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  state.commandSucceeds = false;
  state.relatedShells = [];
  state.hiddenThreadKeys.clear();
  state.remoteShells.clear();
  state.connectedEnvironment = null;
  state.family = null;
  state.providers = new Map();
  state.threadTitles = { source: "Source" };
  state.threadTitlesLookup = "settled";
  state.archivedThreads = [];
  state.connectedEnvironments.clear();
  state.peerNamesByEnvironment.clear();
  state.projection = {
    thread: {
      id: threadId,
      title: "Fork",
      activeProviderThreadId: null,
      lineage: { parentThreadId: ThreadId.make("source"), relationshipToParent: "fork" },
      forkedFrom: null,
    },
    runs: [{ id: "run", ordinal: 1, status: "completed" }],
    subagents: [],
    contextTransfers: [],
    providerThreads: [],
    providerSessions: [{ id: "session", status: "ready" }],
  };
}

it.each([
  ["merge", "Could not merge back"],
  ["disconnect", "Could not disconnect agent session"],
])("clears the previous %s error after a successful retry", async (action, title) => {
  setup();
  await using screen = await render(
    <ToastProvider timeout={0}>
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats
      />
    </ToastProvider>,
    { router: "/environment/fork" },
  );

  const runAction = async () => {
    if (action === "merge") {
      // Jones lists Merge in the Parents row, beneath where the persistent error toast appears.
      const merge = screen.getByRole("button", { name: "Merge back to source conversation" });
      await act(() => merge.element().focus());
      await userEvent.keyboard("{Enter}");
    } else {
      await screen.getByRole("button", { name: "More thread actions" }).click();
      await page.getByRole("menuitem", { name: "Disconnect agent session" }).click();
    }
  };

  await runAction();
  await expect.element(page.getByText(title, { exact: true })).toBeVisible();
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");

  state.commandSucceeds = true;
  await runAction();

  await expect.element(page.getByText(title, { exact: true })).not.toBeInTheDocument();
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe(
      action === "merge" ? "/environment/source" : "/environment/fork",
    );
  });
  if (action === "disconnect") {
    await expect.element(screen.getByRole("button", { name: "More thread actions" })).toBeEnabled();
  }
});

it("waits for the title lookup before showing a transfer whose thread has no shell", async () => {
  setup();
  const deletedSideChat = "deleted-side-chat";
  state.projection = {
    ...(state.projection as object),
    contextTransfers: [
      {
        sourceThreadId: threadId,
        targetThreadId: ThreadId.make(deletedSideChat),
        status: "completed",
      },
    ],
  };
  const panel = (
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats
    />
  );

  // Jones folds transfers into Linked groups that start collapsed.
  const expandLinkedGroups = async (container: HTMLElement) => {
    for (const toggle of container.querySelectorAll<HTMLButtonElement>(
      '[data-linked-group] > button[aria-expanded="false"]',
    ))
      await act(() => toggle.click());
  };

  state.threadTitlesLookup = "pending";
  const pending = await render(panel);
  await expect.element(pending.getByText("source", { exact: true })).toBeVisible();
  await expandLinkedGroups(pending.container);
  expect(pending.container.textContent).not.toContain(deletedSideChat);
  await pending[Symbol.asyncDispose]();

  state.threadTitlesLookup = "failed";
  await using failed = await render(panel);
  await expandLinkedGroups(failed.container);
  await expect.element(failed.getByText(deletedSideChat, { exact: true })).toBeVisible();
});

it("opens an idle child beside the thread, and in its place with the modifier", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const childId = ThreadId.make("omitted-child");
  const environmentId = EnvironmentId.make("local");
  state.projection = {
    ...projection,
    subagents: [
      {
        id: NodeId.make("agent"),
        threadId: projection.thread.id,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: projection.thread.providerInstanceId,
        providerThreadId: null,
        childThreadId: childId,
        nativeTaskRef: null,
        prompt: "Inspect the change",
        title: "Idle child",
        model: null,
        status: "completed",
        result: null,
        startedAt: null,
        completedAt: projection.thread.updatedAt,
        updatedAt: projection.thread.updatedAt,
      },
    ],
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  const child = screen.getByRole("button", { name: /Idle child/ });
  await expect.element(child).toBeEnabled();
  const panelRef = scopeThreadRef(environmentId, projection.thread.id);
  const panel = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, panelRef);
  await child.click();
  expect(panel()).toMatchObject({
    isOpen: true,
    activeSurfaceId: "thread:omitted-child",
    surfaces: [{ kind: "thread", threadId: childId }],
  });
  expect(screen.router?.state.location.pathname).toBe("/");
  // Idle children can be omitted from the shell; the route loads the child's own detail.
  await child.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/local/omitted-child"),
  );
  expect(panel().surfaces).toHaveLength(1);
});

it("keeps focus on the list when Show more pages reveal the last rows", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const environmentId = EnvironmentId.make("local");
  const { updatedAt } = projection.thread;
  state.projection = {
    ...projection,
    subagents: Array.from({ length: 7 }, (_, index) => ({
      id: NodeId.make(`agent-${index}`),
      threadId: projection.thread.id,
      runId: null,
      parentNodeId: NodeId.make("parent"),
      origin: "app_owned",
      createdBy: "agent",
      driver: "codex",
      providerInstanceId: projection.thread.providerInstanceId,
      providerThreadId: null,
      childThreadId: ThreadId.make(`omitted-child-${index}`),
      nativeTaskRef: null,
      prompt: `Inspect the change part ${index}`,
      title: `Agent ${index}`,
      model: null,
      status: "completed",
      result: null,
      startedAt: null,
      completedAt: updatedAt,
      updatedAt,
    })),
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  const showMore = screen.getByRole("button", { name: "Show 1 more" });
  await act(() => showMore.element().focus());
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("list", { name: "Related threads" })).toHaveFocus();
  await expect.element(screen.getByRole("button", { name: /Agent 6/ })).toBeInTheDocument();
});

it.each([false, true])(
  "shows one side chat with its full title and reopens it beside the parent (Linked: %s)",
  async (showLineage) => {
    setup();
    const longTitle = "Side chat question with a title that the side chat row truncates";
    const lineage = {
      parentThreadId: threadId,
      relationshipToParent: "fork",
      rootThreadId: threadId,
      sideChat: true,
    };
    state.hiddenThreadKeys.add(threadKey(scopeThreadRef(environmentId, ThreadId.make("hidden"))));
    state.relatedShells = [
      { id: "side", title: longTitle, status: "running", lineage },
      { id: "hidden", title: "Hidden by tag", status: "running", lineage },
    ];
    const relationships = (showSideChats: boolean) => (
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage={showLineage}
        showSideChats={showSideChats}
      />
    );
    await using screen = await render(relationships(true), { router: "/environment/fork" });

    const row = screen.getByRole("button", { name: /^Side chat question/ });
    const group = screen.container.querySelector(
      showLineage ? '[data-linked-group="side-chats"]' : "[data-thread-side-chats-panel]",
    );
    expect(group?.textContent).toContain("Side chats · 1 running");
    expect(group?.contains(row.element())).toBe(true);
    expect(screen.container.textContent).not.toContain("Hidden by tag");
    if (showLineage) {
      expect(screen.container.querySelector("[data-thread-side-chats-panel]")).toBeNull();
    } else {
      expect(screen.container.querySelector("[data-thread-relationships-panel]")).toBeNull();
    }
    await expect
      .element(screen.getByRole("button", { name: /^Children\b/ }))
      .not.toBeInTheDocument();
    await userEvent.hover(page.getByText(longTitle, { exact: true }));
    await vi.waitFor(() =>
      expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
        longTitle,
      ),
    );
    const parent = scopeThreadRef(environmentId, threadId);
    const panel = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, parent);
    await row.click();
    expect(panel().activeSurfaceId).toBe("thread:side");
    await act(() => useRightPanelStore.getState().closeSurface(parent, "thread:side"));
    expect(panel().surfaces).toHaveLength(0);
    await row.click();
    expect(panel()).toMatchObject({
      isOpen: true,
      activeSurfaceId: "thread:side",
      surfaces: [{ kind: "thread", threadId: "side" }],
    });
    expect(screen.router?.state.location.pathname).toBe("/environment/fork");
    await screen.rerender(relationships(false));
    await expect.element(row).not.toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("Side chats");
    await screen.rerender(relationships(true));
    const collapsed = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Linked threads"][aria-expanded="false"]',
    );
    if (collapsed) await act(() => collapsed.click());
    await row.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe("/environment/side"),
    );
  },
);

it("shows the full title and reads a remote subagent through its linked source", async () => {
  setup();
  const longTitle = "Investigate a remote subagent issue across linked environments";
  const remoteEnvId = EnvironmentId.make("remote-env");
  const remoteThreadId = ThreadId.make("remote-thread");
  const label = "Remote VM with a long machine name in the office";
  state.connectedEnvironments.add(environmentId);
  state.peerNamesByEnvironment.set(environmentId, new Map([[remoteEnvId, label]]));
  const now = DateTime.makeUnsafe("2026-10-31T20:00:00.000Z");
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    subagents: [
      {
        id: NodeId.make("remote-agent"),
        threadId,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: "provider",
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Run remote task",
        title: longTitle,
        model: null,
        status: "completed",
        result: null,
        startedAt: null,
        completedAt: null,
        updatedAt: now,
        remoteChild: {
          environmentId: remoteEnvId,
          threadId: remoteThreadId,
          label,
        },
      },
    ],
  };
  const panel = () => (
    <div style={{ width: 320 }}>
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats={false}
      />
    </div>
  );
  await using screen = await render(panel(), { router: "/environment/fork" });

  // A finished remote task sits with the other finished agents, not in its own list.
  await expect
    .element(screen.getByRole("button", { name: new RegExp(longTitle) }))
    .not.toBeInTheDocument();
  const previous = [...screen.container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.includes("Previous agents"),
  );
  if (previous?.getAttribute("aria-expanded") === "false") await act(() => previous.click());
  const row = screen.getByRole("button", { name: new RegExp(longTitle) });
  // A long environment label must not squeeze the title out of the row.
  expect(
    page.getByText(longTitle, { exact: true }).element().getBoundingClientRect().width,
  ).toBeGreaterThan(0);
  await expect.element(row).toBeEnabled();
  await userEvent.hover(row);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
  // This client is not connected there, so the row reads the thread through this environment.
  expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
    `Read the thread on ${label}`,
  );

  await row.click();
  const openedPanel = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    scopeThreadRef(environmentId, threadId),
  );
  expect(openedPanel).toMatchObject({
    isOpen: true,
    activeSurfaceId: "linked-thread:environment:remote-env:remote-thread",
    surfaces: [
      {
        kind: "linked-thread",
        viaEnvironmentId: environmentId,
        environmentId: remoteEnvId,
        threadId: remoteThreadId,
      },
    ],
  });
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");

  const renamed = "Renamed remote child";
  await act(() => {
    state.connectedEnvironment = remoteEnvId;
    state.remoteShells.set(`${remoteEnvId}/${remoteThreadId}`, { title: renamed });
    state.remoteListeners.forEach((listener) => listener());
  });
  const renamedRow = screen.getByRole("button", { name: new RegExp(renamed) });
  await expect.element(renamedRow).toBeVisible();
  await userEvent.hover(screen.getByRole("button", { name: /Previous agents/ }));
  await userEvent.hover(renamedRow);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(renamed),
  );

  await act(() => {
    state.remoteShells.clear();
    state.threadTitles[remoteThreadId] = "Renamed idle remote child";
    state.remoteListeners.forEach((listener) => listener());
  });
  await expect
    .element(screen.getByRole("button", { name: /Renamed idle remote child/ }))
    .toBeVisible();
});

it("explains why Merge back is unavailable before the fork completes a run", async () => {
  setup();
  state.projection = { ...(state.projection as Record<string, unknown>), runs: [] };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
    { router: "/environment/fork" },
  );

  const mergeBack = screen.getByRole("button", { name: "Merge back to source conversation" });
  await expect.element(mergeBack).toBeDisabled();
  await userEvent.hover(mergeBack.element().closest('[data-slot="tooltip-trigger"]')!);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe(
      "Complete a run in this fork before merging it back",
    ),
  );

  state.commandSucceeds = true;
  await mergeBack.click({ force: true });
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
});

it("shows a delegated-from thread's full title in its tooltip even when its environment is unavailable", async () => {
  setup();
  const longTitle = "Parent task delegated from another machine that has a long description";
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    thread: {
      ...(state.projection as { thread: Record<string, unknown> }).thread,
      delegatedFrom: {
        environmentId: EnvironmentId.make("parent-env"),
        threadId: ThreadId.make("parent-thread"),
        title: longTitle,
      },
    },
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
    { router: "/environment/fork" },
  );

  const row = screen.getByRole("button", { name: new RegExp(longTitle) });
  // Jones disables the parent button and wraps it in the tooltip trigger, which takes the hover.
  await userEvent.hover(row.element().closest('[data-slot="tooltip-trigger"]')!);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
  expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
    "Delegated from a linked environment. Connect to it to open the parent thread.",
  );

  await row.click({ force: true });
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
});

it("reads a delegated-from thread through the environment that links to it", async () => {
  setup();
  const parentEnvId = EnvironmentId.make("parent-env");
  state.connectedEnvironments.add(environmentId);
  state.peerNamesByEnvironment.set(environmentId, new Map([[parentEnvId, "Remote VM"]]));
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    thread: {
      ...(state.projection as { thread: Record<string, unknown> }).thread,
      delegatedFrom: {
        environmentId: parentEnvId,
        threadId: ThreadId.make("parent-thread"),
        title: "Remote parent",
      },
    },
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
    { router: "/environment/fork" },
  );

  await screen.getByRole("button", { name: "Parent agent: Remote parent" }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(
      "/linked/environment/parent-env/parent-thread",
    ),
  );
});

it("hides a deleted fork and keeps unloaded and archived forks with their current titles", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  state.threadTitles = { "unloaded-fork": "Unloaded fork", "archived-fork": "Archived fork" };
  state.archivedThreads = [
    {
      ...projection.thread,
      id: ThreadId.make("archived-fork"),
      title: "Old archived title",
      archivedAt: projection.thread.updatedAt,
      lineage: { parentThreadId: projection.thread.id, relationshipToParent: "fork" },
    },
  ];
  state.projection = {
    ...projection,
    contextTransfers: ["deleted-fork", "unloaded-fork", "archived-fork"].map((id) => ({
      sourceThreadId: projection.thread.id,
      targetThreadId: ThreadId.make(id),
      status: "pending",
    })),
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  // Jones folds these forks into Linked groups that start collapsed.
  for (const toggle of screen.container.querySelectorAll<HTMLButtonElement>(
    '[data-linked-group] > button[aria-expanded="false"]',
  ))
    await act(() => toggle.click());
  await expect.element(screen.getByText("Unloaded fork", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Archived fork", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("deleted-fork", { exact: true })).not.toBeInTheDocument();
});

it("shares the hover delay between adjacent lineage rows", async () => {
  setup();
  state.relatedShells = [
    { id: "source", title: "First agent", lineage: { parentThreadId: null } },
    {
      id: "child",
      title: "Second agent",
      lineage: { parentThreadId: threadId, relationshipToParent: "fork", sideChat: false },
    },
  ];
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
  );
  await screen.getByRole("button", { name: /^Children/ }).click();
  using _timers = fakeTimers();
  const first = screen.getByRole("button", { name: /^First agent/ });
  const second = screen.getByRole("button", { name: /^Second agent/ });
  await userEvent.hover(first);
  await act(() => vi.advanceTimersByTime(200));
  expect(first.element()).toHaveAttribute("data-popup-open");
  await userEvent.hover(second);
  await act(() => vi.advanceTimersByTime(1));
  expect(second.element()).toHaveAttribute("data-popup-open");
});

it("lays a right-to-left parent thread title out right to left", async () => {
  setup();
  const parentTitle = "مراجعة صفحة الإعدادات قبل إطلاق النسخة الجديدة";
  state.threadTitles = { source: parentTitle };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats
    />,
  );
  const title = screen.getByText(parentTitle, { exact: true });
  await expect.element(title).toBeVisible();
  expect(title.element().getAttribute("dir")).toBe("rtl");
});

it("lays a right-to-left title out right to left in the Lineage row tooltip", async () => {
  setup();
  const parentTitle = "مراجعة صفحة الإعدادات قبل إطلاق النسخة الجديدة (v2)";
  state.threadTitles = { source: parentTitle };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats
    />,
  );
  await screen.getByText(parentTitle, { exact: true }).hover();
  const tooltipTitle = page.getByText(parentTitle, { exact: true }).last();
  await vi.waitFor(() => {
    expect(page.getByText(parentTitle, { exact: true }).all()).toHaveLength(2);
  });
  await expect.element(tooltipTitle).toBeVisible();
  expect(tooltipTitle.element().closest("button")).toBeNull();
  expect(tooltipTitle.element().getAttribute("dir")).toBe("rtl");
});

it("shows a queued follow-up to a linked-environment thread in that thread's one row", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const remoteChild = {
    environmentId: EnvironmentId.make("linked"),
    threadId: ThreadId.make("remote-thread"),
    label: "Linked machine",
  };
  const task = (id: string, status: string, startedAt: string, completedAt: string | null) => ({
    id: NodeId.make(id),
    threadId: projection.thread.id,
    runId: null,
    parentNodeId: NodeId.make("parent"),
    origin: "app_owned",
    createdBy: "agent",
    driver: "claudeAgent",
    providerInstanceId: projection.thread.providerInstanceId,
    providerThreadId: null,
    childThreadId: null,
    remoteChild,
    nativeTaskRef: null,
    prompt: id,
    title: "Remote work",
    model: null,
    status,
    result: null,
    startedAt: DateTime.makeUnsafe(startedAt),
    completedAt: completedAt === null ? null : DateTime.makeUnsafe(completedAt),
    updatedAt: DateTime.makeUnsafe(startedAt),
  });
  state.remoteShells.set("linked/remote-thread", { title: "Remote work" });
  state.projection = {
    ...projection,
    subagents: [
      task("delegate", "completed", "2026-12-17T12:45:00.000Z", "2026-12-17T13:10:59.000Z"),
      task("follow-up-1", "running", "2026-12-17T13:11:37.000Z", null),
      task("follow-up-2", "pending", "2026-12-17T13:15:09.000Z", null),
    ],
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  // Jones folds Lineage into Linked; one linked-environment thread is one running entry.
  await expect.element(screen.getByText(/^Linked · 1 running/)).toBeVisible();
  // Previous agents stays collapsed, so every visible row is in the active group.
  expect(screen.getByRole("button", { name: /Remote work/ }).all()).toHaveLength(1);
});

it("formats subagent tooltip previews as plain text and hides completion placeholders", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const completed = (id: string, title: string, result: string) => ({
    id: NodeId.make(id),
    threadId: projection.thread.id,
    runId: null,
    parentNodeId: NodeId.make("parent"),
    origin: "app_owned",
    createdBy: "agent",
    driver: "codex",
    providerInstanceId: projection.thread.providerInstanceId,
    providerThreadId: null,
    childThreadId: ThreadId.make(id),
    nativeTaskRef: null,
    prompt: title,
    title,
    model: null,
    status: "completed",
    result,
    startedAt: null,
    completedAt: projection.thread.updatedAt,
    updatedAt: projection.thread.updatedAt,
  });
  state.projection = {
    ...projection,
    subagents: [
      completed("md-child", "Markdown child", "## Heading\n**Result:** fixed `src/*.ts`"),
      completed("placeholder-child", "Placeholder child", "Child task ended with status completed"),
    ],
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await screen.getByRole("button", { name: /Previous agents/ }).click();

  const waitForTooltip = async (title: string) => {
    let text = "";
    await vi.waitFor(() => {
      const popup = document.querySelector("[data-slot='tooltip-popup']");
      expect(popup?.textContent).toContain(title);
      text = popup?.textContent ?? "";
    });
    return text;
  };

  await screen.getByRole("button", { name: /Markdown child/ }).hover();
  const markdownTooltip = await waitForTooltip("Markdown child");
  expect(markdownTooltip).toContain("Heading Result: fixed src/*.ts");
  expect(markdownTooltip).not.toContain("## Heading");
  expect(markdownTooltip).not.toContain("**Result:**");

  await screen.getByRole("button", { name: /Placeholder child/ }).hover();
  const placeholderTooltip = await waitForTooltip("Placeholder child");
  expect(placeholderTooltip).not.toContain("Child task ended with status completed");
});

it("does not draw the panel again for streamed reply text", async () => {
  setup();
  const draws = vi.fn();
  await using screen = await render(
    <Profiler id="relationships" onRender={draws}>
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats
      />
    </Profiler>,
    { router: "/environment/fork" },
  );
  await expect
    .element(screen.getByRole("button", { name: "Merge back to source conversation" }))
    .toBeVisible();
  draws.mockClear();

  for (const text of ["One", "One more", "One more word"]) {
    await act(() => {
      state.streamedText = text;
      for (const listener of state.streamListeners) listener();
    });
  }

  expect(draws).not.toHaveBeenCalled();
});
