/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { THREAD_MONITOR_GUARDED_SETTLE_CAPABILITY } from "@t3tools/contracts/jones/guardedThreadSettlement";
import type { MonitorEnvironmentInput } from "@t3tools/client-runtime/jones/thread-monitor";
import { buildMonitorCohort } from "@t3tools/client-runtime/jones/thread-monitor";
import {
  DESKTOP_THREAD_MONITOR_PROTOCOL,
  decodeThreadMonitorFrame,
  type ThreadMonitorNativeState,
  type ThreadMonitorPeerIntent,
  type ThreadMonitorPublisherFrame,
  type ThreadMonitorViewChunk,
} from "@t3tools/contracts/jones/desktopThreadMonitor";
import { AsyncResult } from "effect/reactivity";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { makeThreadFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import type { AppRouter } from "../../router";

const ports = vi.hoisted(() => ({
  inputs: [] as ReadonlyArray<MonitorEnvironmentInput>,
  run: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  listeners: new Set<() => void>(),
}));
vi.mock("../../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: () => ports.inputs,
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

describe("authenticated publisher replay into recreated peers", () => {
  it("publishes current rows on reveal and replay, skipping hidden and streaming-only changes", async () => {
    using _timers = fakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const thread = makeThreadFixture({ id: ThreadId.make("streaming") }).source;
    const input: MonitorEnvironmentInput = {
      environment: { ...testEnvironment, environmentId: EnvironmentId.make("visibility") },
      threads: [thread],
      projectLabels: new Map(),
      canOperate: true,
      canQueue: true,
    };
    ports.inputs = [input];
    monitorStore.register(input.environment.environmentId);
    const state = {
      supported: true,
      enabled: false,
      visible: false,
      mainVisible: true,
      mainFocused: true,
      expanded: false,
      reason: null,
    };
    let visibility!: (state: ThreadMonitorNativeState) => void;
    let intent!: (value: ThreadMonitorPeerIntent) => void;
    const views: ThreadMonitorViewChunk[] = [];
    using _bridge = stubGlobal("desktopBridge", {
      threadMonitor: {
        getState: async () => state,
        onState: (listener: typeof visibility) => {
          visibility = listener;
          return () => undefined;
        },
        onIntent: (listener: typeof intent) => {
          intent = listener;
          return () => undefined;
        },
        publish: async (frame: ThreadMonitorPublisherFrame) => {
          if (frame.type === "view") views.push(frame);
        },
        invalidateEnvironment: async (frame: object) => ({
          ...frame,
          type: "environmentInvalidated",
        }),
      },
    });
    const update = (title: string, itemCount = 1) => {
      ports.inputs = [{ ...input, threads: [{ ...thread, title, itemCount }] }];
      for (const listener of ports.listeners) listener();
    };
    const flush = () => act(() => vi.advanceTimersByTimeAsync(20));
    const router = { navigate: vi.fn() } as unknown as AppRouter;
    await using _publisher = await render(<MonitorController router={router} />, { router: false });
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
      ports.inputs = [{ ...input, threads: [thread, { ...earlier, title }] }];
      for (const listener of ports.listeners) listener();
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
});
