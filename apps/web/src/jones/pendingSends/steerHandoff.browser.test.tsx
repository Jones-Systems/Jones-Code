/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { createMemoryHistory } from "@tanstack/react-router";
import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { DISPATCHER_SLOT_VERSION } from "@t3tools/contracts/jones/dispatcher";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
// Preload the real chat route graph; this test times queue handoff, not cold module loading.
import "~/components/ThreadRouteView";
import "~/components/ChatView";
import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { useComposerDraftStore } from "../../composerDraftStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  deferFakeSends,
  dispatchedCommands,
  emitThreadEvent,
  installFakeEnvironment,
  runningRun,
  threadWithHistory,
  updateFakeServerConfig,
  userItem,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import { pendingSends } from "./store";

vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (original) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    original<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});
vi.mock(import("~/jones/hostStatus/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("hands a steer queued by the server to the queue and then its original timeline message", async () => {
  using _pendingCleanup = {
    [Symbol.dispose]: () => {
      for (const entry of pendingSends.getSnapshot()) pendingSends.dismiss(entry.key);
    },
  };
  const previousDrafts = useComposerDraftStore.getState();
  using _restoreDrafts = { [Symbol.dispose]: () => useComposerDraftStore.setState(previousDrafts) };
  const history = threadWithHistory("steer-fallback", 1);
  const active = runningRun(history.id, "active-steer", 2, "active-message");
  using _environment = installFakeEnvironment([{ ...history, runs: [...history.runs, active] }]);
  using delivery = deferFakeSends();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${history.id}`] }),
  );
  await router.load();
  await using _screen = await render(<AppRoot router={router} />, { router: false });
  const text = "Follow-up queued while the provider starts";
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.type(page.getByTestId("composer-editor"), text);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(delivery.requests).toHaveLength(1));
  const request = delivery.requests[0]!;
  if (!("type" in request.payload) || request.payload.type !== "message.dispatch")
    throw new Error("Expected message dispatch");
  expect(request.payload.deliveryIntent).toBe("steer");
  const { messageId } = request.payload;
  const queued = {
    ...runningRun(history.id, "deferred-steer", 3, messageId),
    status: "queued" as const,
    startedAt: null,
    queuePosition: 1,
    queuedToolBoundaryEligible: true,
  };
  const message = {
    id: messageId,
    threadId: history.id,
    runId: queued.id,
    nodeId: null,
    role: "user" as const,
    text,
    attachments: [],
    streaming: false,
    createdBy: "user" as const,
    creationSource: "web" as const,
    createdAt: queued.requestedAt,
    updatedAt: queued.requestedAt,
  };
  await act(async () => {
    await emitThreadEvent(history.id, { type: "run.updated", payload: queued });
    await emitThreadEvent(history.id, { type: "message.updated", payload: message });
  });
  await vi.waitFor(() => expect(pendingSends.getSnapshot()).toEqual([]));
  await expect.element(page.getByText(text, { exact: true })).toBeVisible();
  expect(page.getByText(text, { exact: true }).elements()).toHaveLength(1);
  request.loseAcknowledgement();
  await act(async () => {
    await emitThreadEvent(history.id, {
      type: "run.updated",
      payload: {
        ...queued,
        status: "cancelled",
        completedAt: queued.requestedAt,
      },
    });
    await emitThreadEvent(history.id, {
      type: "message.updated",
      payload: { ...message, runId: active.id },
    });
    await emitThreadEvent(history.id, {
      type: "turn-item.updated",
      payload: {
        ...userItem(history.id, active.id, messageId, 3, text),
        inputIntent: "promoted_queued_to_steer",
      },
    });
  });
  await expect.element(page.getByText(text, { exact: true })).toBeVisible();
  expect(page.getByText(text, { exact: true }).elements()).toHaveLength(1);
  await expect.element(page.getByText("Couldn't send", { exact: true })).not.toBeInTheDocument();
  expect(pendingSends.getSnapshot()).toEqual([]);
  expect(delivery.requests).toHaveLength(1);
});

const prompt = "Start a thread for the garden planner and ask it to draft the first screen.";

/** The app showing a bound Dispatcher whose only run started and then failed. */
async function openFailedDispatcher(name: string, routed: boolean) {
  const cleanup = new AsyncDisposableStack();
  const base = threadWithHistory(name, 1);
  const threadId = ThreadId.make(name);
  const run = { ...base.runs[0]!, status: "failed" as const };
  const user = base.items[0]!;
  const messageId = MessageId.make(run.userMessageId);
  const work = { ...user, runId: run.id };
  const failure = {
    ...work,
    id: TurnItemId.make(`${name}-error`),
    ordinal: 2,
    type: "error",
    status: "failed",
    failure: {
      class: "permission_error",
      code: null,
      message: "Claude could not authenticate. Sign in to Claude Code, then try again.",
      retryable: false,
    },
  } as OrchestrationV2TurnItem;
  const routing = {
    ...work,
    id: TurnItemId.make(`${name}-send`),
    ordinal: 1,
    type: "dynamic_tool",
    status: "failed",
    toolName: "mcp__t3-code__t3_thread_send",
    input: { threadId: "garden" },
  } as OrchestrationV2TurnItem;
  cleanup.use(
    installFakeEnvironment(
      [
        {
          ...base,
          title: "Dispatcher",
          runs: [run],
          items: [
            { ...user, text: prompt } as OrchestrationV2TurnItem,
            ...(routed ? [routing] : []),
            failure,
          ],
        },
      ],
      { acceptCommands: true },
    ),
  );
  const time = "2026-03-17T19:12:28.000Z";
  cleanup.use(
    answerRpc("jones.dispatcher.subscribe", () =>
      Stream.concat(
        Stream.succeed({
          slot: "primary",
          revision: 1,
          binding: { threadId, projectId: PROJECT_ID, threadCreatedAt: time, updatedAt: time },
          previousThreadId: null,
          status: "needs_reset",
          issueReason: "run_failed",
          modelSummary: null,
        }),
        Stream.never,
      ),
    ),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${name}`] }));
  await router.load();
  cleanup.use(await render(<AppRoot router={router} />, { router: false }));
  await updateFakeServerConfig((config) => ({
    ...config,
    environment: {
      ...config.environment,
      capabilities: {
        ...config.environment.capabilities,
        dispatcherSlotVersion: DISPATCHER_SLOT_VERSION,
      },
    },
  }));
  const deliverPrompt = () =>
    emitThreadEvent(threadId, {
      type: "message.updated",
      payload: {
        id: messageId,
        threadId,
        runId: RunId.make(run.id),
        nodeId: null,
        createdBy: "user",
        creationSource: "web",
        role: "user",
        text: prompt,
        attachments: [],
        streaming: false,
        createdAt: run.requestedAt,
        updatedAt: run.requestedAt,
      },
    });
  // The app subscribes to the thread once its connection and lazy chat view are ready.
  await vi.waitFor(deliverPrompt, { timeout: 10_000 });
  return {
    card: page.getByRole("region", { name: "Dispatcher turn failed" }),
    runId: run.id,
    [Symbol.asyncDispose]: () => cleanup.disposeAsync(),
  };
}

