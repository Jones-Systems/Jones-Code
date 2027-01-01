import { registerThreadMenuOwner } from "../jones/workstreams/threadMenuBridge";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ContextMenuItem, ContextMenuSource } from "@t3tools/contracts/ipc";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const state = vi.hoisted(() => ({
  granted: new Set<string>(),
  projection: vi.fn(),
  executeCommand: vi.fn<(command: string, input: unknown) => Promise<unknown>>(),
  toast: vi.fn(),
  effects: [] as string[],
  latestRun: null as { readonly status: string; readonly completedAt: string | null } | null,
  completed: deferred<void>(),
  shown: deferred<void>(),
  settled: false,
  settlementRestore: true,
  optionalCapabilities: true,
  hasCompletedRun: true,
  show: vi.fn<
    (
      items: ReadonlyArray<ContextMenuItem<ThreadActionMenuSelection>>,
      position: { x: number; y: number },
      source?: ContextMenuSource,
    ) => Promise<ThreadActionMenuSelection | null>
  >(),
}));

function recordEffect(action: string) {
  state.effects.push(action);
  state.completed.resolve();
}

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
vi.mock("../components/customSnoozeDialogStore", () => ({
  requestCustomSnooze: async () => ({ snoozedUntil: "2099-01-02T00:00:00Z" }),
}));
vi.mock("../components/ThreadGroupDialog", () => ({
  joinableGroups: () => [],
  openThreadGroupDialog: vi.fn(),
  ungrouped: vi.fn(),
  useSetThreadGroups: () => vi.fn(),
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
}));
vi.mock("../threadPopoutActions", () => ({ popOutThread: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({ navigate: async () => recordEffect("project-settings") }),
}));
vi.mock(import("../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.granted.has(environmentId),
  readEnvironmentScopeDenied: (environmentId: string) => !state.granted.has(environmentId),
}));
vi.mock("../state/entities", () => ({
  readEnvironmentServerConfigLoaded: () => true,
  readEnvironmentSupportsTitleRegeneration: () => state.optionalCapabilities,
  readEnvironmentSupportsPinning: () => state.optionalCapabilities,
  readEnvironmentSupportsSettlement: () => state.optionalCapabilities,
  readEnvironmentSupportsSnooze: () => state.optionalCapabilities,
  readEnvironmentSupportsVisitedTracking: () => state.optionalCapabilities,

  readEnvironmentSupportsAutoSettleOptOut: () => true,
  readThreadShell: () => ({
    id: "thread",
    environmentId: "secondary",
    projectId: "project",
    title: "Thread",
    branch: "main",
    worktreePath: null,
    lineage: { relationshipToParent: null },
    runtime: null,
    latestRun: state.hasCompletedRun ? { completedAt: "2026-11-25T12:00:00.000Z" } : null,
    settledOverride: state.settled ? "settled" : null,
  }),
  readProjects: () => [{ id: "project", environmentId: "secondary" }],
}));
// Jones settlement restore: capability and the server-record restore it runs.
vi.mock("../jones/settlementRestore/settlementRestore", () => ({
  readEnvironmentSupportsSettlementRestore: () => state.settlementRestore,
  restoreCurrentSettlement: async (threadRef: { threadId: string }) => {
    recordEffect(`undo-settle:${threadRef.threadId}`);
    return AsyncResult.success(undefined);
  },
}));
vi.mock("../state/threadWorkspace", () => ({
  openThreadWorkspaceDialog: () => recordEffect("move-workspace"),
  canMoveThreadWorkspace: ({ environmentId }: { environmentId: string }) =>
    state.granted.has(environmentId),
}));
vi.mock("../state/environments", () => ({ usePrimaryEnvironmentId: () => "primary" }));
vi.mock("../state/threads", () => ({
  threadEnvironment: {
    updateMetadata: "metadata",
    interruptTurn: "thread-stop",
    stopSession: "stop-session",
  },
}));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: {} }));
vi.mock(import("../state/threadHandoff"), async (original) => ({
  ...(await original()),
  readCanMoveThreads: () => false,
}));
vi.mock("../state/orchestration", () => ({
  orchestrationEnvironment: {
    v2: { threadProjection: () => "thread-projection" },
  },
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  executeAtomQuery: (...args: unknown[]) => state.projection(...args),
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (input: unknown) => state.executeCommand(command, input),
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: {
      show: (...args: Parameters<typeof state.show>) => {
        const choice = state.show(...args);
        state.shown.resolve();
        return choice;
      },
      close: () => {},
    },
    dialogs: {
      confirm: async () => {
        recordEffect("confirm");
        return false;
      },
    },
  }),
}));
vi.mock("@t3tools/client-runtime/state/project-grouping", () => ({
  deriveLogicalProjectKeyFromSettings: () => "project",
  derivePhysicalProjectKey: () => "project",
  selectProjectGroupingSettings: () => ({}),
}));
vi.mock("../sidebarProjectGrouping", () => ({
  buildPhysicalToLogicalProjectKeyMap: () => new Map(),
}));
vi.mock("../uiStateStore", () => ({
  useUiStateStore: Object.assign(
    (select: (store: unknown) => unknown) =>
      select({
        markThreadUnread: () => recordEffect("mark-unread"),
      }),
    { getState: () => ({ threadLastVisitedAtById: {} }) },
  ),
}));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: {
    add: (toast: unknown) => {
      state.toast(toast);
      state.completed.resolve();
    },
  },
}));
vi.mock("../components/Sidebar.snooze", () => ({
  resolveSnoozePresets: () => [
    { id: "hour", label: "In 1 hour", whenLabel: "3 PM", snoozedUntil: "2099-01-01T00:00:00Z" },
  ],
  pickSnoozePreset: (presets: ReadonlyArray<{ readonly id: string }>, id: string) =>
    presets.find((preset) => preset.id === id),
  snoozeWakeDescription: () => "later",
}));
vi.mock("./useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: () => recordEffect("copy") }),
}));
vi.mock("./useHandleNewThread", () => ({
  useNewThreadHandler: () => async () => recordEffect("draft"),
}));
vi.mock("./useSettings", () => ({
  useClientSettings: (select: (settings: unknown) => unknown) =>
    select({
      confirmThreadDelete: true,
      confirmThreadArchive: true,
      timestampFormat: "12-hour",
    }),
}));
vi.mock("./useThreadActions", () => ({
  canTurnThreadIntoProject: () => false,
  useThreadActions: () =>
    Object.fromEntries(
      [
        "markThreadUnread",
        "settleThread",
        "unsettleThread",
        "snoozeThread",
        "unsnoozeThread",
        "pinThread",
        "confirmAndUnpinThread",
        "archiveThread",
        "deleteThread",
      ].map((action) => [
        action,
        async () => {
          recordEffect(action === "markThreadUnread" ? "mark-unread" : action);
          return AsyncResult.success(undefined);
        },
      ]),
    ),
}));

