/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ThreadId,
  type DesktopSuperwhisperBridge,
  type SuperwhisperTarget,
} from "@t3tools/contracts";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { createRef, useState, type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render, stubGlobal } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../../components/ComposerPromptEditorTiptap";
import { SidebarDraftBlock, useSidebarDrafts } from "../../components/sidebar/SidebarDraftBlock";
import { ToastProvider } from "../../components/ui/toast";
import { environmentThreadShells } from "../../state/threads";
import { makeThreadFixture } from "../../test-fixtures";
import type { usePendingTurn } from "../pendingSends/usePendingTurn";
import { ComposerSuperwhisperButton } from "./ComposerSuperwhisperButton";
import { SuperwhisperCoordinator } from "./SuperwhisperCoordinator";
import { prepareSuperwhisperTurn } from "./prepareSuperwhisperTurn";
import { useSuperwhisperStore } from "./superwhisperStore";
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

it.each(["expired", "held"] as const)(
  "keeps the %s reason alongside the draft link",
  async (state) => {
    using _draft = setupDraft();
    const { bridge, emit } = bridgeFixture();
    using _bridge = stubGlobal("desktopBridge", { superwhisper: bridge });
    await using _screen = await render(<ToastFixture />);
    const arm = { ...armFixture(target, `toast-${state}`), state, reason: "Recording unavailable" };
    await act(() => emit({ type: "arm-ended", arm }));
    await expect.element(page.getByText("Recording unavailable")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "New draft" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Open draft" })).not.toBeInTheDocument();
  },
);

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
  await using screen = await render(<Fixture />);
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
  await screen
    .getByRole("button", { name: "Superwhisper is post-processing. Click to cancel." })
    .click();
  expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith({ armId: arm.armId });
  await expect.element(row.getByText("New draft", { exact: true }).last()).toBeVisible();
  await expect.element(row.getByText("Waiting…", { exact: true })).not.toBeInTheDocument();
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
  await screen
    .getByRole("button", { name: "Superwhisper is post-processing. Click to cancel." })
    .click();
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

const threadTarget = (threadId: string): SuperwhisperTarget => ({
  kind: "thread",
  environmentId: localId,
  threadId,
});
const enterTarget = threadTarget("superwhisper-enter");

type Detect = NonNullable<DesktopSuperwhisperBridge["detectRecording"]>;

function setupEnter(detectRecording?: Detect) {
  useSuperwhisperStore.getState().resetForTests();
  useSuperwhisperStore.setState({ supported: true });
  const { bridge } = bridgeFixture();
  const stub = stubGlobal("desktopBridge", {
    superwhisper: { ...bridge, ...(detectRecording ? { detectRecording } : {}) },
  });
  return {
    bridge,
    [Symbol.dispose]() {
      stub[Symbol.dispose]();
      useSuperwhisperStore.getState().resetForTests();
    },
  };
}

const recordingCheck = () => vi.fn<Detect>(async () => ({ available: true }));
const idleCheck = () => vi.fn<Detect>(async () => ({ available: false }));

/** The real editor and button. `onEnter` stands in for Send and Resume. */
function EnterComposer({
  captureTarget = enterTarget,
  initialPrompt = "",
  disabled = false,
  onEnter,
}: {
  captureTarget?: SuperwhisperTarget;
  initialPrompt?: string;
  disabled?: boolean;
  onEnter?: (key: string) => void;
}) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const [editorRef] = useState(() => createRef<ComposerPromptEditorHandle>());
  return (
    <form onSubmit={(event) => event.preventDefault()}>
      <ComposerPromptEditorTiptap
        editorRef={editorRef}
        value={prompt}
        cursor={0}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={(next) => setPrompt(next)}
        onCommandKeyDown={(key) => {
          if (key !== "Enter") return false;
          onEnter?.(key);
          return true;
        }}
        onPaste={() => {}}
      />
      <ComposerSuperwhisperButton
        target={captureTarget}
        disabled={disabled}
        canCaptureOnEnter={() => prompt.trim().length === 0}
      />
    </form>
  );
}

const editor = () => page.getByTestId("composer-editor");
const waitingButton = () =>
  page.getByRole("button", { name: "Waiting for Superwhisper recording. Click to cancel." });

