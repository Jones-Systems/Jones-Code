/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { cloneElement, type ComponentProps, type ReactElement } from "react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { act, render as renderTest, type Screen } from "../../../test/render";
import { EnvironmentId, EventId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { applyOrchestrationV2ProjectionEvent } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

function expectCollapsedGroup(id: string, label: string, count: number) {
  const toggle = container.querySelector(`[data-linked-group="${id}"] button`);
  expect(toggle?.textContent).toContain(label);
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  expect(toggle?.querySelector(".tabular-nums")?.textContent?.trim()).toBe(String(count));
}

const state = vi.hoisted(() => ({
  stopWorkflowLabel: "environment-data:orchestration:stop-workflow",
  projection: null as unknown,
  revision: 0,
  listeners: new Set<() => void>(),
  navigate: vi.fn(),
  shells: [] as unknown[],
  projects: [] as unknown[],
  configs: new Map<string, unknown>(),
  serverBrowser: false,
  environments: new Map<string, unknown>(),
  quietShells: new Map<string, unknown>(),
  command: vi.fn().mockResolvedValue({ _tag: "Success" }),
  workflowCommand: vi.fn().mockResolvedValue({ _tag: "Success" }),
  toast: vi.fn(),
}));

vi.mock(import("../../env"), () => ({ isElectron: true }));

vi.mock(import("../linkedThreads/useLinkedThreads"), () => ({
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
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
}));
vi.mock(import("../../state/entities"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  type FixtureThread = { id?: string; forkedFrom?: unknown; lineage?: Record<string, unknown> };
  const sourceThread = (thread: FixtureThread) => ({
    ...thread,
    forkedFrom: thread.forkedFrom ?? null,
    lineage: {
      rootThreadId: thread.id,
      parentThreadId: null,
      relationshipToParent: null,
      ...thread.lineage,
    },
  });
  return {
    ...(await original()),
    useQuietThreadProjection: (() => {
      useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
        () => state.revision,
      );
      const projection = state.projection as
        | ({ thread: FixtureThread } & Record<string, unknown>)
        | null;
      return {
        projection: projection ? { ...projection, thread: sourceThread(projection.thread) } : null,
      };
    }) as never,
    useThreadRelationshipShells: ((ref: { readonly environmentId: string }) =>
      (state.shells as ReadonlyArray<{ readonly environmentId: string; readonly source: unknown }>)
        .filter((shell) => shell.environmentId === ref.environmentId)
        .map((shell) => sourceThread(shell.source as FixtureThread))) as never,
    useProjects: (() => state.projects) as never,
    useEnvironmentSupportsServerBrowser: () => state.serverBrowser,
    useQuietThreadShell: ((ref: { environmentId: string; threadId: string } | null) =>
      ref
        ? (state.quietShells.get(`${ref.environmentId}:${ref.threadId}`) ?? null)
        : null) as never,
  };
});
// Sessions come from the store in these tests, not from a server.
vi.mock(import("../../components/preview/usePreviewSession"), async (original) => ({
  ...(await original()),
  usePreviewSession: () => undefined,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((id: string) => state.environments.get(id) ?? null) as never,
  useEnvironmentProviders: (() =>
    new Map(
      [...state.configs].map(([id, config]) => [id, (config as { providers: unknown }).providers]),
    )) as never,
  useEnvironmentProvidersIgnoringCheckedAt: (() =>
    new Map(
      [...state.configs].map(([id, config]) => [id, (config as { providers: unknown }).providers]),
    )) as never,
}));
vi.mock(import("../../lib/archivedThreadsState"), async (original) => ({
  ...(await original()),
  useArchivedThreadSnapshots: (() => ({ snapshots: [] })) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label?: string }) =>
    command.label === state.stopWorkflowLabel ? state.workflowCommand : state.command) as never,
}));
vi.mock(import("../../components/ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: state.toast } as never };
});
vi.mock(import("../../state/orchestration"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const granted = Atom.make(true);
  const stopWorkflow = actual.orchestrationEnvironment.stopWorkflow;
  return {
    ...actual,
    orchestrationEnvironment: Object.assign(Object.create(actual.orchestrationEnvironment), {
      stopWorkflow: Object.assign(Object.create(stopWorkflow), {
        label: state.stopWorkflowLabel,
        permissionAtom: () => granted,
      }),
    }),
  };
});
import { ThreadRelationshipsPanel } from "../../components/chat/ThreadRelationshipsControl";
import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "../../previewMiniPlayerStore";
import { reconcilePreviewServerSessions, resetPreviewStateForTests } from "../../previewStateStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { RemoteSubagentRow } from "./RemoteRows";

