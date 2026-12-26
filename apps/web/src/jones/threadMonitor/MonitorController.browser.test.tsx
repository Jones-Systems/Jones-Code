/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  DESKTOP_THREAD_MONITOR_PROTOCOL,
  THREAD_MONITOR_LIMITS,
  decodeThreadMonitorFrame,
  type ThreadMonitorNativeState,
  type ThreadMonitorPeerIntent,
  type ThreadMonitorPublisherFrame,
  type ThreadMonitorViewChunk,
} from "@t3tools/contracts/jones/desktopThreadMonitor";
import { THREAD_MONITOR_GUARDED_SETTLE_CAPABILITY } from "@t3tools/contracts/jones/guardedThreadSettlement";
import type { MonitorEnvironmentInput } from "@t3tools/client-runtime/jones/thread-monitor";
import { buildMonitorCohort, monitorThreadKey } from "@t3tools/client-runtime/jones/thread-monitor";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { makeThreadFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import type { AppRouter } from "../../router";

const ports = vi.hoisted(() => ({
  inputs: [] as ReadonlyArray<MonitorEnvironmentInput>,
  detail: null as {
    status: "empty" | "loading" | "live" | "ready" | "error";
    data: Option.Option<unknown>;
    error: Option.Option<unknown>;
  } | null,
  run: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  listeners: new Set<() => void>(),
}));
vi.mock("../../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) =>
      atom === "detail"
        ? (ports.detail ?? { status: "empty", data: Option.none(), error: Option.none() })
        : ports.inputs,
    mount: () => () => undefined,
    subscribe: (_atom: unknown, listener: () => void) => {
      ports.listeners.add(listener);
      return () => ports.listeners.delete(listener);
    },
  },
}));
vi.mock("./inputs", () => ({
  monitorCatalogAtom: "catalog",
  monitorInputsAtom: "inputs",
  monitorInputFor: (inputs: ReadonlyArray<MonitorEnvironmentInput>, id: EnvironmentId) =>
    inputs.find((input) => input.environment.environmentId === id),
}));
vi.mock("./store", async (original) => {
  const module = await original<typeof import("./store")>();
  return { ...module, monitorStore: new module.MonitorStore("generation") };
});
vi.mock("../../state/session", () => ({ readEnvironmentScope: () => true }));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: "configs" }));
vi.mock("../../state/shell", () => ({ environmentSnapshotAtom: () => "snapshot" }));
vi.mock("../../state/threads", () => ({
  threadEnvironment: { settle: "settle", startTurn: "start" },
  environmentThreadDetails: { stateAtom: () => "detail" },
}));
vi.mock("../../state/vcs", () => ({ vcsEnvironment: { readRefs: "refs" } }));
vi.mock("../settlementRestore/settlementRestore", () => ({
  restoreObservedSettlement: vi.fn(),
  settlementRestoreTransport: { inspect: vi.fn() },
  readEnvironmentSupportsSettlementRestore: () => true,
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: (...args: unknown[]) => ports.run(...args),
}));
import { restoreObservedSettlement } from "../settlementRestore/settlementRestore";
import { MonitorController } from "./MonitorController";
import { MonitorUI } from "./MonitorUI";
import { MonitorPeerStore } from "./peerStore";
import { monitorStore, refOf } from "./store";
import { testEnvironment } from "./fixtures.test-support";
import "./monitor.css";

function nativeMonitor(visible: boolean, receive?: (frame: ThreadMonitorPublisherFrame) => void) {
  const state = {
    supported: true,
    enabled: visible,
    visible,
    mainVisible: true,
    mainFocused: true,
    expanded: false,
    reason: null,
  };
  let changeState!: (state: ThreadMonitorNativeState) => void;
  let dispatch!: (value: ThreadMonitorPeerIntent) => void;
  const views: ThreadMonitorViewChunk[] = [];
  const threadMonitor = {
    getState: async () => state,
    onState: (listener: typeof changeState) => {
      changeState = listener;
      return () => undefined;
    },
    onIntent: (listener: typeof dispatch) => {
      dispatch = listener;
      return () => undefined;
    },
    publish: async (frame: ThreadMonitorPublisherFrame) => {
      receive?.(frame);
      if (frame.type === "view") views.push(frame);
    },
    invalidateEnvironment: async (frame: object) => ({
      ...frame,
      type: "environmentInvalidated",
    }),
  };
  return {
    threadMonitor,
    views,
    state,
    visibility: (next: ThreadMonitorNativeState) => changeState(next),
    intent: (next: ThreadMonitorPeerIntent) => dispatch(next),
  };
}

