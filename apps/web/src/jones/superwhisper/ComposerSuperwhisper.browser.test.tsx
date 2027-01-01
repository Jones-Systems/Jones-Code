/* oxlint-disable t3code/no-mock-soup-in-tests -- the recorder, the send command and thread sync are all outside this window */
import "~/index.css";
import "@fontsource-variable/inter";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { answerDraftKey } from "@t3tools/client-runtime/jones/attention-notifications";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  getSuperwhisperTargetKey,
  type SuperwhisperArmState,
  type SuperwhisperArmStatus,
  type SuperwhisperDeliveryPayload,
  type SuperwhisperQuestionTarget,
} from "@t3tools/contracts/jones/superwhisper";
import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render, stubGlobal } from "../../../test/render";
import {
  DraftId,
  flushComposerDraftStorage,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { ComposerBannerStack } from "../../components/chat/ComposerBannerStack";
import { ComposerPendingUserInputPanel } from "../../components/chat/ComposerPendingUserInputPanel";
import { ComposerSurface } from "../../components/chat/ComposerSurface";
import {
  usePendingThreadRequests,
  usePendingUserInputDraft,
} from "../../components/chat/usePendingThreadRequests";
import { SidebarDraftBlock, useSidebarDrafts } from "../../components/sidebar/SidebarDraftBlock";
import { ToastProvider } from "../../components/ui/toast";
import {
  changeQuestionAttachmentPreparation,
  questionAttachmentDraftId,
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
} from "../../questionAttachments";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { makeThreadFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import { getAnswerDraftStore } from "../attentionNotifications/attentionStores";
import type { usePendingTurn } from "../pendingSends/usePendingTurn";
import { toggleSuperwhisperTarget } from "./armSuperwhisperTarget";
import { recordDeliveryStep } from "./captureRecords";
import { ComposerSuperwhisperButton } from "./ComposerSuperwhisperButton";
import { SuperwhisperCoordinator } from "./SuperwhisperCoordinator";
import { prepareSuperwhisperTurn } from "./prepareSuperwhisperTurn";
import { holdLateTranscript, useLateTranscripts } from "./lateTranscriptReview";
import { useQuestionCaptures } from "./questionCaptures";
import { rehydrateQuestionMarksForTests, useQuestionMarks } from "./questionMarks";
import { useSuperwhisperStore } from "./superwhisperStore";
import { useLateTranscriptBanners } from "./useLateTranscriptBanners";
import {
  armFixture,
  bridgeFixture,
  deliveryFixture,
  localId,
  projectFixture,
  providerId,
  remoteId,
} from "./superwhisperTestFixtures";

const sendTurn = vi.hoisted(() => vi.fn<ReturnType<typeof usePendingTurn>>());
vi.mock("../pendingSends/usePendingTurn", () => ({ usePendingTurn: () => sendTurn }));
vi.mock("./prepareSuperwhisperTurn", () => ({
  prepareSuperwhisperTurn: vi.fn(),
  persistSuperwhisperThreadModes: vi.fn(),
}));
const { respond } = vi.hoisted(() => ({ respond: vi.fn() }));
vi.mock(import("../../state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: () => respond,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const thread = Atom.keepAlive(Atom.make(null));
  const status = Atom.keepAlive(Atom.make("live"));
  return {
    ...actual,
    environmentThreadDetails: {
      ...actual.environmentThreadDetails,
      quietThreadAtom: () => thread,
      statusAtom: () => status,
    },
  } as never;
});
vi.mock(import("../../components/ChatMarkdown"), async (original) => ({
  ...(await original()),
  default: (({ text }: { text: string }) => <p>{text}</p>) as never,
}));

const project = projectFixture();
const draftId = DraftId.make("superwhisper-browser-draft");
const threadId = ThreadId.make("superwhisper-browser-thread");
const target = { kind: "draft", draftId, environmentId: localId } as const;
const terminalLabels = new Map<string, string>();
const projectsByKey = new Map([[`${localId}:${project.id}`, project]]);

function Fixture({ routeDraftId = draftId }: { routeDraftId?: DraftId | null }) {
  const { draftIds, routeDraftComposer } = useSidebarDrafts(null, routeDraftId, terminalLabels);
  return (
    <>
      <SuperwhisperCoordinator />
      <ComposerSuperwhisperButton target={target} />
      <ul>
        <SidebarDraftBlock
          draftIds={draftIds}
          routeDraftComposer={routeDraftComposer}
          routeDraftId={routeDraftId}
          terminalLabels={terminalLabels}
          jumpLabelByDraftId={null}
          projectByKey={projectsByKey}
          projectDisplayNameByKey={new Map()}
          onNavigateToDraft={vi.fn()}
          onDraftContextMenu={vi.fn()}
          onFileDropDraft={vi.fn()}
        />
      </ul>
    </>
  );
}

function setupDraft(): Disposable {
  useComposerDraftStore.persist.clearStorage();
  useComposerDraftStore.setState({
    draftThreadsByThreadKey: {},
    draftsByThreadKey: {},
    promotedDraftRedirects: {},
    promotedRetainedDrafts: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(localId, project.id), draftId, { threadId });
  useSuperwhisperStore.getState().resetForTests();
  return {
    [Symbol.dispose]() {
      useComposerDraftStore.persist.clearStorage();
      vi.resetAllMocks();
    },
  };
}

function mockSuccessfulTurn(preparation?: Promise<void>) {
  vi.mocked(prepareSuperwhisperTurn).mockImplementation(async ({ draft }) => {
    if (preparation) await preparation;
    return {
      input: {
        threadId,
        modelSelection: { instanceId: providerId, model: "gpt-5.5" },
        modelSelectionExplicit: false,
        runtimeMode: "full-access",
        interactionMode: "default",
        dispatchMode: "start",
        allowQueuedToolBoundaryDelivery: false,
        serverResolvesWorktreeBase: true,
        message: { role: "user", text: draft.prompt, attachments: [] },
      },
      snapshot: {
        messageText: draft.prompt,
        draftText: draft.prompt,
        replyTo: null,
        images: [],
        files: [],
        attachments: [],
        terminalContexts: [],
        threadContexts: [],
        workstreamContexts: [],
        environmentContexts: [],
        previewAnnotations: [],
        reviewComments: [],
      },
    };
  });
  sendTurn.mockImplementation(async ({ beforeDispatch }) => {
    await beforeDispatch?.({} as Parameters<NonNullable<typeof beforeDispatch>>[0]);
    return AsyncResult.success({ sequence: 1 });
  });
}

function ToastFixture() {
  return (
    <ToastProvider timeout={0}>
      <SuperwhisperCoordinator />
    </ToastProvider>
  );
}

it("opens the destination from its live title beneath the sent notification", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  const delivery = deliveryFixture({ ...target, label: "Old draft label" }, "toast-success");
  mockSuccessfulTurn();
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  const ref = scopeThreadRef(localId, threadId);
  const shell = makeThreadFixture({ environmentId: localId, id: threadId, title: "Release notes" });
  const shellAtom = environmentThreadShells.threadShellAtom(ref);
  const registry = AtomRegistry.make({
    initialValues: [[shellAtom, shell, { skipInitialRun: true }]],
  });
  try {
    registry.mount(shellAtom);
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ToastFixture />
      </RegistryContext.Provider>,
    );
    using navigate = vi.spyOn(screen.router!, "navigate");
    await act(() => emit({ type: "delivery-ready", delivery }));
    const title = page.getByText("Sent Superwhisper recording", { exact: true });
    const link = page.getByRole("button", { name: shell.title, exact: true });
    await expect.element(title).toBeVisible();
    await expect.element(link).toBeVisible();
    expect(link.element().closest('[data-slot="toast-title"]')).not.toBeNull();
    const titleRect = title.element().getBoundingClientRect();
    const linkRect = link.element().getBoundingClientRect();
    expect(linkRect.top).toBeGreaterThanOrEqual(titleRect.bottom);
    expect(Math.abs(linkRect.left - titleRect.left)).toBeLessThanOrEqual(1);
    await expect.element(page.getByRole("button", { name: "Open thread" })).not.toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
    await link.click();
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: localId, threadId },
    });
  } finally {
    registry.dispose();
  }
});

it("keeps the error copyable and opens the retained draft by name", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  const delivery = deliveryFixture({ ...target, label: "Planning notes" }, "toast-failure");
  vi.mocked(prepareSuperwhisperTurn).mockRejectedValueOnce(new Error("Connection interrupted"));
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using screen = await render(<ToastFixture />);
  using navigate = vi.spyOn(screen.router!, "navigate");
  await act(() => emit({ type: "delivery-ready", delivery }));
  await expect
    .element(page.getByText("Couldn't send Superwhisper recording. Kept in draft."))
    .toBeVisible();
  await expect.element(page.getByText("Connection interrupted")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Copy error" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Open draft" })).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Planning notes" }).click();
  expect(navigate).toHaveBeenCalledExactlyOnceWith({ to: "/draft/$draftId", params: { draftId } });
});

