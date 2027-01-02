/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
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
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { AppSidebarLayout } from "../../components/AppSidebarLayout";
import { ThreadRouteView } from "../../components/ThreadRouteView";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import { SidebarProvider } from "../../components/ui/sidebar";
import { AnchoredToastProvider, ToastProvider } from "../../components/ui/toast";
import {
  DraftId,
  flushComposerDraftStorage,
  useComposerDraftStore,
} from "../../composerDraftStore";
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
  let unmount = () => {};
  const mount = async () => {
    const container = document.createElement("div");
    container.style.cssText = "height: 900px; width: 1400px;";
    document.body.append(container);
    const root = createRoot(container);
    unmount = () => {
      root.unmount();
      container.remove();
    };
    root.render(<ChatTestRoot router={router} />);
    await expect.element(composerEditor).toBeVisible();
  };
  resources.defer(() => unmount());
  await mount();
  const owned = resources.move();
  return {
    router,
    delivery,
    /** Loses everything but what this moment's storage holds, as a killed renderer does. */
    async reload(edit: (key: string, value: string) => string = (_key, value) => value) {
      const stored = Object.entries({ ...localStorage });
      unmount();
      for (const entry of pendingSends.getSnapshot()) pendingSends.dismiss(entry.key);
      useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
      flushComposerDraftStorage();
      localStorage.clear();
      for (const [key, value] of stored) localStorage.setItem(key, edit(key, value));
      await useComposerDraftStore.persist.rehydrate();
      await mount();
    },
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

describe("a renderer killed before its send is confirmed", () => {
  const confirmation = page.getByText("Waiting for confirmation", { exact: true });
  const sentText = page.getByText("Message A", { exact: true });

  it("keeps the issued message beside the next draft and reconciles it without sending again", async () => {
    const previous = useComposerDraftStore.getState();
    using _draftCleanup = {
      [Symbol.dispose]: () => useComposerDraftStore.setState(previous, true),
    };
    const existing = threadWithHistory("killed-existing", 1);
    using scenario = await openRecoveryScenario([existing], `/${ENVIRONMENT_ID}/${existing.id}`);
    const { delivery, reload } = scenario;
    await expect.element(page.getByText(`Answer 0 for ${existing.id}.`)).toBeVisible();
    await fillEmptyEditor("Message A");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(delivery.requests).toHaveLength(1), WAIT_OPTIONS);
    await fillEmptyEditor("Draft B");
    flushComposerDraftStorage();

    await reload();

    await expect.element(sentText).toBeVisible();
    await expect.element(confirmation).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Copy", exact: true }).first())
      .toBeVisible();
    await expect.element(composerEditor).toHaveTextContent("Draft B");
    expect(delivery.requests).toHaveLength(1);

    await delivery.requests[0]!.commit();
    await expect.element(confirmation).not.toBeInTheDocument();
    await expect.element(sentText).toBeVisible();
    await expect.element(composerEditor).toHaveTextContent("Draft B");
    expect(delivery.requests).toHaveLength(1);
    expect(Object.keys(localStorage).filter((key) => key.includes("pending-send"))).toEqual([]);
  });

  it.each(["issued", "never issued", "issued without a draft"] as const)(
    "leads back to a launch that was %s",
    async (phase) => {
      const previous = useComposerDraftStore.getState();
      using _draftCleanup = {
        [Symbol.dispose]: () => useComposerDraftStore.setState(previous, true),
      };
      const name = phase.replaceAll(" ", "-");
      const draftId = DraftId.make(`killed-launch-${name}`);
      const threadId = ThreadId.make(`killed-launch-target-${name}`);
      previous.setLogicalProjectDraftThreadId(
        `killed-launch-${name}`,
        scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID),
        draftId,
        {
          threadId,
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
        [threadWithHistory(`killed-launch-other-${name}`, 1)],
        `/draft/${draftId}`,
        { sidebar: true },
      );
      const { delivery, reload } = scenario;
      await fillEmptyEditor("Message A");
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => expect(delivery.requests).toHaveLength(1), WAIT_OPTIONS);
      const original = delivery.requests[0]!;

      // The fixture's connection outlives the renderer, and the first request still holds its
      // thread there. A real reload drops both, so the revived launch gets a thread of its own.
      const revivedThreadId = `${threadId}-revived`;
      await reload((key, value) => {
        // A message sent to several models launches threads no draft leads to.
        if (phase === "issued without a draft")
          return key.includes("pending-send")
            ? value
            : value.replace('"promotedTo"', '"unknown"').replaceAll(threadId, `${threadId}-draft`);
        return phase === "never issued"
          ? value
              .replaceAll(threadId, revivedThreadId)
              .replace('"phase":"issuing"', '"phase":"prepared"')
          : value;
      });

      if (phase === "issued without a draft") {
        const shelf = await vi.waitFor(() => {
          const row = document.querySelector<HTMLElement>('[data-sidebar-row="shelf:working"]');
          expect(row).not.toBeNull();
          return row!;
        }, WAIT_OPTIONS);
        if (shelf.getAttribute("aria-expanded") === "false") shelf.click();
        const row = page.getByRole("button", { name: /^Message A,/ });
        await expect.element(row).toBeVisible();
        // The shelf is still opening, so a pointer could press and release on different rows.
        (row.element() as HTMLElement).click();
        await vi.waitFor(
          () => expect(scenario.router.state.location.pathname).toContain(threadId),
          WAIT_OPTIONS,
        );
      }
      const actions = page.getByRole("button", { name: "Copy", exact: true });
      if (phase !== "never issued") await expect.element(actions.first()).toBeVisible();
      await expect.element(sentText.first()).toBeVisible();
      if (phase === "never issued") {
        await vi.waitFor(() => expect(delivery.requests).toHaveLength(2), WAIT_OPTIONS);
        expect(delivery.requests[1]!.payload).toEqual({
          ...original.payload,
          threadId: revivedThreadId,
        });
      } else if (phase === "issued") {
        // Once in the message, once in the sidebar row that leads back to it.
        await expect.element(confirmation.nth(1)).toBeVisible();
        await fillEmptyEditor("Draft B");
        await userEvent.keyboard("{Enter}");
        await expect
          .element(
            page.getByText("The first message here is waiting for confirmation.", { exact: false }),
          )
          .toBeVisible();
        await expect.element(composerEditor).toHaveTextContent("Draft B");
        expect(delivery.requests).toHaveLength(1);
      }
      const last = delivery.requests.at(-1)!;
      await last.commit();
      last.acknowledge();
      await vi.waitFor(
        () =>
          expect(Object.keys(localStorage).filter((key) => key.includes("pending-send"))).toEqual(
            [],
          ),
        WAIT_OPTIONS,
      );
      await expect.element(sentText.first()).toBeVisible();
    },
  );
});

