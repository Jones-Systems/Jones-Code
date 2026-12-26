/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
// The picker model list is virtualized and needs the app's layout styles.
import "~/index.css";
import "~/components/ChatView";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { initialMessageCommandId } from "@t3tools/contracts/jones/deliveryEvidence";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadLaunchError,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  type AnyRouter,
} from "@tanstack/react-router";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppSidebarLayout } from "../../components/AppSidebarLayout";
import { ThreadRouteView } from "../../components/ThreadRouteView";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import { SidebarProvider } from "../../components/ui/sidebar";
import { AnchoredToastProvider, ToastProvider } from "../../components/ui/toast";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import { I18nProvider } from "../../i18n/I18nProvider";
import { isMacPlatform } from "../../lib/utils";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { ensureWorktreeLayoutApproved } from "../../worktreeLayoutApproval";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  deferFakeSends,
  installFakeEnvironment,
  refreshFakeShell,
  updateFakeServerConfig,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import { PendingSendsCoordinator } from "../pendingSends/PendingSendsCoordinator";
import { pendingSends } from "../pendingSends/store";
import { AUTO_ACCOUNT_ROUTING } from "./composerAccountRouting";

const dispatchSession = vi.hoisted(() => ({ legacyWorktree: false }));
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (original) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    original<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  const Effect = await import("effect/Effect");
  const driver: FakeDriver = {
    ...fakeDriver,
    connect: (entry) =>
      fakeDriver.connect(entry).pipe(
        Effect.map((lease) => ({
          ...lease,
          session: {
            ...lease.session,
            initialConfig: lease.session.initialConfig.pipe(
              Effect.map((config) => {
                if (!dispatchSession.legacyWorktree) return config;
                const { accountAutoRoutingWorktree: _worktree, ...capabilities } =
                  config.environment.capabilities;
                return { ...config, environment: { ...config.environment, capabilities } };
              }),
            ),
          },
        })),
      ),
  };
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, driver) };
});