function renderPublisher() {
  const router = { navigate: vi.fn() } as unknown as AppRouter;
  return render(<MonitorController router={router} />, { router: false, locale: false });
}

const flush = (milliseconds = 20) => act(() => vi.advanceTimersByTimeAsync(milliseconds));

function updateInputs(inputs: ReadonlyArray<MonitorEnvironmentInput>) {
  ports.inputs = inputs;
  for (const listener of ports.listeners) listener();
}

function registerInput(id: string, thread: MonitorEnvironmentInput["threads"][number]) {
  const environmentId = EnvironmentId.make(id);
  const input = {
    environment: { ...testEnvironment, ...monitorStore.register(environmentId)! },
    threads: [thread],
    projectLabels: new Map(),
    canOperate: true,
    canQueue: true,
  };
  ports.inputs = [input];
  return input;
}

describe("authenticated publisher replay into recreated peers", () => {
  it("publishes current rows on reveal and replay, skipping hidden and streaming-only changes", async () => {
    using _timers = fakeTimers();
    const thread = makeThreadFixture({ id: ThreadId.make("streaming") }).source;
    const input = registerInput("visibility", thread);
    const { threadMonitor, views, state, visibility, intent } = nativeMonitor(false);
    using _bridge = stubGlobal("desktopBridge", { threadMonitor });
    const update = (title: string, itemCount = 1) => {
      updateInputs([{ ...input, threads: [{ ...thread, title, itemCount }] }]);
    };
    await using _publisher = await renderPublisher();
    await flush();
    expect(views.map((view) => view.upserts[0]?.title)).toEqual([thread.title]);
    const initial = monitorStore.snapshotRevision;
    update("Hidden");
    await flush();
    expect(monitorStore.snapshotRevision).toBe(initial);
    expect(views).toHaveLength(1);
    intent({ type: "requestSnapshot" });
    await flush();
    expect(views.at(-1)?.upserts[0]?.title).toBe("Hidden");
    update("Revealed");
    await act(() => visibility({ ...state, visible: true, enabled: true }));
    await flush();
    expect(views.map((view) => view.upserts[0]?.title)).toEqual([
      thread.title,
      "Hidden",
      "Revealed",
    ]);
    const shown = monitorStore.snapshotRevision;
    update("Revealed", 2);
    await flush();
    expect(monitorStore.snapshotRevision).toBe(shown);
    expect(views).toHaveLength(3);
    update("New title");
    await act(() => visibility(state));
    await flush();
    expect(views).toHaveLength(3);
    await act(() => visibility({ ...state, visible: true, enabled: true }));
    await flush();
    expect(views.at(-1)?.upserts[0]?.title).toBe("New title");
    intent({ type: "ready" });
    await flush();
    expect(views.map((view) => view.revision)).toEqual([1, 2, 3, 4, 5]);

    const earlier = { ...thread, id: ThreadId.make("older"), updatedAt: DateTime.makeUnsafe(0) };
    const updateEarlier = (title: string) => {
      updateInputs([{ ...input, threads: [thread, { ...earlier, title }] }]);
    };
    updateEarlier("Earlier");
    await flush();
    expect(views.at(-1)?.counts.waiting).toBe(2);
    expect(views.at(-1)?.upserts).toHaveLength(1);
    updateEarlier("Edited offscreen");
    await flush();
    expect(views).toHaveLength(6);
    intent({ type: "requestMore", group: "waiting" });
    await flush();
    expect(views.at(-1)?.upserts[1]?.title).toBe("Edited offscreen");
    const action = {
      ...refOf(views.at(-1)!.upserts[0]!),
      type: "actionResult" as const,
      actionId: "pending-reply",
      commandId: CommandId.make("pending-reply-command"),
      reason: null,
    };
    monitorStore.result({ ...action, status: "unknown" });
    await flush();
    expect(views.at(-1)?.upserts[0]?.actions.reply.available).toBe(false);
    monitorStore.result({ ...action, status: "accepted" });
    await flush();
    expect(views.at(-1)?.upserts[0]?.actions.reply.available).toBe(true);
    await act(() => visibility(state));
    await monitorStore.retire(input.environment.environmentId);
    intent({ type: "requestSnapshot" });
    await flush();
    expect(views.at(-1)).toMatchObject({ environments: [], upserts: [], counts: { waiting: 0 } });
  });

  it.each(["environment is disabled", "working thread completes"])(
    "keeps a hidden quick draft across Done expiry when the %s",
    async (scenario) => {
      using _timers = fakeTimers();
      const disabled = scenario === "environment is disabled";
      const now = Date.parse("2026-10-28T12:00:00Z");
      vi.setSystemTime(now);
      const thread = makeThreadFixture().source;
      const completed = {
        ...thread,
        status: "completed" as const,
        latestRunCompletedAt: DateTime.makeUnsafe(now - (disabled ? 59 * 60_000 : 0)),
      };
      const input = registerInput(
        disabled ? "disabled" : "working",
        disabled ? completed : { ...thread, status: "running" },
      );
      const requests: ThreadMonitorPeerIntent[] = [];
      let peer = new MonitorPeerStore(async (value) => {
        requests.push(value);
        if (value.type === "setViewState" || value.type === "editDraft") intent(value);
      });
      const { threadMonitor, views, state, visibility, intent } = nativeMonitor(true, (frame) =>
        peer.receive(frame),
      );
      using _bridge = stubGlobal("desktopBridge", { threadMonitor });
      await using _publisher = await renderPublisher();
      await flush();
      const row = views[0]!.upserts[0]!;
      expect(row.group).toBe(disabled ? "done" : "working");
      const editor = {
        ref: refOf(row),
        quick: true,
        focused: true,
        selectionStart: 2,
        selectionEnd: 4,
      };
      intent({
        type: "setViewState",
        state: { ...monitorStore.viewState, revision: monitorStore.viewState.revision + 1, editor },
      });
      const draft = { ...monitorStore.draft(row), revision: 1, text: "unsent" };
      intent({ type: "editDraft", draft });
      await flush();
      expect(peer.quick).toBe(monitorThreadKey(row));
      expect(peer.draft(row)).toEqual(draft);
      await using screen = await render(<MonitorUI store={peer} />, { router: false });
      await flush();
      const reply = screen.container.querySelector<HTMLTextAreaElement>(
        "[data-monitor-reply] textarea",
      )!;
      expect(reply.value).toBe("unsent");
      requests.length = 0;
      await act(() => visibility({ ...state, visible: false }));
      const done = { ...input, threads: [completed] };
      updateInputs(disabled ? [] : [done]);
      vi.setSystemTime(
        DateTime.toEpochMillis(completed.latestRunCompletedAt) + THREAD_MONITOR_LIMITS.doneWindowMs,
      );
      expect(views).toHaveLength(1);
      await act(() => visibility(state));
      await flush();
      expect(peer.counts.done).toBe(0);
      expect(monitorStore.draft(row)).toEqual(draft);
      if (disabled) {
        expect(views.at(-1)).toMatchObject({ environments: [], upserts: [] });
        expect(peer.environments.size).toBe(0);
        expect(peer.rows.size).toBe(0);
        expect(reply.value).toBe("");
        expect(monitorStore.viewState.editor?.ref).toEqual(refOf(row));
        intent({ type: "requestSnapshot" });
        await flush();
        expect(views.at(-1)).toMatchObject({ environments: [], upserts: [] });
        updateInputs([done]);
        await flush();
      }
      expect(requests.filter((request) => request.type === "requestSnapshot")).toEqual([]);
      expect(peer.quick).toBe(monitorThreadKey(row));
      expect(reply.value).toBe("unsent");
      await screen.unmount();
      // A recreated peer cannot fall back to any rows or drafts that it kept locally.
      peer = new MonitorPeerStore(async () => undefined);
      peer.receive({ type: "reset", publisherGeneration: row.publisherGeneration });
      intent({ type: "ready" });
      await flush();
      expect(peer.counts.done).toBe(0);
      expect(peer.rows.get(monitorThreadKey(row))).toMatchObject({
        group: "done",
        status: "completed",
      });
      expect(peer.quick).toBe(monitorThreadKey(row));
      expect(peer.draft(row)).toEqual(draft);
      await monitorStore.retire(row.environmentId);
      peer.receive({ ...refOf(row), type: "invalidateEnvironment", requestId: "retired" });
      expect(peer.quick).toBeNull();
      expect(peer.drafts.size).toBe(0);
      expect(monitorStore.viewState.editor).toBeNull();
    },
  );

  it.each(["detail", "back", "recreated quick", "recreated detail"])(
    "recovers an expired Done editor only when still wanted after disabling a machine (%s)",
    async (scenario) => {
      const now = Date.parse("2026-10-28T12:00:00Z");
      using _timers = fakeTimers({ now });
      const input = registerInput(`suspended-${scenario.replace(" ", "-")}`, {
        ...makeThreadFixture().source,
        status: "completed",
        latestRunCompletedAt: DateTime.makeUnsafe(now),
      });
      const requests: ThreadMonitorPeerIntent[] = [];
      const dispatch = async (value: ThreadMonitorPeerIntent) => {
        requests.push(value);
        intent(value);
      };
      let peer = new MonitorPeerStore(dispatch);
      const { threadMonitor, intent, state, visibility } = nativeMonitor(true, (frame) =>
        peer.receive(frame),
      );
      using _bridge = stubGlobal("desktopBridge", { threadMonitor });
      await using _publisher = await renderPublisher();
      await flush();
      const row = [...peer.rows.values()][0]!;
      const key = monitorThreadKey(row);
      const quick = scenario === "recreated quick";
      await using screen = await render(<MonitorUI store={peer} />, { router: false });
      await flush();
      const reply = () =>
        screen.container.querySelector<HTMLTextAreaElement>("[data-monitor-reply] textarea")!.value;
      await act(() => {
        peer.setExpanded(true);
        if (quick) peer.setQuick(key);
        else peer.select(row);
        peer.edit({ ...peer.draft(row), revision: 1, text: "unfinished" });
      });
      await flush();
      expect(monitorStore.viewState.editor).toMatchObject({ ref: refOf(row), quick });
      expect(reply()).toBe("unfinished");
      vi.setSystemTime(now + THREAD_MONITOR_LIMITS.doneWindowMs);
      updateInputs([]);
      await flush();
      expect(peer.rows.size).toBe(0);
      expect(reply()).toBe("");
      expect(monitorStore.viewState.editor?.ref).toEqual(refOf(row));

      if (scenario === "back") {
        await screen.getByRole("button", { name: "Threads", exact: true }).click();
        await flush();
        expect(monitorStore.viewState.editor).toBeNull();
      }
      const recreated = scenario.startsWith("recreated");
      if (recreated) {
        requests.length = 0;
        peer = new MonitorPeerStore(dispatch);
        peer.receive({ type: "reset", publisherGeneration: row.publisherGeneration });
        await screen.rerender(<MonitorUI key="replacement" store={peer} />);
        intent({ type: "ready" });
        await flush();
        expect(peer.drafts.size).toBe(0);
        expect(peer.quick).toBeNull();
        expect(peer.selection).toBeNull();
        expect(requests.filter((request) => request.type === "requestSnapshot")).toHaveLength(1);
      }
      requests.length = 0;
      if (scenario === "detail") {
        await act(() => visibility({ ...state, visible: false }));
        updateInputs([input]);
        await act(() => visibility(state));
        // The resumed detail subscription runs before the queued replacement view.
        await flush(0);
        expect(peer.environments.size).toBe(0);
        expect(monitorStore.detail).not.toBeNull();
        expect(peer.detail).not.toEqual(monitorStore.detail);
      } else updateInputs([input]);
      await flush();
      expect(peer.counts.done).toBe(0);
      expect(requests.filter((request) => request.type === "requestSnapshot")).toHaveLength(
        scenario === "back" ? 0 : 1,
      );
      if (scenario === "detail") expect(peer.detail).toEqual(monitorStore.detail);
      if (scenario === "back") {
        expect(peer.selection).toBeNull();
        expect(peer.rows.size).toBe(0);
        expect(reply()).toBe("");
      } else {
        expect(peer.rows.has(key)).toBe(true);
        if (quick) expect(peer.quick).toBe(key);
        else expect(peer.selection).toMatchObject(refOf(row));
        expect(reply()).toBe("unfinished");
      }
      await screen.unmount();
      await act(() => monitorStore.retire(row.environmentId));
    },
  );

  it("replaces counts after retirement races an identical in-flight view", async () => {
    using _timers = fakeTimers();
    const input = registerInput("retiring", makeThreadFixture().source);
    const peer = new MonitorPeerStore(async () => undefined);
    const pending = Promise.withResolvers<void>();
    const { threadMonitor, views } = nativeMonitor(true, (frame) => peer.receive(frame));
    const publish = threadMonitor.publish;
    threadMonitor.publish = async (frame) => {
      await publish(frame);
      if (frame.type === "view" && frame.revision === 2) await pending.promise;
    };
    using _bridge = stubGlobal("desktopBridge", { threadMonitor });
    await using _publisher = await renderPublisher();
    await flush();
    updateInputs([]);
    await flush();
    expect(views.at(-1)?.environments).toEqual([]);
    expect(peer.countsReady).toBe(true);
    await monitorStore.retire(input.environment.environmentId);
    peer.receive({ ...input.environment, type: "invalidateEnvironment", requestId: "retire" });
    expect(peer.countsReady).toBe(false);
    pending.resolve();
    await flush();
    expect(views).toHaveLength(3);
    expect(peer.countsReady).toBe(true);
  });

  it("retries a recreated peer's full replay once even with no shell changes", async () => {
    using _timers = fakeTimers();
    registerInput("recreated", makeThreadFixture().source);
    let peer: MonitorPeerStore | undefined;
    let failures = 0;
    const attempts: number[] = [];
    const { threadMonitor, intent } = nativeMonitor(true, (frame) => {
      if (frame.type === "view") {
        attempts.push(frame.revision);
        if (failures > 0) {
          failures -= 1;
          throw new Error("Lost snapshot");
        }
      }
      peer?.receive(frame);
    });
    using _bridge = stubGlobal("desktopBridge", { threadMonitor });
    await using _publisher = await renderPublisher();
    await flush();
    peer = new MonitorPeerStore(async () => undefined);
    peer.receive({ type: "reset", publisherGeneration: monitorStore.fence.publisherGeneration });
    expect(peer.countsReady).toBe(false);
    failures = 1;
    intent({ type: "ready" });
    await flush();
    expect(attempts).toEqual([1, 2, 3]);
    expect(peer.countsReady).toBe(true);
    expect(peer.viewState).not.toBeNull();
    failures = 3;
    intent({ type: "requestSnapshot" });
    await flush(1_000);
    expect(attempts).toEqual([1, 2, 3, 4, 5]);
  });

  it.each(["focus", "timer"])(
    "recovers an undelivered approval on the next %s refresh without a new shell",
    async (event) => {
      using _timers = fakeTimers();
      const thread = makeThreadFixture().source;
      const input = registerInput(`recovery-${event}`, thread);
      const attempts: number[] = [];
      let fail = false;
      const { threadMonitor, views } = nativeMonitor(true, (frame) => {
        if (frame.type !== "view") return;
        attempts.push(frame.revision);
        if (fail) throw new Error("IPC unavailable");
      });
      using _bridge = stubGlobal("desktopBridge", { threadMonitor });
      await using _publisher = await renderPublisher();
      await flush();
      fail = true;
      const approval = {
        ...thread,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("approval"),
          kind: "permission" as const,
          createdAt: thread.updatedAt,
        },
      };
      updateInputs([{ ...input, threads: [approval] }]);
      await flush(500);
      expect(attempts).toEqual([1, 2, 3]);
      expect(views.at(-1)?.counts.needsYou).toBe(0);
      fail = false;
      await flush(5_000);
      expect(attempts).toHaveLength(3);
      if (event === "focus") window.dispatchEvent(new Event("focus"));
      await flush(event === "focus" ? 50 : 60_000);
      expect(views.at(-1)?.counts.needsYou).toBe(1);
      expect(views.at(-1)?.upserts[0]?.status).toBe("approval");
      window.dispatchEvent(new Event("focus"));
      await flush(60_000);
      expect(attempts).toEqual([1, 2, 3, 4]);
    },
  );

  it("retries a failed approval view once without a new shell and cancels retries on teardown", async () => {
    using _timers = fakeTimers();
    const thread = makeThreadFixture().source;
    const input = registerInput("delivery", thread);
    const attempts: number[] = [];
    let fail = false;
    const { threadMonitor, views } = nativeMonitor(true, (frame) => {
      if (frame.type !== "view") return;
      attempts.push(frame.revision);
      if (fail) throw new Error("Synthetic IPC failure");
    });
    using _bridge = stubGlobal("desktopBridge", { threadMonitor });
    await using publisher = await renderPublisher();
    await flush();
    const approval = {
      ...thread,
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("approval"),
        kind: "permission" as const,
        createdAt: thread.updatedAt,
      },
    };
    fail = true;
    updateInputs([{ ...input, threads: [approval] }]);
    await flush();
    expect(attempts).toEqual([1, 2]);
    expect(views).toHaveLength(1);
    fail = false;
    await flush(1_000);
    expect(attempts).toEqual([1, 2, 3]);
    expect(views.at(-1)?.upserts[0]).toMatchObject({ group: "needsYou", status: "approval" });
    fail = true;
    updateInputs([input]);
    await flush(5_000);
    expect(attempts).toEqual([1, 2, 3, 4, 5]);
    updateInputs([{ ...input, threads: [{ ...thread, title: "Another change" }] }]);
    await flush();
    await publisher.unmount();
    await flush(1_000);
    expect(attempts).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("reconciles the original rowless Restore after TWO peer recreations through fullReplay", async () => {
    const now = Date.parse("2026-10-28T12:00:00Z");
    using _now = vi.spyOn(Date, "now").mockReturnValue(now);
    ports.run.mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(restoreObservedSettlement)
      .mockRejectedValueOnce(new Error("Synthetic lost backend delivery"))
      .mockResolvedValue(AsyncResult.success(undefined));
    const thread = {
      ...makeThreadProjectionFixture().thread,
      latestRunId: null,
      activeRunId: null,
      status: "idle" as const,
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
      itemCount: 0,
      visibleItemCount: 0,
    };
    ports.inputs = [
      {
        environment: testEnvironment,
        threads: [thread],
        projectLabels: new Map(),
        canOperate: true,
        canQueue: true,
        guardedSettleCapability: THREAD_MONITOR_GUARDED_SETTLE_CAPABILITY,
      },
    ];
    monitorStore.register(testEnvironment.environmentId);
    const row = buildMonitorCohort(ports.inputs, now).rows.find((r) => r.threadId === thread.id)!;
    expect(row.actions.settle.available).toBe(true);
    const intents: ThreadMonitorPeerIntent[] = [];
    const frames: ThreadMonitorPublisherFrame[] = [];
    let listener: ((intent: ThreadMonitorPeerIntent) => void) | undefined;
    let peer: MonitorPeerStore | null = null;
    const dispatch = async (intent: ThreadMonitorPeerIntent) => {
      intents.push(intent);
      listener?.(intent);
    };
    const bridge = {
      publish: async (frame: ThreadMonitorPublisherFrame) => {
        const decoded = decodeThreadMonitorFrame({
          schemaVersion: DESKTOP_THREAD_MONITOR_PROTOCOL,
          payload: frame,
        });
        frames.push(frame);
        peer?.receive(decoded.payload as ThreadMonitorPublisherFrame);
      },
      onIntent: (next: typeof listener) => {
        listener = next;
        return () => {
          listener = undefined;
        };
      },
      onState: () => () => undefined,
      getState: async () => ({
        supported: true,
        enabled: true,
        visible: true,
        mainVisible: false,
        mainFocused: false,
        expanded: true,
        reason: null,
      }),
      invalidateEnvironment: async (frame: object) => ({
        ...frame,
        type: "environmentInvalidated",
      }),
    };
    using _bridge = stubGlobal("desktopBridge", { threadMonitor: bridge });
    const router = { navigate: vi.fn() } as unknown as AppRouter;
    await using _publisher = await render(<MonitorController router={router} />, { router: false });
    await expect.poll(() => frames.some((f) => f.type === "viewState")).toBe(true);
    const recreate = async () => {
      const next = new MonitorPeerStore(dispatch);
      peer = next;
      next.receive({ type: "reset", publisherGeneration: "generation" });
      await dispatch({ type: "ready" });
      await expect.poll(() => next.countsReady && next.viewState !== null).toBe(true);
      return next;
    };
    const initial = await recreate();
    const settle = {
      ...refOf(row),
      type: "settle" as const,
      actionId: "settle",
      commandId: CommandId.make("original-settle"),
      expectedUpdatedAt: row.updatedAt,
    };
    await act(() => initial.action(settle));
    await expect.poll(() => monitorStore.results.get(settle.actionId)?.status).toBe("accepted");
    ports.inputs = ports.inputs.map((input) => ({
      ...input,
      threads: [{ ...thread, settledAt: DateTime.makeUnsafe("2026-10-26T08:00:00.000Z") }],
    }));
    await act(() => {
      for (const listener of ports.listeners) listener();
    });
    const first = await recreate();
    expect(first.retainedRows.size).toBe(0);
    const restore = {
      ...refOf(row),
      type: "restore" as const,
      actionId: "original-restore",
      commandId: CommandId.make("restore-command"),
      settleCommandId: settle.commandId,
    };
    await act(() => first.action(restore));
    await expect.poll(() => monitorStore.results.get(restore.actionId)?.status).toBe("unknown");
    const second = await recreate();
    await expect.poll(() => second.actions.get(restore.actionId)?.type).toBe("restore");
    expect(second.actions.get(restore.actionId)).toEqual(restore);
    expect(second.retainedRows.size).toBe(0);
    expect(second.selection).toBeNull();
    const container = document.createElement("div");
    container.style.cssText = "position:relative;width:384px;height:704px";
    await using screen = await render(<MonitorUI store={second} />, { container, router: false });
    await screen.getByRole("button", { name: /^Open thread monitor:/ }).click();
    const reconcile = screen.getByRole("button", { name: "Reconcile", exact: true });
    await expect.element(reconcile).toBeVisible();
    ports.inputs = ports.inputs.map((input) => ({
      ...input,
      environment: { ...testEnvironment, transport: "disconnected", freshness: "cached" },
    }));
    await act(() => {
      for (const listener of ports.listeners) listener();
    });
    await expect.element(reconcile).toHaveAttribute("aria-disabled", "true");
    await reconcile.click({ force: true });
    expect(intents.filter((i) => i.type === "reconcile")).toHaveLength(0);
    ports.inputs = ports.inputs.map((input) => ({ ...input, environment: testEnvironment }));
    await act(() => {
      for (const listener of ports.listeners) listener();
    });
    await expect.element(reconcile).toHaveAttribute("aria-disabled", "false");
    await reconcile.click();
    await expect.poll(() => second.results.get(restore.actionId)?.status).toBe("accepted");
    expect(intents.filter((i) => i.type === "reconcile")).toEqual([
      expect.objectContaining({
        ...refOf(row),
        originalActionId: restore.actionId,
        originalCommandId: restore.commandId,
      }),
    ]);
    expect(intents.filter((i) => i.type === "restore")).toEqual([restore]);
    expect(intents.filter((i) => i.type === "selectDetail")).toEqual([]);
    expect(restoreObservedSettlement).toHaveBeenCalledTimes(2);
    expect(vi.mocked(restoreObservedSettlement).mock.calls).toEqual(
      Array.from({ length: 2 }, () => [
        { environmentId: row.environmentId, threadId: row.threadId },
        settle.commandId,
        { settleWasNoop: false },
      ]),
    );
    expect(ports.run.mock.calls.map((call) => call[1])).toEqual(["settle"]);
    expect(second.selection).toBeNull();
    const third = await recreate();
    await expect.poll(() => third.actions.get(restore.actionId)?.type).toBe("restore");
    expect(third.results.get(restore.actionId)?.status).toBe("accepted");
    expect(restoreObservedSettlement).toHaveBeenCalledTimes(2);
    frames.length = 0;
    await dispatch({ type: "requestSnapshot" });
    await expect
      .poll(
        () =>
          frames.some(
            (f) =>
              f.type === "actionResult" &&
              f.actionId === restore.actionId &&
              f.restoreIdentity === undefined,
          ) && frames.at(-1)?.type === "viewState",
      )
      .toBe(true);
    expect(
      frames.filter((f) => f.type === "actionResult").every((f) => !("restoreIdentity" in f)),
    ).toBe(true);
  });

  it("coalesces streaming-only detail IPC frames, skips unchanged projections, and flushes status transitions immediately", async () => {
    using _timers = fakeTimers();
    const baseProjection = makeThreadProjectionFixture();
    const shell = {
      ...makeThreadFixture().source,
      id: baseProjection.thread.id,
      status: "running" as const,
    };
    registerInput("detail-coalesce", shell);
    const detailFrames: Array<Extract<ThreadMonitorPublisherFrame, { type: "detail" }>> = [];
    const { threadMonitor, views, intent } = nativeMonitor(true, (frame) => {
      if (frame.type === "detail") detailFrames.push(frame);
    });
    using _bridge = stubGlobal("desktopBridge", { threadMonitor });

    const makePendingRequest = (id: string, kind: "user_input" | "command") => ({
      id: RuntimeRequestId.make(id),
      kind,
      nodeId: NodeId.make("node-coalesce"),
      providerTurnId: null,
      nativeRequestRef: null,
      status: "pending" as const,
      responseCapability: {
        type: "live" as const,
        providerSessionId: ProviderSessionId.make("session-coalesce"),
      },
      createdAt: baseProjection.thread.createdAt,
      resolvedAt: null,
    });
    const headRequest = makePendingRequest("req-head", "command");
    const nonHeadRequest = makePendingRequest("req-tail", "user_input");

    const setDetailProjection = (
      messageText: string,
      status: "live" | "loading" = "live",
      runtimeRequests: ReadonlyArray<ReturnType<typeof makePendingRequest>> = [headRequest],
    ) => {
      const createdAt = baseProjection.thread.createdAt;
      ports.detail = {
        status,
        data: Option.some({
          ...baseProjection,
          runtimeRequests,
          messages: [
            {
              id: MessageId.make("msg-stream"),
              threadId: baseProjection.thread.id,
              runId: null,
              nodeId: null,
              createdBy: "agent" as const,
              creationSource: "provider" as const,
              role: "assistant" as const,
              text: messageText,
              attachments: [],
              streaming: true,
              createdAt,
              updatedAt: createdAt,
            },
          ],
        }),
        error: Option.none(),
      };
      for (const listener of ports.listeners) listener();
    };

    try {
      setDetailProjection("token 1");
      await using _publisher = await renderPublisher();
      await flush();
      const row = views[0]!.upserts[0]!;
      intent({ ...refOf(row), type: "selectDetail", selectionId: "sel-coalesce" });
      // Selection publishes detail immediately without waiting for the coalesce window.
      await flush(0);
      expect(detailFrames).toHaveLength(1);
      expect(detailFrames[0]?.detail.entries[0]?.text).toBe("token 1");

      // Burst of streaming-only token updates coalesces into a single trailing IPC frame.
      setDetailProjection("token 1 2");
      setDetailProjection("token 1 2 3");
      setDetailProjection("token 1 2 3 4");
      await flush(30);
      expect(detailFrames).toHaveLength(1);
      await flush(60);
      expect(detailFrames).toHaveLength(2);
      expect(detailFrames[1]?.detail.entries[0]?.text).toBe("token 1 2 3 4");

      // Re-emitting an identical projected detail skips IPC entirely.
      setDetailProjection("token 1 2 3 4");
      await flush(150);
      expect(detailFrames).toHaveLength(2);

      // Concurrent non-head pending decision ID change alongside streaming text flushes immediately.
      setDetailProjection("token 1 2 3 4 5", "live", [headRequest, nonHeadRequest]);
      await flush(0);
      expect(detailFrames).toHaveLength(3);
      expect(detailFrames[2]?.detail.entries[0]?.text).toBe("token 1 2 3 4 5");

      // Detail availability/status transition flushes immediately without waiting 75ms.
      setDetailProjection("final answer", "loading", [headRequest, nonHeadRequest]);
      await flush(0);
      expect(detailFrames).toHaveLength(4);
      expect(detailFrames[3]?.detail.entries[0]?.text).toBe("final answer");
    } finally {
      ports.detail = null;
    }
  });
});