let root: Screen;
let container: HTMLDivElement;
let current: ReactElement;

async function render(element: ReactElement) {
  current = element;
  await act(async () => root.rerender(element));
}
// Notify the synthetic projection subscription so compiler-memoized children observe fixture updates.
const update = () =>
  act(async () => {
    state.revision++;
    for (const listener of state.listeners) listener();
    await root.rerender(cloneElement(current));
  });
const click = (element: HTMLElement) => act(async () => element.click());
const buttons = () => [...container.querySelectorAll("button")];
const allByLabel = (label: string) =>
  buttons().filter((button) => button.getAttribute("aria-label") === label);
function byLabel(label: string) {
  const matches = allByLabel(label);
  if (matches.length !== 1)
    throw new Error(`Expected one "${label}" button, got ${matches.length}`);
  return matches[0]!;
}
const sectionToggles = (expanded: boolean) =>
  buttons().filter(
    (button) =>
      button.getAttribute("aria-expanded") === String(expanded) &&
      !button.hasAttribute("aria-label"),
  );
function sectionToggle(expanded: boolean) {
  const [toggle] = sectionToggles(expanded);
  if (!toggle) throw new Error(`No ${expanded ? "expanded" : "collapsed"} section toggle`);
  return toggle;
}
const heading = () => container.querySelector("h3")?.textContent;
const linkedToggle = () => byLabel("Linked threads");
// Joins rendered text nodes; `visibleOnly` drops screen-reader-only text.
function textNodes(separator: string, visibleOnly = false) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (visibleOnly && node.parentElement?.closest(".sr-only")) continue;
    parts.push(node.textContent ?? "");
  }
  return parts.join(separator);
}

async function setup() {
  state.shells = [];
  state.projects = [];
  state.configs.clear();
  state.environments.clear();
  state.quietShells.clear();
  state.serverBrowser = false;
  state.navigate.mockClear();
  state.command.mockClear();
  state.workflowCommand.mockReset().mockResolvedValue({ _tag: "Success" });
  state.toast.mockClear();
  state.projection = null;
  state.environments.set("test", { label: "VPS", connection: { phase: "connected" } });
  root = await renderTest(null);
  container = root.container as HTMLDivElement;
  return root;
}

it("counts a pending task before attachment and keeps retry identities across event replay and reconnect", async () => {
  await using _screen = await setup();
  const threadId = ThreadId.make("parent");
  const firstAt = DateTime.makeUnsafe("2026-09-21T12:00:00Z");
  const retryAt = DateTime.makeUnsafe("2026-09-21T12:01:00Z");
  const pending: OrchestrationV2Subagent = {
    id: NodeId.make("first"),
    threadId,
    runId: null,
    parentNodeId: NodeId.make("root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    prompt: "First prompt",
    title: "Original check",
    model: null,
    status: "pending",
    result: null,
    startedAt: null,
    updatedAt: firstAt,
    completedAt: null,
  };
  let projection = {
    thread: { id: threadId, lineage: { relationshipToParent: null, parentThreadId: null } },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [],
  } as unknown as OrchestrationV2ThreadProjection;
  state.projection = projection;
  await render(
    <ThreadRelationshipsPanel
      showSideChats={false}
      environmentId={EnvironmentId.make("test")}
      threadId={threadId}
    />,
  );
  const deliver = async (payload: OrchestrationV2Subagent) => {
    projection = applyOrchestrationV2ProjectionEvent(projection, {
      type: "subagent.updated",
      id: EventId.make("event-" + payload.id + "-" + payload.status),
      threadId,
      occurredAt: payload.updatedAt,
      payload,
    })!;
    state.projection = projection;
    await update();
  };
  await deliver(pending);
  expect(heading()).toBe("Linked · 1 pending · 1");
  expect(linkedToggle().getAttribute("aria-expanded")).toBe("false");
  const failed = {
    ...pending,
    status: "failed",
    childThreadId: ThreadId.make("failed-child"),
    completedAt: firstAt,
  } as const;
  await deliver(failed);
  expect(heading()).toBe("Linked · 1");
  const retry = {
    ...pending,
    id: NodeId.make("retry"),
    title: "Retry check",
    childThreadId: ThreadId.make("retry-child"),
    startedAt: retryAt,
    updatedAt: retryAt,
  };
  await deliver(retry);
  expect(heading()).toBe("Linked · 1 pending · 2");
  expect(linkedToggle().getAttribute("aria-expanded")).toBe("false");
  await click(linkedToggle());
  expectCollapsedGroup("previous", "Previous agents", 1);
  await click(sectionToggle(false));
  const checkRows = () => {
    expect(heading()).toBe("Linked · 1 pending · 2");
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelector('[data-linked-group="active"]')?.textContent).toContain(
      "Retry check",
    );
    expect(container.querySelector('[data-linked-group="previous"]')?.textContent).toContain(
      "Original check",
    );
    expect(allByLabel("Stop subagent Retry check")).toHaveLength(1);
  };
  checkRows();
  await deliver(retry);
  checkRows();
  // The last row in a snapshot can be an older task for the retry's endpoint.
  const older = {
    ...failed,
    id: NodeId.make("obsolete"),
    title: "Obsolete check",
    childThreadId: retry.childThreadId,
  };
  state.projection = { ...projection, subagents: [retry, failed, older] };
  await update();
  checkRows();
  await click(byLabel("Stop subagent Retry check"));
  expect(state.command).toHaveBeenCalledExactlyOnceWith({
    environmentId: "test",
    input: { threadId, subagentId: retry.id },
  });
});

