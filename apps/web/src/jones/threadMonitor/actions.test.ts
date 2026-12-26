/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { CommandId, type EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ThreadMonitorPublisherFrame } from "@t3tools/contracts/jones/desktopThreadMonitor";
import {
  OrchestrationV2DispatchCommandError,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it, vi, beforeEach } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { makeThreadProjectionFixture } from "../../test-fixtures";
const v2ThreadShell: OrchestrationV2ThreadShell = {
  ...makeThreadProjectionFixture().thread,
  latestRunId: null,
  activeRunId: null,
  status: "idle",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
};
import type { MonitorEnvironmentInput } from "@t3tools/client-runtime/jones/thread-monitor";
import type { AppRouter } from "../../router";
const ports = vi.hoisted(() => ({
  values: new Map<unknown, unknown>(),
  scope: true,
  inspect: vi.fn(),
  run: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));
vi.mock("../../rpc/atomRegistry", () => ({
  appAtomRegistry: { get: (key: unknown) => ports.values.get(key) },
}));
vi.mock("./inputs", () => ({
  monitorInputsAtom: "inputs",
  monitorInputFor: (inputs: ReadonlyArray<MonitorEnvironmentInput>, id: EnvironmentId) =>
    inputs.find((input) => input.environment.environmentId === id),
}));
vi.mock("../../state/session", () => ({ readEnvironmentScope: () => ports.scope }));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: "configs" }));
vi.mock("../../state/shell", () => ({ environmentSnapshotAtom: () => "snapshot" }));
vi.mock("../../state/threads", () => ({
  threadEnvironment: {
    startTurn: "start",
    settle: "settle",
    respondToApproval: "approval",
    respondToUserInput: "input",
    setInteractionMode: "interaction",
  },
  environmentThreadDetails: { stateAtom: () => "detail" },
}));
vi.mock("../../state/vcs", () => ({ vcsEnvironment: { readRefs: "refs" } }));
vi.mock("../settlementRestore/settlementRestore", () => ({
  restoreObservedSettlement: vi.fn(),
  settlementRestoreTransport: { inspect: ports.inspect },
  readEnvironmentSupportsSettlementRestore: () => true,
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: (...args: unknown[]) => ports.run(...args),
}));
import { MonitorActionController } from "./actions";
import { restoreObservedSettlement } from "../settlementRestore/settlementRestore";
import { MonitorStore, refOf, emptyCounts } from "./store";
import { testEnvironment, testRow } from "./fixtures.test-support";
function setup(active = false) {
  const store = new MonitorStore("generation");
  store.register(testEnvironment.environmentId);
  const row = testRow();
  store.setCohort([testEnvironment], [row], { ...emptyCounts(), waiting: 1 });
  const thread = {
    ...v2ThreadShell,
    id: row.threadId,
    status: active ? ("running" as const) : ("idle" as const),
  };
  const input: MonitorEnvironmentInput = {
    environment: testEnvironment,
    threads: [thread],
    projectLabels: new Map(),
    canOperate: true,
    canQueue: true,
  };
  ports.values.set("inputs", [input]);
  const provider = {
    instanceId: thread.providerInstanceId,
    enabled: true,
    installed: true,
    status: "ready",
    models: [{ slug: thread.modelSelection.model }],
    showInteractionModeToggle: true,
  };
  ports.values.set("configs", new Map([[row.environmentId, { providers: [provider] }]]));
  const frames: ThreadMonitorPublisherFrame[] = [];
  const controller = new MonitorActionController(
    { navigate: vi.fn() } as unknown as AppRouter,
    async (frame) => {
      frames.push(frame);
    },
    store,
  );
  const action = {
    ...refOf(row),
    type: "send" as const,
    actionId: "send",
    commandId: CommandId.make("stable-command"),
    messageId: MessageId.make("stable-message"),
    draftRevision: 1,
    text: "actual draft",
  };
  return { store, controller, frames, action, input };
}
function setupRestore() {
  const { controller, action, frames, store, input } = setup();
  const settleCommandId = CommandId.make("observed-settle");
  const settledInput = {
    ...input,
    threads: input.threads.map((thread) => ({
      ...thread,
      settledAt: "2026-10-26T08:00:00.000Z",
    })),
  };
  store.setCohort([testEnvironment], [], emptyCounts());
  ports.values.set("inputs", [settledInput]);
  store.result({
    ...refOf(action),
    type: "actionResult",
    actionId: "settle",
    commandId: settleCommandId,
    settleCommandId,
    status: "accepted",
    reason: null,
  });
  const restore = {
    ...refOf(action),
    type: "restore" as const,
    actionId: "restore",
    commandId: CommandId.make("restore-command"),
    settleCommandId,
  };
  return { controller, frames, store, restore, settledInput };
}
beforeEach(() => {
  ports.values.clear();
  ports.scope = true;
  ports.inspect.mockReset();
  ports.run.mockReset();
  ports.run.mockResolvedValue(AsyncResult.success(undefined));
  vi.mocked(restoreObservedSettlement).mockReset();
  vi.mocked(restoreObservedSettlement).mockResolvedValue(AsyncResult.success(undefined));
});
describe("monitor uses the existing runtime command path", () => {
  it("restores outside the cohort only with the exact observed settle identity and current permission", async () => {
    const { controller, frames, restore } = setupRestore();
    await controller.dispatch({
      ...restore,
      actionId: "wrong-settle",
      commandId: CommandId.make("wrong-restore"),
      settleCommandId: CommandId.make("unobserved-settle"),
    });
    expect(restoreObservedSettlement).not.toHaveBeenCalled();
    expect(frames.at(-1)).toMatchObject({ status: "unavailable" });
    await controller.dispatch(restore);
    expect(restoreObservedSettlement).toHaveBeenCalledExactlyOnceWith(
      { environmentId: restore.environmentId, threadId: restore.threadId },
      restore.settleCommandId,
      { settleWasNoop: false },
    );
    expect(frames.at(-1)).toMatchObject({ status: "accepted", commandId: restore.commandId });
    ports.scope = false;
    await controller.dispatch({
      ...restore,
      actionId: "permission-denied",
      commandId: CommandId.make("denied-restore"),
    });
    expect(restoreObservedSettlement).toHaveBeenCalledTimes(1);
    expect(frames.at(-1)).toMatchObject({ status: "unavailable" });
  });
  it("reconciles the exact unknown rowless Restore after recovery without admitting another Restore", async () => {
    const { controller, frames, store, restore, settledInput } = setupRestore();
    vi.mocked(restoreObservedSettlement).mockRejectedValueOnce(new Error("Connection lost"));
    await controller.dispatch(restore);
    expect(store.results.get(restore.actionId)?.status).toBe("unknown");
    expect(store.rows).toHaveLength(0);
    await controller.dispatch({
      ...restore,
      actionId: "repeat-restore",
      commandId: CommandId.make("repeat-restore-command"),
    });
    expect(frames.at(-1)).toMatchObject({ status: "unavailable" });
    expect(restoreObservedSettlement).toHaveBeenCalledTimes(1);
    const reconcile = {
      ...refOf(restore),
      type: "reconcile" as const,
      actionId: "reconcile",
      commandId: CommandId.make("reconcile-command"),
      originalActionId: restore.actionId,
      originalCommandId: restore.commandId,
    };
    await controller.dispatch({
      ...reconcile,
      actionId: "wrong-identity",
      commandId: CommandId.make("wrong-reconcile-command"),
      originalCommandId: CommandId.make("different-restore-command"),
    });
    expect(frames.at(-1)).toMatchObject({ status: "unavailable" });
    ports.values.set("inputs", [
      { ...settledInput, environment: { ...testEnvironment, transport: "disconnected" } },
    ]);
    await controller.dispatch({
      ...reconcile,
      actionId: "offline",
      commandId: CommandId.make("offline-reconcile-command"),
    });
    expect(frames.at(-1)).toMatchObject({ status: "unavailable" });
    expect(restoreObservedSettlement).toHaveBeenCalledTimes(1);
    ports.values.set("inputs", [settledInput]);
    await controller.dispatch(reconcile);
    expect(restoreObservedSettlement).toHaveBeenCalledTimes(2);
    expect(restoreObservedSettlement).toHaveBeenLastCalledWith(
      { environmentId: restore.environmentId, threadId: restore.threadId },
      restore.settleCommandId,
      { settleWasNoop: false },
    );
    expect(store.results.get(restore.actionId)).toMatchObject({
      commandId: restore.commandId,
      status: "accepted",
    });
    expect(frames.at(-1)).toMatchObject({
      actionId: reconcile.actionId,
      status: "accepted",
    });
    await controller.dispatch(reconcile);
    expect(restoreObservedSettlement).toHaveBeenCalledTimes(2);
    expect(ports.run).not.toHaveBeenCalled();
  });
  it("publishes the original settlement receipt before confirming reconciliation", async () => {
    const { controller, action, frames, store } = setup();
    const settle = {
      ...refOf(action),
      type: "settle" as const,
      actionId: "settle",
      commandId: CommandId.make("settle-command"),
      expectedUpdatedAt: testRow().updatedAt,
    };
    store.recordIdentity(settle);
    ports.inspect.mockResolvedValueOnce(
      AsyncResult.success({ record: { settleCommandId: settle.commandId } }),
    );
    await controller.dispatch({
      ...refOf(action),
      type: "reconcile",
      actionId: "reconcile",
      commandId: CommandId.make("reconcile-command"),
      originalActionId: settle.actionId,
      originalCommandId: settle.commandId,
    });
    expect(frames).toMatchObject([
      {
        actionId: "settle",
        status: "accepted",
        commandId: settle.commandId,
        settleCommandId: settle.commandId,
      },
      { actionId: "reconcile", status: "accepted" },
    ]);
    expect(ports.run).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    "dispatches safe queue mode with exact saved context when active=%s",
    async (active) => {
      const { controller, action, frames } = setup(active);
      await controller.dispatch(action);
      expect(ports.run).toHaveBeenCalledTimes(1);
      expect(ports.run.mock.calls[0]?.[1]).toBe("start");
      expect(ports.run.mock.calls[0]?.[2]).toMatchObject({
        environmentId: testEnvironment.environmentId,
        input: {
          commandId: "stable-command",
          threadId: "thread",
          message: { messageId: "stable-message", text: "actual draft", attachments: [] },
          dispatchMode: "queue",
          allowQueuedToolBoundaryDelivery: false,
          modelSelection: v2ThreadShell.modelSelection,
          runtimeMode: v2ThreadShell.runtimeMode,
          interactionMode: v2ThreadShell.interactionMode,
        },
      });
      expect(frames.at(-1)).toMatchObject({
        type: "actionResult",
        status: "accepted",
        commandId: "stable-command",
      });
      await controller.dispatch(action);
      expect(ports.run).toHaveBeenCalledTimes(1);
    },
  );
  it("checks current permission and fresh scope immediately before mutation", async () => {
    const { controller, action, frames } = setup();
    ports.scope = false;
    await controller.dispatch(action);
    expect(ports.run).not.toHaveBeenCalled();
    expect(frames.at(-1)).toMatchObject({ status: "unavailable" });
  });
  it.each([
    ["rejected", "accepted"],
    // The message may have been committed, so a second send could deliver it twice.
    ["unknown", "unavailable"],
  ] as const)("after a send the server reports as %s, another is %s", async (status, next) => {
    const { controller, action, frames } = setup();
    ports.run.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new OrchestrationV2DispatchCommandError({
            commandId: action.commandId,
            commandType: "message.dispatch",
            message: "Failed to dispatch orchestration V2 command",
            deliveryEvidence: {
              kind: "dispatch",
              commandId: action.commandId,
              commandType: "message.dispatch",
              threadId: action.threadId,
              status,
            },
          }),
        ),
      ),
    );
    await controller.dispatch(action);
    expect(frames.at(-1)).toMatchObject({ type: "actionResult", status });

    await controller.dispatch({
      ...action,
      actionId: "send-again",
      commandId: CommandId.make("second-command"),
      messageId: MessageId.make("second-message"),
    });
    expect(frames.at(-1)).toMatchObject({ actionId: "send-again", status: next });
  });
  it("does not deliver a late accepted outcome to a removed or replacement epoch", async () => {
    const { controller, action, store, frames } = setup();
    const started = Promise.withResolvers<void>();
    const command = Promise.withResolvers<unknown>();
    ports.run.mockImplementation(() => {
      started.resolve();
      return command.promise;
    });
    const pending = controller.dispatch(action);
    await started.promise;
    await store.retire(action.environmentId);
    store.observeCatalog(new Set());
    store.register(action.environmentId);
    command.resolve(AsyncResult.success(undefined));
    await pending;
    expect(
      frames.filter((frame) => frame.type === "actionResult" && frame.status === "accepted"),
    ).toHaveLength(0);
    expect(store.results.size).toBe(0);
  });
});
