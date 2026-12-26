/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { act, render as renderTest, type Screen } from "../../../test/render";
import "~/index.css";
import { page, userEvent } from "vite-plus/test/browser";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ThreadLinkMetadata,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  personalThreadKey,
  type PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { RegistryContext } from "@effect/atom-react";
import {
  createSettlementNotificationController,
  type SettlementEntry,
  type SettlementArrival,
  type SettlementOriginDetails,
} from "@t3tools/client-runtime/jones/settlement-notifications";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import {
  scopeThreadShell,
  type EnvironmentProject,
  type EnvironmentShellState,
} from "@t3tools/client-runtime/state/shell";
import { createLocalStorageSettlementStore, SETTLEMENT_STORAGE_PREFIX } from "./localStorageStore";

type FamilyResult = ReturnType<
  ReturnType<typeof import("../../state/threads").threadFamilies.familyAtom>["read"]
>;

const state = vi.hoisted(() => ({
  controller: null as ReturnType<typeof createSettlementNotificationController> | null,
  navigate: vi.fn(),
  focusWorkstream: vi.fn(),
  route: null as ScopedThreadRef | null,
  workstreams: [] as PersonalWorkstreamView[],
  assignments: new Map<string, string>(),
  projects: new Map<ProjectId, EnvironmentProject>(),
  threadShells: new Map<ThreadId, OrchestrationV2ThreadShell>(),
  threadMetadata: {} as Record<string, OrchestrationV2ThreadLinkMetadata>,
  lookupMetadata: vi.fn(),
  environmentIds: [] as EnvironmentId[],
  shellAtom: null as Atom.Atom<EnvironmentShellState> | null,
  shellAtoms: new Map<EnvironmentId, Atom.Atom<EnvironmentShellState>>(),
  familyAtom: null as Atom.Atom<FamilyResult> | null,
  resolveOrigins:
    vi.fn<
      (arrivals: readonly SettlementArrival[]) => Promise<readonly SettlementOriginDetails[] | null>
    >(),
}));
vi.mock(import("./controller"), () => ({
  getSettlementNotificationController: () => state.controller!,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentIds: () => state.environmentIds,
}));
vi.mock(import("../../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: (environmentId: EnvironmentId) =>
        state.shellAtoms.get(environmentId) ?? state.shellAtom!,
    },
  };
});
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  const threadShellAtom = ({ environmentId, threadId }: ScopedThreadRef) => {
    const source = state.threadShells.get(threadId);
    return Atom.make(source ? scopeThreadShell(environmentId, source) : null);
  };
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      threadShellAtom,
      // Thread links and chips read the quiet shell, which ignores streaming ticks.
      quietThreadShellAtom: threadShellAtom,
    },
    threadFamilies: { ...actual.threadFamilies, familyAtom: () => state.familyAtom! },
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProject: (ref) => (ref ? (state.projects.get(ref.projectId) ?? null) : null),
}));
vi.mock(import("../../state/orchestration"), async (original) => {
  const actual = await original();
  const metadata = Atom.family((key: string) =>
    Atom.make(
      AsyncResult.success(
        Object.fromEntries(
          (JSON.parse(key) as string[]).flatMap((id) =>
            state.threadMetadata[id] ? [[id, state.threadMetadata[id]]] : [],
          ),
        ),
      ),
    ),
  );
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      threadLinkMetadata: (request) => {
        state.lookupMetadata(request);
        return metadata(JSON.stringify(request.input.threadIds));
      },
    },
  };
});
vi.mock(import("../../state/workstreamsPersonal"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    usePersonalWorkstreams: () => ({
      controller: actual.personalWorkstreamsController,
      state: {
        workstreams: state.workstreams,
        environments: [],
        assignmentsByThreadKey: new Map(
          [...state.assignments].map(([key, workstreamId]) => [
            key,
            { threadId: ThreadId.make("a"), workstreamId, revision: 1, updatedAt: workstreamTime },
          ]),
        ),
        pendingThreadKeys: new Set(),
        canCreate: false,
      },
    }),
  };
});
vi.mock(import("../workstreams/workstreamSidebarFocus"), async (original) => ({
  ...(await original()),
  requestWorkstreamSidebarFocus: state.focusWorkstream,
}));
vi.mock(import("./resolveOrigins"), () => ({
  resolveSettlementOrigins: (_environmentId, arrivals) => state.resolveOrigins(arrivals),
}));
vi.mock(import("../../hooks/useThreadRouteTarget"), () => ({
  useThreadRouteTarget: () => null,
  useThreadRouteRef: () => state.route,
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => state.navigate,
}));

import { SettlementNotificationCoordinator } from "./SettlementNotificationCoordinator";
import { toastManager, ToastProvider } from "../../components/ui/toast";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";

const env = EnvironmentId.make("settlement-test-environment");
const workstreamTime = "2026-12-06T12:00:00.000Z";