vi.mock(import("~/jones/hostStatus/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

vi.mock(import("../../worktreeLayoutApproval"), async (original) => {
  const actual = await original();
  return { ...actual, ensureWorktreeLayoutApproved: vi.fn(actual.ensureWorktreeLayoutApproved) };
});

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

function createChatTestRouter(initialPath: string, { sidebar = true } = {}) {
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

const picker = page.getByTestId("provider-model-picker");
const codexAuto = page.getByRole("button", { name: "Codex Auto", exact: true });
const claudeAuto = page.getByRole("button", { name: "Claude Auto", exact: true });
const accountRoutingEditor = page.getByTestId("composer-editor");
const routingPrompt = "Send with automatic account selection";
const routingCapability = () =>
  appAtomRegistry.get(serverEnvironment.configValueAtom(ENVIRONMENT_ID))?.environment.capabilities
    .accountAutoRouting;
const WAIT_OPTIONS = { interval: 10 } as const;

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

// Real Chromium IndexedDB with durability: "strict" fsyncs to host disk on every transaction.
// Verify production requests "strict" durability on v2 records, then execute with "relaxed".
function relaxAutoLaunchIdbDurability() {
  let sawStrict = false;
  const originalTransaction = IDBDatabase.prototype.transaction;
  const spy = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
    this: IDBDatabase,
    storeNames: string | Iterable<string>,
    mode?: IDBTransactionMode,
    options?: IDBTransactionOptions,
  ) {
    if (this.name === "jones:auto-launch-recovery" && options?.durability === "strict") {
      sawStrict = true;
      return originalTransaction.call(this, storeNames, mode, {
        ...options,
        durability: "relaxed",
      });
    }
    return originalTransaction.call(this, storeNames, mode, options);
  });
  return {
    sawStrict: () => sawStrict,
    [Symbol.dispose]: () => spy.mockRestore(),
  };
}

async function openAccountRoutingDraft({
  auto = false,
  worktree = false,
  scratch = false,
  conversation = false,
  supportsWorktree = false,
} = {}) {
  vi.mocked(ensureWorktreeLayoutApproved).mockClear();
  const previousDrafts = useComposerDraftStore.getState();
  await using resources = new AsyncDisposableStack();
  resources.use(disableTestEffects());
  resources.defer(() => {
    useComposerDraftStore.setState(previousDrafts, true);
  });
  resources.defer(() => {
    for (const entry of pendingSends.getSnapshot()) pendingSends.dismiss(entry.key);
  });
  const bound = threadWithHistory("account-routing-bound", 1);
  const secondCodex = ProviderInstanceId.make("codex-second");
  const secondClaude = ProviderInstanceId.make("claude-second");
  resources.use(
    installFakeEnvironment([bound], {
      ...(scratch ? { scratchWorkspaceRoot: "/workspace/render" } : {}),
      providers: [
        CODEX_PROVIDER,
        CLAUDE_PROVIDER,
        { ...CODEX_PROVIDER, instanceId: secondCodex, displayName: "Codex Second" },
        { ...CLAUDE_PROVIDER, instanceId: secondClaude, displayName: "Claude Second" },
      ],
      settings: {
        providerInstances: {
          [secondCodex]: { driver: "codex", enabled: true, config: {} },
          [secondClaude]: { driver: "claudeAgent", enabled: true, config: {} },
        },
      },
    }),
  );
  primaryFixtureAdmission.admit();
  const delivery = resources.use(deferFakeSends());
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await ensureViewport(1400, 900);

  const draftId = DraftId.make("account-routing-draft");
  const threadId = ThreadId.make("account-routing-thread");
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, threadId);
  const draft = () => useComposerDraftStore.getState().getComposerDraft(draftId);
  const initialModel = {
    instanceId: ProviderInstanceId.make("codex"),
    model: auto ? "gpt-5.5" : "gpt-5.4",
  };
  await act(() => {
    previousDrafts.setLogicalProjectDraftThreadId(
      "account-routing",
      scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID),
      draftId,
      {
        threadId,
        envMode: conversation ? "auto" : worktree ? "worktree" : "local",
        ...(conversation ? { workspaceExplicit: true } : {}),
        ...(worktree ? { branch: "main", workspaceExplicit: true } : {}),
        environmentSelection: "manual",
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    );
    previousDrafts.setModelSelection(
      draftId,
      initialModel,
      auto ? { explicit: true, accountRouting: AUTO_ACCOUNT_ROUTING } : undefined,
    );
  });
  const updateCapabilities = (enabled: boolean, claudeAvailable = true) =>
    act(() =>
      updateFakeServerConfig((config) => ({
        ...config,
        environment: {
          ...config.environment,
          capabilities: {
            ...config.environment.capabilities,
            accountAutoRouting: enabled,
            ...(supportsWorktree ? { accountAutoRoutingWorktree: true } : {}),
            ...(conversation ? { conversationWorkspace: true } : {}),
          },
        },
        providers: config.providers.map((provider) =>
          provider.instanceId === secondClaude
            ? { ...provider, installed: claudeAvailable }
            : provider,
        ),
      })),
    );
  if (auto) await updateCapabilities(true);
  await refreshFakeShell();

  const router = createChatTestRouter(`/draft/${draftId}`, { sidebar: false });
  await router.load();
  resources.use(await render(<ChatTestRoot router={router} />, { router: false, locale: false }));
  await expect.element(accountRoutingEditor).toBeVisible();
  const owned = resources.move();
  return {
    previousDrafts,
    draftId,
    threadId,
    threadRef,
    draft,
    secondCodex,
    updateCapabilities,
    delivery,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

it("offers Auto for eligible providers and lets a fresh draft opt in or pick a concrete account", async () => {
  await using fixture = await openAccountRoutingDraft();
  const { draft, previousDrafts, updateCapabilities } = fixture;
  await picker.click();
  await expect.element(page.getByPlaceholder("Search models...")).toBeVisible();
  await expect.element(codexAuto).not.toBeInTheDocument();
  await expect.element(claudeAuto).not.toBeInTheDocument();

  await updateCapabilities(true, false);
  await expect.element(codexAuto).toBeVisible();
  await expect.element(claudeAuto).not.toBeInTheDocument();
  await updateCapabilities(true);
  await expect.element(claudeAuto).toBeVisible();
  await claudeAuto.click();
  await expect.element(picker).toHaveAccessibleName(/Claude Auto/);
  expect(draft()).toMatchObject({
    activeProvider: "claudeAgent",
    accountRouting: { mode: "auto" },
  });

  await codexAuto.click();
  await page.getByRole("option", { name: /GPT-5\.5/ }).click();
  await expect.element(picker).toHaveAccessibleName(/Codex Auto.*GPT-5\.5/);
  expect(draft()).toMatchObject({
    activeProvider: "codex",
    modelSelectionByProvider: { codex: { instanceId: "codex", model: "gpt-5.5" } },
    accountRouting: { mode: "auto" },
  });
  expect(useComposerDraftStore.getState().stickyActiveProvider).toBe(
    previousDrafts.stickyActiveProvider,
  );

  // Picking the same model on a concrete account's tab is an explicit manual choice.
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.5/ }).click();
  expect(draft()?.accountRouting).toBeUndefined();
  await codexAuto.click();
  await userEvent.keyboard("{Escape}");

  expect(draft()?.accountRouting).toEqual(AUTO_ACCOUNT_ROUTING);
});