it("shows the matching child agent details and refreshes them when the agent settles", async () => {
  await using _screen = await setup();
  state.configs.set("test", {
    providers: [{ instanceId: "codex", driver: "codex", displayName: "Malcolm Codex" }],
  });
  const agent = {
    id: "agent-1",
    threadId: "parent",
    origin: "app_owned",
    driver: "codex",
    providerInstanceId: "codex",
    childThreadId: "child-1",
    title: "Checker",
    prompt: "Check the change",
    model: "gpt-5.4",
    status: "running",
    progress: "Running checks",
    result: null,
    startedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
  };
  const projection = {
    thread: {
      id: "parent",
      lineage: { relationshipToParent: null },
      activeProviderThreadId: null,
    },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [
      { ...agent, id: "unlinked", childThreadId: null, title: "Unlinked agent" },
      agent,
      { ...agent, id: "agent-2", childThreadId: "child-2", title: "Worker", model: "gpt-5.3" },
    ],
  };
  state.projection = projection;
  const panel = (
    <ThreadRelationshipsPanel
      showSideChats={false}
      environmentId={EnvironmentId.make("test")}
      threadId={ThreadId.make("parent")}
    />
  );
  await render(panel);
  const text = () => textNodes(" ").replace(/\s+/g, " ");
  expect(linkedToggle().getAttribute("aria-expanded")).toBe("false");
  expect(text()).toContain("Linked · 3 running");
  expect(text()).not.toContain("Checker");
  expect(allByLabel("Stop subagent Checker")).toHaveLength(0);
  await click(linkedToggle());
  expect(text()).toContain("Checker");
  state.environments.set("test", {
    label: "Laptop",
    connection: { phase: "connected" },
    entry: { target: { _tag: "PrimaryConnectionTarget" } },
  });
  await update();
  const checkerRow = () => buttons().find((button) => button.textContent?.includes("Checker"))!;
  expect(checkerRow().querySelector("[data-provider-shortcut-label] defs")?.textContent).toBe("MC");
  expect(checkerRow().textContent).toContain("Running");
  expect(checkerRow().textContent).not.toContain("on Laptop");
  state.environments.set("test", {
    label: "VPS",
    connection: { phase: "connected" },
    entry: { target: { _tag: "RelayConnectionTarget" } },
  });
  await update();
  expect(checkerRow().textContent).toContain("on VPS");
  expect(text()).toContain("Linked · 3 running");
  expect(text()).toContain("running");
  expect(text()).not.toContain("gpt-5.4");
  expect(text()).not.toContain("gpt-5.3");
  expect(text()).not.toContain("tok");
  expect(text()).not.toContain("Unlinked agent");
  expect(text()).not.toContain("Active agents");
  expect(sectionToggles(true)).toHaveLength(0);
  await click(byLabel("Stop subagent Checker"));
  expect(state.command).toHaveBeenLastCalledWith({
    environmentId: "test",
    input: { threadId: "parent", subagentId: "agent-1" },
  });
  await click(linkedToggle());
  expect(text()).not.toContain("Checker");
  expect(text()).toContain("Linked · 3 running");
  await click(linkedToggle());
  expect(text()).toContain("Checker");

  state.projection = {
    ...projection,
    subagents: [
      {
        ...agent,
        status: "completed",
        progress: undefined,
        result: "All checks passed",
        completedAt: DateTime.makeUnsafe("2026-09-16T12:02:15Z"),
      },
    ],
  };
  await update();
  expect(heading()).toBe("Linked · 1");
  expectCollapsedGroup("previous", "Previous agents", 1);
  expect(text()).not.toContain("Checker");
  await click(sectionToggle(false));
  expect(text()).toContain("Checker");
  const previousGroup = container.querySelector('[data-linked-group="previous"]')!;
  const previousRow = previousGroup.querySelector("li")!;
  expect(previousRow.textContent).toContain("Checker");
  const accountLabel = previousRow.querySelector("[data-provider-shortcut-label]");
  expect(accountLabel?.querySelector("defs")?.textContent).toBe("MC");
  expect(accountLabel?.querySelector("use[fill]")?.getAttribute("fill")).toBe("white");
  expect(
    [...previousRow.querySelectorAll("span")].some((span) => span.textContent === "Delegated task"),
  ).toBe(true);
  expect(previousRow.textContent).toContain("on VPS · Done");
  expect(previousGroup.querySelector("button")?.textContent?.trim()).toBe("Previous agents");
  expect(heading()).toBe("Linked · 1");
  expect(text()).toContain("Done");
  expect(text()).not.toContain("running");
  expect(text()).not.toContain("Worker");
  await click(sectionToggle(true));
  expect(text()).not.toContain("Checker");
  expectCollapsedGroup("previous", "Previous agents", 1);
  await click(sectionToggle(false));
  expect(text()).toContain("Checker");

  state.projection = {
    ...projection,
    subagents: Array.from({ length: 8 }, (_, index) => ({
      ...agent,
      id: `running-agent-${index}`,
      childThreadId: `running-child-${index}`,
    })),
  };
  await update();
  expect(text()).toContain("Linked · 8 running");

  state.projection = {
    ...projection,
    subagents: Array.from({ length: 8 }, (_, index) => ({
      ...agent,
      id: `old-agent-${index}`,
      childThreadId: `old-child-${index}`,
      status: index === 7 ? "failed" : "completed",
      title: `Old agent ${index}`,
      result: index === 7 ? "Earlier build failed" : "Done",
      completedAt: DateTime.makeUnsafe("2026-09-16T12:02:15Z"),
    })),
  };
  await update();
  expect(text()).toContain("1 failed");
  expect(text()).not.toContain("Old agent 7");
  await click(buttons().find((button) => button.textContent?.startsWith("Show "))!);
  expect(text()).toContain("Old agent 7");

  state.projection = {
    ...projection,
    subagents: [{ ...agent, childThreadId: null }],
  };
  await update();
  expect(text()).toContain("Linked · 1 running");
});