it.each([
  ["expired", null, "Superwhisper recording timed out"],
  ["expired", "used-delivery", "Superwhisper recording may be incomplete"],
  ["held", null, "Superwhisper recording is on hold"],
] as const)(
  "names a %s capture with delivery %s and keeps its reason alongside the draft link",
  async (state, deliveryId, title) => {
    using _draft = setupDraft();
    const { bridge, emit } = bridgeFixture();
    using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
    await using _screen = await render(<ToastFixture />);
    const reason = "Recording unavailable";
    const armId = `toast-${state}-${deliveryId}`;
    const arm = { ...armFixture(target, armId), state, deliveryId, reason };
    await act(() => emit({ type: "arm-ended", arm }));
    await expect.element(page.getByText(title, { exact: true })).toBeVisible();
    await expect.element(page.getByText("Recording unavailable")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "New draft" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Open draft" })).not.toBeInTheDocument();
  },
);

it("says what a capture that still waits should know, once for each time", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using _screen = await render(<ToastFixture />);
  const arm = armFixture(target, "toast-waiting");
  await act(() => emit({ type: "arm-updated", arm }));
  await expect.element(page.getByText("The last recording failed.")).not.toBeInTheDocument();
  const failed = { ...arm, reason: "The last recording failed." };
  for (const _failure of [1, 2]) {
    await act(() => emit({ type: "arm-updated", arm: failed }));
    await expect.element(page.getByText(failed.reason)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "New draft" })).toBeVisible();
    await page.getByRole("button", { name: "Dismiss notification" }).click();
    await expect.element(page.getByText(failed.reason)).not.toBeInTheDocument();
  }
});

it("updates the toast link title after promotion", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  const ref = scopeThreadRef(localId, threadId);
  const shell = makeThreadFixture({
    environmentId: localId,
    id: threadId,
    title: "Promoted release thread",
  });
  const shellAtom = environmentThreadShells.threadShellAtom(ref);
  const registry = AtomRegistry.make({
    initialValues: [[shellAtom, shell, { skipInitialRun: true }]],
  });
  try {
    registry.mount(shellAtom);
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ToastFixture />
      </RegistryContext.Provider>,
    );
    using navigate = vi.spyOn(screen.router!, "navigate");
    const delivery = { ...deliveryFixture(target, "toast-empty"), text: " " };
    await act(() => emit({ type: "delivery-ready", delivery }));
    await expect.element(page.getByText("Superwhisper returned an empty transcript")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "New draft" })).toBeVisible();
    expect(sendTurn).not.toHaveBeenCalled();
    const store = useComposerDraftStore.getState();
    await act(() => {
      store.markDraftThreadPromoting(draftId);
      store.finalizePromotedDraftThread(draftId);
    });
    const promotedLink = page.getByRole("button", { name: shell.title, exact: true });
    await expect.element(promotedLink).toBeVisible();
    await promotedLink.click();
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: localId, threadId },
    });
  } finally {
    registry.dispose();
  }
});

it("auto-dismisses the sent toast in half the default time while keeping warnings up", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  const delivery = deliveryFixture({ ...target, label: "Speedups" }, "toast-auto-dismiss");
  mockSuccessfulTurn();
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using _screen = await render(
    <ToastProvider>
      <SuperwhisperCoordinator />
    </ToastProvider>,
  );
  const warningArm = {
    ...armFixture(target, "toast-warning-duration"),
    state: "expired" as const,
    reason: "Timed out warning",
  };
  await act(() => emit({ type: "arm-ended", arm: warningArm }));
  const warning = page.getByText("Superwhisper recording timed out", { exact: true });
  await expect.element(warning).toBeVisible();
  await act(() => emit({ type: "delivery-ready", delivery }));
  const sent = page.getByText("Sent Superwhisper recording", { exact: true });
  await expect.element(sent).toBeVisible();
  await expect.element(sent, { timeout: 4_500 }).not.toBeInTheDocument();
  await expect.element(warning).toBeVisible();
  await page.getByRole("button", { name: "Dismiss notification" }).click();
});

it("recovers a pending delivery while focused when delivery-ready was missed", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  const delivery = deliveryFixture(target, "missed-delivery-ready");
  const deliveringArm = {
    ...armFixture(target, delivery.armId),
    state: "delivering" as const,
    deliveryId: delivery.deliveryId,
  };
  mockSuccessfulTurn();
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using _screen = await render(<ToastFixture />);

  bridge.listPendingDeliveries.mockResolvedValue([delivery]);
  bridge.getStatus.mockResolvedValue({
    supported: true,
    root: {
      status: "ready",
      recordingsDir: "/recordings",
      overrideDir: null,
      candidates: ["/recordings"],
      message: null,
    },
    activeArms: [deliveringArm],
  });
  await act(() => emit({ type: "arm-updated", arm: deliveringArm }));
  expect(sendTurn).not.toHaveBeenCalled();

  await expect
    .element(page.getByText("Sent Superwhisper recording", { exact: true }), { timeout: 5_000 })
    .toBeVisible();
  expect(sendTurn).toHaveBeenCalledOnce();
  expect(bridge.acknowledgeDelivery).toHaveBeenCalledWith({
    armId: delivery.armId,
    deliveryId: delivery.deliveryId,
  });
});

it("recovers a delivery while focused when every event about it was missed", async () => {
  using _draft = setupDraft();
  const { bridge, emit, root } = bridgeFixture();
  const delivery = deliveryFixture(target, "missed-every-event");
  const arm = { ...armFixture(target, delivery.armId), state: "bound" as const };
  const delivering = { ...arm, state: "delivering" as const, deliveryId: delivery.deliveryId };
  mockSuccessfulTurn();
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using _screen = await render(<ToastFixture />);
  await act(() => emit({ type: "arm-updated", arm }));
  let pending = [delivery];
  bridge.getStatus.mockImplementation(async () => {
    return { supported: true, root, activeArms: pending.map(() => delivering) };
  });
  bridge.listPendingDeliveries.mockImplementation(async () => pending);
  bridge.acknowledgeDelivery.mockImplementation(async () => {
    pending = [];
    return { acknowledged: true };
  });
  await expect.poll(() => pending, { timeout: 5_000 }).toEqual([]);
  await expect.poll(() => useSuperwhisperStore.getState().armsById).toEqual({});
  expect(sendTurn).toHaveBeenCalledOnce();
  expect(bridge.acknowledgeDelivery).toHaveBeenCalledOnce();
});

type AppModules = {
  readonly "/src/i18n/initializeI18n.ts": unknown;
  readonly "/src/composerDraftStore.ts": typeof import("../../composerDraftStore");
  readonly "/src/jones/superwhisper/dispatchSuperwhisperTranscript.ts": typeof import("./dispatchSuperwhisperTranscript");
};
/** The app's own modules in a new window, which knows only what storage kept, as after a reload. */
async function reloadedWindow() {
  const frame = document.body.appendChild(document.createElement("iframe"));
  const view = frame.contentWindow!;
  Object.assign(view, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshReg$: () => {},
    $RefreshSig$: () => (type: unknown) => type,
    // Nothing connects in there, so each send gives up on its environment at once.
    setTimeout: (run: () => void) => window.setTimeout(run),
  });
  const load = <K extends keyof AppModules>(path: K): Promise<AppModules[K]> =>
    Reflect.get(view, "eval")(`import(${JSON.stringify(location.origin + path)})`);
  await load("/src/i18n/initializeI18n.ts");
  const composer = await load("/src/composerDraftStore.ts");
  const { dispatchSuperwhisperTranscript } = await load(
    "/src/jones/superwhisper/dispatchSuperwhisperTranscript.ts",
  );
  const { bridge } = bridgeFixture();
  const options = { bridge, router: {} as never, sendTurn, respondToUserInput: respond };
  const drafts = composer.useComposerDraftStore.getState();
  return {
    bridge,
    prompt: () => drafts.getComposerDraft(draftId)?.prompt,
    type: (text: string) => {
      drafts.setPrompt(draftId, text);
      composer.flushComposerDraftStorage();
    },
    deliver: (delivery: SuperwhisperDeliveryPayload) =>
      void dispatchSuperwhisperTranscript(delivery, options),
    [Symbol.dispose]: () => frame.remove(),
  };
}

