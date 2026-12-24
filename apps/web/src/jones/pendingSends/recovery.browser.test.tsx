/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { initialMessageCommandId } from "@t3tools/contracts/jones/deliveryEvidence";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2ThreadLaunchError,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import type { ProjectReadFileInput } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  type AnyRouter,
} from "@tanstack/react-router";
import type * as Context from "effect/Context";
// oxlint-disable-next-line t3code/require-disposable-render -- The delayed target subscription holds async act open; _rootCleanup owns this synchronous mount and unmount.
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { AppSidebarLayout } from "../../components/AppSidebarLayout";
import { ThreadRouteView } from "../../components/ThreadRouteView";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import { SidebarProvider } from "../../components/ui/sidebar";
import { AnchoredToastProvider, ToastProvider } from "../../components/ui/toast";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import { I18nProvider } from "../../i18n/I18nProvider";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  deferFakeSends,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { PendingSendsCoordinator } from "./PendingSendsCoordinator";
import { pendingSends } from "./store";
// Load the lazy chat UI during collection so module loading doesn't consume the recovery deadline.
import "../../components/ChatView";

// Supply exact server error facts at the RPC boundary; commit/rejection remains
// controlled by the synthetic transport, never inferred from the displayed shell.
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (original) => {
  const [actual, { fakeDriver }, Layer, Effect] = await Promise.all([
    original<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../../test/fakeEnvironment"),
    import("effect/Layer"),
    import("effect/Effect"),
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
                // New thread reads optional workspace defaults before it creates and navigates.
                if (method === WS_METHODS.projectsReadFile)
                  return (input: ProjectReadFileInput) =>
                    input.cwd === "/workspace/render" &&
                    input.relativePath === T3_PROJECT_FILE_NAME &&
                    input.allowMissing === true
                      ? Effect.succeed({
                          relativePath: input.relativePath,
                          contents: "",
                          byteLength: 0,
                          truncated: false,
                          exists: false,
                        })
                      : target[method](input);
                if (method === ORCHESTRATION_V2_WS_METHODS.dispatchCommand)
                  return (input: OrchestrationV2Command) =>
                    Effect.mapError(
                      target[method](input),
                      () =>
                        new OrchestrationV2DispatchCommandError({
                          commandId: input.commandId,
                          commandType: input.type,
                          message: "Confirmed synthetic rejection",
                          deliveryEvidence: {
                            kind: "dispatch",
                            commandId: input.commandId,
                            commandType: input.type,
                            threadId: "threadId" in input ? (input.threadId ?? null) : null,
                            status: "rejected",
                          },
                        }),
                    );
                if (method === ORCHESTRATION_V2_WS_METHODS.launchThread)
                  return (input: OrchestrationV2ThreadLaunchInput) =>
                    Effect.mapError(target[method](input), (error) =>
                      input.threadId && input.initialMessage?.messageId
                        ? new OrchestrationV2ThreadLaunchError({
                            commandId: input.commandId,
                            projectId: input.projectId,
                            message: "Created; first message rejected",
                            deliveryEvidence: {
                              kind: "launch",
                              commandId: input.commandId,
                              projectId: input.projectId,
                              creation: { status: "accepted", threadId: input.threadId },
                              initialMessage: {
                                status: "rejected",
                                commandId: initialMessageCommandId(input.commandId),
                                messageId: input.initialMessage.messageId,
                              },
                            },
                          })
                        : error,
                    );
                return Reflect.get(target, method, receiver);
              },
            }),
          },
        })),
    }),
  };
});
vi.mock(import("../hostStatus/requestLatencyState"), async (original) => ({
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

async function openRecoveryScenario(
  fixtures: ReadonlyArray<FakeThread>,
  initialPath: string,
  { sidebar = false } = {},
) {
  using resources = new DisposableStack();
  resources.use(disableTestEffects());
  resources.defer(() => {
    for (const entry of pendingSends.getSnapshot()) pendingSends.dismiss(entry.key);
  });
  resources.use(installFakeEnvironment(fixtures));
  primaryFixtureAdmission.admit();
  const delivery = resources.use(deferFakeSends());
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await ensureViewport(1400, 900);
  const router = createChatTestRouter(initialPath, { sidebar });
  await router.load();
  const container = document.createElement("div");
  container.style.cssText = "height: 900px; width: 1400px;";
  document.body.append(container);
  const root = createRoot(container);
  resources.defer(() => {
    root.unmount();
    container.remove();
  });
  root.render(<ChatTestRoot router={router} />);
  await expect.element(composerEditor).toBeVisible();
  const owned = resources.move();
  return {
    router,
    delivery,
    [Symbol.dispose]: () => owned.dispose(),
  };
}

it.each([false, true])(
  "restores editable rejection and sends a deliberate new identity into the proven target; launch: %s",
  async (launch) => {
    const previous = useComposerDraftStore.getState();
    using _draftCleanup = {
      [Symbol.dispose]: () => useComposerDraftStore.setState(previous, true),
    };
    const existing = threadWithHistory("confirmed-rejection", 1);
    const targetId = launch ? ThreadId.make("rejected-initial-message") : existing.id;
    const draftId = DraftId.make("rejected-initial-draft");
    if (launch) {
      previous.setLogicalProjectDraftThreadId(
        "rejected-initial",
        scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID),
        draftId,
        {
          threadId: targetId,
          envMode: "local",
          environmentSelection: "manual",
          runtimeMode: "full-access",
          interactionMode: "default",
        },
      );
      previous.setModelSelection(draftId, {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      });
    }
    using scenario = await openRecoveryScenario(
      [existing],
      launch ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${existing.id}`,
    );
    const { delivery, router } = scenario;
    if (!launch) {
      await expect.element(page.getByText(`Answer 0 for ${existing.id}.`)).toBeVisible();
    }
    await fillEmptyEditor("Rejected message to edit");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(delivery.requests).toHaveLength(1), WAIT_OPTIONS);
    const original = delivery.requests[0]!;
    expect(original.method).toBe(
      launch ? "orchestration.launchThread" : "orchestration.dispatchCommand",
    );
    original.reject();
    await expect.element(page.getByText("Couldn't send", { exact: true })).toBeVisible();
    await expect.element(composerEditor).toHaveTextContent("Rejected message to edit");
    const originalMessageId =
      "messageId" in original.payload
        ? original.payload.messageId
        : "initialMessage" in original.payload
          ? original.payload.initialMessage?.messageId
          : undefined;
    if (!originalMessageId) throw new Error("Expected captured message identity");
    expect(pendingSends.get(ENVIRONMENT_ID, targetId, originalMessageId)).toMatchObject({
      delivery: "failed",
      working: false,
      retry: undefined,
    });
    expect(
      useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, targetId))
        ?.prompt,
    ).toBe("Rejected message to edit");
    if (launch) {
      await vi.waitFor(
        () => expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${targetId}`),
        WAIT_OPTIONS,
      );
      expect(readThreadShell(scopeThreadRef(ENVIRONMENT_ID, targetId))).toBeNull();
    }
    await userEvent.click(composerEditor);
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(delivery.requests).toHaveLength(2), WAIT_OPTIONS);
    const corrected = delivery.requests[1]!;
    expect(corrected.method).toBe("orchestration.dispatchCommand");
    expect(corrected.payload).toMatchObject({ threadId: targetId });
    expect(corrected.payload.commandId).not.toBe(original.payload.commandId);
    if ("messageId" in corrected.payload) {
      expect(corrected.payload.messageId).not.toBe(originalMessageId);
    }
    if (!("messageId" in corrected.payload)) throw new Error("Expected corrected message identity");
    const correctedMessageId = corrected.payload.messageId;
    await corrected.commit();
    corrected.acknowledge();
    await vi.waitFor(() => {
      const pending = pendingSends.get(ENVIRONMENT_ID, targetId, correctedMessageId);
      expect(pending === undefined || pending.delivery === "accepted").toBe(true);
    }, WAIT_OPTIONS);
    expect(
      delivery.requests.filter((request) => request.method === "orchestration.launchThread"),
    ).toHaveLength(launch ? 1 : 0);
  },
);