it("keeps the Auto draft when the environment loses account routing", async () => {
  await using fixture = await openAccountRoutingDraft({ auto: true });
  const { delivery, draft, updateCapabilities } = fixture;
  await vi.waitFor(() => expect(routingCapability()).toBe(true), WAIT_OPTIONS);
  await accountRoutingEditor.fill(routingPrompt);
  await updateCapabilities(false);
  await vi.waitFor(() => expect(routingCapability()).toBe(false), WAIT_OPTIONS);
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByText(/Automatic account selection is unavailable here/))
    .toBeVisible();
  expect(delivery.requests).toHaveLength(0);
  expect(draft()).toMatchObject({
    prompt: routingPrompt,
    accountRouting: { mode: "auto" },
  });
});

it.each(["older server", "Scratch", "conversation"])(
  "keeps Auto and skips layout approval for %s",
  async (scenario) => {
    await using fixture = await openAccountRoutingDraft({
      auto: true,
      worktree: scenario === "older server",
      scratch: scenario === "Scratch",
      conversation: scenario === "conversation",
      supportsWorktree: scenario !== "older server",
    });
    const { delivery, draft } = fixture;
    await vi.waitFor(() => expect(routingCapability()).toBe(true), WAIT_OPTIONS);
    await accountRoutingEditor.fill(routingPrompt);
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByText(/Automatic account selection is unavailable here/))
      .toBeVisible();
    expect(ensureWorktreeLayoutApproved).not.toHaveBeenCalled();
    expect(delivery.requests).toHaveLength(0);
    expect(draft()).toMatchObject({
      prompt: routingPrompt,
      accountRouting: { mode: "auto" },
    });
  },
);

it("refuses a new Auto worktree if only the dispatch session lacks support", async () => {
  await using fixture = await openAccountRoutingDraft({
    auto: true,
    worktree: true,
    supportsWorktree: true,
  });
  await vi.waitFor(() => expect(routingCapability()).toBe(true), WAIT_OPTIONS);
  vi.mocked(ensureWorktreeLayoutApproved).mockResolvedValueOnce({ status: "proceed" });
  await accountRoutingEditor.fill(routingPrompt);
  dispatchSession.legacyWorktree = true;
  try {
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByText(/does not support automatic account selection/))
      .toBeVisible();
    expect(ensureWorktreeLayoutApproved).toHaveBeenCalledOnce();
    expect(fixture.delivery.requests).toHaveLength(0);
    expect(fixture.draft()).toMatchObject({
      prompt: routingPrompt,
      accountRouting: { mode: "auto" },
    });
  } finally {
    dispatchSession.legacyWorktree = false;
  }
});