it.each([
  ["before it was sent", "Typed.\n\nA formatted recording."],
  ["after its send failed", "Typed.\n\nA formatted recording."],
  ["after an edit to it", "Typed.\n\nAn edited recording."],
])("a window reloaded %s adds the repeated transcript only once", async (when, kept) => {
  using _draft = setupDraft();
  flushComposerDraftStorage();
  const delivery = deliveryFixture(target, "reloaded");
  {
    using before = await reloadedWindow();
    const { acknowledgeDelivery } = before.bridge;
    acknowledgeDelivery.mockReturnValue(new Promise(() => {}));
    before.type("Typed.");
    before.deliver(delivery);
    expect(before.prompt()).toBe("Typed.\n\nA formatted recording.");
    if (when === "after its send failed") {
      await vi.waitFor(() => expect(acknowledgeDelivery).toHaveBeenCalled());
    }
    if (when === "after an edit to it") before.type(kept);
  }
  using after = await reloadedWindow();
  expect(after.prompt()).toBe(kept);
  after.deliver(delivery);
  await vi.waitFor(() => expect(after.bridge.acknowledgeDelivery).toHaveBeenCalledOnce());
  expect(after.prompt()).toBe(kept);
  expect(sendTurn).not.toHaveBeenCalled();
});

it.each([
  ["prepared", "Superwhisper recording kept in draft", /^Jones Code closed before it was sent\./],
  [
    "sent",
    "Superwhisper recording may not have been sent",
    /^Jones Code closed while sending it\./,
  ],
] as const)("after closing while a transcript is %s, says what became of it", async (...row) => {
  const [doing, title, description] = row;
  using _draft = setupDraft();
  mockSuccessfulTurn();
  const closed = Promise.withResolvers<never>();
  if (doing === "prepared") {
    vi.mocked(prepareSuperwhisperTurn).mockReturnValue(closed.promise);
  } else {
    sendTurn.mockImplementation(async ({ beforeDispatch }) => {
      await beforeDispatch?.({} as Parameters<NonNullable<typeof beforeDispatch>>[0]);
      return closed.promise;
    });
  }
  const { bridge, emit } = bridgeFixture();
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using screen = await render(<ToastFixture />);
  const delivery = deliveryFixture(target, `closed-${doing}`);
  await act(() => emit({ type: "delivery-ready", delivery }));
  expect(localStorage.getItem("jones.superwhisper.captures.v1")).not.toContain(delivery.text);
  await screen.rerender(null);
  await screen.rerender(<ToastFixture />);
  await expect.element(page.getByText(title, { exact: true })).toBeVisible();
  await expect.element(page.getByText(description)).toBeVisible();
  await page.getByRole("button", { name: "Dismiss notification" }).click();
  await act(() => closed.reject(new Error("Closed")));
  await vi.waitFor(() => expect(bridge.acknowledgeDelivery).toHaveBeenCalledOnce());
});

it("drops the clickable button when a toast's draft is discarded", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using _screen = await render(<ToastFixture />);
  const arm = { ...armFixture(target, "toast-discard"), state: "expired" as const, reason: null };
  await act(() => emit({ type: "arm-ended", arm }));
  await expect.element(page.getByRole("button", { name: "New draft" })).toBeVisible();
  await act(() => useComposerDraftStore.getState().clearDraftThread(draftId));
  await expect.element(page.getByRole("button", { name: "New draft" })).not.toBeInTheDocument();
  await expect.element(page.getByText("New draft", { exact: true })).toBeVisible();
});

it("shows a cancellable start immediately and ignores a late reply after retry", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  const first = armFixture(target, "first");
  const second = armFixture(target, "second");
  const pending = Promise.withResolvers<typeof first>();
  bridge.arm.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(second);
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using screen = await render(<Fixture />);
  const idle = screen.getByRole("button", { name: "Consume Superwhisper recording" });
  await idle.click();
  const starting = screen.getByRole("button", {
    name: "Starting Superwhisper capture. Click to cancel.",
  });
  await expect.element(starting).toHaveTextContent("Starting…");
  await expect.element(starting).toHaveAttribute("aria-pressed", "true");
  await expect.element(starting).toHaveClass("bg-destructive");
  await starting.click();
  await expect
    .element(screen.getByRole("button", { name: "Cancelling Superwhisper capture" }))
    .toBeDisabled();
  expect(bridge.arm).toHaveBeenCalledTimes(1);
  expect(bridge.cancel).not.toHaveBeenCalled();

  await act(() => emit({ type: "arm-updated", arm: first }));
  await expect.element(idle).toBeEnabled();
  expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith({ armId: first.armId });
  await idle.click();
  await act(() => pending.resolve(first));
  const waiting = screen.getByRole("button", {
    name: "Waiting for Superwhisper recording. Click to cancel.",
  });
  await expect.element(waiting).toHaveClass("bg-destructive");
  await waiting.click();
  expect(bridge.cancel).toHaveBeenLastCalledWith({ armId: second.armId });
  await expect.element(idle).toBeEnabled();
});

it("cancels an in-flight start as soon as the discarded draft's arm ID arrives", async () => {
  using _draft = setupDraft();
  const { bridge } = bridgeFixture();
  const arm = armFixture(target);
  const starting = Promise.withResolvers<typeof arm>();
  bridge.arm.mockReturnValueOnce(starting.promise);
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using screen = await render(<Fixture />);
  await screen.getByRole("button", { name: "Consume Superwhisper recording" }).click();
  await act(() => useComposerDraftStore.getState().clearDraftThread(draftId));
  expect(bridge.cancel).not.toHaveBeenCalled();
  await act(() => starting.resolve(arm));
  expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith({ armId: arm.armId });
  expect(useSuperwhisperStore.getState().armsById).toEqual({});
  expect(useSuperwhisperStore.getState().pendingByTarget).toEqual({});
});

it("can cancel from the desktop event even if setup has not returned", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  const active = { kind: "thread", threadId, environmentId: localId } as const;
  const arm = armFixture(active);
  const pending = Promise.withResolvers<typeof arm>();
  bridge.arm.mockReturnValueOnce(pending.promise);
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using screen = await render(
    <>
      <SuperwhisperCoordinator />
      <ComposerSuperwhisperButton target={active} compact />
      <ComposerSuperwhisperButton target={target} />
    </>,
  );
  const idle = screen.getByRole("button", { name: "Consume Superwhisper recording" });
  await idle.first().click();
  await expect.element(idle).toBeEnabled();
  await act(() => emit({ type: "arm-updated", arm }));
  await screen
    .getByRole("button", { name: "Waiting for Superwhisper recording. Click to cancel." })
    .click();
  expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith({ armId: arm.armId });
  await act(() => pending.resolve(arm));
  await expect.poll(() => idle.elements().length).toBe(2);
  await expect.element(idle.first()).toBeEnabled();
  await expect.element(idle.last()).toBeEnabled();
  expect(bridge.arm).toHaveBeenCalledTimes(1);
});

it("restores the action after a failed start and keeps a failed cancellation retryable", async () => {
  using _draft = setupDraft();
  const { bridge, root } = bridgeFixture();
  bridge.arm.mockRejectedValueOnce(new Error("Start failed"));
  bridge.cancel.mockRejectedValueOnce(new Error("Cancel failed"));
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using screen = await render(<Fixture />);
  const idle = screen.getByRole("button", { name: "Consume Superwhisper recording" });
  await idle.click();
  await expect.element(idle).toBeEnabled();
  await idle.click();
  const waiting = screen.getByRole("button", {
    name: "Waiting for Superwhisper recording. Click to cancel.",
  });
  bridge.getStatus.mockResolvedValueOnce({
    supported: true,
    root,
    activeArms: [armFixture(target)],
  });
  await waiting.click();
  await expect.element(waiting).toBeEnabled();
  await waiting.click();
  expect(bridge.cancel).toHaveBeenCalledTimes(2);
  await expect.element(idle).toBeEnabled();
});

it("tracks recording progress beside the composer and retains the empty sidebar draft after cancel", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  const arm = armFixture(target);
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using screen = await render(
    <ToastProvider timeout={0}>
      <Fixture />
    </ToastProvider>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Consume Superwhisper recording" }).click();
  await expect.element(row.getByText("Waiting…", { exact: true })).toBeVisible();
  await expect
    .element(row.getByText("Waiting for Superwhisper", { exact: true }).last())
    .toBeVisible();
  expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
    retained: true,
    promotedTo: null,
  });

  await act(() => emit({ type: "arm-updated", arm: { ...arm, state: "bound" } }));
  await expect
    .element(screen.getByRole("button", { name: "Superwhisper is recording. Click to cancel." }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Superwhisper is recording. Click to cancel." }))
    .toHaveClass("bg-destructive");
  await expect.element(row.getByText("Recording…", { exact: true })).toBeVisible();
  await act(() => emit({ type: "arm-updated", arm: { ...arm, state: "stabilizing" } }));
  await expect.element(row.getByText("Post-processing…", { exact: true })).toBeVisible();

  // A late write can invalidate the stable snapshot and resume recording.
  await act(() => emit({ type: "arm-updated", arm: { ...arm, state: "bound" } }));
  await expect.element(row.getByText("Recording…", { exact: true })).toBeVisible();
  await act(() => emit({ type: "arm-updated", arm: { ...arm, state: "stabilizing" } }));
  // Waiting for the full version can take 20 minutes, so it can still be stopped, and says so.
  await screen
    .getByRole("button", { name: "Waiting for the full transcript. Click to not send it." })
    .click();
  expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith({ armId: arm.armId });
  await expect.element(page.getByText("Transcript not sent", { exact: true })).toBeVisible();
  await expect
    .element(page.getByText("The recording is still in Superwhisper.", { exact: true }))
    .toBeVisible();
  await expect.element(row.getByText("New draft", { exact: true }).last()).toBeVisible();
  await expect.element(row.getByText("Post-processing…", { exact: true })).not.toBeInTheDocument();

  await act(() =>
    emit({ type: "arm-updated", arm: { ...arm, armId: "sending", state: "delivering" } }),
  );
  await expect
    .element(screen.getByRole("button", { name: "Sending Superwhisper recording" }))
    .toBeDisabled();
  await act(() => toggleSuperwhisperTarget(target));
  expect(bridge.cancel).toHaveBeenCalledOnce();
});