it.each(["failed", "superseded"] as const)(
  "retains the recovered launch draft when proven-target navigation is %s",
  async (outcome) => {
    const previous = useComposerDraftStore.getState();
    using _draftCleanup = {
      [Symbol.dispose]: () => useComposerDraftStore.setState(previous, true),
    };
    const draftId = DraftId.make(`recovery-navigation-${outcome}`);
    const targetId = ThreadId.make(`recovery-navigation-target-${outcome}`);
    const targetRef = scopeThreadRef(ENVIRONMENT_ID, targetId);
    previous.setLogicalProjectDraftThreadId(
      `recovery-navigation-${outcome}`,
      scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID),
      draftId,
      {
        threadId: targetId,
        envMode: "local",
        environmentSelection: "manual",
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    );
    previous.setModelSelection(draftId, {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    });
    using scenario = await openRecoveryScenario(
      [threadWithHistory("recovery-navigation", 1)],
      `/draft/${draftId}`,
      { sidebar: outcome === "superseded" },
    );
    const { delivery, router } = scenario;
    await fillEmptyEditor("Keep the rejected draft");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(delivery.requests).toHaveLength(1), WAIT_OPTIONS);
    const original = delivery.requests[0]!;
    expect(original.method).toBe("orchestration.launchThread");
    let resolveNavigation!: () => void;
    let rejectNavigation!: (error: Error) => void;
    const navigationResult = new Promise<void>((resolve, reject) => {
      resolveNavigation = resolve;
      rejectNavigation = reject;
    });
    // Hold only the recovery navigation at the router boundary; later user navigation is real.
    using navigation = vi.spyOn(router, "navigate").mockReturnValueOnce(navigationResult);
    using _navigationCleanup = {
      [Symbol.dispose]: () => {
        if (navigation.mock.calls.length > 0) {
          rejectNavigation(new Error("Disposed recovery navigation"));
        }
      },
    };
    original.reject();
    await vi.waitFor(
      () =>
        expect(navigation).toHaveBeenCalledWith(
          expect.objectContaining({
            to: "/$environmentId/$threadId",
            params: { environmentId: ENVIRONMENT_ID, threadId: targetId },
          }),
        ),
      WAIT_OPTIONS,
    );
    await expect.element(page.getByText("Couldn't send", { exact: true })).toBeVisible();
    await expect.element(composerEditor).toHaveTextContent("Keep the rejected draft");
    expect(router.state.location.pathname).toBe(`/draft/${draftId}`);
    const recoveredSession = useComposerDraftStore.getState().getDraftSession(draftId);
    expect(recoveredSession).not.toBeNull();

    let newerDraftPath: string | undefined;
    if (outcome === "failed") {
      rejectNavigation(new Error("Synthetic navigation failure"));
      await expect(navigationResult).rejects.toThrow("Synthetic navigation failure");
    } else {
      await userEvent.click(page.getByRole("button", { name: "New thread", exact: true }));
      await vi.waitFor(() => {
        expect(router.state.location.pathname).toMatch(/^\/draft\//);
        expect(router.state.location.pathname).not.toBe(`/draft/${draftId}`);
      }, WAIT_OPTIONS);
      newerDraftPath = router.state.location.pathname;
      const newerDraftId = DraftId.make(newerDraftPath.slice("/draft/".length));
      const newerSession = useComposerDraftStore.getState().getDraftSession(newerDraftId);
      expect(newerSession).toMatchObject({ environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID });
      expect(newerSession?.threadId).not.toBe(targetId);
      await expect.element(composerEditor).not.toHaveTextContent("Keep the rejected draft");
      await fillEmptyEditor("Newer composer stays mine");
      const newerComposer = useComposerDraftStore.getState().getComposerDraft(newerDraftId);
      expect(newerComposer?.prompt).toBe("Newer composer stays mine");
      resolveNavigation();
      await navigationResult;
      expect(useComposerDraftStore.getState().getDraftSession(newerDraftId)).toBe(newerSession);
      expect(useComposerDraftStore.getState().getComposerDraft(newerDraftId)).toBe(newerComposer);
    }

    expect(useComposerDraftStore.getState().getDraftSession(draftId)).toBe(recoveredSession);
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
      "Keep the rejected draft",
    );
    expect(router.state.location.pathname).toBe(newerDraftPath ?? `/draft/${draftId}`);
    await expect
      .element(composerEditor)
      .toHaveTextContent(
        outcome === "failed" ? "Keep the rejected draft" : "Newer composer stays mine",
      );
    expect(readThreadShell(targetRef)).toBeNull();
    expect(delivery.requests).toHaveLength(1);
    expect(pendingSends.getSnapshot()).toEqual([
      expect.objectContaining({
        threadId: targetId,
        delivery: "failed",
        working: false,
        retry: undefined,
      }),
    ]);
  },
);