it("keeps fork ancestry navigable inside Linked and closes Linked when the selected thread changes", async () => {
  await using _screen = await setup();
  const source = {
    id: "source",
    title: "Source conversation",
    status: "idle",
    lineage: { parentThreadId: null, relationshipToParent: null },
  };
  const selected = {
    ...source,
    id: "selected",
    title: "Selected fork",
    forkedFrom: { type: "run", threadId: "source", runId: "source-run" },
    lineage: { parentThreadId: "source", relationshipToParent: "fork" },
  };
  const child = {
    ...source,
    id: "child",
    title: "Child fork",
    forkedFrom: { type: "run", threadId: "selected", runId: "selected-run" },
    lineage: { parentThreadId: "selected", relationshipToParent: "fork" },
  };
  state.shells = [source, selected, child].map((shell) => ({
    environmentId: "test",
    source: shell,
  }));
  state.projection = {
    thread: selected,
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [],
  };
  await render(
    <ThreadRelationshipsPanel
      showSideChats={false}
      environmentId={EnvironmentId.make("test")}
      threadId={ThreadId.make("selected")}
    />,
  );
  expect(container.querySelectorAll("li")).toHaveLength(0);
  await click(linkedToggle());
  expect(textNodes(" ")).toContain("Forked from");
  expectCollapsedGroup("children", "Children", 1);
  await click(buttons().find((button) => button.textContent?.includes("Children"))!);
  expect(textNodes(" ")).not.toContain("Delegated tasks");
  const sourceButton = buttons().find((button) =>
    button.textContent?.includes("Source conversation"),
  )!;
  await click(sourceButton);
  expect(state.navigate).toHaveBeenLastCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: "test", threadId: "source" },
  });
  await click(buttons().find((button) => button.textContent?.includes("Child fork"))!);
  expect(state.navigate).toHaveBeenLastCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: "test", threadId: "child" },
  });
  state.projection = { ...(state.projection as object), thread: child };
  await render(
    <ThreadRelationshipsPanel
      showSideChats={false}
      environmentId={EnvironmentId.make("test")}
      threadId={ThreadId.make("child")}
    />,
  );
  expect(linkedToggle().getAttribute("aria-expanded")).toBe("false");
  expect(container.querySelectorAll("li")).toHaveLength(0);
});