it("offers Retry and Copy on a kept rejected row and resends a fresh identity without overwriting the new draft", async () => {
  const previous = useComposerDraftStore.getState();
  using _draftCleanup = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(previous, true),
  };
  const existing = threadWithHistory("kept-rejected-row", 1);
  const targetRef = scopeThreadRef(ENVIRONMENT_ID, existing.id);
  using scenario = await openRecoveryScenario([existing], `/${ENVIRONMENT_ID}/${existing.id}`);
  const { delivery } = scenario;
  await expect.element(page.getByText(`Answer 0 for ${existing.id}.`)).toBeVisible();

  // Attach a non-inline reply target so Copy alone cannot reproduce the full message and the row is kept.
  useComposerDraftStore.getState().setReplyTo(targetRef, {
    version: 1,
    kind: "response",
    contextId: ComposerContextId.make("reply-kept-row"),
    label: "Earlier answer",
    itemId: TurnItemId.make("turn-item-kept-row"),
    citation: {
      version: 1,
      environmentId: ENVIRONMENT_ID,
      threadId: existing.id,
      messageId: MessageId.make("assistant-kept-row"),
      text: "Answer 0",
      start: 0,
      end: 8,
      prefix: "",
      suffix: "",
    },
  });
  await fillEmptyEditor("Message with reply context");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(delivery.requests).toHaveLength(1), WAIT_OPTIONS);
  const original = delivery.requests[0]!;
  expect(original.method).toBe("orchestration.dispatchCommand");

  // Type a newer draft before the server rejects the first send.
  await fillEmptyEditor("Newer draft stays in composer");
  original.reject();

  await expect.element(page.getByText("Couldn't send", { exact: true })).toBeVisible();
  await expect.element(composerEditor).toHaveTextContent("Newer draft stays in composer");
  await expect
    .element(page.getByRole("button", { name: "Copy", exact: true }).first())
    .toBeVisible();
  const retryButton = page.getByRole("button", { name: "Retry sending this message" });
  await expect.element(retryButton).toBeVisible();

  await userEvent.click(retryButton);
  await vi.waitFor(() => expect(delivery.requests).toHaveLength(2), WAIT_OPTIONS);
  const retried = delivery.requests[1]!;
  expect(retried.method).toBe("orchestration.dispatchCommand");
  expect(retried.payload.commandId).not.toBe(original.payload.commandId);
  if (
    !("messageId" in original.payload) ||
    !("messageId" in retried.payload) ||
    !("text" in original.payload)
  ) {
    throw new Error("Expected messageId and text on dispatch commands");
  }
  expect(retried.payload.messageId).not.toBe(original.payload.messageId);
  expect(retried.payload).toMatchObject({
    threadId: existing.id,
    text: original.payload.text,
  });
  await expect.element(composerEditor).toHaveTextContent("Newer draft stays in composer");

  await retried.commit();
  retried.acknowledge();
  await vi.waitFor(
    () =>
      expect(pendingSends.getSnapshot().filter((entry) => entry.threadId === existing.id)).toEqual(
        [],
      ),
    WAIT_OPTIONS,
  );
  await expect.element(composerEditor).toHaveTextContent("Newer draft stays in composer");
});