import { registerSettleAndAdvance, registerSnoozeAndAdvance } from "../settleAndAdvance";
import { useThreadActionMenu, type ThreadActionMenuSelection } from "./useThreadActionMenu";

const target = {
  environmentId: EnvironmentId.make("secondary"),
  threadId: ThreadId.make("thread"),
};
const position = { x: 10, y: 20 };
const createMenu = (options: { readonly onFind?: (threadRef: typeof target) => void } = {}) =>
  useThreadActionMenu({
    threadRef: target,
    projectCwd: "/project",
    onStartRename: () => recordEffect("rename"),
    onFind: options.onFind,
    canShareWithGuest: false,
  });

beforeEach(() => {
  state.settled = false;
  state.settlementRestore = true;
  state.optionalCapabilities = true;
  state.hasCompletedRun = true;
  state.granted = new Set(["primary"]);
  state.effects = [];
  state.latestRun = null;
  state.completed = deferred<void>();
  state.shown = deferred<void>();
  state.show.mockReset().mockResolvedValue(null);
  state.projection.mockReset().mockResolvedValue(AsyncResult.success({ providerSessions: [] }));
  state.executeCommand.mockReset().mockImplementation(async (command) => {
    recordEffect(command);
    return AsyncResult.success(undefined);
  });
  state.toast.mockReset();
});

