/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  type AnyRouter,
} from "@tanstack/react-router";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
// oxlint-disable-next-line t3code/require-disposable-render -- The uncreated-thread subscription holds async act open; _rootCleanup owns this synchronous mount and unmount.
import { createRoot } from "react-dom/client";
import "~/index.css";
import { AppSidebarLayout } from "../../components/AppSidebarLayout";
import { ThreadRouteView } from "../../components/ThreadRouteView";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import { SidebarProvider } from "../../components/ui/sidebar";
import { AnchoredToastProvider, ToastProvider } from "../../components/ui/toast";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import { I18nProvider } from "../../i18n/I18nProvider";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  deferFakeSends,
  assistantItem,
  runningRun,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import { PendingSendsCoordinator } from "./PendingSendsCoordinator";
import { pendingSends } from "./store";
import { pendingNewThread } from "./newThread";
import { sendPendingTurn } from "./send";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell, waitForThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
// Load the lazy chat UI during collection so module loading doesn't consume the recovery deadline.
import "../../components/ChatView";

// The shared fake leaves unknown-thread subscriptions empty. Release this one only after
// commit so it reads the actual synthetic projection without inventing acceptance evidence.
const pendingTargetStream = vi.hoisted(() => {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
});

vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (original) => {
  const [actual, { fakeDriver }, Layer, Effect, Stream] = await Promise.all([
    original<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../../test/fakeEnvironment"),
    import("effect/Layer"),
    import("effect/Effect"),
    import("effect/Stream"),
  ]);
  return {
    ...actual,
    layer: Layer.succeed(actual.ConnectionDriver, {
      ...fakeDriver,
      connect: (...args: Parameters<typeof fakeDriver.connect>) =>
        Effect.map(fakeDriver.connect(...args), (lease) => ({
          ...lease,
          session: {
            ...lease.session,
            client: new Proxy(lease.session.client, {
              get(target, method, receiver) {
                if (method !== ORCHESTRATION_V2_WS_METHODS.subscribeThread)
                  return Reflect.get(target, method, receiver);
                return (
                  input: Parameters<
                    (typeof target)[typeof ORCHESTRATION_V2_WS_METHODS.subscribeThread]
                  >[0],
                ) =>
                  input.threadId === "pending-fanout-target"
                    ? Stream.unwrap(
                        Effect.map(
                          Effect.promise(() => pendingTargetStream.ready),
                          () => target[ORCHESTRATION_V2_WS_METHODS.subscribeThread](input),
                        ),
                      )
                    : target[ORCHESTRATION_V2_WS_METHODS.subscribeThread](input);
              },
            }),
          },
        })),
    }),
  };
});
vi.mock(import("~/jones/hostStatus/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

// App modules can subscribe before a test starts. Admit real primary HTTP only
// after this file has installed its synthetic descriptor/session/transport.
const primaryFixtureAdmission = vi.hoisted(() => {
  let admit!: () => void;
  const ready = new Promise<void>((resolve) => {
    admit = resolve;
  });
  return { ready, admit };
});
vi.mock(import("~/environments/primary/httpLayer"), async (original) => {
  const [actual, Effect, Layer] = await Promise.all([
    original(),
    import("effect/Effect"),
    import("effect/Layer"),
  ]);
  return {
    ...actual,
    layer: Layer.unwrap(
      Effect.promise(() => primaryFixtureAdmission.ready).pipe(
        Effect.map(() => actual.layerForCurrentOrigin()),
      ),
    ),
  };
});

function ChatShellContent() {
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  return shownTarget ? <ThreadRouteView target={shownTarget} background={modalOpen} /> : null;
}

function createChatTestRouter(initialPath: string, { sidebar = false } = {}) {
  const rootRoute = createRootRoute({
    component: () => (
      <ToastProvider>
        <AnchoredToastProvider>
          <SharedTooltipProvider>
            <PendingSendsCoordinator />
            {sidebar ? (
              <AppSidebarLayout showSidebar>
                <ChatShellContent />
              </AppSidebarLayout>
            ) : (
              <SidebarProvider>
                <ChatShellContent />
              </SidebarProvider>
            )}
          </SharedTooltipProvider>
        </AnchoredToastProvider>
      </ToastProvider>
    ),
  });
  const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/" });
  const draftRoute = createRoute({ getParentRoute: () => rootRoute, path: "/draft/$draftId" });
  const threadRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/$environmentId/$threadId",
  });
  return createRouter({
    routeTree: rootRoute.addChildren([indexRoute, draftRoute, threadRoute]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    disableGlobalCatchBoundary: true,
  });
}

function ChatTestRoot({ router }: { readonly router: AnyRouter }) {
  return (
    <I18nProvider>
      <AppAtomRegistryProvider>
        <RouterProvider router={router} />
      </AppAtomRegistryProvider>
    </I18nProvider>
  );
}

const composerEditor = page.getByTestId("composer-editor");
const WAIT_OPTIONS = { interval: 10 } as const;

async function fillEmptyEditor(text: string) {
  expect(composerEditor.element().textContent).toBe("");
  await composerEditor.fill(text);
}

function disableTestEffects(): Disposable {
  const style = document.createElement("style");
  style.textContent =
    "*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; animation-duration: 0s !important; animation-delay: 0s !important; backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }";
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

async function ensureViewport(width: number, height: number) {
  if (innerWidth === width && innerHeight === height) return;
  await page.viewport(width, height);
}

async function openScenario(
  fixtures: ReadonlyArray<FakeThread>,
  options: {
    readonly initialPath?: string;
    readonly sidebar?: boolean;
    readonly syncMount?: boolean;
  } = {},
) {
  await using resources = new AsyncDisposableStack();
  resources.use(disableTestEffects());
  resources.defer(() => {
    for (const entry of pendingSends.getSnapshot()) pendingSends.dismiss(entry.key);
  });
  const previousDrafts = useComposerDraftStore.getState();
  resources.defer(() => {
    useComposerDraftStore.setState(previousDrafts, true);
  });
  resources.use(installFakeEnvironment(fixtures));
  primaryFixtureAdmission.admit();
  const delivery = resources.use(deferFakeSends());
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await ensureViewport(1400, 900);
  const initialPath = options.initialPath ?? `/${ENVIRONMENT_ID}/${fixtures[0]!.id}`;
  const router = createChatTestRouter(initialPath, { sidebar: options.sidebar ?? false });
  await router.load();
  let container: HTMLElement;
  if (options.syncMount) {
    const syncContainer = document.createElement("div");
    document.body.append(syncContainer);
    const root = createRoot(syncContainer);
    resources.defer(() => {
      root.unmount();
      syncContainer.remove();
    });
    root.render(<ChatTestRoot router={router} />);
    container = syncContainer;
  } else {
    const screen = resources.use(
      await render(<ChatTestRoot router={router} />, { router: false, locale: false }),
    );
    container = screen.container;
  }
  await expect.element(composerEditor).toBeVisible();
  const owned = resources.move();
  return {
    container,
    router,
    delivery,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

it("opens an uncreated pending target, keeps Retry, then replaces it with one authoritative row", async () => {
  const thread = threadWithHistory("send-feedback", 1);
  const other = threadWithHistory("send-feedback-other", 1);
  await using scenario = await openScenario([thread, other], { syncMount: true });
  const { container, delivery, router } = scenario;
  const targetThreadId = ThreadId.make("pending-fanout-target");
  const targetRef = scopeThreadRef(ENVIRONMENT_ID, targetThreadId);
  const messageId = MessageId.make("pending-fanout-message");
  const text = "Unique uncreated target message";
  const createdAt = "2026-03-17T19:12:28.000Z";
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  // The thread's detail can open the composer before the shell list arrives.
  await waitForThreadShell(threadRef);
  const template = readThreadShell(threadRef)!;
  const input = {
    threadId: targetThreadId,
    message: { messageId, role: "user" as const, text, attachments: [] },
    modelSelection: template.modelSelection,
    runtimeMode: template.runtimeMode,
    interactionMode: template.interactionMode,
    createdAt,
    bootstrap: {
      createThread: {
        projectId: PROJECT_ID,
        title: "Uncreated fanout target",
        modelSelection: template.modelSelection,
        runtimeMode: template.runtimeMode,
        interactionMode: template.interactionMode,
        branch: null,
        worktreePath: null,
        createdAt,
      },
    },
  };
  const sending = sendPendingTurn({
    environmentId: ENVIRONMENT_ID,
    input,
    prepare: () =>
      runAtomCommand(
        appAtomRegistry,
        threadEnvironment.prepareTurn,
        {
          environmentId: ENVIRONMENT_ID,
          input,
        },
        { reportFailure: false },
      ),
    dispatch: (prepared) =>
      runAtomCommand(
        appAtomRegistry,
        threadEnvironment.dispatchPreparedTurn,
        {
          environmentId: ENVIRONMENT_ID,
          input: prepared,
        },
        { reportFailure: false },
      ),
  });
  pendingSends.attachThread(
    ENVIRONMENT_ID,
    targetThreadId,
    pendingNewThread(
      template,
      targetThreadId,
      "Uncreated fanout target",
      template.modelSelection,
      createdAt,
    ),
  );
  await vi.waitFor(() => expect(delivery.requests).toHaveLength(1), WAIT_OPTIONS);
  await router.navigate({
    to: "/$environmentId/$threadId",
    params: {
      environmentId: ENVIRONMENT_ID,
      threadId: targetThreadId,
    },
  });
  await expect.element(page.getByText(text, { exact: true })).toBeVisible();
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${targetThreadId}`);
  expect(readThreadShell(targetRef)).toBeNull();
  delivery.requests[0]!.reject();
  await sending;
  await expect
    .element(page.getByRole("button", { name: "Retry sending this message", exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "Retry sending this message", exact: true }).click();
  await vi.waitFor(() => expect(delivery.requests).toHaveLength(2), WAIT_OPTIONS);
  expect(delivery.requests[1]!.payload).toEqual(delivery.requests[0]!.payload);
  await delivery.requests[1]!.commit();
  pendingTargetStream.release();
  delivery.requests[1]!.acknowledge();
  await vi.waitFor(() => expect(pendingSends.getSnapshot()).toEqual([]), WAIT_OPTIONS);
  await expect.element(page.getByText(text, { exact: true })).toBeVisible();
  expect(readThreadShell(targetRef)).not.toBeNull();
  expect([...container.querySelectorAll("p")].filter((p) => p.textContent === text)).toHaveLength(
    1,
  );
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${targetThreadId}`);
});

it("keeps a deferred send through navigation and reconciles commit before lost ACK", async () => {
  const thread = threadWithHistory("send-feedback", 1);
  const other = threadWithHistory("send-feedback-other", 1);
  await using scenario = await openScenario([thread, other]);
  const { delivery, router } = scenario;
  await fillEmptyEditor("Unique deferred send");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Sending", { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(delivery.requests).toHaveLength(1), WAIT_OPTIONS);
  const request = delivery.requests[0]!;
  const originalPayload = request.payload;
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: other.id },
    }),
  );
  await act(() => request.commit());
  await act(() => request.loseAcknowledgement());
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: thread.id },
    }),
  );
  await expect.element(page.getByText("Unique deferred send", { exact: true })).toBeVisible();
  expect(
    pendingSends.getSnapshot().some((entry) => entry.message.text === "Unique deferred send"),
  ).toBe(false);
  expect(delivery.requests).toHaveLength(1);
  expect(request.payload).toBe(originalPayload);
});