it.each([false, true])(
  "notifies with Open thread when switching threads before an existing-thread rejection; keptNewDraft: %s",
  async (keptNewDraft) => {
    const previous = useComposerDraftStore.getState();
    using _draftCleanup = {
      [Symbol.dispose]: () => useComposerDraftStore.setState(previous, true),
    };
    const threadA = threadWithHistory(`switch-before-reject-a-${keptNewDraft}`, 1);
    const threadB = threadWithHistory(`switch-before-reject-b-${keptNewDraft}`, 1);
    using scenario = await openRecoveryScenario(
      [threadA, threadB],
      `/${ENVIRONMENT_ID}/${threadA.id}`,
    );
    const { delivery, router } = scenario;
    await expect.element(page.getByText(`Answer 0 for ${threadA.id}.`)).toBeVisible();

    await fillEmptyEditor("Sent before switching");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(delivery.requests).toHaveLength(1), WAIT_OPTIONS);
    if (keptNewDraft) {
      await fillEmptyEditor("New draft kept on thread A");
    }

    await router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: threadB.id },
    });
    await expect.element(page.getByText(`Answer 0 for ${threadB.id}.`)).toBeVisible();

    delivery.requests[0]!.reject();

    await expect.element(page.getByText("Message not sent", { exact: true })).toBeVisible();
    const openThreadButton = page.getByRole("button", { name: "Open thread", exact: true });
    await expect.element(openThreadButton).toBeVisible();

    await userEvent.click(openThreadButton);
    await vi.waitFor(
      () => expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threadA.id}`),
      WAIT_OPTIONS,
    );
    await expect
      .element(composerEditor)
      .toHaveTextContent(keptNewDraft ? "New draft kept on thread A" : "Sent before switching");
    if (keptNewDraft) {
      await expect
        .element(page.getByRole("button", { name: "Retry sending this message" }))
        .toBeVisible();
    }
  },
);