describe("thread menu permissions", () => {
  it("uses the sidebar owner for title actions, including assignment and project filtering", () => {
    const owner = vi.fn();
    const unregister = registerThreadMenuOwner(owner);
    const onFind = vi.fn();
    try {
      createMenu({ onFind }).openMenu(position);
      expect(owner).toHaveBeenCalledExactlyOnceWith(target, position, {
        onFind,
        onStartRename: expect.any(Function),
      });
      expect(state.show).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
    createMenu().openMenu(position);
    expect(state.show).toHaveBeenCalledOnce();
  });

  it.each([undefined, "keyboard"] as const)(
    "opens immediately without waiting for a thread projection with source %s",
    (source) => {
      const projection = deferred<unknown>();
      state.projection.mockReturnValue(projection.promise);
      try {
        createMenu().openMenu(position, source);
        expect(state.show).toHaveBeenCalledExactlyOnceWith(expect.any(Array), position, source);
        expect(state.projection).not.toHaveBeenCalled();
      } finally {
        projection.resolve(AsyncResult.success({ providerSessions: [] }));
      }
    },
  );

  it("keeps Stop reachable without loaded sessions and uses the authoritative stop command", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("stop-thread");
    createMenu().openMenu(position);
    await state.shown.promise;
    expect(
      state.show.mock.calls[0]![0].find((item) => item.id === "stop-thread")?.disabled,
    ).not.toBe(true);
    await state.completed.promise;
    expect(state.effects).toEqual(["thread-stop"]);
    expect(state.executeCommand).toHaveBeenCalledExactlyOnceWith("thread-stop", {
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
  });

  it("reports a failed thread Stop in the target environment", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("stop-thread");
    state.executeCommand.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Stop failed"))),
    );
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.executeCommand).toHaveBeenCalledExactlyOnceWith("thread-stop", {
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    expect(state.toast).toHaveBeenCalledExactlyOnceWith({
      type: "error",
      title: "Failed to stop thread",
      description: "Stop failed",
    });
  });

  it("disables mutations for a denied secondary environment", async () => {
    createMenu().openMenu(position);
    await state.shown.promise;
    const items = state.show.mock.calls[0]![0];
    expect(items.find((item) => item.id === "rename")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "delete")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "copy")?.disabled).not.toBe(true);
  });

  it("allows the target grant even when the primary environment is denied", async () => {
    state.granted = new Set(["secondary"]);
    createMenu().openMenu(position);
    await state.shown.promise;
    expect(state.show.mock.calls[0]![0].find((item) => item.id === "rename")?.disabled).not.toBe(
      true,
    );
  });

  it("refreshes availability when a retained menu opener gains permission", async () => {
    const menu = createMenu();
    menu.openMenu(position);
    await state.shown.promise;
    expect(state.show.mock.calls[0]![0].find((item) => item.id === "rename")?.disabled).toBe(true);
    state.granted.add("secondary");
    state.shown = deferred<void>();
    menu.openMenu(position);
    await state.shown.promise;
    expect(state.show.mock.calls[1]![0].find((item) => item.id === "rename")?.disabled).not.toBe(
      true,
    );
  });

  it.each([
    "rename",
    "regenerate-title",
    "delete",
    "pin",
    "settle",
    "archive",
    "stop-thread",
  ] as const)("%s rechecks after the native menu closes", async (action) => {
    state.granted.add("secondary");
    const choice = deferred<ThreadActionMenuSelection | null>();
    state.show.mockReturnValue(choice.promise);
    createMenu().openMenu(position);
    await state.shown.promise;
    state.granted.delete("secondary");
    choice.resolve(action);
    await state.completed.promise;
    expect(state.effects).toEqual([]);
  });

  it.each([
    ["new-thread-on-branch", "draft"],
    ["copy-thread-id", "copy"],
    ["mark-unread", "mark-unread"],
    ["project-settings", "project-settings"],
  ] as const)("keeps %s available without task permission", async (action, effect) => {
    state.show.mockResolvedValue(action);
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.effects).toEqual([effect]);
  });
});