it("sends a started request again only when tapped, and only once", async () => {
  await using app = await openFailedDispatcher("dispatcher-started", false);
  const send = app.card.getByRole("button", { name: "Send again" });
  await expect.element(app.card.getByText(/The first attempt reached the agent/)).toBeVisible();
  await expect.element(send).toBeVisible();
  expect(app.card.getByRole("button", { name: "Retry prompt" }).query()).toBeNull();
  const sends = () => dispatchedCommands().filter(({ type }) => type === "message.dispatch");
  expect(sends()).toEqual([]);

  const button = send.element() as HTMLButtonElement;
  button.click();
  button.click();
  await expect.element(app.card.getByText(/Sent again. The failed turn stays/)).toBeVisible();
  await expect.element(send).toBeDisabled();
  expect(sends()).toEqual([
    expect.objectContaining({
      commandId: `dispatcher-retry:${app.runId}`,
      messageId: `dispatcher-retry:${app.runId}`,
      text: prompt,
    }),
  ]);
  // The failed turn and its reason are still in the conversation.
  await expect.element(app.card.getByText(/Claude could not authenticate./)).toBeVisible();
});

it("does not offer it once the run made a routing call", async () => {
  await using app = await openFailedDispatcher("dispatcher-routed", true);
  await expect.element(app.card.getByText(/Routing was attempted./)).toBeVisible();
  expect(app.card.getByRole("button", { name: "Send again" }).query()).toBeNull();
});