it("retries an uncertain send only on request with the identical payload", async () => {
  const thread = threadWithHistory("send-feedback", 1);
  const other = threadWithHistory("send-feedback-other", 1);
  await using scenario = await openScenario([thread, other]);
  const { delivery } = scenario;
  await fillEmptyEditor("Unique uncertain send");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(delivery.requests).toHaveLength(1), WAIT_OPTIONS);
  await act(() => delivery.requests[0]!.reject());
  await expect.element(page.getByText("Waiting for confirmation", { exact: true })).toBeVisible();
  expect(delivery.requests).toHaveLength(1);
  await page.getByRole("button", { name: "Retry sending this message", exact: true }).click();
  await vi.waitFor(() => expect(delivery.requests).toHaveLength(2), WAIT_OPTIONS);
  expect(delivery.requests[1]!.payload).toEqual(delivery.requests[0]!.payload);
  await act(async () => {
    await delivery.requests[1]!.commit();
    delivery.requests[1]!.acknowledge();
  });
  await vi.waitFor(() => expect(pendingSends.getSnapshot()).toEqual([]), WAIT_OPTIONS);
});

it("shows a first send locally and reconciles lost launch acknowledgement", async () => {
  const thread = threadWithHistory("send-feedback", 1);
  const other = threadWithHistory("send-feedback-other", 1);
  const draftId = DraftId.make("feedback-new-draft");
  const newThreadId = ThreadId.make("feedback-new-thread");
  const previousDrafts = useComposerDraftStore.getState();
  using _restoreDrafts = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(previousDrafts, true),
  };
  previousDrafts.setLogicalProjectDraftThreadId(
    "feedback-new",
    scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID),
    draftId,
    {
      threadId: newThreadId,
      envMode: "local",
      environmentSelection: "manual",
      runtimeMode: "full-access",
      interactionMode: "default",
    },
  );
  previousDrafts.setModelSelection(draftId, {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  });
  await using scenario = await openScenario([thread, other], {
    initialPath: `/draft/${draftId}`,
    sidebar: true,
  });
  const { container, delivery } = scenario;
  await fillEmptyEditor("Unique new-thread send");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Sending", { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(delivery.requests).toHaveLength(1), WAIT_OPTIONS);
  expect(delivery.requests[0]!.method).toBe("orchestration.launchThread");
  expect(pendingSends.getSnapshot().filter((entry) => entry.threadId === newThreadId)).toHaveLength(
    1,
  );
  expect(container.querySelector(`[data-sidebar-row="draft:${draftId}"]`)).toBeNull();
  await act(async () => {
    await delivery.requests[0]!.commit();
    delivery.requests[0]!.loseAcknowledgement();
  });
  await expect
    .element(page.getByRole("paragraph").filter({ hasText: "Unique new-thread send" }))
    .toBeVisible();
  await vi.waitFor(() => expect(pendingSends.getSnapshot()).toEqual([]), WAIT_OPTIONS);
});

