/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { act, memo, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type {
  PersonalWorkstreamsController,
  PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { buildThreadListItems } from "@t3tools/client-runtime/state/thread-list";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { threadListRowsAreEqual, type ThreadListRowItem } from "../../jones/threadList/rows";
import { makeThreadShellFixture } from "../../test-fixtures";
import { buildThreadListRowItems } from "../threads/threadList";
import { MobileWorkstreamControls } from "./Controls";
import { projectMobileWorkstreamList, useMobileWorkstreamMove } from "./listProjection";
import { useMobileWorkstreams, workstreamBindingRevision } from "./useWorkstreams";
vi.mock("react-native", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Alert: { alert: vi.fn() },
    View: Container,
    Text: Container,
    ScrollView: Container,
    Modal: ({ visible, children }: { visible: boolean; children?: ReactNode }) =>
      visible ? <div>{children}</div> : null,
    TextInput: () => <input />,
    Pressable: ({
      accessibilityLabel,
      disabled,
      onPress,
      children,
    }: {
      accessibilityLabel: string;
      disabled: boolean;
      onPress: () => void;
      children?: ReactNode;
    }) => (
      <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
        {children}
      </button>
    ),
  };
});
vi.mock("../../jones/workstreamAppearance/WorkstreamColorPicker", () => ({
  WorkstreamColorPicker: () => null,
}));
const workstreamsHookState = vi.hoisted(() => ({
  state: null as PersonalWorkstreamsState | null,
}));
vi.mock("./personalStorage", () => ({
  personalMobileStorage: {
    getItem: async () => null,
    setItem: async () => {},
  },
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: [] }),
}));
vi.mock("../../components/ui/Toast", () => ({ Toast: () => null }));
vi.mock("./usePersonalMobileBinding", () => ({
  usePersonalMobileBinding: () => ({
    binding: null,
    state: workstreamsHookState.state!,
  }),
}));
let root: Root | undefined;
let element: HTMLDivElement | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  element?.remove();
  vi.unstubAllGlobals();
});
const thread = {
  environmentId: EnvironmentId.make("env:synthetic"),
  id: ThreadId.make("thread:synthetic"),
};
const state: PersonalWorkstreamsState = {
  workstreams: [
    {
      id: "group",
      name: "Synthetic group",
      lifecycle: "active",
      color: null,
      orderKey: "n",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  environments: [],
  assignmentsByThreadKey: new Map(),
  pendingThreadKeys: new Set(),
  canCreate: true,
};
async function mount(writable: boolean) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const assign = vi.fn<PersonalWorkstreamsController["assign"]>(async () => ({
    ok: true,
    value: undefined,
  }));
  const controller = {
    canAssign: () => writable,
    assign,
  } as unknown as PersonalWorkstreamsController;
  element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
  await act(async () =>
    root!.render(
      <MobileWorkstreamControls
        controller={controller}
        state={state}
        selection={{ thread }}
        onSelect={() => {}}
        onClose={() => {}}
        environmentNames={new Map()}
        perform={async (action) => (await action()).ok}
      />,
    ),
  );
  return assign;
}
it("assigns and unassigns through the personal controller without a native registry operation", async () => {
  const assign = await mount(true);
  await act(async () =>
    element!.querySelector<HTMLButtonElement>('button[aria-label="Synthetic group"]')!.click(),
  );
  expect(assign).toHaveBeenLastCalledWith(thread, "group");
  await act(async () =>
    element!
      .querySelector<HTMLButtonElement>('button[aria-label="Remove from Workstream"]')!
      .click(),
  );
  expect(assign).toHaveBeenLastCalledWith(thread, null);
});
it("disables assignment for old-server capability fallback and read-only sessions", async () => {
  const assign = await mount(false);
  const button = element!.querySelector<HTMLButtonElement>('button[aria-label="Synthetic group"]')!;
  expect(button.disabled).toBe(true);
  await act(async () => button.click());
  expect(assign).not.toHaveBeenCalled();
});

it("releases pending controls after a failed native action so the user can try again", async () => {
  const assign = await mount(true);
  assign.mockResolvedValueOnce({
    ok: false,
    failure: {
      action: "assign",
      reason: "offline",
      environmentId: thread.environmentId,
      dedupeKey: "assign:synthetic:offline",
    },
  });
  await act(async () =>
    element!.querySelector<HTMLButtonElement>('button[aria-label="Synthetic group"]')!.click(),
  );
  const retry = element!.querySelector<HTMLButtonElement>('button[aria-label="Synthetic group"]')!;
  expect(retry.disabled).toBe(false);
  await act(async () => retry.click());
  expect(assign).toHaveBeenCalledTimes(2);
  expect(retry.disabled).toBe(false);
});

type Move = ReturnType<typeof useMobileWorkstreamMove>;
// Like the native list, draws a row again only when the row itself changed.
const KeptRow = memo(
  function KeptRow({ row, move }: { row: ThreadListRowItem; move: Move }) {
    if (row.type !== "list-thread") return null;
    const { thread } = row.item;
    return <button aria-label={`Move up ${thread.title}`} onClick={() => move(thread, "up")} />;
  },
  (previous, next) => threadListRowsAreEqual(previous.row, next.row),
);

it("moves a thread past its present neighbor after the one between them settled", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const environmentId = EnvironmentId.make("env:synthetic");
  const threads = ["a", "b", "c"].map((id) =>
    makeThreadShellFixture({ environmentId, id: ThreadId.make(id), title: id }),
  );
  const key = (item: EnvironmentThreadShell) => JSON.stringify([item.environmentId, item.id]);
  const reorderable = new Set([environmentId]);
  const threadKeys = new Set(threads.map(key));
  const groups = [{ key: "group", name: "Group", color: "#123456", threadKeys }];
  const labels = { collapsedKeys: new Set<string>(), secondaryLabelsByKey: new Map() };
  const list = { environmentId: null, searchQuery: "", now: "2026-06-02T00:00:00.000Z" };
  const project = (shown: readonly EnvironmentThreadShell[]) => {
    const rows = buildThreadListRowItems({
      ...buildThreadListItems({ ...list, threads: shown }),
      pendingTasks: [],
      pinReorderEnvironmentIds: reorderable,
      activeReorderEnvironmentIds: reorderable,
    });
    return projectMobileWorkstreamList(rows, { enabled: true, groups, ...labels });
  };
  const moveThread = vi.fn();
  function List({ rows }: { rows: readonly ThreadListRowItem[] }) {
    const move = useMobileWorkstreamMove(true, rows, moveThread);
    return rows.map((row) => <KeptRow key={row.key} row={row} move={move} />);
  }
  element = document.createElement("div");
  root = createRoot(element);
  const shownThreads = (rows: readonly ThreadListRowItem[]) =>
    rows.flatMap((row) => (row.type === "list-thread" ? [row.item.thread] : []));
  const before = project(threads);
  const [first, second, third] = shownThreads(before);
  await act(async () => root!.render(<List rows={before} />));
  const settled = threads.map((item) =>
    item === second
      ? { ...item, settledOverride: "settled" as const, settledAt: "2026-06-02T00:00:00.000Z" }
      : item,
  );
  await act(async () => root!.render(<List rows={project(settled)} />));
  await act(async () =>
    element!.querySelector<HTMLButtonElement>(`[aria-label="Move up ${third!.title}"]`)!.click(),
  );
  expect(moveThread).toHaveBeenCalledWith(third, {
    targetId: `${environmentId}:${first!.id}`,
    placement: "before",
  });
});