describe("Jones settlement restore menu item", () => {
  const ids = () => state.show.mock.calls[0]![0].map((item) => item.id);

  it("offers Undo settle beside Un-settle and restores from the server's record", async () => {
    state.granted.add("secondary");
    state.settled = true;
    state.show.mockResolvedValue("jones:undo-settle");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(ids().slice(ids().indexOf("unsettle"), ids().indexOf("unsettle") + 2)).toEqual([
      "unsettle",
      "jones:undo-settle",
    ]);
    expect(state.effects).toEqual(["undo-settle:thread"]);
  });

  it("is absent for active threads and servers without native restore", async () => {
    createMenu().openMenu(position);
    await state.shown.promise;
    state.settled = true;
    state.settlementRestore = false;
    state.shown = deferred<void>();
    createMenu().openMenu(position);
    await state.shown.promise;
    for (const call of state.show.mock.calls)
      expect(call[0].some((item) => item.id === "jones:undo-settle")).toBe(false);
  });

  it("offers find only to a header that can open it, without task permission", async () => {
    createMenu().openMenu(position);
    expect(state.show.mock.calls[0]![0].some((item) => item.id === "find")).toBe(false);
    state.show.mockResolvedValue("find");
    const onFind = vi.fn(() => recordEffect("find"));
    createMenu({ onFind }).openMenu(position);
    await state.completed.promise;
    const items = state.show.mock.calls[1]![0];
    const findIndex = items.findIndex((item) => item.id === "find");
    expect(items[findIndex]).toMatchObject({ id: "find", label: "Find in thread" });
    expect(items[findIndex - 1]?.id).toBe("auto-settle");
    expect(items[findIndex]?.disabled).not.toBe(true);
    expect(state.effects).toEqual(["find"]);
    expect(onFind).toHaveBeenCalledExactlyOnceWith(target);
  });
});

it("does not offer optional actions when a loaded server lacks their capabilities", async () => {
  state.granted.add("secondary");
  state.optionalCapabilities = false;
  createMenu().openMenu(position);
  await state.shown.promise;
  const items = state.show.mock.calls[0]![0];
  for (const id of ["regenerate-title", "pin", "settle", "snooze"]) {
    expect(items.find((item) => item.id === id)).toBeUndefined();
  }
  expect(items.find((item) => item.id === "rename")?.disabled).toBe(false);
  const markUnread = items.find((item) => item.id === "mark-unread");
  expect(markUnread).toBeDefined();
  expect(markUnread?.disabled).not.toBe(true);
  state.hasCompletedRun = false;
  expect(
    createMenu()
      .readMenu()
      ?.items.some((item) => item.id === "mark-unread"),
  ).toBe(false);
});

describe("thread menu settle", () => {
  it("settles through the sidebar so it can move to the next thread", async () => {
    state.granted.add("secondary");
    const settled: unknown[] = [];
    const unregister = registerSettleAndAdvance((threadRef) => {
      settled.push(threadRef);
      recordEffect("settle-and-advance");
    });
    state.show.mockResolvedValue("settle");
    createMenu().openMenu(position);
    await state.completed.promise;
    unregister();
    expect(state.effects).toEqual(["settle-and-advance"]);
    expect(settled).toEqual([target]);
  });

  it("settles in place when no sidebar is mounted", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("settle");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.effects).toEqual(["settleThread"]);
  });
});

describe("thread menu snooze", () => {
  it.each([
    ["snooze:hour", "2099-01-01T00:00:00Z"],
    ["snooze:custom", "2099-01-02T00:00:00Z"],
  ] as const)(
    "%s snoozes through the sidebar so it can move to the next thread",
    async (action, snoozedUntil) => {
      state.granted.add("secondary");
      const snoozed: unknown[] = [];
      const unregister = registerSnoozeAndAdvance((threadRef, choice) => {
        snoozed.push([threadRef, choice.snoozedUntil]);
        recordEffect("snooze-and-advance");
      });
      state.show.mockResolvedValue(action);
      createMenu().openMenu(position);
      await state.completed.promise;
      unregister();
      expect(state.effects).toEqual(["snooze-and-advance"]);
      expect(snoozed).toEqual([[target, snoozedUntil]]);
    },
  );

  it("snoozes in place when no sidebar is mounted", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("snooze:hour");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.effects).toEqual(["snoozeThread"]);
  });
});