it("a window reloaded right after a cancel reports nothing lost", async () => {
  using _draft = setupDraft();
  const { bridge } = bridgeFixture();
  bridge.cancel.mockReturnValue(new Promise(() => {}));
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using screen = await render(<Fixture />);
  await screen.getByRole("button", { name: "Consume Superwhisper recording" }).click();
  expect(localStorage.getItem("jones.superwhisper.captures.v1")).toContain("arm-1");
  await screen
    .getByRole("button", { name: "Waiting for Superwhisper recording. Click to cancel." })
    .click();
  expect(localStorage.getItem("jones.superwhisper.captures.v1")).toBeNull();
});

it("reconciles active arms and pending deliveries when the window regains focus", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using screen = await render(<Fixture />);
  const idle = screen.getByRole("button", { name: "Consume Superwhisper recording" });
  await expect.element(idle).toBeEnabled();
  expect(bridge.getStatus).toHaveBeenCalledOnce();
  expect(bridge.listPendingDeliveries).toHaveBeenCalledOnce();
  await act(() => emit({ type: "arm-updated", arm: armFixture(target) }));
  await expect
    .element(
      screen.getByRole("button", { name: "Waiting for Superwhisper recording. Click to cancel." }),
    )
    .toBeEnabled();
  await act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await expect.element(idle).toBeEnabled();
  expect(bridge.getStatus).toHaveBeenCalledTimes(2);
  expect(bridge.listPendingDeliveries).toHaveBeenCalledTimes(2);
});

it("ignores a live delivery during cancel and a stale pending delivery after cancel", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  const delivery = deliveryFixture(target, "browser-cancel");
  const pending = Promise.withResolvers<ReadonlyArray<typeof delivery>>();
  const cancelling = Promise.withResolvers<Awaited<ReturnType<typeof bridge.cancel>>>();
  bridge.listPendingDeliveries.mockReturnValue(pending.promise);
  bridge.cancel.mockReturnValueOnce(cancelling.promise);
  const store = useComposerDraftStore.getState();
  store.setPrompt(draftId, "Original");
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using screen = await render(<Fixture />);
  await screen.getByRole("button", { name: "Consume Superwhisper recording" }).click();
  await screen
    .getByRole("button", { name: "Waiting for Superwhisper recording. Click to cancel." })
    .click();
  await act(() => emit({ type: "delivery-ready", delivery }));
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Original");
  await act(() => cancelling.resolve({ cancelled: true, arm: null }));
  await act(() => pending.resolve([delivery]));
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Original");
  expect(prepareSuperwhisperTurn).not.toHaveBeenCalled();
  expect(sendTurn).not.toHaveBeenCalled();
  expect(bridge.acknowledgeDelivery).not.toHaveBeenCalled();
});

it("replays a suppressed delivery when cancellation fails", async () => {
  using _draft = setupDraft();
  const { bridge, emit, root } = bridgeFixture();
  const delivery = deliveryFixture(target, "cancel-failed");
  const cancelling = Promise.withResolvers<Awaited<ReturnType<typeof bridge.cancel>>>();
  bridge.cancel.mockReturnValueOnce(cancelling.promise);
  mockSuccessfulTurn();
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using screen = await render(<Fixture />);
  await screen.getByRole("button", { name: "Consume Superwhisper recording" }).click();
  await screen
    .getByRole("button", { name: "Waiting for Superwhisper recording. Click to cancel." })
    .click();
  await act(() => emit({ type: "delivery-ready", delivery }));
  expect(prepareSuperwhisperTurn).not.toHaveBeenCalled();
  bridge.getStatus.mockResolvedValueOnce({
    supported: true,
    root,
    activeArms: [{ ...armFixture(target), state: "delivering", deliveryId: delivery.deliveryId }],
  });
  bridge.listPendingDeliveries.mockResolvedValueOnce([delivery]);
  await act(() => cancelling.reject(new Error("Cancel failed")));
  await expect.poll(() => bridge.acknowledgeDelivery.mock.calls.length).toBe(1);
  expect(bridge.getStatus).toHaveBeenCalledTimes(2);
  expect(bridge.listPendingDeliveries).toHaveBeenCalledTimes(2);
  expect(sendTurn).toHaveBeenCalledOnce();
  expect(sendTurn.mock.calls[0]?.[0].input.message.text).toBe(delivery.text);
});

it("keeps a cancelled delivery blocked across a coordinator remount during preparation", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  const delivery = deliveryFixture(target, "cancel-remount");
  const preparation = Promise.withResolvers<void>();
  mockSuccessfulTurn(preparation.promise);
  const store = useComposerDraftStore.getState();
  store.setPrompt(draftId, "Original");
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using screen = await render(<SuperwhisperCoordinator />);
  await act(() => emit({ type: "delivery-ready", delivery }));
  expect(prepareSuperwhisperTurn).toHaveBeenCalledOnce();
  await act(() => emit({ type: "arm-ended", arm: { ...armFixture(target), state: "cancelled" } }));
  await screen.rerender(null);
  await screen.rerender(<SuperwhisperCoordinator />);
  expect(bridge.onEvent).toHaveBeenCalledTimes(2);
  await act(() => preparation.resolve());
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Original");
  expect(sendTurn).not.toHaveBeenCalled();
  expect(bridge.acknowledgeDelivery).not.toHaveBeenCalled();
});

it("shows and cancels the promoted draft arm only in its matching thread environment", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using screen = await render(
    <>
      <SuperwhisperCoordinator />
      <ComposerSuperwhisperButton target={{ kind: "thread", environmentId: localId, threadId }} />
      <ComposerSuperwhisperButton target={{ kind: "thread", environmentId: remoteId, threadId }} />
    </>,
  );
  const store = useComposerDraftStore.getState();
  const arm = armFixture(target);
  await act(() => {
    store.retainDraftThread(draftId);
    emit({ type: "arm-updated", arm });
    store.markDraftThreadPromoting(draftId);
  });
  const waiting = screen.getByRole("button", {
    name: "Waiting for Superwhisper recording. Click to cancel.",
  });
  await expect.element(waiting).toBeEnabled();
  await act(() => store.finalizePromotedDraftThread(draftId));
  await expect.element(waiting).toBeEnabled();
  await act(() => useComposerDraftStore.setState({ promotedDraftRedirects: {} }));
  await expect
    .element(screen.getByRole("button", { name: "Consume Superwhisper recording" }))
    .toBeEnabled();
  await waiting.click();
  expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith({ armId: arm.armId });
  expect(bridge.arm).not.toHaveBeenCalled();
});

it.each(["discarded", "promoted", "delivering"] as const)(
  "cancels only a discarded recording when the draft is %s",
  async (transition) => {
    using _draft = setupDraft();
    const { bridge, emit } = bridgeFixture();
    using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
    await using screen = await render(<Fixture />);
    await screen.getByRole("button", { name: "Consume Superwhisper recording" }).click();
    const arm = armFixture(target);
    if (transition === "delivering") {
      await act(() => emit({ type: "arm-updated", arm: { ...arm, state: "delivering" } }));
    }
    const store = useComposerDraftStore.getState();
    await act(() => {
      if (transition === "promoted") {
        store.markDraftThreadPromoting(draftId);
        store.finalizePromotedDraftThread(draftId);
      } else {
        store.clearDraftThread(draftId);
      }
    });
    expect(store.getDraftSession(draftId)).toBeNull();
    if (transition === "discarded") {
      expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith({ armId: arm.armId });
      expect(useSuperwhisperStore.getState().armsById).toEqual({});
    } else {
      expect(bridge.cancel).not.toHaveBeenCalled();
      expect(useSuperwhisperStore.getState().armsById[arm.armId]?.target).toEqual(target);
    }
  },
);