it("computes a stable workstreamBindingRevision and invalidates on every binding, group, routed, or always-show change", () => {
  const threadKey = JSON.stringify([thread.environmentId, thread.id]);
  const base: PersonalWorkstreamsState = {
    ...state,
    environments: [
      {
        environmentId: thread.environmentId,
        status: "ready",
        confirmed: true,
        workstreamCount: 1,
      },
    ],
    assignmentsByThreadKey: new Map([
      [
        threadKey,
        {
          threadId: thread.id,
          workstreamId: "group",
          revision: 1,
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    ]),
    routedUnseenByThreadKey: new Map(),
    alwaysShowThreadKeys: new Set(),
  };

  const rev0 = workstreamBindingRevision(base);
  expect(workstreamBindingRevision(base)).toBe(rev0);
  // Unrelated fields changing on a new state object keep the same revision.
  const unrelatedChange: PersonalWorkstreamsState = {
    ...base,
    canCreate: false,
    pendingThreadKeys: new Set([threadKey]),
  };
  expect(workstreamBindingRevision(unrelatedChange)).toBe(rev0);

  // Assignment change invalidates.
  const moved: PersonalWorkstreamsState = {
    ...base,
    assignmentsByThreadKey: new Map([
      [
        threadKey,
        {
          threadId: thread.id,
          workstreamId: null,
          revision: 2,
          updatedAt: "2026-01-02T00:00:00.000Z",
        },
      ],
    ]),
  };
  const revMoved = workstreamBindingRevision(moved);
  expect(revMoved).not.toBe(rev0);

  // Workstream color change invalidates.
  const recolored: PersonalWorkstreamsState = {
    ...moved,
    workstreams: [{ ...base.workstreams[0]!, color: "#EF4444" }],
  };
  const revRecolored = workstreamBindingRevision(recolored);
  expect(revRecolored).not.toBe(revMoved);

  // Workstream group close/removal invalidates.
  const closed: PersonalWorkstreamsState = {
    ...recolored,
    workstreams: [{ ...recolored.workstreams[0]!, lifecycle: "completed" }],
  };
  const revClosed = workstreamBindingRevision(closed);
  expect(revClosed).not.toBe(revRecolored);

  // Routed-unseen arrival invalidates.
  const routed: PersonalWorkstreamsState = {
    ...closed,
    routedUnseenByThreadKey: new Map([
      [
        threadKey,
        {
          threadId: thread.id,
          workstreamId: "group",
          revision: 3,
          routedAt: "2026-01-03T00:00:00.000Z",
        },
      ],
    ]),
  };
  const revRouted = workstreamBindingRevision(routed);
  expect(revRouted).not.toBe(revClosed);

  // Always-show toggle invalidates.
  const alwaysShow: PersonalWorkstreamsState = {
    ...routed,
    alwaysShowThreadKeys: new Set([threadKey]),
  };
  const revAlwaysShow = workstreamBindingRevision(alwaysShow);
  expect(revAlwaysShow).not.toBe(revRouted);
});

it("memoizes useMobileWorkstreams derived outputs when state, threads, and collapsedKeys are unchanged", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  workstreamsHookState.state = {
    ...state,
    environments: [
      {
        environmentId: thread.environmentId,
        status: "ready",
        confirmed: true,
        workstreamCount: 1,
      },
    ],
  };
  const threads = [thread];
  const snapshots: Array<ReturnType<typeof useMobileWorkstreams>> = [];
  function Probe({ tick }: { tick: number }) {
    const result = useMobileWorkstreams(threads, () => void tick);
    snapshots.push(result);
    return null;
  }
  element = document.createElement("div");
  root = createRoot(element);
  await act(async () => root!.render(<Probe tick={1} />));
  await act(async () => root!.render(<Probe tick={2} />));

  const first = snapshots[0]!;
  const second = snapshots.at(-1)!;
  expect(second.groups).toBe(first.groups);
  expect(second.confirmedUnassignedKeys).toBe(first.confirmedUnassignedKeys);
  expect(second.routedUnseenThreadKeys).toBe(first.routedUnseenThreadKeys);
  expect(second.alwaysShowThreadKeys).toBe(first.alwaysShowThreadKeys);
  expect(second.secondaryLabelsByKey).toBe(first.secondaryLabelsByKey);
  expect(second.getRoutedRowProps).toBe(first.getRoutedRowProps);
  expect(second.bindingRevision).toBe(first.bindingRevision);
});