it("combines remote and local history before collapse and pagination, then restores resumed tasks", async () => {
  await using _screen = await setup();
  const timestamp = DateTime.makeUnsafe("2026-09-21T12:00:00Z");
  const statuses = ["completed", "failed", "cancelled", "interrupted", "idle", "completed"];
  const agents = statuses.map((status, index) => ({
    id: `remote-${index}`,
    threadId: "parent",
    childThreadId: null,
    driver: "codex",
    providerInstanceId: "codex",
    title: `Remote task ${index}`,
    status,
    startedAt: timestamp,
    updatedAt: timestamp,
    completedAt: timestamp,
    remoteChild: {
      environmentId: "destination",
      threadId: `child-${index}`,
      label: "Test Server",
      stoppedThere: index % 2 === 0,
    },
  }));
  const local = {
    ...agents[0],
    id: "local",
    childThreadId: "local-child",
    title: "Local history",
    remoteChild: undefined,
  };
  const projection = {
    thread: { id: "parent", lineage: { relationshipToParent: null } },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [local, ...agents],
  };
  state.projection = projection;
  state.environments.set("destination", {
    label: "Test Server",
    connection: { phase: "connected" },
  });
  await render(
    <ThreadRelationshipsPanel
      showSideChats={false}
      environmentId={EnvironmentId.make("test")}
      threadId={ThreadId.make("parent")}
    />,
  );
  await click(linkedToggle());
  expectCollapsedGroup("previous", "Previous agents", 7);
  expect(textNodes(" ").replace(/\s+/g, " ")).not.toContain("Remote task");
  await click(sectionToggle(false));
  expect(container.querySelectorAll("li")).toHaveLength(6);
  const more = buttons().find((button) => button.textContent?.includes("Show 1 more"))!;
  await click(more);
  expect(container.querySelectorAll("li")).toHaveLength(7);
  expect(textNodes(" ").replace(/\s+/g, " ")).toContain("on Test Server");
  state.projection = {
    ...projection,
    subagents: [
      local,
      ...agents.map((agent, index) =>
        index === 0
          ? {
              ...agent,
              status: "running",
              completedAt: null,
              remoteChild: { ...agent.remoteChild, stoppedThere: true },
            }
          : agent,
      ),
    ],
  };
  await update();
  expect(heading()).toBe("Linked · 1 running · 7");
  await click(sectionToggle(true));
  expectCollapsedGroup("previous", "Previous agents", 6);
  expect(container.querySelectorAll("li")).toHaveLength(1);
  const resumed = buttons().find((button) => button.textContent?.includes("Remote task 0"))!;
  await click(resumed);
  expect(state.navigate).toHaveBeenLastCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: "destination", threadId: "child-0" },
  });
});