it("promotes an Auto draft with edits and displays the server's concrete pick", async () => {
  await using fixture = await openAccountRoutingDraft({ auto: true });
  const { delivery, draftId, previousDrafts, secondCodex, threadId, threadRef } = fixture;
  await vi.waitFor(() => expect(routingCapability()).toBe(true), WAIT_OPTIONS);
  await accountRoutingEditor.fill(routingPrompt);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(delivery.requests).toHaveLength(1), WAIT_OPTIONS);
  const request = delivery.requests[0]!;
  expect(request.method).toBe(ORCHESTRATION_V2_WS_METHODS.launchThread);
  expect(request.payload).toMatchObject({
    threadId,
    modelSelection: { instanceId: "codex", model: "gpt-5.5" },
    accountRouting: { mode: "auto" },
    workspaceStrategy: { type: "root" },
    initialMessage: { text: routingPrompt },
  });

  await act(() => previousDrafts.setPrompt(draftId, "Follow-up typed while sending"));
  const acceptedModel = { instanceId: secondCodex, model: "gpt-5.5" };
  await act(async () => {
    await request.commit(acceptedModel);
    request.acknowledge();
  });
  await vi.waitFor(() => {
    expect(readThreadShell(threadRef)?.modelSelection).toEqual(acceptedModel);
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
      prompt: "Follow-up typed while sending",
      activeProvider: null,
    });
    expect(
      useComposerDraftStore.getState().getComposerDraft(threadRef)?.accountRouting,
    ).toBeUndefined();
  }, WAIT_OPTIONS);
  await expect.element(picker).toHaveAccessibleName(/GPT-5\.5/);
  await expect.element(picker).not.toHaveAccessibleName(/Codex Auto/);
  await picker.click();
  await expect.element(page.getByPlaceholder("Search models...")).toBeVisible();
  await expect.element(codexAuto).not.toBeInTheDocument();
  await expect.element(claudeAuto).not.toBeInTheDocument();
});

// The accepted path uses literal route syntax and checks the launch text is sent unchanged.
// The ongoing quota case also covers a quota that refuses only the paste. Newer text after a
// reload is its own case: only PendingSendsCoordinator settles that refusal, from a draft
// whose newer text was persisted and rehydrated.
const recoveryOutcomes = [
  "accepted new worktree",
  "accepted with literal route syntax",
  "refused",
  "refused with ongoing image quota",
  "refused while the original draft has new text",
  "refused after reloading the original draft with new text",
  "storage failure",
] as const;
const recoveryImageBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const recoveryPng = Uint8Array.from(atob(recoveryImageBase64), (byte) => byte.charCodeAt(0));

