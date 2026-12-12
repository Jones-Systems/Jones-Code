/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { act, render, stubGlobal } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { SidebarDraftBlock, useSidebarDrafts } from "../../components/sidebar/SidebarDraftBlock";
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

function Fixture() {
  const { draftIds, routeDraftComposer } = useSidebarDrafts(null, draftId, terminalLabels);
  return (
    <>
      <SuperwhisperCoordinator />
      <ComposerSuperwhisperButton target={target} />
      <ul>
        <SidebarDraftBlock
          draftIds={draftIds}
          routeDraftComposer={routeDraftComposer}
          routeDraftId={draftId}
          terminalLabels={terminalLabels}
          jumpLabelByDraftId={null}
          projectByKey={projectsByKey}
          projectDisplayNameByKey={new Map()}
          onNavigateToDraft={vi.fn()}
          onDraftContextMenu={vi.fn()}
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
  useSuperwhisperStore.getState().reset();
  return {
    [Symbol.dispose]() {
      useComposerDraftStore.persist.clearStorage();
      vi.resetAllMocks();
    },
  };
}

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

it("delivers away from the draft route and deduplicates a native replay", async () => {
  using _draft = setupDraft();
  const { bridge, emit } = bridgeFixture();
  const delivery = deliveryFixture(target, "browser-replay");
  const arm = {
    ...armFixture(target),
    state: "delivering",
    deliveryId: delivery.deliveryId,
  } as const;
  const initialDeliveries = Promise.withResolvers<ReadonlyArray<typeof delivery>>();
  bridge.getStatus.mockImplementation(async () => ({
    supported: true,
    root: {
      status: "ready",
      recordingsDir: "/fixture",
      overrideDir: null,
      candidates: [],
      message: null,
    },
    activeArms: [arm],
  }));
  bridge.listPendingDeliveries.mockReturnValue(initialDeliveries.promise);
  vi.mocked(prepareSuperwhisperTurn).mockImplementation(async ({ draft }) => ({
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
  }));
  sendTurn.mockImplementation(async ({ beforeDispatch }) => {
    await beforeDispatch?.({} as Parameters<NonNullable<typeof beforeDispatch>>[0]);
    return AsyncResult.success({ sequence: 1 });
  });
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