it("opens a scoped remote parent, retains its cached title offline, and preserves local precedence", async () => {
  await using _screen = await setup();
  const thread = {
    id: "child",
    lineage: { relationshipToParent: null },
    delegatedFrom: { environmentId: "origin", threadId: "equal-id", title: "Delegation title" },
    linkOrigin: { label: "Laptop" },
  };
  const projection = {
    thread,
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [],
  };
  state.projection = projection;
  state.quietShells.set("test:equal-id", { title: "Wrong local title" });
  await render(
    <ThreadRelationshipsPanel
      showSideChats={false}
      environmentId={EnvironmentId.make("test")}
      threadId={ThreadId.make("child")}
    />,
  );
  await click(linkedToggle());
  const unavailableParent = byLabel("Parent agent: Delegation title");
  expect(unavailableParent.disabled).toBe(true);
  await userEvent.hover(page.elementLocator(unavailableParent.parentElement!));
  await expect.element(page.getByText(/Connect to it to open the parent/)).toBeVisible();
  expect(textNodes(" ").replace(/\s+/g, " ")).not.toContain("Wrong local title");
  state.quietShells.set("origin:equal-id", { title: "Cached parent" });
  state.environments.set("origin", { label: "Laptop", connection: { phase: "offline" } });
  await update();
  expect(byLabel("Parent agent: Cached parent").disabled).toBe(true);
  state.environments.set("origin", { label: "Laptop", connection: { phase: "connected" } });
  await update();
  state.command.mockResolvedValueOnce({ _tag: "Success", value: { "equal-id": "Cached parent" } });
  await click(byLabel("Parent agent: Cached parent"));
  expect(state.command).toHaveBeenLastCalledWith({
    environmentId: "origin",
    input: { threadIds: ["equal-id"] },
  });
  expect(state.navigate).toHaveBeenLastCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: "origin", threadId: "equal-id" },
  });
  state.projection = {
    ...projection,
    thread: {
      ...thread,
      lineage: { relationshipToParent: "subagent", parentThreadId: "equal-id" },
    },
  };
  state.shells = [
    { environmentId: "test", source: (state.projection as typeof projection).thread },
    {
      environmentId: "test",
      source: {
        id: "equal-id",
        title: "Local parent",
        lineage: { relationshipToParent: null, parentThreadId: null },
        status: "idle",
      },
    },
  ];
  await update();
  expect(allByLabel("Parent agent: Cached parent")).toHaveLength(0);
  expect(textNodes(" ").replace(/\s+/g, " ")).toContain("Local parent");
});

it.each([true, false])(
  "shows the remote child's current model and explicit options (effort saved: %s)",
  async (effortSaved) => {
    await using _screen = await setup();
    const timestamp = DateTime.makeUnsafe("2026-09-21T12:00:00Z");
    const instanceId = "shared-provider-id";
    const model = "remote-review-model";
    const catalog = {
      instanceId,
      driver: "codex",
      displayName: "VPS Codex",
      models: [
        {
          slug: model,
          name: "VPS Review Model",
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                type: "select",
                role: "reasoning",
                label: "Effort",
                defaultValue: "medium",
                options: [
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                ],
              },
              {
                id: "serviceTier",
                type: "select",
                label: "Speed",
                options: [{ id: "priority", label: "Fast" }],
              },
            ],
          },
        },
      ],
    };
    state.configs.set("destination", { providers: [catalog] });
    state.configs.set("test", {
      providers: [{ ...catalog, models: [{ slug: model, name: "Wrong local model" }] }],
    });
    state.environments.set("destination", {
      label: "Test Server",
      connection: { phase: "connected" },
    });
    state.quietShells.set("destination:child", {
      title: "Check deployment notes",
      modelSelection: {
        instanceId,
        model,
        options: [
          { id: "serviceTier", value: "priority" },
          ...(effortSaved ? [{ id: "reasoningEffort", value: "high" }] : []),
        ],
      },
    });
    state.projection = {
      thread: { id: "parent", lineage: { relationshipToParent: null } },
      runs: [],
      providerThreads: [],
      providerSessions: [],
      contextTransfers: [],
      subagents: [
        {
          id: "task",
          title: "Delegation title",
          origin: "app_owned",
          status: "running",
          driver: "remote",
          providerInstanceId: "launch-provider",
          model: "launch-model",
          modelSelection: {
            instanceId: "launch-provider",
            model: "launch-model",
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
          childThreadId: null,
          startedAt: timestamp,
          completedAt: null,
          updatedAt: timestamp,
          remoteChild: { environmentId: "destination", threadId: "child", label: "Test Server" },
        },
      ],
    };
    await render(
      <ThreadRelationshipsPanel
        showSideChats={false}
        environmentId={EnvironmentId.make("test")}
        threadId={ThreadId.make("parent")}
      />,
    );
    await click(linkedToggle());
    const row = root.getByRole("button", { name: "Check deployment notes on Test Server" });
    if (effortSaved) {
      await userEvent.hover(row);
    } else {
      await userEvent.tab();
      await expect.element(root.getByRole("button", { name: "Linked threads" })).toHaveFocus();
      await userEvent.tab();
      await expect.element(row).toHaveFocus();
    }
    await expect.element(page.getByText("Open on Test Server", { exact: true })).toBeVisible();
    const tooltip = document.querySelector('[data-slot="tooltip-popup"]');
    expect(tooltip?.textContent).toContain("VPS Review Model");
    expect(tooltip?.textContent).toContain("Fast mode on");
    expect(tooltip?.textContent).not.toContain("Medium");
    expect(tooltip?.textContent).not.toContain("launch-model");
    expect(row.element().querySelector(".tabular-nums")?.textContent).toMatch(/\d+[hms]/);
    if (effortSaved) {
      expect(tooltip?.textContent).toContain("High");
    } else {
      expect(tooltip?.textContent).not.toContain("High");
    }
  },
);