async function pressEnterInEditor() {
  await userEvent.click(editor());
  await userEvent.keyboard("{Enter}");
}

async function pressEnterUnfocused() {
  await act(() => (document.activeElement as HTMLElement | null)?.blur());
  expect(document.activeElement).toBe(document.body);
  await userEvent.keyboard("{Enter}");
}

function pressOn(element: Element, init: KeyboardEventInit) {
  element.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      bubbles: true,
      cancelable: true,
      ...init,
    }),
  );
}

it("arms the thread from the empty composer and never cancels it", async () => {
  const detect = recordingCheck();
  using fixture = setupEnter(detect);
  const onEnter = vi.fn();
  await using _screen = await render(<EnterComposer onEnter={onEnter} />);
  await pressEnterInEditor();
  await expect.element(waitingButton()).toBeVisible();
  expect(fixture.bridge.arm).toHaveBeenCalledExactlyOnceWith({
    target: enterTarget,
    modeProfile: "auto",
  });

  await userEvent.keyboard("{Enter}");
  await pressEnterUnfocused();
  await expect.element(waitingButton()).toBeVisible();
  expect(fixture.bridge.arm).toHaveBeenCalledOnce();
  expect(fixture.bridge.cancel).not.toHaveBeenCalled();
  expect(detect).toHaveBeenCalledOnce();
  expect(onEnter).not.toHaveBeenCalled();
});