it.each(recoveryOutcomes)("recovers a background Auto launch with %s", async (outcome) => {
  const worktree = outcome === "accepted new worktree";
  vi.mocked(ensureWorktreeLayoutApproved).mockClear();
  if (worktree)
    vi.mocked(ensureWorktreeLayoutApproved).mockResolvedValueOnce({ status: "proceed" });
  const ongoingImageQuota = outcome === "refused with ongoing image quota";
  const denyLocalImagePersistence = ongoingImageQuota;
  const sameWindowRefusal = outcome === "refused while the original draft has new text";
  const hasNewerDraftText =
    sameWindowRefusal || outcome === "refused after reloading the original draft with new text";
  const isRefused = outcome === "refused" || denyLocalImagePersistence || hasNewerDraftText;
  const png = recoveryPng;
  const initialDrafts = useComposerDraftStore.getState();
  const initialStorage = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
  using _effects = disableTestEffects();
  using idbDurability = relaxAutoLaunchIdbDurability();
  using _cleanup = {
    [Symbol.dispose]: () => {
      for (const entry of pendingSends.getSnapshot()) pendingSends.dismiss(entry.key);
      useComposerDraftStore.setState(initialDrafts, true);
      window.dispatchEvent(new Event("beforeunload"));
      if (initialStorage === null) localStorage.removeItem(COMPOSER_DRAFT_STORAGE_KEY);
      else localStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, initialStorage);
    },
  };
  const bound = threadWithHistory("account-routing-reload-bound", 1);
  const secondCodex = ProviderInstanceId.make("codex-second");
  using _environment = installFakeEnvironment([bound], {
    providers: [
      CODEX_PROVIDER,
      { ...CODEX_PROVIDER, instanceId: secondCodex, displayName: "Codex Second" },
    ],
    settings: {
      providerInstances: { [secondCodex]: { driver: "codex", enabled: true, config: {} } },
    },
  });
  primaryFixtureAdmission.admit();
  using delivery = deferFakeSends();
  // A first New worktree send reads the picker's base refs before it launches; an empty
  // repository leaves the base to the server, which launches without a base ref.
  using _refs = worktree
    ? answerRpc(WS_METHODS.vcsListRefs, () =>
        Effect.succeed({
          refs: [],
          isRepo: true,
          hasPrimaryRemote: false,
          nextCursor: null,
          totalCount: 0,
        }),
      )
    : undefined;
  await updateFakeServerConfig((config) => ({
    ...config,
    environment: {
      ...config.environment,
      capabilities: {
        ...config.environment.capabilities,
        accountAutoRouting: true,
        ...(worktree
          ? {
              accountAutoRoutingWorktree: true,
              worktreeDefaultBase: true,
              worktreeLaunchWithoutBaseRef: true,
            }
          : {}),
        inlineMessageContext: true,
      },
    },
  }));
  await refreshFakeShell();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await ensureViewport(1400, 900);

  const draftId = DraftId.make("account-routing-reload-draft");
  const threadId = ThreadId.make("account-routing-reload-thread");
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, threadId);
  const prompt =
    outcome === "accepted with literal route syntax"
      ? "Explain how a blob: URL is created. Rename the /api/assets/example.png route."
      : "Resume this background Auto launch";
  const nextPrompt = "Independent next draft";
  const newerPrompt = "New edits in the original pending draft";
  const terminalContext = {
    id: "auto-reload-terminal",
    threadId,
    createdAt: "2026-03-17T19:12:28.000Z",
    terminalId: "synthetic-terminal",
    terminalLabel: "Synthetic terminal",
    lineStart: 4,
    lineEnd: 4,
    text: "Rich context must survive the dropped reply.",
  };
  const editor = page.getByTestId("composer-editor");
  const fillEmptyEditor = async (text: string) => {
    expect(editor.element().textContent).toBe("");
    await editor.fill(text);
  };
  const recoveryRow = page.getByRole("button", { name: /Auto launch pending/ });
  const retry = page.getByRole("button", { name: "Retry sending this message" });
  await act(() => {
    initialDrafts.setLogicalProjectDraftThreadId(
      "account-routing-reload",
      scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID),
      draftId,
      {
        threadId,
        envMode: worktree ? "worktree" : "local",
        ...(worktree ? { workspaceExplicit: true } : {}),
        environmentSelection: "manual",
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    );
    initialDrafts.setModelSelection(
      draftId,
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      { accountRouting: AUTO_ACCOUNT_ROUTING, explicit: true },
    );
  });
  const router = createChatTestRouter(`/draft/${draftId}`);
  await router.load();
  await using screen = await render(<ChatTestRoot router={router} />, {
    router: false,
    locale: false,
  });
  await expect
    .element(page.getByRole("button", { name: /Thread account-routing-reload-bound/ }))
    .toBeVisible();
  await vi.waitFor(() => expect(routingCapability()).toBe(true), WAIT_OPTIONS);
  await expect.element(picker).toHaveAccessibleName(/Codex Auto.*GPT-5\.5/);
  expect(router.state.location.pathname).toBe(`/draft/${draftId}`);
  await fillEmptyEditor(prompt);
  if (isRefused || outcome === "storage failure") {
    await act(() => initialDrafts.setTerminalContexts(draftId, [terminalContext]));
  }
  using _verifyUpload = isRefused
    ? answerRpc(WS_METHODS.assetsCreateUrl, () =>
        Effect.succeed({ relativeUrl: "/upload", expiresAt: 0 }),
      )
    : undefined;
  const setItem = Storage.prototype.setItem;
  using denyImageWrite = denyLocalImagePersistence
    ? vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        key: string,
        value: string,
      ) {
        if (
          denyLocalImagePersistence &&
          (key === COMPOSER_DRAFT_STORAGE_KEY ||
            key.startsWith("t3code:composer-draft-image:v1:")) &&
          value.includes(recoveryImageBase64)
        ) {
          throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
        }
        setItem.call(this, key, value);
      })
    : undefined;
  if (isRefused) {
    using _uploadUrl = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
      Effect.succeed({
        attachmentId: "auto-reload-upload",
        relativeUrl: "/upload",
        expiresAt: 0,
      }),
    );
    const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
    const upload = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
      this: XMLHttpRequest,
    ) {
      queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
    });
    try {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([png], "auto-reload.png", { type: "image/png" }));
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
      await expect
        .element(page.getByRole("button", { name: "Preview auto-reload.png" }))
        .toBeEnabled();
      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1), WAIT_OPTIONS);
      if (denyLocalImagePersistence) {
        window.dispatchEvent(new Event("beforeunload"));
      }
      await vi.waitFor(() => {
        const draft = useComposerDraftStore.getState().getComposerDraft(draftId);
        if (denyLocalImagePersistence) {
          expect(draft?.nonPersistedImageIds).toHaveLength(1);
          expect(draft?.persistedAttachments).toEqual([]);
          expect(denyImageWrite?.mock.calls).toContainEqual([
            expect.stringMatching(/^t3code:composer-draft-image:v1:/),
            expect.stringContaining(recoveryImageBase64),
          ]);
        } else {
          expect(draft?.persistedAttachments).toMatchObject([{ name: "auto-reload.png" }]);
        }
      }, WAIT_OPTIONS);
    } finally {
      upload.mockRestore();
      status.mockRestore();
    }
  }

  const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
  if (outcome === "storage failure") {
    const add = IDBObjectStore.prototype.add;
    let beforeCommit: { promotedTo: unknown; pending: unknown; requests: number } | undefined;
    const abortWrite = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      const request = add.call(this, value, key);
      if (this.transaction.db.name === "jones:auto-launch-recovery") {
        request.addEventListener("success", () => {
          const session = useComposerDraftStore.getState().getDraftSession(draftId);
          beforeCommit = {
            promotedTo: session?.promotedTo,
            pending: session?.pendingAutoLaunch,
            requests: delivery.requests.length,
          };
          window.dispatchEvent(new Event("beforeunload"));
          this.transaction.abort();
        });
      }
      return request;
    });
    try {
      await userEvent.keyboard(`{${mod}>}{Enter}{/${mod}}`);
      await expect
        .element(page.getByText("Could not save Auto launch recovery. The message was not sent."))
        .toBeVisible();
      expect(beforeCommit).toEqual({ promotedTo: null, pending: undefined, requests: 0 });
      expect(delivery.requests).toHaveLength(0);
      expect(router.state.location.pathname).toBe(`/draft/${draftId}`);
      await useComposerDraftStore.persist.rehydrate();
      expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
        promotedTo: null,
      });
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)).toMatchObject({
        prompt: expect.stringContaining(prompt),
        terminalContexts: [terminalContext],
      });
      await expect.element(recoveryRow).not.toBeInTheDocument();
    } finally {
      abortWrite.mockRestore();
    }
    return;
  }

  await userEvent.keyboard(`{${mod}>}{Enter}{/${mod}}`);
  await vi.waitFor(() => expect(delivery.requests).toHaveLength(1), WAIT_OPTIONS);
  if (isRefused) expect(idbDurability.sawStrict()).toBe(true);
  const first = delivery.requests[0]!;
  expect(first.method).toBe(ORCHESTRATION_V2_WS_METHODS.launchThread);
  expect(first.payload).toMatchObject({ accountRouting: { mode: "auto" }, threadId });
  if (worktree) {
    expect(ensureWorktreeLayoutApproved).toHaveBeenCalledOnce();
    expect(first.payload).toMatchObject({ workspaceStrategy: { type: "worktree" } });
    expect(first.payload).not.toHaveProperty("workspaceStrategy.baseRef");
  }
  if (outcome === "accepted with literal route syntax") {
    expect(first.payload).toMatchObject({ initialMessage: { text: prompt } });
  }
  let refusal: OrchestrationV2ThreadLaunchError | undefined;
  if (isRefused) {
    expect(first.payload).toMatchObject({
      initialMessage: {
        attachments: [expect.objectContaining({ type: "image", id: "auto-reload-upload" })],
        context: {
          records: expect.arrayContaining([
            expect.objectContaining({ kind: "terminal", text: terminalContext.text }),
          ]),
        },
      },
    });
    if (!("initialMessage" in first.payload)) throw new Error("Expected a launch request");
    const { commandId, projectId, initialMessage } = first.payload;
    const messageId = initialMessage?.messageId;
    if (!messageId) throw new Error("Expected the original message ID");
    refusal = new OrchestrationV2ThreadLaunchError({
      commandId,
      projectId,
      message: "Original Auto launch refusal",
      deliveryEvidence: {
        kind: "launch",
        commandId,
        projectId,
        creation: { status: "rejected" },
        initialMessage: {
          status: "rejected",
          commandId: initialMessageCommandId(commandId),
          messageId,
        },
      },
    });
  }
  expect(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)).toContain(first.payload.commandId);
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toMatch(/^\/draft\//);
    expect(router.state.location.pathname).not.toBe(`/draft/${draftId}`);
  }, WAIT_OPTIONS);
  const nextPath = router.state.location.pathname;
  const nextDraftId = DraftId.make(nextPath.split("/").at(-1)!);
  await fillEmptyEditor(nextPrompt);
  await act(() => first.loseAcknowledgement());
  expect(readThreadShell(threadRef)).toBeNull();
  await expect.element(recoveryRow).toBeVisible();
  await expect.element(recoveryRow).not.toHaveAccessibleName(/Codex/);
  await recoveryRow.click();
  await vi.waitFor(
    () => expect(router.state.location.pathname).toBe(`/draft/${draftId}`),
    WAIT_OPTIONS,
  );
  await expect.element(retry).toBeVisible();
  if (hasNewerDraftText) {
    await fillEmptyEditor(newerPrompt);
    await expect.element(editor).toHaveTextContent(newerPrompt);
  }

  const reloadFrom = async (path: string) => {
    window.dispatchEvent(new Event("beforeunload"));
    for (const entry of pendingSends.getSnapshot()) pendingSends.dismiss(entry.key);
    await useComposerDraftStore.persist.rehydrate();
    const reloadedRouter = createChatTestRouter(path);
    await reloadedRouter.load();
    return render(<ChatTestRoot router={reloadedRouter} />, { router: false, locale: false });
  };
  if (!sameWindowRefusal) await screen.unmount();
  await using reloaded = sameWindowRefusal ? undefined : await reloadFrom(nextPath);
  if (reloaded) {
    await expect.element(editor).toHaveTextContent(nextPrompt);
    await recoveryRow.click();
  }
  await expect.element(page.getByText("Waiting for confirmation", { exact: true })).toBeVisible();
  await expect.element(retry).toBeVisible();
  expect(delivery.requests).toHaveLength(1);

  await retry.click();
  await vi.waitFor(() => expect(delivery.requests).toHaveLength(2), WAIT_OPTIONS);
  const retried = delivery.requests[1]!;
  expect(retried.method).toBe(first.method);
  expect(retried.payload).toEqual(first.payload);
  if (worktree) expect(ensureWorktreeLayoutApproved).toHaveBeenCalledOnce();
  if (refusal) {
    await act(() => retried.reject(refusal));
    const recoveredDraft = () => {
      const state = useComposerDraftStore.getState();
      if (!hasNewerDraftText) return state.getComposerDraft(draftId);
      return Object.values(state.draftsByThreadKey).find((draft) => draft.prompt.includes(prompt));
    };
    await vi.waitFor(() => {
      expect(recoveredDraft()).toMatchObject({
        prompt: expect.stringContaining(prompt),
        terminalContexts: [terminalContext],
        images: [expect.objectContaining({ name: "auto-reload.png" })],
      });
      expect(useComposerDraftStore.getState().getDraftSession(draftId)?.pendingAutoLaunch).toBe(
        undefined,
      );
    }, WAIT_OPTIONS);
    const restoredImage = recoveredDraft()?.images[0];
    expect(await restoredImage?.file.arrayBuffer()).toStrictEqual(png.buffer);
    expect(readThreadShell(threadRef)).toBeNull();
    if (ongoingImageQuota) {
      const editedPrompt = `${prompt} and keep this edit`;
      await act(() => useComposerDraftStore.getState().setPrompt(draftId, editedPrompt));
      await (reloaded ?? screen).unmount();
      await using _settled = await reloadFrom(`/draft/${draftId}`);
      await vi.waitFor(
        () => expect(editor.element().textContent).toContain(editedPrompt),
        WAIT_OPTIONS,
      );
      await expect.element(recoveryRow).not.toBeInTheDocument();
      await expect.element(retry).not.toBeInTheDocument();
      await vi.waitFor(() => expect(recoveredDraft()?.images).toHaveLength(1), WAIT_OPTIONS);
      await expect
        .element(page.getByRole("button", { name: "Preview auto-reload.png" }))
        .toBeEnabled();
      expect(await recoveredDraft()?.images[0]?.file.arrayBuffer()).toStrictEqual(png.buffer);
      expect(delivery.requests).toHaveLength(2);
    } else if (hasNewerDraftText) {
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(newerPrompt);
      await (reloaded ?? screen).unmount();
      await using _settled = await reloadFrom(`/draft/${draftId}`);
      await expect.element(editor).toHaveTextContent(newerPrompt);
      await page.getByRole("button", { name: new RegExp(prompt) }).click();
      await vi.waitFor(() => expect(editor.element().textContent).toContain(prompt), WAIT_OPTIONS);
      await expect
        .element(page.getByRole("button", { name: "Preview auto-reload.png" }))
        .toBeEnabled();
    }
  } else {
    const acceptedModel = { instanceId: secondCodex, model: "gpt-5.5" };
    await act(async () => {
      await retried.commit(acceptedModel);
      retried.acknowledge();
    });
    await vi.waitFor(() => {
      expect(readThreadShell(threadRef)?.modelSelection).toEqual(acceptedModel);
      expect(useComposerDraftStore.getState().getDraftSession(draftId)).toBeNull();
    }, WAIT_OPTIONS);
  }
  await expect.element(recoveryRow).not.toBeInTheDocument();
  expect(useComposerDraftStore.getState().getComposerDraft(nextDraftId)?.prompt).toBe(nextPrompt);
  const storedDrafts = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
  if (ongoingImageQuota) expect(storedDrafts).not.toContain(recoveryImageBase64);
  if (isRefused) {
    expect(
      JSON.parse(storedDrafts ?? "null")?.state.draftThreadsByThreadKey[draftId]?.pendingAutoLaunch,
    ).toBeUndefined();
  } else {
    expect(storedDrafts).not.toContain(first.payload.commandId);
  }
});