it("keeps a long remote title readable and shows its saved model and effort without a catalog", async () => {
  await using _screen = await setup();
  const title = "A long remote task title ".repeat(20);
  const timestamp = DateTime.makeUnsafe("2026-09-21T12:00:00Z");
  container.style.width = "360px";
  state.projection = {
    thread: { id: "parent", lineage: { relationshipToParent: null } },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [
      {
        id: "task",
        title,
        origin: "app_owned",
        status: "running",
        driver: "remote",
        providerInstanceId: "codex",
        model: "gpt-5.4",
        modelSelection: {
          instanceId: "codex",
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
        childThreadId: null,
        startedAt: timestamp,
        completedAt: null,
        updatedAt: timestamp,
        remoteChild: { environmentId: "unknown", threadId: "child", label: "Other host" },
      },
    ],
  };
  await render(
    <ThreadRelationshipsPanel
      showSideChats={false}
      environmentId={EnvironmentId.make("test")}
      threadId={ThreadId.make("parent")}
    />,
  );
  await click(linkedToggle());
  // Section headers truncate their labels too, so find the row's title by its text.
  const label = [...container.querySelectorAll<HTMLElement>("button span.truncate")].find(
    (span) => span.textContent === title,
  )!;
  expect(label.closest("button")?.getAttribute("aria-label")).toContain(title);
  expect(getComputedStyle(label).textOverflow).toBe("ellipsis");
  expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
  const row = byLabel(`${title} on Other host`);
  expect(row.textContent).toContain("on Other host");
  expect(row.getAttribute("aria-disabled")).toBe("true");
  expect(row.getAttribute("aria-description")).toContain("Connect to it to open the thread");
  await userEvent.hover(page.elementLocator(row));
  await expect.element(page.getByText(/Runs on Other host\. Connect to it/)).toBeVisible();
  const tooltip = document.querySelector('[data-slot="tooltip-popup"]');
  const tooltipTitle = page
    .getByText(title.trim(), { exact: true })
    .elements()
    .find((element) => tooltip?.contains(element));
  expect(tooltipTitle).toBeDefined();
  expect(getComputedStyle(tooltipTitle!).whiteSpace).toBe("normal");
  expect(tooltip?.textContent).toContain("GPT-5.4");
  expect(tooltip?.textContent).toContain("high");
  await click(row);
  expect(state.navigate).not.toHaveBeenCalled();
});

it("hides the client-local location for tasks delegated back from another server", async () => {
  await using _screen = await setup();
  state.environments.set("laptop", {
    label: "Laptop",
    connection: { phase: "connected" },
    entry: { target: { _tag: "PrimaryConnectionTarget" } },
  });
  const agent = {
    id: "back-to-laptop",
    title: "Local destination",
    status: "running",
    driver: "remote",
    providerInstanceId: "codex",
    remoteChild: { environmentId: "laptop", threadId: "child", label: "Laptop" },
  } as ComponentProps<typeof RemoteSubagentRow>["agent"];
  const parentRef = scopeThreadRef(EnvironmentId.make("test"), ThreadId.make("parent"));
  await render(<RemoteSubagentRow agent={agent} parentRef={parentRef} />);
  expect(byLabel("Local destination").querySelector("[data-provider-shortcut-label]")).toBeNull();
  await render(
    <RemoteSubagentRow
      agent={agent}
      parentRef={parentRef}
      providers={[
        {
          driver: ProviderDriverKind.make("claudeAgent"),
          instanceId: ProviderInstanceId.make("codex"),
          displayName: "Jace Claude",
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt: "2026-09-21T12:00:00Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ]}
    />,
  );
  expect(
    byLabel("Local destination").querySelector("[data-provider-shortcut-label] defs")?.textContent,
  ).toBe("JC");
  expect(byLabel("Local destination").textContent).toContain("Running");
  expect(container.textContent).not.toContain("on Laptop");
  await click(byLabel("Local destination"));
  expect(state.navigate).toHaveBeenLastCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: "laptop", threadId: "child" },
  });
  state.environments.set("laptop", {
    label: "VPS",
    connection: { phase: "connected" },
    entry: { target: { _tag: "RelayConnectionTarget" } },
  });
  await update();
  expect(byLabel("Local destination on VPS").textContent).toContain("on VPS");
});

it("shows a delegated child's hidden browser tab in the parent thread and opens it in one step", async () => {
  await using _screen = await setup();
  resetPreviewStateForTests();
  usePreviewMiniPlayerStore.setState({ byThreadKey: {} });
  state.serverBrowser = true;
  state.environments.set("remote", { label: "Mac mini", connection: { phase: "connected" } });
  const parentRef = scopeThreadRef(EnvironmentId.make("test"), ThreadId.make("parent"));
  const localRef = scopeThreadRef(parentRef.environmentId, ThreadId.make("local-child"));
  const remoteRef = scopeThreadRef(EnvironmentId.make("remote"), ThreadId.make("remote-child"));
  const agent = (id: string, title: string, target: Record<string, unknown>) => ({
    id: NodeId.make(id),
    threadId: parentRef.threadId,
    runId: null,
    parentNodeId: NodeId.make("root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    prompt: title,
    title,
    model: null,
    status: "completed",
    result: null,
    startedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-09-21T12:00:00Z"),
    completedAt: null,
    ...target,
  });
  state.projection = {
    thread: { id: parentRef.threadId, lineage: {} },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [
      agent("local", "Fill in the form", { childThreadId: localRef.threadId }),
      agent("quiet", "No browser here", { childThreadId: ThreadId.make("quiet-child") }),
      agent("remote", "Check the page", { remoteChild: { ...remoteRef, label: "Mac mini" } }),
    ],
  };
  const listTab = (ref: typeof localRef, tabId: string, privateSignIn = false) =>
    reconcilePreviewServerSessions(ref, {
      sessions: [
        {
          threadId: ref.threadId,
          tabId,
          navStatus: { _tag: "Success", url: "http://localhost:5173/", title: "Form" },
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-09-21T12:00:00.000Z",
          runtime: "server",
          automationOwner: "agent",
          reveal: false,
          ...(privateSignIn ? { privateSignIn } : {}),
        },
      ],
      serverEpoch: "epoch",
      revision: privateSignIn ? 2 : 1,
    });
  listTab(localRef, "tab_local");
  listTab(remoteRef, "tab_remote");
  await render(
    <AppAtomRegistryProvider>
      <ThreadRelationshipsPanel
        showSideChats={false}
        environmentId={parentRef.environmentId}
        threadId={parentRef.threadId}
      />
    </AppAtomRegistryProvider>,
  );
  // The Linked section starts collapsed; the browsers are in view anyway.
  expect(linkedToggle().getAttribute("aria-expanded")).toBe("false");
  const browsers = container.querySelector('[aria-label="Agent browsers"]')!;
  expect(browsers.querySelectorAll("button")).toHaveLength(2);
  expect(browsers.textContent).not.toContain("Private sign-in");
  // A child that waits for a person to sign in is found from its parent thread.
  await act(async () => listTab(localRef, "tab_local", true));
  expect(browsers.textContent).toContain("Fill in the formPrivate sign-in");

  await click(byLabel("Open the browser of Fill in the form"));
  expect(usePreviewMiniPlayerStore.getState().byThreadKey["test:parent"]?.source).toEqual(
    browserMiniPlayerSource("tab_local", localRef.threadId),
  );
  expect(state.navigate).not.toHaveBeenCalled();

  await click(byLabel("Open the browser of Check the page on Mac mini"));
  expect(useRightPanelStore.getState().byThreadKey["remote:remote-child"]?.activeSurfaceId).toBe(
    "browser:tab_remote",
  );
  expect(state.navigate).toHaveBeenCalledWith(
    expect.objectContaining({
      params: { environmentId: remoteRef.environmentId, threadId: remoteRef.threadId },
    }),
  );
});