it("dismisses an uncertain row immediately and never restores it on the next send", async () => {
  const thread = threadWithHistory("send-feedback", 1);
  const other = threadWithHistory("send-feedback-other", 1);
  const active = runningRun(thread.id, "dismiss-active", 2, "active-message");
  const command = {
    ...assistantItem(thread.id, active.id, "dismiss-command", 3, "", true),
    type: "command_execution" as const,
    input: "rg dismissal-fixture",
  };
  await using scenario = await openScenario([
    { ...thread, runs: [...thread.runs, active], items: [...thread.items, command] },
    other,
  ]);
  const { delivery } = scenario;
  await fillEmptyEditor("Unique uncertain send");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(delivery.requests).toHaveLength(1), WAIT_OPTIONS);
  await act(() => delivery.requests[0]!.reject());
  await expect.element(page.getByText("Waiting for confirmation", { exact: true })).toBeVisible();
  expect(delivery.requests).toHaveLength(1);
  await page.getByRole("button", { name: "Dismiss unsent message", exact: true }).click();
  await expect
    .element(page.getByText("Unique uncertain send", { exact: true }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText("Running rg", { exact: true })).toBeVisible();
  await fillEmptyEditor("Next message after dismissal");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(delivery.requests).toHaveLength(2), WAIT_OPTIONS);
  await expect
    .element(page.getByText("Unique uncertain send", { exact: true }))
    .not.toBeInTheDocument();
  expect(pendingSends.getSnapshot().map((entry) => entry.message.text)).toEqual([
    "Next message after dismissal",
  ]);
  await act(async () => {
    await delivery.requests[1]!.commit();
    delivery.requests[1]!.acknowledge();
  });
});