it("does not cancel a capture that is still starting", async () => {
  using fixture = setupEnter(recordingCheck());
  const starting = Promise.withResolvers<ReturnType<typeof armFixture>>();
  fixture.bridge.arm.mockReturnValueOnce(starting.promise);
  await using _screen = await render(<EnterComposer />);
  await pressEnterInEditor();
  await expect
    .element(page.getByRole("button", { name: "Starting Superwhisper capture. Click to cancel." }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await act(() => starting.resolve(armFixture(enterTarget)));
  await expect.element(waitingButton()).toBeVisible();
  expect(fixture.bridge.cancel).not.toHaveBeenCalled();
});

it.each([
  ["nothing is recording", idleCheck],
  ["the check fails", () => vi.fn<Detect>(async () => Promise.reject(new Error("Unreadable")))],
  ["the check stalls", () => vi.fn<Detect>(() => new Promise(() => {}))],
])("keeps the composer's own Enter action when %s", async (_case, makeDetect) => {
  const detect = makeDetect();
  using fixture = setupEnter(detect);
  const onEnter = vi.fn();
  await using _screen = await render(<EnterComposer onEnter={onEnter} />);
  await pressEnterInEditor();
  await expect.poll(() => onEnter.mock.calls.length, { timeout: 5_000 }).toBe(1);
  expect(detect).toHaveBeenCalledOnce();
  expect(fixture.bridge.arm).not.toHaveBeenCalled();
});

it("leaves Enter alone on a desktop that cannot report recordings", async () => {
  using fixture = setupEnter();
  const onEnter = vi.fn();
  await using _screen = await render(<EnterComposer onEnter={onEnter} />);
  await pressEnterInEditor();
  expect(onEnter).toHaveBeenCalledOnce();
  await pressEnterUnfocused();
  expect(fixture.bridge.arm).not.toHaveBeenCalled();
});

it("sends a composer with content", async () => {
  const detect = recordingCheck();
  using fixture = setupEnter(detect);
  const onEnter = vi.fn();
  await using _screen = await render(<EnterComposer initialPrompt="Ship it" onEnter={onEnter} />);
  await pressEnterInEditor();
  expect(onEnter).toHaveBeenCalledOnce();
  expect(detect).not.toHaveBeenCalled();
  expect(fixture.bridge.arm).not.toHaveBeenCalled();
});

it("does nothing when text arrives while the check runs", async () => {
  const answer = Promise.withResolvers<{ available: boolean }>();
  using fixture = setupEnter(vi.fn<Detect>(() => answer.promise));
  const onEnter = vi.fn();
  await using _screen = await render(<EnterComposer onEnter={onEnter} />);
  await pressEnterInEditor();
  await userEvent.keyboard("typed");
  await expect.poll(() => editor().element().textContent?.length).toBe("typed".length);
  await act(() => answer.resolve({ available: true }));
  expect(fixture.bridge.arm).not.toHaveBeenCalled();
  expect(onEnter).not.toHaveBeenCalled();
});

it("leaves modified, repeated and composing Enter and a disabled button alone", async () => {
  const detect = recordingCheck();
  using _fixture = setupEnter(detect);
  await using screen = await render(<EnterComposer />);
  await userEvent.click(editor());
  for (const init of [
    { shiftKey: true },
    { metaKey: true },
    { ctrlKey: true },
    { altKey: true },
    { repeat: true },
    { isComposing: true },
  ]) {
    await act(() => pressOn(editor().element(), init));
    await act(() => pressOn(document.body, init));
  }
  await screen.rerender(<EnterComposer disabled />);
  await pressEnterInEditor();
  await pressEnterUnfocused();
  expect(detect).not.toHaveBeenCalled();
});

it("arms when nothing or plain page content has focus", async () => {
  using fixture = setupEnter(recordingCheck());
  await using _screen = await render(
    <>
      <div tabIndex={-1} data-testid="timeline">
        Reading
      </div>
      <EnterComposer />
    </>,
  );
  await pressEnterUnfocused();
  await expect.element(waitingButton()).toBeVisible();
  await waitingButton().click();
  await expect.element(waitingButton()).not.toBeInTheDocument();

  // The desktop gives every capture its own ID; the store ignores a cancelled one.
  fixture.bridge.arm.mockResolvedValueOnce(armFixture(enterTarget, "arm-2"));
  await page.getByTestId("timeline").click();
  await expect.element(page.getByTestId("timeline")).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(waitingButton()).toBeVisible();
  expect(fixture.bridge.arm).toHaveBeenCalledTimes(2);
});

const enterOwners: Record<string, ReactNode> = {
  "a button": <button data-testid="focused">Other</button>,
  "a link": (
    <a data-testid="focused" href="#other">
      Other
    </a>
  ),
  "an input": <input data-testid="focused" />,
  "a terminal": (
    <div data-terminal-owner="drawer">
      <div data-testid="focused" tabIndex={0} />
    </div>
  ),
  "a menu": (
    <div role="menu">
      <div data-testid="focused" role="menuitemradio" aria-checked={false} tabIndex={0} />
    </div>
  ),
  "a dialog": (
    <div role="dialog" aria-modal="true">
      <div data-testid="focused" tabIndex={0} />
    </div>
  ),
  "a control that handles Enter": (
    <div data-testid="focused" tabIndex={0} onKeyDown={(event) => event.preventDefault()} />
  ),
};

it.each(Object.keys(enterOwners))("leaves Enter to %s", async (name) => {
  const detect = recordingCheck();
  using _fixture = setupEnter(detect);
  await using _screen = await render(
    <>
      {enterOwners[name]}
      <EnterComposer />
    </>,
  );
  await act(() => (page.getByTestId("focused").element() as HTMLElement).focus());
  await expect.element(page.getByTestId("focused")).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(detect).not.toHaveBeenCalled();
});

it("arms only the thread in the pane being read", async () => {
  const pane = threadTarget("superwhisper-enter-pane");
  using fixture = setupEnter(recordingCheck());
  await using _screen = await render(
    <>
      <p>Main thread</p>
      <EnterComposer />
      <div data-side-chat-pane="">
        <p>Pane thread</p>
        <EnterComposer captureTarget={pane} />
      </div>
    </>,
  );
  await page.getByText("Pane thread").click();
  await pressEnterUnfocused();
  await expect.poll(() => fixture.bridge.arm.mock.calls.length).toBe(1);
  expect(fixture.bridge.arm).toHaveBeenLastCalledWith({ target: pane, modeProfile: "auto" });

  await page.getByText("Main thread").click();
  await pressEnterUnfocused();
  await expect.poll(() => fixture.bridge.arm.mock.calls.length).toBe(2);
  expect(fixture.bridge.arm).toHaveBeenLastCalledWith({ target: enterTarget, modeProfile: "auto" });
});