it("delivers away from the draft route and deduplicates a native replay", async () => {
  using _draft = setupDraft();
  const { bridge, emit, root } = bridgeFixture();
  const delivery = deliveryFixture(target, "browser-replay");
  const arm = {
    ...armFixture(target),
    state: "delivering",
    deliveryId: delivery.deliveryId,
  } as const;
  const initialDeliveries = Promise.withResolvers<ReadonlyArray<typeof delivery>>();
  bridge.getStatus.mockResolvedValue({ supported: true, root, activeArms: [arm] });
  bridge.listPendingDeliveries.mockReturnValue(initialDeliveries.promise);
  mockSuccessfulTurn();
  const store = useComposerDraftStore.getState();
  store.retainDraftThread(draftId);
  store.setPrompt(draftId, "Live browser draft");
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using screen = await render(<Fixture />);
  await expect
    .element(screen.getByRole("button", { name: "Sending Superwhisper recording" }))
    .toBeDisabled();
  await act(() => emit({ type: "delivery-ready", delivery }));
  await expect.poll(() => bridge.acknowledgeDelivery.mock.calls.length).toBe(1);
  await act(() => initialDeliveries.resolve([delivery]));
  expect(sendTurn).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      environmentId: localId,
      input: expect.objectContaining({
        threadId,
        message: expect.objectContaining({ text: "Live browser draft\n\nA formatted recording." }),
      }),
    }),
  );
  expect(bridge.acknowledgeDelivery).toHaveBeenCalledExactlyOnceWith({
    armId: delivery.armId,
    deliveryId: delivery.deliveryId,
  });
  await expect.element(screen.getByTestId("sidebar-draft-row")).not.toBeInTheDocument();
});

it("omits the composer action without a desktop bridge", async () => {
  using _draft = setupDraft();
  using _bridge = stubGlobal("desktopBridge", undefined);
  await using screen = await render(<Fixture />);
  await expect
    .element(screen.getByRole("button", { name: "Consume Superwhisper recording" }))
    .not.toBeInTheDocument();
});

it("shows an empty draft immediately on click and keeps it visible after stepping away and cancelling", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  const arm = armFixture(target, "filtered-draft-arm");
  const pending = Promise.withResolvers<typeof arm>();
  bridge.arm.mockReturnValueOnce(pending.promise);
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using screen = await render(<Fixture routeDraftId={draftId} />);
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Consume Superwhisper recording" }).click();
  await expect.element(row.getByText("Starting…", { exact: true })).toBeVisible();
  await expect
    .element(row.getByText("Waiting for Superwhisper", { exact: true }).last())
    .toBeVisible();

  // Stepping off the draft route keeps the in-progress Superwhisper draft visible.
  await screen.rerender(<Fixture routeDraftId={null} />);
  await act(() => pending.resolve({ ...arm, state: "bound" }));
  await expect.element(row.getByText("Recording…", { exact: true })).toBeVisible();

  await act(() => emit({ type: "arm-updated", arm: { ...arm, state: "stabilizing" } }));
  await expect.element(row.getByText("Post-processing…", { exact: true })).toBeVisible();

  // Cancelling keeps the retained draft visible as a regular draft.
  await act(() => emit({ type: "arm-updated", arm: { ...arm, state: "bound" } }));
  await screen.getByRole("button", { name: "Superwhisper is recording. Click to cancel." }).click();
  await expect.element(row.getByText("New draft", { exact: true }).last()).toBeVisible();
});

it("lists an empty draft when an active Superwhisper arm arrives via event after stepping away", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  const arm = { ...armFixture(target, "event-draft-arm"), state: "bound" as const };
  using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
  await using screen = await render(<Fixture routeDraftId={null} />);
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).not.toBeInTheDocument();

  await act(() => emit({ type: "arm-updated", arm }));
  await expect.element(row.getByText("Recording…", { exact: true })).toBeVisible();
  expect(useComposerDraftStore.getState().getDraftSession(draftId)?.retained).toBe(true);
});

// Question cards

const START = 1_800_000_000_000;
type Question = OrchestrationV2UserInputQuestion;

const text = (id: string, extra: Partial<Question> = {}): Question => ({
  id,
  header: id,
  question: `What about ${id}?`,
  options: [],
  multiSelect: false,
  ...extra,
});
const choice = (id: string, extra: Partial<Question> = {}): Question =>
  text(id, {
    options: [
      { label: "Blue", description: "The calm one" },
      { label: "Green", description: "The loud one" },
    ],
    ...extra,
  });

let fixtureCount = 0;

function setupQuestions(
  questions: Question[],
  {
    questionTargets,
    capability = "live",
  }: { questionTargets?: boolean; capability?: "live" | "message" } = { questionTargets: true },
) {
  fixtureCount++;
  const threadId = ThreadId.make(`asks-${fixtureCount}`);
  const requestId = RuntimeRequestId.make(`request-${fixtureCount}`);
  const ref = scopeThreadRef(localId, threadId);
  const threadAtom = environmentThreadDetails.quietThreadAtom(ref) as never;
  const setRequestStatus = (status: "pending" | "resolved" | "cancelled") => {
    const projection = makeThreadProjectionFixture();
    const nodeId = NodeId.make(requestId);
    appAtomRegistry.set(threadAtom, {
      environmentId: localId,
      projection: {
        ...projection,
        thread: { ...projection.thread, id: threadId },
        runtimeRequests: [
          {
            id: requestId,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status,
            responseCapability:
              capability === "live"
                ? { type: "live", providerSessionId: ProviderSessionId.make("synthetic") }
                : { type: "message" },
            createdAt: projection.updatedAt,
            resolvedAt: null,
          },
        ],
        turnItems: [
          {
            id: TurnItemId.make(requestId),
            threadId,
            nodeId,
            ordinal: 0,
            type: "user_input_request",
            requestId,
            questions,
          },
        ],
      },
    } as never);
  };
  setRequestStatus("pending");
  respond.mockReset();
  respond.mockResolvedValue(AsyncResult.success(undefined));
  useSuperwhisperStore.getState().resetForTests();
  usePendingUserInputAnswers.setState({}, true);
  usePendingUserInputQuestionIndex.setState({}, true);
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  const recorder = bridgeFixture(questionTargets === undefined ? {} : { questionTargets });
  const global = stubGlobal("desktopBridge", { superwhisper: recorder.bridge });
  const target: SuperwhisperQuestionTarget = {
    kind: "question",
    environmentId: localId,
    threadId,
    requestId,
    questionId: questions[0]!.id,
  };
  let recordingId = String(fixtureCount);
  const armId = `arm-${recordingId}`;
  // Like the desktop, a status read reports the capture that is under way.
  let active: SuperwhisperArmStatus | null = null;
  const { getStatus } = recorder.bridge;
  const readStatus = getStatus.getMockImplementation()!;
  getStatus.mockImplementation(async () => ({
    ...(await readStatus()),
    activeArms: active ? [active] : [],
  }));
  recorder.bridge.cancel.mockImplementation(async () => {
    active = null;
    return { cancelled: true, arm: null };
  });
  recorder.bridge.acknowledgeDelivery.mockImplementation(async () => {
    active = null;
    return { acknowledged: true };
  });
  recorder.bridge.arm.mockImplementation(async (input) => {
    if (recorder.bridge.arm.mock.calls.length > 1) recordingId += "-next";
    active = {
      ...armFixture(input.target, `arm-${recordingId}`),
      armedAt: new Date(START).toISOString(),
    };
    return active;
  });
  const armState = (state: SuperwhisperArmState) => {
    active = { ...armFixture(active?.target ?? target, active?.armId ?? armId), state };
    const arm = active;
    return act(() => recorder.emit({ type: "arm-updated", arm }));
  };
  const answersKey = JSON.stringify([localId, threadId, requestId]);
  return {
    ...recorder,
    ref,
    requestId,
    target,
    armId,
    armState,
    setRequestStatus,
    answer: (questionId: string) =>
      usePendingUserInputAnswers.getState()[answersKey]?.[questionId]?.customAnswer,
    index: () => usePendingUserInputQuestionIndex.getState()[answersKey] ?? 0,
    draftPrompt: () => useComposerDraftStore.getState().getComposerDraft(ref)?.prompt ?? "",
    /** Delivers sentences, each spoken from the given second at five words a second. */
    deliver: async (
      sentences: ReadonlyArray<readonly [string, number]>,
      overrides: Partial<SuperwhisperDeliveryPayload> = {},
    ) => {
      const segments = sentences.flatMap(([sentence, from]) =>
        sentence.split(" ").map((word, index) => ({
          text: word,
          startMs: from * 1_000 + index * 200,
          endMs: from * 1_000 + index * 200 + 180,
        })),
      );
      const spoken = sentences.map(([sentence]) => sentence).join(" ");
      const delivery: SuperwhisperDeliveryPayload = {
        armId: active?.armId ?? armId,
        deliveryId: `delivery-${recordingId}`,
        target: active?.target ?? target,
        folderId: `folder-${recordingId}`,
        text: spoken,
        rawText: spoken,
        usedLlmResult: false,
        modeName: null,
        languageModelName: null,
        durationMs: 60_000,
        timeline: { recordingStartedAtMs: START, segments },
        recordingEndedAtMs: START + 60_000,
        ...overrides,
      };
      recorder.bridge.acknowledgeDelivery.mockClear();
      await armState("delivering");
      await act(() => recorder.emit({ type: "delivery-ready", delivery }));
      await vi.waitFor(() => expect(recorder.bridge.acknowledgeDelivery).toHaveBeenCalled());
      return delivery;
    },
    [Symbol.dispose]() {
      global[Symbol.dispose]();
      useSuperwhisperStore.getState().resetForTests();
      appAtomRegistry.set(threadAtom, null as never);
    },
  };
}
type QuestionFixture = ReturnType<typeof setupQuestions>;