it("reconciles late local uncertainty against an already-visible server message", async () => {
  const thread = threadWithHistory("send-feedback", 1);
  const other = threadWithHistory("send-feedback-other", 1);
  await using scenario = await openScenario([thread, other]);
  const { delivery } = scenario;
  await fillEmptyEditor("Unique uncertain send");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(delivery.requests).toHaveLength(1), WAIT_OPTIONS);
  const request = delivery.requests[0]!;
  // Keep this thread's reconciler mounted while the first message becomes authoritative.
  const otherMessageId = MessageId.make("other-uncertain-send");
  await act(() => {
    const key = pendingSends.admit(ENVIRONMENT_ID, thread.id, {
      id: otherMessageId,
      role: "user",
      text: "Another uncertain send",
      runId: null,
      createdAt: "2026-03-17T19:12:29.000Z",
      updatedAt: "2026-03-17T19:12:29.000Z",
      streaming: false,
    });
    pendingSends.issuing(key);
    pendingSends.finish(key, false);
  });
  await act(async () => {
    await request.commit();
    request.acknowledge();
  });
  await vi.waitFor(
    () =>
      expect(pendingSends.getSnapshot().map((entry) => entry.message.id)).toEqual([otherMessageId]),
    WAIT_OPTIONS,
  );
  await expect.element(page.getByText("Unique uncertain send", { exact: true })).toBeVisible();
  if (!("messageId" in request.payload)) throw new Error("Expected message dispatch");
  const messageId = request.payload.messageId;
  await act(() => {
    const key = pendingSends.admit(ENVIRONMENT_ID, thread.id, {
      id: messageId,
      role: "user",
      text: "Unique uncertain send",
      runId: null,
      createdAt: "2026-03-17T19:12:28.000Z",
      updatedAt: "2026-03-17T19:12:28.000Z",
      streaming: false,
    });
    pendingSends.issuing(key);
    pendingSends.finish(key, false);
  });
  await vi.waitFor(
    () =>
      expect(pendingSends.getSnapshot().map((entry) => entry.message.id)).toEqual([otherMessageId]),
    WAIT_OPTIONS,
  );
  expect(page.getByText("Unique uncertain send", { exact: true }).elements()).toHaveLength(1);
  expect(delivery.requests).toHaveLength(1);
});