function thread(
  id: string,
  settledAtMs: number | null = null,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(id);
  const providerInstanceId = ProviderInstanceId.make("codex");
  return {
    id: threadId,
    projectId: ProjectId.make("settlement-test-project"),
    title: id,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: DateTime.makeUnsafe(100),
    updatedAt: DateTime.makeUnsafe(settledAtMs ?? 100),
    archivedAt: null,
    settledOverride: settledAtMs === null ? null : "settled",
    settledAt: settledAtMs === null ? null : DateTime.makeUnsafe(settledAtMs),
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function shell(
  sequence: number,
  threads: readonly OrchestrationV2ThreadShell[],
): EnvironmentShellState {
  return {
    status: "live",
    generation: sequence,
    removedAt: new Map(),
    error: Option.none(),
    snapshot: Option.some({
      schemaVersion: 1,
      snapshotSequence: sequence,
      projects: [],
      threads,
      archivedThreads: [],
    }),
  };
}

class MemoryStorage implements Storage {
  private values = new Map<string, string>();
  get length() {
    return this.values.size;
  }
  clear() {
    this.values.clear();
  }
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
}
const entry = (id: string, environment = "env-a"): SettlementEntry => ({
  id: `${environment}:${id}:${id.charCodeAt(0)}`,
  environmentId: EnvironmentId.make(environment),
  threadId: ThreadId.make(id),
  title: `Thread ${id}`,
  settledAtMs: id.charCodeAt(0),
  detectedAtMs: 1,
  threadGone: false,
});
const inbox = (entries: SettlementEntry[], acknowledged: string[] = []) =>
  JSON.stringify({ version: 1, entries, acknowledged });
let storage: MemoryStorage;
let events: EventTarget;
let root: Screen;
let container: HTMLDivElement;
let mounted: boolean;
let registry: AtomRegistry.AtomRegistry;

async function render() {
  await act(async () => {
    await root.rerender(
      <StrictMode>
        <RegistryContext.Provider value={registry}>
          <ToastProvider>
            <SettlementNotificationCoordinator />
          </ToastProvider>
        </RegistryContext.Provider>
      </StrictMode>,
    );
  });
  mounted = true;
}
async function publish(entries: SettlementEntry[], acknowledged: string[] = []) {
  const otherTab = createLocalStorageSettlementStore(() => storage, events as unknown as Window);
  await act(async () => {
    await otherTab.saveInbox(inbox(entries, acknowledged));
    events.dispatchEvent(
      new StorageEvent("storage", { key: `${SETTLEMENT_STORAGE_PREFIX}entry.external` }),
    );
  });
}
function button(label: string) {
  const result = [...document.querySelectorAll<HTMLElement>("button, [role=button]")].find(
    (node) => node.getAttribute("aria-label") === label || node.textContent === label,
  );
  if (!result) throw new Error(`Missing button: ${label}`);
  return result;
}
const notices = () => document.querySelectorAll('[data-slot="toast-close"]');
const toastTitles = (text: string) =>
  [...document.querySelectorAll<HTMLElement>('[data-slot="toast-title"]')].filter(
    (node) => node.textContent === text,
  );

async function setupTest(): Promise<AsyncDisposable> {
  let initialized = false;
  let ownedContainer: HTMLDivElement | undefined;
  async function cleanup() {
    const screen = initialized ? root : undefined;
    try {
      if (mounted) await act(async () => screen?.unmount());
      registry.dispose();
    } finally {
      try {
        await screen?.[Symbol.asyncDispose]();
      } finally {
        ownedContainer?.remove();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    }
  }
  try {
    registry = AtomRegistry.make();
    storage = new MemoryStorage();
    events = new EventTarget();
    state.navigate.mockReset();
    state.focusWorkstream.mockReset();
    state.lookupMetadata.mockReset();
    state.route = null;
    state.workstreams = [];
    state.assignments.clear();
    state.projects.clear();
    state.threadShells.clear();
    state.threadMetadata = {};
    state.environmentIds = [];
    state.shellAtom = null;
    state.shellAtoms.clear();
    state.familyAtom = Atom.make(AsyncResult.initial());
    state.resolveOrigins.mockReset();
    const store = createLocalStorageSettlementStore(() => storage, events as unknown as Window);
    await store.saveInbox(inbox([entry("a")]));
    state.controller = createSettlementNotificationController({ store });
    ownedContainer = container = document.createElement("div");
    document.body.append(container);
    root = await renderTest(null, { container });
    initialized = true;
    mounted = false;

    return { [Symbol.asyncDispose]: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

describe("persistent settlement notification", () => {
  it("keeps omitted notice targets unknown until a successful current family read", async () => {
    await using _fixture = await setupTest();
    storage.clear();
    const store = createLocalStorageSettlementStore(() => storage, events as unknown as Window);
    await store.saveInbox(inbox([entry("omitted", env)]));
    state.controller = createSettlementNotificationController({ store });
    state.environmentIds = [env];
    state.shellAtom = Atom.make(shell(2, []));
    const familyAtom = Atom.make<FamilyResult>(AsyncResult.initial());
    state.familyAtom = familyAtom;
    await render();
    await act(async () => {
      await state.controller!.flush();
    });
    expect(state.controller!.getSnapshot().visible[0]?.threadGone).toBe(false);
    await act(async () => {
      registry.set(familyAtom, AsyncResult.success({ snapshotSequence: 2, threads: [] }));
      await state.controller!.flush();
    });
    expect(state.controller!.getSnapshot().visible[0]?.threadGone).toBe(true);
    expect(state.controller!.getSnapshot().visible).toHaveLength(1);
  });

  it("drains cross-environment shell updates triggered synchronously during controller.observe", async () => {
    await using _fixture = await setupTest();
    storage.clear();
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const store = createLocalStorageSettlementStore(() => storage, events as unknown as Window);
    await store.saveInbox(inbox([entry("thread-a", envA), entry("thread-b", envB)]));
    state.controller = createSettlementNotificationController({ store });
    state.environmentIds = [envA, envB];
    const shellAtomA = Atom.make(shell(1, [thread("thread-a", 100, { title: "Thread thread-a" })]));
    const shellAtomB = Atom.make(shell(1, [thread("thread-b", 100, { title: "Thread thread-b" })]));
    state.shellAtoms.set(envA, shellAtomA);
    state.shellAtoms.set(envB, shellAtomB);

    let triggered = false;
    const unsubscribe = state.controller.subscribe(() => {
      if (triggered) return;
      if (
        state
          .controller!.getSnapshot()
          .visible.some((row) => row.threadId === "thread-a" && row.title === "Updated A")
      ) {
        triggered = true;
        registry.set(shellAtomB, shell(2, [thread("thread-b", 100, { title: "Updated B" })]));
      }
    });

    try {
      await render();
      await act(async () => {
        await state.controller!.flush();
      });
      await act(async () => {
        registry.set(shellAtomA, shell(2, [thread("thread-a", 100, { title: "Updated A" })]));
      });
      await act(async () => {
        await state.controller!.flush();
      });
      expect(triggered).toBe(true);
      expect(
        state.controller
          .getSnapshot()
          .visible.map((row) => [row.threadId, row.title])
          .sort(([left], [right]) => left!.localeCompare(right!)),
      ).toEqual([
        ["thread-a", "Updated A"],
        ["thread-b", "Updated B"],
      ]);
    } finally {
      unsubscribe();
    }
  });

  it("hides and dismisses omitted subagent notices from familyAtom without re-entrancy errors in live and cached shells", async () => {
    await using _fixture = await setupTest();
    const parent = thread("parent", 200);
    const omittedChild = thread("omitted-child", 300, {
      lineage: {
        rootThreadId: parent.id,
        parentThreadId: parent.id,
        relationshipToParent: "subagent",
      },
    });
    const savedEntry = {
      ...entry(omittedChild.id, env),
      title: omittedChild.title,
    };

    // 1. Live shell: familyAtom resolves after hydration -> dismisses cleanly with zero listener errors.
    storage.clear();
    const liveStore = createLocalStorageSettlementStore(() => storage, events as unknown as Window);
    await liveStore.saveInbox(inbox([savedEntry]));
    const liveLog = vi.fn();
    state.controller = createSettlementNotificationController({ store: liveStore, log: liveLog });
    state.environmentIds = [env];
    state.shellAtom = Atom.make(shell(2, [parent]));
    const liveFamilyAtom = Atom.make<FamilyResult>(AsyncResult.initial());
    state.familyAtom = liveFamilyAtom;
    await render();
    await act(async () => {
      await state.controller!.flush();
    });
    expect(state.controller.getSnapshot().visible.map((row) => row.threadId)).toEqual([
      omittedChild.id,
    ]);
    await act(async () => {
      registry.set(
        liveFamilyAtom,
        AsyncResult.success({ snapshotSequence: 2, threads: [omittedChild] }),
      );
      await state.controller!.flush();
    });
    expect(state.controller.getSnapshot().visible).toEqual([]);
    expect(JSON.parse((await liveStore.loadInbox())!).acknowledged).toEqual([savedEntry.id]);
    expect(liveLog).not.toHaveBeenCalled();

    // 2. Cached shell: familyAtom hides omitted child without acknowledging or looping, then acknowledges on live.
    await act(async () => root.unmount());
    mounted = false;
    storage.clear();
    const cachedStore = createLocalStorageSettlementStore(
      () => storage,
      events as unknown as Window,
    );
    await cachedStore.saveInbox(inbox([savedEntry]));
    const cachedLog = vi.fn();
    state.controller = createSettlementNotificationController({
      store: cachedStore,
      log: cachedLog,
    });
    const cachedShell: EnvironmentShellState = { ...shell(2, [parent]), status: "cached" };
    const cachedShellAtom = Atom.make(cachedShell);
    state.shellAtom = cachedShellAtom;
    state.familyAtom = Atom.make<FamilyResult>(
      AsyncResult.success({ snapshotSequence: 2, threads: [omittedChild] }),
    );
    root = await renderTest(null, { container });
    await render();
    await act(async () => {
      await state.controller!.flush();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(state.controller.getSnapshot().visible).toEqual([]);
    expect(JSON.parse((await cachedStore.loadInbox())!).acknowledged).toEqual([]);
    expect(cachedLog).not.toHaveBeenCalled();

    // Transitioning cached -> live retains the family subscription and acknowledges the omitted child.
    await act(async () => {
      registry.set(cachedShellAtom, { ...cachedShell, status: "live" });
      await state.controller!.flush();
    });
    expect(state.controller.getSnapshot().visible).toEqual([]);
    expect(JSON.parse((await cachedStore.loadInbox())!).acknowledged).toEqual([savedEntry.id]);
    expect(cachedLog).not.toHaveBeenCalled();
  });

  it("hides cached children before hydration without acknowledging them when the parent is dismissed", async () => {
    await using _fixture = await setupTest();
    storage.clear();
    const store = createLocalStorageSettlementStore(() => storage, events as unknown as Window);
    const parent = thread("parent", 200);
    const local = thread("local-child", 300, {
      lineage: {
        rootThreadId: parent.id,
        parentThreadId: parent.id,
        relationshipToParent: "subagent",
      },
    });
    const remote = thread("remote-child", 400, {
      delegatedFrom: {
        environmentId: EnvironmentId.make("other-machine"),
        threadId: parent.id,
        title: parent.title,
      },
    });
    const saved = [parent, local, remote].map((row) => ({
      ...entry(row.id, env),
      title: row.title,
    }));
    await store.saveInbox(inbox(saved));
    state.controller = createSettlementNotificationController({ store });
    state.environmentIds = [env];
    const cached: EnvironmentShellState = {
      ...shell(1, [parent, local, remote]),
      status: "cached",
    };
    const shellAtom = Atom.make(cached);
    state.shellAtom = shellAtom;
    const publications: string[][] = [];
    const unsubscribe = state.controller.subscribe(() => {
      publications.push(state.controller!.getSnapshot().visible.map((row) => row.threadId));
    });
    try {
      await render();
      await act(async () => {
        await state.controller!.flush();
      });
      expect(publications.length).toBeGreaterThan(0);
      for (const visible of publications) {
        expect(visible).not.toContain(local.id);
        expect(visible).not.toContain(remote.id);
        expect(visible).toContain(parent.id);
      }
      expect(state.controller.getSnapshot().visible.map((row) => row.threadId)).toEqual([
        parent.id,
      ]);
      expect(document.body.textContent).not.toContain(local.title);
      expect(document.body.textContent).not.toContain(remote.title);
      expect(JSON.parse((await store.loadInbox())!).acknowledged).toEqual([]);
      await act(async () => button("parent").click());
      expect(state.navigate).toHaveBeenLastCalledWith({
        to: "/$environmentId/$threadId",
        params: { environmentId: env, threadId: parent.id },
      });
      expect(notices()).toHaveLength(1);
      await act(async () => button("Dismiss notification").click());
      await act(async () => {
        await state.controller!.flush();
      });
      expect(state.controller.getSnapshot().visible).toEqual([]);
      expect(JSON.parse((await store.loadInbox())!).acknowledged).toEqual([saved[0]!.id]);
      await act(async () => {
        registry.set(shellAtom, { ...cached, status: "live" });
      });
      await act(async () => {
        await state.controller!.flush();
      });
      expect(JSON.parse((await store.loadInbox())!).acknowledged.sort()).toEqual(
        saved.map((row) => row.id).sort(),
      );
    } finally {
      unsubscribe();
    }
  });

  it("removes saved child notices and only shows parent and fork settlements after reload", async () => {
    await using _fixture = await setupTest();
    storage.clear();
    const store = createLocalStorageSettlementStore(() => storage, events as unknown as Window);
    const parent = thread("parent", 200);
    const children = [
      ...["mcp-child", "provider-child", "nested-child"].map((id, index) =>
        thread(id, 300 + index, {
          createdBy: "agent",
          creationSource: index === 1 ? "provider" : "mcp",
          lineage: {
            rootThreadId: parent.id,
            parentThreadId: index === 2 ? ThreadId.make("mcp-child") : parent.id,
            relationshipToParent: "subagent",
          },
        }),
      ),
      thread("remote-child", 303, {
        delegatedFrom: {
          environmentId: EnvironmentId.make("other-machine"),
          threadId: parent.id,
          title: parent.title,
        },
      }),
      thread("linked-remote-child", 304, {
        delegatedFrom: {
          environmentId: EnvironmentId.make("other-machine"),
          threadId: parent.id,
          title: parent.title,
        },
        linkOrigin: { sessionId: "linked-session", label: "Linked machine" },
      }),
    ];
    const saved = [parent, ...children].map((row) => ({
      ...entry(row.id, env),
      title: row.title,
    }));
    await store.saveInbox(inbox(saved));
    state.controller = createSettlementNotificationController({ store });
    state.environmentIds = [env];
    const shellAtom = Atom.make(shell(1, [parent, ...children]));
    state.shellAtom = shellAtom;
    state.resolveOrigins.mockImplementation(async (arrivals) =>
      arrivals.map(() => ({ origin: "other" as const })),
    );
    await render();
    await act(async () => {
      await state.controller!.flush();
    });
    expect(state.controller.getSnapshot().visible.map((row) => row.threadId)).toEqual([parent.id]);
    expect(button("parent")).toBeTruthy();
    for (const child of children) expect(document.body.textContent).not.toContain(child.title);

    const fork = {
      ...thread("fork", 400),
      createdAt: DateTime.makeUnsafe(400),
      lineage: { ...children[0]!.lineage, relationshipToParent: "fork" as const },
    };
    await act(async () => {
      registry.set(shellAtom, shell(2, [parent, ...children, fork]));
    });
    await act(async () => {
      await state.controller!.flush();
    });
    await act(async () => root.unmount());
    mounted = false;
    state.controller = createSettlementNotificationController({ store });
    root = await renderTest(null, { container });
    await render();
    await act(async () => {
      await state.controller!.flush();
    });
    await act(async () => button("Show settled threads").click());
    expect(button("parent")).toBeTruthy();
    await act(async () => button("fork").click());
    expect(state.navigate).toHaveBeenLastCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: env, threadId: fork.id },
    });
    for (const child of children) expect(document.body.textContent).not.toContain(child.title);
    const persisted = JSON.parse((await store.loadInbox())!);
    expect(persisted.acknowledged).toEqual(
      saved
        .filter((row) => row.threadId !== parent.id)
        .map((row) => row.id)
        .sort(),
    );
    expect(state.controller.getSnapshot().visible.map((row) => row.threadId)).toEqual([
      fork.id,
      parent.id,
    ]);
  });

  it.each([375, 1280])("keeps 45 settled threads in one scroll area at %ipx", async (width) => {
    await using _fixture = await setupTest();
    await page.viewport(width, 800);
    const entries = Array.from({ length: 45 }, (_, index) => ({
      ...entry(`thread-${index}`),
      title: index === 0 ? "x".repeat(200) : `Settled thread ${index}`,
    }));
    storage.clear();
    await publish(entries);
    await render();
    await act(async () => button("Show settled threads").click());
    const first = button(entries[0]!.title);
    const list = first.closest("ul")!;
    const content = list.parentElement!;
    const elements = [content, ...content.querySelectorAll<HTMLElement>("*")];
    const scrollers = elements.filter(
      (node) =>
        /auto|scroll/.test(getComputedStyle(node).overflowY) &&
        node.scrollHeight > node.clientHeight + 1,
    );
    expect(scrollers).toHaveLength(1);
    for (const node of elements.filter((node) => node.clientWidth > 0)) {
      expect(node.scrollWidth).toBeLessThanOrEqual(node.clientWidth + 1);
    }
    const scroller = scrollers[0]!;
    scroller.scrollTop = scroller.scrollHeight;
    const last = list.lastElementChild!.querySelector("button")!;
    const lastEntry = entries.find((entry) => entry.title === last.textContent)!;
    expect(last.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      scroller.getBoundingClientRect().bottom + 1,
    );
    expect(last.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      scroller.getBoundingClientRect().top - 1,
    );
    await act(async () => last.click());
    expect(state.navigate).toHaveBeenLastCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: lastEntry.environmentId, threadId: lastEntry.threadId },
    });
    expect(notices()).toHaveLength(1);
    await act(async () => button("Dismiss notification").click());
    await expect.poll(() => state.controller!.getSnapshot().visible).toHaveLength(0);
  });

  it.each([375, 1280])("wraps a single unbroken settled title at %ipx", async (width) => {
    await using _fixture = await setupTest();
    await page.viewport(width, 800);
    const longEntry = {
      ...entry("long"),
      title: "x".repeat(200),
      projectRemaining: Array.from({ length: 64 }, (_, index) => `Remaining work ${index}`),
    };
    storage.clear();
    await publish([longEntry]);
    await render();
    const title = button(longEntry.title);
    const description = title.closest('[data-slot="toast-description"]')!;
    const list = title.closest("ul")!;
    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    expect(list.textContent).toContain("Remaining work 63");
    for (const node of [description, ...description.querySelectorAll<HTMLElement>("*")]) {
      if (node.clientWidth > 0 && node.getAttribute("data-slot") !== "settlement-remaining-item") {
        expect(node.scrollWidth).toBeLessThanOrEqual(node.clientWidth + 1);
      }
    }
    expect(title.getBoundingClientRect().height).toBeGreaterThan(
      Number.parseFloat(getComputedStyle(title).lineHeight),
    );
  });

  it.each([
    { aggregate: false, width: 375, height: 540 },
    { aggregate: true, width: 375, height: 540 },
    { aggregate: false, width: 1280, height: 800 },
    { aggregate: true, width: 1280, height: 800 },
  ])(
    "fits and wraps notes at $width × $height (aggregate $aggregate)",
    async ({ aggregate, width, height }) => {
      await using _fixture = await setupTest();
      await page.viewport(width, height);
      storage.clear();
      const note = "Read the complete remaining project work, including the final detail. ".repeat(
        20,
      );
      await publish([
        {
          ...entry("a"),
          projectRemaining: [note, ...Array.from({ length: 32 }, (_, i) => `Task ${i + 1}`)],
        },
        ...(aggregate ? [entry("b")] : []),
      ]);
      await render();
      if (aggregate) await act(async () => button("Show settled threads").click());

      const list = button("Thread a").closest<HTMLElement>('[data-slot="toast-expandable-panel"]')!;
      const item = list.querySelector<HTMLElement>('[data-slot="settlement-remaining-item"]')!;
      const headerOffset = Number.parseFloat(
        getComputedStyle(list).getPropertyValue("--toast-header-offset"),
      );
      const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      expect(list.clientHeight).toBeCloseTo(
        Math.min(30 * rem, height - headerOffset - 10 * rem),
        0,
      );
      expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
      expect(item.clientHeight).toBeGreaterThan(
        Number.parseFloat(getComputedStyle(item).lineHeight),
      );
      expect(item.scrollWidth).toBeLessThanOrEqual(item.clientWidth + 1);
      expect(item.textContent?.trim()).toBe(note.trim());

      const toast = list.closest<HTMLElement>('[data-slot="toast-viewport"] [data-position]')!;
      expect(toast.getBoundingClientRect().width).toBeCloseTo(width === 1280 ? 720 : 343, 0);
      await act(async () => item.click());
      expect(list.textContent).not.toContain("Task 32");
      expect(list.clientHeight).toBeLessThan(160);
      button("Show remaining work for Thread a").focus();
      await userEvent.keyboard("{Enter}");
      expect(list.textContent).toContain("Task 32");
      await userEvent.keyboard(" ");
      expect(list.textContent).not.toContain("Task 32");
    },
  );

  it("keeps the standard height limit for expandable error toasts", async () => {
    await using _fixture = await setupTest();
    await page.viewport(1280, 800);
    await render();
    await act(async () => {
      toastManager.add({
        type: "error",
        title: "Synthetic error",
        timeout: 0,
        data: { expandableContent: <div style={{ height: 500 }}>Error details</div> },
      });
    });
    try {
      await act(async () => button("Show details").click());
      const panel = document.querySelector<HTMLElement>('[data-slot="toast-expandable-panel"]')!;
      expect(panel.clientHeight).toBe(160);
      expect(panel.scrollHeight).toBe(500);
    } finally {
      await act(async () => toastManager.close());
    }
  });

  it("keeps row collapse through navigation, aggregate updates and panel reopening", async () => {
    await using _fixture = await setupTest();
    storage.clear();
    await publish([{ ...entry("a"), projectRemaining: ["First task"] }]);
    await render();
    const row = () => button("Thread a").closest<HTMLElement>('[data-slot="settlement-row"]')!;
    await act(async () => button("Thread a").click());
    expect(row().textContent).toContain("First task");
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(row().querySelector('[data-slot="settlement-remaining-item"]')!);
    selection.removeAllRanges();
    selection.addRange(range);
    await act(async () => row().click());
    expect(row().textContent).toContain("First task");
    selection.removeAllRanges();
    await act(async () => row().click());
    expect(row().textContent).not.toContain("First task");
    await publish([{ ...entry("b"), projectRemaining: ["Second task"] }]);
    await act(async () => button("Show settled threads").click());
    expect(row().textContent).not.toContain("First task");
    expect(document.body.textContent).toContain("Second task");
    await act(async () => button("Hide settled threads").click());
    await act(async () => button("Show settled threads").click());
    expect(row().textContent).not.toContain("First task");
    button("Show remaining work for Thread a").focus();
    await userEvent.keyboard("{Enter}");
    expect(row().textContent).toContain("First task");
    await userEvent.keyboard(" ");
    expect(row().textContent).not.toContain("First task");
    await publish([entry("c")]);
    expect(row().textContent).not.toContain("First task");
    expect(
      button("Thread c").closest('[data-slot="settlement-row"]')!.querySelector("[aria-expanded]"),
    ).toBeNull();
  });

  it("retains a row collapsed in the aggregate when reopened without an inbox update", async () => {
    await using _fixture = await setupTest();
    storage.clear();
    await publish([
      { ...entry("a"), projectRemaining: ["First task"] },
      { ...entry("b"), projectRemaining: ["Second task"] },
    ]);
    await render();
    await act(async () => button("Show settled threads").click());
    const row = () => button("Thread a").closest<HTMLElement>('[data-slot="settlement-row"]')!;
    await act(async () => row().click());
    expect(row().textContent).not.toContain("First task");
    expect(document.body.textContent).toContain("Second task");
    await act(async () => button("Hide settled threads").click());
    await act(async () => button("Show settled threads").click());
    expect(row().textContent).not.toContain("First task");
    expect(button("Show remaining work for Thread a").getAttribute("aria-expanded")).toBe("false");
    expect(document.body.textContent).toContain("Second task");
  });

  it("minimizes on an outside press without acknowledging, and keeps row choices", async () => {
    await using _fixture = await setupTest();
    storage.clear();
    await publish([
      { ...entry("a"), projectRemaining: ["First task"] },
      { ...entry("b"), projectRemaining: ["Second task"] },
      entry("c"),
    ]);
    await render();
    const outside = document.createElement("button");
    outside.style.cssText = "position:fixed;left:8px;bottom:8px;width:120px;height:60px;";
    container.append(outside);
    const expanded = () => document.querySelector('[data-slot="toast-expandable-panel"]') !== null;
    const visible = () => state.controller!.getSnapshot().visible.map((row) => row.threadId);
    const openFromTitle = () => {
      const card = notices()[0]!.closest("[data-position]")!;
      const title = toastTitles("3 threads settled")[0]!;
      const position = {
        x: title.offsetLeft + 10,
        y: title.offsetTop + title.offsetHeight / 2,
      };
      return userEvent.click(card, { position });
    };

    await openFromTitle();
    await page.getByRole("button", { name: "Hide remaining work for Thread a" }).click();
    await page.getByRole("button", { name: "Clear Thread c from settled threads" }).click();
    await page.getByRole("button", { name: "Thread b", exact: true }).click();
    expect(state.navigate).toHaveBeenCalledTimes(1);
    expect(expanded()).toBe(true);

    await userEvent.click(outside);
    await expect.poll(expanded).toBe(false);
    expect(notices()).toHaveLength(1);
    expect(visible()).toEqual(["b", "a"]);

    await publish([entry("d")]);
    expect(expanded(), "an arrival leaves it minimized").toBe(false);
    await openFromTitle();
    await expect.poll(expanded).toBe(true);
    expect(button("Show remaining work for Thread a")).toBeTruthy();
    expect(document.body.textContent).not.toContain("First task");
    expect(document.body.textContent).toContain("Second task");
    await publish([entry("e")]);
    expect(expanded(), "an arrival leaves it open").toBe(true);
  });

  it("resolves project icons from thread shells and one metadata batch, and focuses saved Workstreams", async () => {
    await using _fixture = await setupTest();
    await page.viewport(1280, 800);
    const a = { ...entry("a"), projectRemaining: ["First task"] };
    const b = entry("b");
    const c = entry("c");
    const projectId = ProjectId.make("settlement-project");
    state.projects.set(projectId, {
      id: projectId,
      environmentId: a.environmentId,
      title: "Sample project",
      workspaceRoot: "/workspace",
      defaultModelSelection: null,
      projectIcon: { kind: "monogram", color: "blue", text: "SP" },
      scripts: [],
      createdAt: workstreamTime,
      updatedAt: workstreamTime,
    });
    state.threadShells.set(a.threadId, thread(a.threadId, null, { projectId, title: a.title }));
    state.threadMetadata[b.threadId] = { title: b.title, projectId };
    state.workstreams = [
      {
        id: "saved-workstream",
        name: "Saved Workstream",
        lifecycle: "completed",
        color: "#338855",
        orderKey: "b",
        createdAt: workstreamTime,
        updatedAt: workstreamTime,
      },
    ];
    state.assignments.set(
      personalThreadKey({ environmentId: a.environmentId, id: a.threadId }),
      "saved-workstream",
    );
    storage.clear();
    await publish([a, b, c]);
    await render();
    await act(async () => button("Show settled threads").click());
    const icon = (title: string) => button(title).previousElementSibling!;
    expect(icon(a.title).querySelector('[data-slot="project-monogram"]')?.textContent).toBe("SP");
    expect(icon(b.title).querySelector('[data-slot="project-monogram"]')?.textContent).toBe("SP");
    expect(icon(c.title).querySelector("svg.lucide-folder-code")).not.toBeNull();
    expect(state.lookupMetadata).toHaveBeenCalledWith({
      environmentId: b.environmentId,
      input: { threadIds: [b.threadId, c.threadId] },
    });
    expect(
      state.lookupMetadata.mock.calls.every(
        ([request]) => request.input.threadIds.join(",") === "b,c",
      ),
    ).toBe(true);

    const workstream = button("Focus workstream Saved Workstream in sidebar");
    const chevron = button("Hide remaining work for Thread a");
    expect(workstream.getBoundingClientRect().left).toBeGreaterThan(
      button(a.title).getBoundingClientRect().right,
    );
    const dismiss = button(`Clear ${a.title} from settled threads`);
    expect(workstream.nextElementSibling).toBe(chevron);
    expect(chevron.nextElementSibling).toBe(dismiss);
    expect(chevron.getBoundingClientRect().right).toBeLessThanOrEqual(
      dismiss.getBoundingClientRect().left,
    );
    expect(dismiss.getBoundingClientRect().right).toBeCloseTo(
      button(a.title).parentElement!.getBoundingClientRect().right,
      0,
    );
    // Only the title button and the row's far-right dismiss X: no Workstream or chevron.
    expect(button(c.title).parentElement!.querySelectorAll("button")).toHaveLength(2);
    await act(async () => workstream.click());
    expect(state.focusWorkstream).toHaveBeenCalledExactlyOnceWith("saved-workstream");
    expect(chevron.getAttribute("aria-expanded")).toBe("true");
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "opens Markdown file chips without collapsing and navigates only if needed (already on thread %s)",
    async (alreadyOnThread) => {
      await using _fixture = await setupTest();
      const a = entry(alreadyOnThread ? "same-route-file" : "cross-route-file");
      const ref = { environmentId: a.environmentId, threadId: a.threadId };
      const related = { ...ref, threadId: ThreadId.make("related-thread") };
      const projectId = ProjectId.make("settlement-project");
      state.threadShells.set(
        a.threadId,
        thread(a.threadId, null, { projectId, title: a.title, worktreePath: "/worktree" }),
      );
      state.threadShells.set(
        related.threadId,
        thread(related.threadId, null, { projectId, title: "Related thread" }),
      );
      state.route = alreadyOnThread ? ref : { ...ref, threadId: ThreadId.make("other-thread") };
      const panelBefore = useRightPanelStore.getState().byThreadKey;
      storage.clear();
      await publish([
        {
          ...a,
          projectRemaining: [
            "**Next:** Use `--mode` and [read the guide](https://example.test/guide).",
            "Check [view source](/worktree/view.md:9). Review <script> literally.",
            `Follow up in ${formatThreadLink(related, "Related thread")}.`,
          ],
        },
      ]);
      try {
        await render();
        const row = button(a.title).closest<HTMLElement>('[data-slot="settlement-row"]')!;
        const chevron = button(`Hide remaining work for ${a.title}`);
        const guide = row.querySelector<HTMLAnchorElement>('a[href="https://example.test/guide"]')!;
        expect(row.querySelector("strong")?.textContent).toBe("Next:");
        expect(row.querySelector("code")?.textContent).toBe("--mode");
        expect(row.textContent).toContain("<script>");
        expect(row.querySelector("script")).toBeNull();
        guide.addEventListener("click", (event) => event.preventDefault(), { once: true });
        await act(async () => guide.click());
        expect(chevron.getAttribute("aria-expanded")).toBe("true");
        expect(state.navigate).not.toHaveBeenCalled();
        const threadLink = row.querySelector<HTMLAnchorElement>(
          'a[aria-label="Thread, Related thread"]',
        )!;
        expect(threadLink).not.toBeNull();
        expect(threadLink.textContent).toBe("Related thread");
        threadLink.addEventListener("click", (event) => event.preventDefault(), { once: true });
        await act(async () => threadLink.click());
        expect(chevron.getAttribute("aria-expanded")).toBe("true");

        // A descriptive label renders as the file link itself rather than a chip.
        const file = row.querySelector<HTMLAnchorElement>(
          'a[data-markdown-copy][href*="view.md"]:not([target])',
        )!;
        expect(file).not.toBeNull();
        await act(async () => file.click());
        await expect
          .poll(() => selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, ref))
          .toMatchObject({ kind: "file", relativePath: "view.md", revealLine: 9 });
        expect(chevron.getAttribute("aria-expanded")).toBe("true");
        if (alreadyOnThread) expect(state.navigate).not.toHaveBeenCalled();
        else
          expect(state.navigate).toHaveBeenCalledExactlyOnceWith({
            to: "/$environmentId/$threadId",
            params: ref,
          });

        await act(async () => button(a.title).click());
        expect(chevron.getAttribute("aria-expanded")).toBe("true");
        expect(state.navigate).toHaveBeenLastCalledWith({
          to: "/$environmentId/$threadId",
          params: ref,
        });
      } finally {
        useRightPanelStore.setState({ byThreadKey: panelBefore });
      }
    },
  );

  it("keeps one toast through StrictMode, title navigation and an expanded aggregate update", async () => {
    await using _fixture = await setupTest();
    const add = vi.spyOn(toastManager, "add");
    await render();
    expect(notices()).toHaveLength(1);
    await act(async () => button("Thread a").click());
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "env-a", threadId: "a" },
    });
    expect(notices()).toHaveLength(1);
    await publish([entry("b", "env-b")]);
    await act(async () => button("Show settled threads").click());
    expect(button("Thread a")).toBeTruthy();
    expect(button("Thread b")).toBeTruthy();
    await publish([entry("c")]);
    expect(button("Hide settled threads").getAttribute("aria-expanded")).toBe("true");
    expect(button("Thread c")).toBeTruthy();
    expect(notices()).toHaveLength(1);
    expect(add).toHaveBeenCalledTimes(1);
    await act(async () => button("Thread b").click());
    expect(state.navigate).toHaveBeenLastCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "env-b", threadId: "b" },
    });
  });

  it("keeps the notification after Escape inside it and focus changes", async () => {
    await using _fixture = await setupTest();
    await render();
    await act(async () => {
      const title = button("Thread a");
      title.focus();
      title.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(notices()).toHaveLength(1);
    expect(state.controller!.getSnapshot().visible).toHaveLength(1);
  });

  it("dismisses only shown entries, persists the acknowledgement, and retains an unseen arrival", async () => {
    await using _fixture = await setupTest();
    await render();
    const other = createLocalStorageSettlementStore(() => storage, events as unknown as Window);
    await other.saveInbox(inbox([entry("b")]));
    await act(async () => button("Dismiss notification").click());
    const saved = JSON.parse((await other.loadInbox())!);
    expect(saved.acknowledged).toContain(entry("a").id);
    expect(saved.acknowledged).not.toContain(entry("b").id);
    await act(async () => root.unmount());
    mounted = false;
    state.controller = createSettlementNotificationController({ store: other });
    root = await renderTest(null, { container });
    await render();
    await expect.poll(() => document.body.textContent).toContain("Thread b");
    expect(document.body.textContent).not.toContain("Thread a");
  });

  it("clears one aggregate row from its hover X and acknowledges only that entry", async () => {
    await using _fixture = await setupTest();
    storage.clear();
    await publish([entry("a"), { ...entry("b"), projectRemaining: ["Second task"] }, entry("c")]);
    await render();
    await act(async () => button("Show settled threads").click());
    const rowB = button("Thread b").closest<HTMLElement>('[data-slot="settlement-row"]')!;
    const dismissB = button("Clear Thread b from settled threads");
    expect(rowB.contains(dismissB)).toBe(true);
    expect(rowB.lastElementChild).not.toBe(dismissB);
    expect(dismissB.parentElement!.lastElementChild).toBe(dismissB);
    expect(getComputedStyle(dismissB).opacity).toBe("0");
    await userEvent.hover(rowB);
    await expect.poll(() => getComputedStyle(dismissB).opacity).toBe("1");
    await act(async () => dismissB.click());
    expect(document.body.textContent).not.toContain("Thread b");
    expect(button("Thread a")).toBeTruthy();
    expect(button("Thread c")).toBeTruthy();
    expect(notices()).toHaveLength(1);
    expect(toastTitles("2 threads settled")).toHaveLength(1);
    expect(state.navigate).not.toHaveBeenCalled();
    expect(
      state
        .controller!.getSnapshot()
        .visible.map(({ id }) => id)
        .sort(),
    ).toEqual([entry("a").id, entry("c").id].sort());
    const other = createLocalStorageSettlementStore(() => storage, events as unknown as Window);
    await expect
      .poll(async () => JSON.parse((await other.loadInbox())!).acknowledged)
      .toContain(entry("b").id);
    const saved = JSON.parse((await other.loadInbox())!);
    expect(saved.acknowledged).not.toContain(entry("a").id);
    expect(saved.acknowledged).not.toContain(entry("c").id);
    await act(async () => button("Clear Thread a from settled threads").click());
    expect(toastTitles("Thread settled")).toHaveLength(1);
    expect(button("Thread c")).toBeTruthy();
    expect(
      document.querySelector('[data-slot="settlement-row-dismiss"]'),
      "a single notice keeps its own close button instead of a row X",
    ).toBeNull();
  });

  it("keeps answers in their own notice through a reload until each is dismissed", async () => {
    await using _fixture = await setupTest();
    storage.clear();
    await publish([
      entry("a"),
      { ...entry("b"), answer: "Yes, **both** hosts.\n\n- Mini\n- Laptop" },
      { ...entry("c"), answer: "No, only the phone." },
    ]);
    await render();
    expect(toastTitles("Thread settled")).toHaveLength(1);
    expect(toastTitles("2 thread answers")).toHaveLength(1);
    await act(async () => button("Show thread answers").click());
    const answers = () =>
      [...document.querySelectorAll<HTMLElement>('[data-slot="settlement-answer"]')].map(
        (node) => node.textContent,
      );
    expect(answers()).toHaveLength(2);
    expect(document.querySelector('[data-slot="settlement-answer"] strong')?.textContent).toBe(
      "both",
    );
    await act(async () => button("Hide answer from Thread b").click());
    expect(answers()).toHaveLength(1);
    await act(async () => button("Show answer from Thread b").click());
    await act(async () => button("Thread b").click());
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "env-a", threadId: "b" },
    });
    expect(toastTitles("2 thread answers"), "opening a thread dismisses nothing").toHaveLength(1);
    const dismissC = button("Dismiss answer from Thread c");
    expect(getComputedStyle(dismissC).opacity, "an answer's X needs no hover").toBe("1");
    await act(async () => dismissC.click());
    expect(toastTitles("Thread answer")).toHaveLength(1);

    // Clearing settled threads leaves the answer alone.
    const settledTitle = toastTitles("Thread settled")[0]!;
    const settledClose = [...notices()].find((close) =>
      close.closest(".dropdown-glass")!.contains(settledTitle),
    ) as HTMLElement;
    await act(async () => settledClose.click());
    await expect.poll(() => toastTitles("Thread settled")).toHaveLength(0);
    await act(async () => {
      await state.controller!.flush();
      await root.unmount();
    });
    mounted = false;
    state.controller = createSettlementNotificationController({
      store: createLocalStorageSettlementStore(() => storage, events as unknown as Window),
    });
    root = await renderTest(null, { container });
    await render();
    await expect.poll(() => toastTitles("Thread answer")).toHaveLength(1);
    expect(answers()).toHaveLength(1);
    expect(answers()[0]).toContain("Laptop");
    expect(document.body.textContent).not.toContain("only the phone");
    await act(async () => button("Dismiss notification").click());
    await expect.poll(() => notices().length).toBe(0);
  });

  it("recreates externally removed toasts without acknowledging entries", async () => {
    await using _fixture = await setupTest();
    const add = vi.spyOn(toastManager, "add");
    await render();
    const id = add.mock.results[0]!.value as string;
    await act(async () => toastManager.close(id));
    await expect.poll(() => add.mock.calls.length).toBe(2);
    expect(state.controller!.getSnapshot().visible).toHaveLength(1);
    expect(button("Thread a")).toBeTruthy();
  });

  it("keeps the notice visible while toasts for threads not on screen fill the stack", async () => {
    await using _fixture = await setupTest();
    await render();
    try {
      await act(async () => {
        for (const id of ["x", "y", "z"]) {
          toastManager.add({
            type: "error",
            title: `Push failed in ${id}`,
            timeout: 0,
            data: { threadRef: { environmentId: env, threadId: ThreadId.make(id) } },
          });
        }
      });
      expect(document.body.textContent).not.toContain("Push failed");
      const [title] = toastTitles("Thread settled");
      expect(title).toBeTruthy();
      expect(title!.closest("[data-limited]")).toBeNull();
    } finally {
      await act(async () => toastManager.close());
    }
  });

  it("raises a notice hidden behind newer toasts when another thread settles", async () => {
    await using _fixture = await setupTest();
    await render();
    try {
      await act(async () => {
        for (const id of ["x", "y", "z"]) {
          toastManager.add({ type: "info", title: `Notice ${id}`, timeout: 0 });
        }
      });
      expect(toastTitles("Thread settled")[0]!.closest("[data-limited]")).not.toBeNull();
      await publish([entry("b")]);
      await expect
        .poll(() => toastTitles("2 threads settled").map((node) => node.closest("[data-limited]")))
        .toEqual([null]);
      await expect.poll(() => toastTitles("Thread settled")).toHaveLength(0);
      expect(state.controller!.getSnapshot().visible.map((value) => value.threadId)).toEqual([
        "b",
        "a",
      ]);
      // Raising the notice is not a dismissal, so nothing is acknowledged.
      await act(async () => {
        await state.controller!.flush();
      });
      const other = createLocalStorageSettlementStore(() => storage, events as unknown as Window);
      expect(JSON.parse((await other.loadInbox())!).acknowledged).toEqual([]);
    } finally {
      await act(async () => toastManager.close());
    }
  });

  it("mirrors another tab's acknowledgement and restores undismissed entries after remount", async () => {
    await using _fixture = await setupTest();
    await render();
    await act(async () => root.unmount());
    mounted = false;
    root = await renderTest(null, { container });
    await render();
    expect(button("Thread a")).toBeTruthy();
    await publish([], [entry("a").id]);
    await expect.poll(() => notices().length).toBe(0);
    expect(state.controller!.getSnapshot().visible).toHaveLength(0);
  });

  it("filters manual UI settlement while retaining an agent notice through navigation, remount and explicit X", async () => {
    await using _fixture = await setupTest();
    storage.clear();
    const store = createLocalStorageSettlementStore(() => storage, events as unknown as Window);
    state.controller = createSettlementNotificationController({ store });
    state.environmentIds = [env];
    const shellAtom = Atom.make(shell(1, [thread("manual"), thread("agent")]));
    state.shellAtom = shellAtom;
    state.resolveOrigins.mockImplementation(async (arrivals) =>
      arrivals.map((arrival) =>
        arrival.threadId === "manual"
          ? { origin: "client" }
          : {
              origin: "other",
              projectRemaining: ["Review <script> literally", "Deliver the separate project slice"],
            },
      ),
    );
    await render();
    await act(async () => {
      await state.controller!.flush();
    });
    expect(state.controller.getSnapshot().visible).toEqual([]);
    expect(state.resolveOrigins).not.toHaveBeenCalled();
    await act(async () => {
      registry.set(shellAtom, shell(2, [thread("manual", 200), thread("agent", 300)]));
    });
    await act(async () => {
      await state.controller!.flush();
    });
    await expect.poll(() => notices().length).toBe(1);
    expect(state.resolveOrigins).toHaveBeenCalledTimes(1);
    expect(state.controller.getSnapshot().visible.map((value) => value.threadId)).toEqual([
      "agent",
    ]);
    expect(document.body.textContent).not.toContain("manual");
    await act(async () => button("agent").click());
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: env, threadId: "agent" },
    });
    expect(notices()).toHaveLength(1);
    expect(document.body.textContent).toContain("Deliver the separate project slice");
    await act(async () => root.unmount());
    mounted = false;
    state.controller = createSettlementNotificationController({ store });
    root = await renderTest(null, { container });
    await render();
    await expect.poll(() => notices().length).toBe(1);
    expect(button("agent")).toBeTruthy();
    expect(document.body.textContent).toContain("Review <script> literally");
    expect(document.body.textContent).toContain("Deliver the separate project slice");
    expect(button("agent").closest("ul")!.querySelector("script")).toBeNull();
    expect(document.body.textContent).not.toContain("manual");
    await act(async () => button("Dismiss notification").click());
    await act(async () => {
      await state.controller!.flush();
    });
    expect(state.controller.getSnapshot().visible).toEqual([]);
    const saved = JSON.parse((await store.loadInbox())!);
    expect(saved.entries.map((value: SettlementEntry) => value.threadId)).toEqual(["agent"]);
    expect(saved.acknowledged).toEqual([`${env}:agent:300`]);
  });

  it("keeps short single-thread workstreams inline and promotes medium or long titles to the header row", async () => {
    await using _fixture = await setupTest();
    await page.viewport(1280, 800);
    state.workstreams = [
      {
        id: "app-flow",
        name: "App Flow Setup",
        lifecycle: "active",
        color: "#f43f5e",
        orderKey: "a",
        createdAt: workstreamTime,
        updatedAt: workstreamTime,
      },
    ];
    const shortEntry = { ...entry("short"), title: "Fix build error" };
    const mediumEntry = { ...entry("medium"), title: "Mac Mini Install and Reset Status" };
    const longEntry = {
      ...entry("long"),
      title: "Verify Mac Mini install status and reset stale daemon state after reboot",
    };
    for (const item of [shortEntry, mediumEntry, longEntry]) {
      state.assignments.set(
        personalThreadKey({ environmentId: item.environmentId, id: item.threadId }),
        "app-flow",
      );
    }

    // 1. Short title: workstream fits inline on the thread row (Option B).
    storage.clear();
    await publish([shortEntry]);
    await render();
    await expect
      .poll(() => document.querySelector('[data-slot="settlement-row-workstream"]'))
      .not.toBeNull();
    expect(document.querySelector('[data-slot="settlement-header-workstream"]')).toBeNull();
    const inlineWorkstream = button("Focus workstream App Flow Setup in sidebar");
    const shortTitle = button("Fix build error");
    expect(inlineWorkstream.getBoundingClientRect().left).toBeGreaterThan(
      shortTitle.getBoundingClientRect().right,
    );
    expect(
      Math.abs(
        inlineWorkstream.getBoundingClientRect().top - shortTitle.getBoundingClientRect().top,
      ),
    ).toBeLessThan(6);

    // 2. Medium title (screenshot case): promotes workstream to the "Thread settled" header row
    //    so the thread title fits on one full-width line below (Option A).
    await publish([mediumEntry], [shortEntry.id]);
    await expect
      .poll(() => document.querySelector('[data-slot="settlement-header-workstream"]'))
      .not.toBeNull();
    expect(document.querySelector('[data-slot="settlement-row-workstream"]')).toBeNull();
    const headerTitle = toastTitles("Thread settled")[0]!;
    const headerWorkstream = button("Focus workstream App Flow Setup in sidebar");
    const mediumTitle = button("Mac Mini Install and Reset Status");
    expect(headerWorkstream.getBoundingClientRect().left).toBeGreaterThan(
      headerTitle.getBoundingClientRect().right,
    );
    expect(
      Math.abs(
        headerWorkstream.getBoundingClientRect().top - headerTitle.getBoundingClientRect().top,
      ),
    ).toBeLessThan(6);
    const mediumLineHeight = Number.parseFloat(getComputedStyle(mediumTitle).lineHeight);
    expect(mediumTitle.getBoundingClientRect().height).toBeLessThan(mediumLineHeight * 1.5);
    await act(async () => headerWorkstream.click());
    expect(state.focusWorkstream).toHaveBeenCalledExactlyOnceWith("app-flow");
    expect(state.navigate).not.toHaveBeenCalled();

    // 3. Long multi-line title: also promotes workstream to the header row (Option A).
    await publish([longEntry], [mediumEntry.id]);
    await expect
      .poll(() => document.querySelector('[data-slot="settlement-header-workstream"]'))
      .not.toBeNull();
    expect(document.querySelector('[data-slot="settlement-row-workstream"]')).toBeNull();
    const longTitle = button(longEntry.title);
    const longLineHeight = Number.parseFloat(getComputedStyle(longTitle).lineHeight);
    expect(longTitle.getBoundingClientRect().height).toBeGreaterThan(longLineHeight * 1.5);
  });
});