function Card({ threadRef }: { threadRef: QuestionFixture["ref"] }) {
  const { environmentId, threadId } = threadRef;
  const thread = useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef));
  const requests = usePendingThreadRequests({
    environmentId,
    activeThreadId: threadId,
    serverProjection: thread?.projection ?? null,
    pendingRequests: thread ? derivePendingThreadRequests(thread.projection) : null,
    supportsQuestionAttachments: true,
    composerDraftTarget: threadRef,
    setComposerDraftPrompt: (target, prompt) =>
      useComposerDraftStore.getState().setPrompt(target, prompt),
    setThreadError: () => {},
  });
  const drafts = usePendingUserInputDraft({
    environmentId,
    activeThreadId: threadId,
    activePendingUserInput: requests.activePendingUserInput,
    supportsQuestionAttachments: true,
  });
  return (
    <ComposerSurface.Shell>
      <ComposerBanner.Attachment>
        <ComposerBanner.Root>
          <ComposerPendingUserInputPanel
            pendingUserInputs={requests.pendingUserInputs}
            cwd="/synthetic"
            threadRef={threadRef}
            respondingRequestIds={requests.respondingRequestIds}
            answers={drafts.activePendingDraftAnswers}
            questionIndex={drafts.activePendingQuestionIndex}
            onToggleOption={requests.onSelectActivePendingUserInputOption}
            onChangeCustomAnswer={requests.onChangeActivePendingUserInputCustomAnswer}
            onPrevious={requests.onPreviousActivePendingUserInputQuestion}
            onSelectQuestion={requests.onSelectActivePendingUserInputQuestion}
            onAdvance={requests.onAdvanceActivePendingUserInput}
            onDismiss={requests.onDismissUserInput}
            attachmentCapabilities={{
              supportsQuestionAttachments: true,
              attachmentUploadsCapabilityKnown: true,
              supportsAttachmentUploads: true,
              maxFileAttachmentBytes: null,
            }}
          />
        </ComposerBanner.Root>
      </ComposerBanner.Attachment>
    </ComposerSurface.Shell>
  );
}

const questionApp = (fixture: QuestionFixture, card = true, coordinatorKey = 0) => (
  <RegistryContext.Provider value={appAtomRegistry}>
    <ToastProvider timeout={0}>
      <SuperwhisperCoordinator key={coordinatorKey} />
      {card ? <Card threadRef={fixture.ref} /> : null}
    </ToastProvider>
  </RegistryContext.Provider>
);

const recorderButton = () => document.querySelector<HTMLButtonElement>("[data-question-capture]");
const captureStatus = () =>
  document.querySelector('[data-slot="question-capture-status"]')?.textContent ?? "";
const sendButton = () =>
  [...document.querySelectorAll("button")].find((entry) =>
    /^(Send|Continue|Sending…)$/.test(entry.textContent ?? ""),
  )!;
const answerBox = () =>
  document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your answer"]')!;

const goTo = (number: number) =>
  act(() =>
    document
      .querySelector<HTMLButtonElement>(`button[aria-label^="Question ${number} of"]`)!
      .click(),
  );
async function pressAt(seconds: number) {
  await vi.waitFor(() => expect(recorderButton()).not.toBeNull());
  using _now = vi.spyOn(Date, "now").mockReturnValue(START + seconds * 1_000);
  await act(() => recorderButton()!.click());
}
async function pick(label: string) {
  const option = [...document.querySelectorAll("button")].find((entry) =>
    entry.textContent?.startsWith(label),
  )!;
  await act(() => option.click());
}

describe("question cards", () => {
  it("records one question, fills it, and moves to the next without sending", async () => {
    using fixture = setupQuestions([text("color"), text("size")]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    expect(fixture.bridge.arm).toHaveBeenCalledExactlyOnceWith({
      target: expect.objectContaining({ kind: "question", questionId: "color" }),
      modeProfile: "auto",
    });
    await fixture.armState("bound");
    expect(recorderButton()!.dataset.questionCapture).toBe("current");
    expect(captureStatus()).toContain("Still to answer: 2.");
    await fixture.deliver([["Use the blue one.", 0]]);
    expect(fixture.answer("color")).toBe("Use the blue one.");
    expect(respond).not.toHaveBeenCalled();
    expect(fixture.index()).toBe(1);
    await expect.element(page.getByText("Added to question 1. 1 question left.")).toBeVisible();
    expect(captureStatus()).toBe("");
  });

  it("answers two questions from one recording and sends exactly once", async () => {
    using fixture = setupQuestions([text("color"), text("size")]);
    await using _screen = await render(questionApp(fixture));
    expect(sendButton().disabled).toBe(true);
    await pressAt(0);
    await fixture.armState("bound");
    // The recording is the answer, so Continue works before its text exists.
    await act(() => sendButton().click());
    expect(fixture.index()).toBe(1);
    expect(recorderButton()!.dataset.questionCapture).toBe("available");
    expect(recorderButton()!.ariaLabel).toBe("Answer this one from here");
    await pressAt(5);
    expect(fixture.bridge.arm).toHaveBeenCalledTimes(1);
    expect(captureStatus()).toContain("Answers questions 1 and 2.");
    expect(captureStatus()).toContain("Sends when the recording arrives.");
    expect(document.querySelectorAll("[data-question-covered]")).toHaveLength(2);
    await expect
      .element(page.getByRole("button", { name: "Question 1 of 2, in the current recording" }))
      .toBeVisible();
    const delivery = await fixture.deliver([
      ["Use the blue one.", 1],
      ["Keep it small.", 5.4],
    ]);
    await act(() => fixture.emit({ type: "delivery-ready", delivery }));
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          answers: { color: "Use the blue one.", size: "Keep it small." },
        }),
      }),
    );
    await expect.element(page.getByText("Sent Superwhisper recording")).toBeVisible();
  });

  it("holds a request that still has unanswered questions, leaving the filled ones editable", async () => {
    using fixture = setupQuestions(["one", "two", "three", "four", "five"].map((id) => text(id)));
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await fixture.armState("bound");
    await goTo(2);
    await pressAt(5);
    await fixture.deliver([
      ["First answer.", 1],
      ["Second answer.", 5.4],
    ]);
    expect(respond).not.toHaveBeenCalled();
    await expect
      .element(page.getByText("Added to questions 1 and 2. 3 questions left."))
      .toBeVisible();
    expect(fixture.index()).toBe(2);
    await goTo(2);
    expect(answerBox().value).toBe("Second answer.");
    expect(answerBox().disabled).toBe(false);
  });

  it("holds for an optional question nobody touched", async () => {
    using fixture = setupQuestions([text("color"), text("notes", { required: false })]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await fixture.deliver([["Blue.", 1]]);
    expect(respond).not.toHaveBeenCalled();
    expect(fixture.index()).toBe(1);
    // A manual Send still accepts it, as before.
    await act(() => sendButton().click());
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("holds while an attachment is still being prepared", async () => {
    using fixture = setupQuestions([text("color")]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    const attachments = questionAttachmentDraftId(
      localId,
      fixture.ref.threadId,
      fixture.requestId,
      "color",
    );
    await act(() => changeQuestionAttachmentPreparation(attachments, 1));
    await fixture.deliver([["Blue.", 1]]);
    expect(respond).not.toHaveBeenCalled();
    expect(fixture.answer("color")).toBe("Blue.");
    await act(() => changeQuestionAttachmentPreparation(attachments, -1));
  });

  it("stores a choice made during the recording and lets its arrival send", async () => {
    using fixture = setupQuestions([text("color"), choice("shade")]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await fixture.armState("bound");
    await goTo(1);
    await act(() =>
      usePendingUserInputAnswers.setState({
        [JSON.stringify([localId, fixture.ref.threadId, fixture.requestId])]: {
          color: { customAnswer: "Typed first." },
        },
      }),
    );
    await goTo(2);
    await pick("Green");
    expect(respond).not.toHaveBeenCalled();
    expect(sendButton().ariaDisabled).toBe("true");
    await act(() => sendButton().click());
    answerBox().focus();
    await act(() =>
      answerBox().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(respond).not.toHaveBeenCalled();
    expect(sendButton().getAttribute("aria-describedby")).toBe(
      document.querySelector('[data-slot="question-capture-status"]')!.id,
    );
    await fixture.deliver([["Then spoken.", 1]]);
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          answers: { color: "Typed first.\n\nThen spoken.", shade: "Green" },
        }),
      }),
    );
  });

  it.each([
    ["message", { selectedOptionValues: ["Green"], customAnswer: "Only on Friday." }],
    ["live", { customAnswer: "Only on Friday." }],
  ] as const)("treats a choice in a %s request as typing does", async (capability, expected) => {
    using fixture = setupQuestions([choice("shade"), text("size")], {
      questionTargets: true,
      capability,
    });
    await using _screen = await render(questionApp(fixture));
    await pick("Green");
    await goTo(1);
    await pressAt(0);
    await fixture.deliver([["Only on Friday.", 1]]);
    const key = JSON.stringify([localId, fixture.ref.threadId, fixture.requestId]);
    expect(usePendingUserInputAnswers.getState()[key]?.shade).toMatchObject(expected);
    expect(usePendingUserInputAnswers.getState()[key]?.shade?.selectedOptionValues ?? []).toEqual(
      "selectedOptionValues" in expected ? expected.selectedOptionValues : [],
    );
  });

  it("takes back the latest question, then cancels", async () => {
    using fixture = setupQuestions([text("color"), text("size")]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await fixture.armState("bound");
    await goTo(2);
    await pressAt(5);
    await pressAt(6);
    expect(recorderButton()!.dataset.questionCapture).toBe("available");
    expect(fixture.bridge.cancel).not.toHaveBeenCalled();
    await goTo(1);
    expect(recorderButton()!.dataset.questionCapture).toBe("current");
    await pressAt(7);
    expect(fixture.bridge.cancel).toHaveBeenCalledExactlyOnceWith({ armId: fixture.armId });
    expect(recorderButton()!.dataset.questionCapture).toBe("idle");
    expect(useQuestionMarks.getState().entries).toEqual({});
    expect(captureStatus()).toBe("");
  });

  it("offers no new question once the recording has ended", async () => {
    using fixture = setupQuestions([text("color"), text("size")]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await fixture.armState("stabilizing");
    await goTo(2);
    expect(recorderButton()!.disabled).toBe(true);
    await goTo(1);
    expect(recorderButton()!.ariaLabel).toBe(
      "Waiting for the full transcript. Click to not send it.",
    );
    await act(() => recorderButton()!.click());
    expect(fixture.bridge.cancel).toHaveBeenCalledExactlyOnceWith({ armId: fixture.armId });
    await expect.element(page.getByText("Transcript not sent", { exact: true })).toBeVisible();
    expect(recorderButton()!.dataset.questionCapture).toBe("idle");
  });

  it("says when a reload interrupted an answer whose question is gone", async () => {
    using fixture = setupQuestions([text("color")]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    const delivery = `delivery-${fixtureCount}`;
    recordDeliveryStep(
      { armId: fixture.armId, deliveryId: delivery, target: fixture.target },
      "sending",
    );
    useSuperwhisperStore.getState().recordAutoSentFolder(`folder-${fixtureCount}`, delivery);
    await act(() => fixture.setRequestStatus("resolved"));
    await fixture.deliver([["Blue.", 1]]);
    await expect
      .element(page.getByText("Superwhisper recording may not have been sent"))
      .toBeVisible();
    expect(fixture.draftPrompt()).toBe("");
    expect(respond).not.toHaveBeenCalled();
  });

  it.each(["resolved", "cancelled"] as const)(
    "keeps the recording in the draft when the request is %s meanwhile",
    async (status) => {
      using fixture = setupQuestions([text("color")]);
      useComposerDraftStore.getState().setPrompt(fixture.ref, "Already typing.");
      await using _screen = await render(questionApp(fixture));
      await pressAt(0);
      await act(() => fixture.setRequestStatus(status));
      const delivery = await fixture.deliver([["Use blue.", 1]]);
      expect(respond).not.toHaveBeenCalled();
      expect(fixture.draftPrompt()).toBe("Already typing.\n\nUse blue.");
      await expect.element(page.getByText("Superwhisper recording kept in draft")).toBeVisible();
      await act(() => fixture.emit({ type: "delivery-ready", delivery }));
      expect(fixture.draftPrompt()).toBe("Already typing.\n\nUse blue.");
    },
  );

  it("sends from another page, with the card closed", async () => {
    using fixture = setupQuestions([text("color"), text("size")]);
    await using screen = await render(questionApp(fixture));
    await pressAt(0);
    await fixture.armState("bound");
    await goTo(2);
    await pressAt(5);
    await screen.rerender(questionApp(fixture, false));
    await fixture.deliver([
      ["Blue.", 1],
      ["Small.", 5.4],
    ]);
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({ answers: { color: "Blue.", size: "Small." } }),
      }),
    );
  });

  it("keeps the marks through a reload, and fills a repeated delivery once", async () => {
    using fixture = setupQuestions([text("color"), text("size"), text("date")]);
    await using screen = await render(questionApp(fixture));
    await pressAt(0);
    await fixture.armState("bound");
    await goTo(2);
    await pressAt(5);
    await act(() => rehydrateQuestionMarksForTests());
    await screen.rerender(questionApp(fixture, true, 1));
    await vi.waitFor(() => expect(captureStatus()).toContain("Answers questions 1 and 2."));
    const delivery = await fixture.deliver([
      ["Blue.", 1],
      ["Small.", 5.4],
    ]);
    expect(fixture.answer("color")).toBe("Blue.");
    expect(fixture.answer("size")).toBe("Small.");
    await act(() => fixture.emit({ type: "delivery-ready", delivery }));
    expect(fixture.answer("size")).toBe("Small.");
  });

  it("keeps the answers and shows the error when sending fails", async () => {
    using fixture = setupQuestions([text("color")]);
    await using _screen = await render(questionApp(fixture));
    respond.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Synthetic failure"))));
    await pressAt(0);
    await fixture.deliver([["Blue.", 1]]);
    await expect
      .element(page.getByText("Couldn't send your answers. They're still filled in."))
      .toBeVisible();
    await expect.element(page.getByText("Synthetic failure")).toBeVisible();
    expect(answerBox().value).toBe("Blue.");
    expect(sendButton().ariaDisabled).toBe("false");
  });

  it("waits for Send when a shared recording completes both required answers", async () => {
    using fixture = setupQuestions([text("color"), text("size")]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await goTo(2);
    await pressAt(5);
    await fixture.deliver([["Blue and small.", 1]], { timeline: null });
    expect(fixture.answer("color")).toBe("Blue and small.");
    expect(fixture.answer("size")).toBe("Blue and small.");
    expect(respond).not.toHaveBeenCalled();
    await expect
      .element(page.getByText("The recording couldn't be split, so each question has all of it."))
      .toBeVisible();
    expect(answerBox().disabled).toBe(false);
    await act(() => sendButton().click());
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["two questions share one span", 0.5, {}],
    [
      "neither transcript matches the timings",
      5,
      { text: "A different answer.", rawText: "Something else." },
    ],
  ] as const)("holds timed answers when %s", async (_reason, secondPress, overrides) => {
    using fixture = setupQuestions([text("color"), text("size")]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await goTo(2);
    await pressAt(secondPress);
    await fixture.deliver(
      [
        ["Blue.", 1],
        ["Small.", 6],
      ],
      overrides,
    );
    expect(fixture.answer("color")).toContain("Blue.");
    expect(fixture.answer("size")).toContain("Small.");
    expect(respond).not.toHaveBeenCalled();
  });

  it("keeps a shared recording for review when a later verified answer completes the request", async () => {
    using fixture = setupQuestions([text("color"), text("size"), text("date")]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await goTo(2);
    await pressAt(5);
    await fixture.deliver([["Blue and small.", 1]], { timeline: null });
    expect(fixture.answer("date")).toBeUndefined();
    expect(respond).not.toHaveBeenCalled();
    await pressAt(10);
    await fixture.deliver([["Friday.", 11]]);
    expect(fixture.answer("date")).toBe("Friday.");
    expect(fixture.answer("color")).toBe("Blue and small.");
    expect(fixture.answer("size")).toBe("Blue and small.");
    expect(respond).not.toHaveBeenCalled();
  });

  it("does not submit shared answers when the last choice is picked", async () => {
    using fixture = setupQuestions([
      text("color"),
      text("size"),
      choice("shade", { allowCustomAnswer: false }),
    ]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await goTo(2);
    await pressAt(5);
    await fixture.deliver([["Blue and small.", 1]], { timeline: null });
    expect(fixture.answer("shade")).toBeUndefined();
    await pick("Green");
    expect(respond).not.toHaveBeenCalled();
    await act(() => sendButton().click());
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("keeps a vanished question's words in the draft without sending the surviving answer", async () => {
    const questions = [text("color"), text("size")];
    using fixture = setupQuestions(questions);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await goTo(2);
    await pressAt(5);
    questions.pop();
    await act(() => fixture.setRequestStatus("pending"));
    await fixture.deliver([
      ["Blue.", 1],
      ["Small.", 6],
    ]);
    expect(fixture.answer("color")).toBe("Blue.");
    expect(fixture.draftPrompt()).toBe("Small.");
    expect(respond).not.toHaveBeenCalled();
  });

  it("holds the original question's answer when the recording marks are missing", async () => {
    using fixture = setupQuestions([text("color")]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await act(() => useQuestionMarks.setState({ entries: {} }));
    await fixture.deliver([["Blue.", 1]]);
    expect(fixture.answer("color")).toBe("Blue.");
    expect(respond).not.toHaveBeenCalled();
  });

  it("holds an answered question that was pressed but got no words", async () => {
    using fixture = setupQuestions([text("color"), text("size")]);
    await using _screen = await render(questionApp(fixture));
    await goTo(2);
    await page.getByRole("textbox", { name: "Your answer" }).fill("Large");
    await goTo(1);
    await pressAt(0);
    await goTo(2);
    await pressAt(5);
    await fixture.deliver([["Blue.", 1]]);
    expect(fixture.answer("color")).toBe("Blue.");
    expect(fixture.answer("size")).toBe("Large");
    expect(respond).not.toHaveBeenCalled();
  });

  it("still sends by itself after a pressed question got no words the first time", async () => {
    using fixture = setupQuestions([text("color"), text("size")]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await goTo(2);
    await pressAt(5);
    await fixture.deliver([["Blue.", 1]]);
    expect(respond).not.toHaveBeenCalled();
    await pressAt(10);
    await fixture.deliver([["Small.", 11]]);
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({ answers: { color: "Blue.", size: "Small." } }),
      }),
    );
  });

  it("can cancel the recording from a question that takes only a choice", async () => {
    using fixture = setupQuestions([text("color"), choice("shade", { allowCustomAnswer: false })]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await goTo(2);
    await page.getByRole("button", { name: "Cancel recording" }).click();
    expect(fixture.bridge.cancel).toHaveBeenCalledExactlyOnceWith({ armId: fixture.armId });
  });

  it("sends one verified answer once without needing word timings", async () => {
    using fixture = setupQuestions([text("color")]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await fixture.deliver([["Blue.", 1]], { timeline: null });
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ input: expect.objectContaining({ answers: { color: "Blue." } }) }),
    );
  });

  it("gives every covered question the recording when it cannot be split", async () => {
    using fixture = setupQuestions([text("color"), text("size"), text("date")]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await fixture.armState("bound");
    await goTo(2);
    await pressAt(5);
    await fixture.deliver([["Blue and small.", 1]], { timeline: null });
    expect(fixture.answer("color")).toBe("Blue and small.");
    expect(fixture.answer("size")).toBe("Blue and small.");
    await expect
      .element(page.getByText("The recording couldn't be split, so each question has all of it."))
      .toBeVisible();
  });

  it("warns about an empty recording and frees the card", async () => {
    using fixture = setupQuestions([text("color")]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await fixture.deliver([["Blue.", 1]], { text: "  " });
    expect(fixture.answer("color")).toBeUndefined();
    expect(respond).not.toHaveBeenCalled();
    await expect.element(page.getByText("Superwhisper returned an empty transcript")).toBeVisible();
    expect(captureStatus()).toBe("");
  });

  it.each([{ questionTargets: false }, {}])(
    "hides the button from a desktop that cannot record for a question: %o",
    async (capabilities) => {
      using fixture = setupQuestions([text("color")], capabilities);
      await using _screen = await render(questionApp(fixture));
      await vi.waitFor(() => expect(useSuperwhisperStore.getState().supported).toBe(true));
      expect(recorderButton()).toBeNull();
      await expect
        .element(page.getByRole("button", { name: "Attach files to answer" }))
        .toBeVisible();
    },
  );

  it("shows no button on a question without a written answer", async () => {
    using fixture = setupQuestions([text("color"), choice("shade", { allowCustomAnswer: false })]);
    await using _screen = await render(questionApp(fixture));
    await pressAt(0);
    await goTo(2);
    expect(recorderButton()).toBeNull();
    expect(captureStatus()).toContain("Still to answer: 2.");
  });

  it("arms and sends once through the shared recorder while the request is popped out", async () => {
    using fixture = setupQuestions([text("color")]);
    await using _screen = await render(questionApp(fixture));
    const key = answerDraftKey(localId, fixture.ref.threadId, fixture.requestId);
    try {
      getAnswerDraftStore().claimLease(key, "popout", { force: true });
      await pressAt(0);
      await vi.waitFor(() => expect(fixture.bridge.arm).toHaveBeenCalledTimes(1));
      expect(Object.values(useQuestionMarks.getState().entries)[0]?.marks).toEqual([
        { questionId: "color", pressedAt: START },
      ]);
      await vi.waitFor(() =>
        expect(
          useQuestionCaptures.getState().captures[getSuperwhisperTargetKey(fixture.target)],
        ).toEqual({
          phase: "armed",
          marks: [{ questionId: "color", pressedAt: START }],
        }),
      );
      await fixture.deliver([["Blue.", 1]]);
      expect(respond).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          input: expect.objectContaining({ answers: { color: "Blue." } }),
        }),
      );
    } finally {
      getAnswerDraftStore().remove(key);
    }
  });

  it("keeps typed text clear of both icons on a narrow card", async () => {
    using fixture = setupQuestions([text("color"), text("size")]);
    const container = document.createElement("div");
    container.style.width = "320px";
    await using _screen = await render(questionApp(fixture), { container });
    await pressAt(0);
    await fixture.armState("bound");
    const field = answerBox();
    const icons = recorderButton()!.closest<HTMLElement>("div.absolute")!;
    const textEnd =
      field.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(field).paddingRight);
    expect(textEnd).toBeLessThanOrEqual(icons.getBoundingClientRect().left);
    expect(container.scrollWidth).toBeLessThanOrEqual(320);
  });

  it.each([
    ["de", "Beantwortet die Fragen 1 und 2.", "Wird gesendet, sobald die Aufnahme da ist."],
    ["pl", "Odpowiada na pytania 1 i 2.", "Zostanie wysłane, gdy dotrze nagranie."],
    ["ja", "質問 1、2 に回答します。", "録音が届くと送信されます。"],
  ])("names the covered questions in %s", async (locale, covers, sends) => {
    using fixture = setupQuestions([text("color"), text("size")]);
    await using _screen = await render(questionApp(fixture), { locale });
    await pressAt(0);
    await fixture.armState("bound");
    await act(() =>
      document.querySelectorAll<HTMLButtonElement>("[aria-current] + button")[0]!.click(),
    );
    await pressAt(5);
    expect(captureStatus()).toContain(covers);
    expect(captureStatus()).toContain(sends);
  });
});

function LateTranscriptFixture() {
  return (
    <ComposerSurface.Shell>
      <ComposerBannerStack items={useLateTranscriptBanners(draftId)} />
    </ComposerSurface.Shell>
  );
}

it.each([
  { action: "Send alone", draft: "Message B", sent: true },
  { action: "Insert into draft", draft: "Message B\n\nA formatted recording.", sent: false },
  { action: "Discard", draft: "Message B", sent: false },
])("offers $action for a recording that arrived late", async ({ action, draft, sent }) => {
  using _draft = setupDraft();
  mockSuccessfulTurn();
  const store = useComposerDraftStore.getState();
  store.setPrompt(draftId, "Message B");
  const delivery = deliveryFixture(target, `late-${action}`);
  holdLateTranscript(delivery, draftId);
  await using _screen = await render(<LateTranscriptFixture />);
  await expect
    .element(page.getByText("Late Superwhisper recording from an earlier message"))
    .toBeVisible();
  await expect.element(page.getByText(delivery.text)).toBeVisible();
  const button = page.getByRole("button", { name: action });
  await button.click();
  await expect.element(button).not.toBeInTheDocument();
  expect(useLateTranscripts.getState().entries).toEqual([]);
  expect(sendTurn).toHaveBeenCalledTimes(sent ? 1 : 0);
  if (sent) expect(sendTurn.mock.calls[0]![0].input.message.text).toBe(delivery.text);
  const ref = scopeThreadRef(localId, threadId);
  expect((store.getComposerDraft(sent ? ref : draftId) ?? { prompt: null }).prompt).toBe(draft);
});
