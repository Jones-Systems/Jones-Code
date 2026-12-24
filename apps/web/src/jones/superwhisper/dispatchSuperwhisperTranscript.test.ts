/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { AnyRouter } from "@tanstack/react-router";
import {
  DEFAULT_SERVER_SETTINGS,
  OrchestrationDispatchCommandError,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  WORKSPACE_MISSING_ERROR_CODE,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  DraftId,
  flushComposerDraftStorage,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { prepareTurnAttachments } from "../../components/chat/chatViewSend";
import { toastManager } from "../../components/ui/toast";
import { trackPendingDraftCheckout } from "../../lib/draftWorkspaceDefaults";
import { readProject, readThreadShell } from "../../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../../state/environments";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ensureWorktreeLayoutApproved } from "../../worktreeLayoutApproval";
import { assignNewThreadWorkstream } from "../composer/newThreadWorkstream";
import { armSuperwhisperTarget, cancelSuperwhisperArm } from "./armSuperwhisperTarget";
import { dispatchSuperwhisperTranscript } from "./dispatchSuperwhisperTranscript";
import { getDesktopSuperwhisperBridge, useSuperwhisperStore } from "./superwhisperStore";
import {
  armFixture,
  bridgeFixture,
  createdAt,
  deliveryFixture,
  localId,
  projectFixture,
  providerId,
  remoteId,
} from "./superwhisperTestFixtures";

vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  readEnvironment: vi.fn(),
  readEnvironmentProviders: vi.fn(),
}));
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  readProject: vi.fn(),
  readThreadShell: vi.fn(),
}));
vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  ensureEnvironmentScope: async () => ({ status: "granted" }),
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: vi.fn(),
}));
vi.mock("../../worktreeLayoutApproval", async (original) => ({
  ...(await original<typeof import("../../worktreeLayoutApproval")>()),
  ensureWorktreeLayoutApproved: vi.fn(),
}));
vi.mock("../../components/chat/chatViewSend", async (original) => ({
  ...(await original<typeof import("../../components/chat/chatViewSend")>()),
  prepareTurnAttachments: vi.fn(),
}));
vi.mock("../../lib/attachmentUploadQueue", async (original) => ({
  ...(await original<typeof import("../../lib/attachmentUploadQueue")>()),
  startAttachmentUpload: vi.fn(),
  releaseDraftAttachments: vi.fn(),
}));
vi.mock("../composer/newThreadWorkstream", () => ({ assignNewThreadWorkstream: vi.fn() }));
vi.mock("./superwhisperStore", async (original) => ({
  ...(await original<typeof import("./superwhisperStore")>()),
  getDesktopSuperwhisperBridge: vi.fn(),
}));

const provider: ServerProvider = {
  instanceId: providerId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: createdAt,
  slashCommands: [],
  skills: [],
  models: ["gpt-5.4", "gpt-5.5"].map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          type: "select",
          label: "Effort",
          options: [
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ],
    },
  })),
};
const environment = {
  connection: { phase: "connected" },
  serverConfig: {
    settings: DEFAULT_SERVER_SETTINGS,
    environment: {
      capabilities: {
        fileAttachments: { maxUploadBytes: 10000 },
        inlineMessageContext: true,
        serverResolvedCommandContext: true,
        worktreeDefaultBase: true,
      },
    },
  },
} as unknown as NonNullable<ReturnType<typeof readEnvironment>>;

type DispatchOptions = Parameters<typeof dispatchSuperwhisperTranscript>[1];
type SendTurn = DispatchOptions["sendTurn"];

function createOptions(params: { environmentId?: string; threadId?: string } = {}) {
  const { bridge } = bridgeFixture();
  const navigate = vi.fn(async () => undefined);
  const router = { state: { matches: [{ params }] }, navigate };
  const sendTurn = vi.fn<SendTurn>(async ({ beforeDispatch }) => {
    await beforeDispatch?.({} as Parameters<NonNullable<typeof beforeDispatch>>[0]);
    return AsyncResult.success({ sequence: 1 });
  });
  return {
    bridge,
    router: router as unknown as AnyRouter,
    navigate,
    sendTurn,
    respondToUserInput: vi.fn(),
  };
}

function newDraft(environmentId = localId) {
  const project = projectFixture(environmentId);
  const draftId = DraftId.make("recording-draft");
  const threadId = ThreadId.make("recording-thread");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(environmentId, project.id), draftId, {
    threadId,
    createdAt,
  });
  const target = { kind: "draft", draftId, environmentId } as const;
  return { project, store, draftId, threadId, target };
}

beforeEach(() => {
  useSuperwhisperStore.getState().resetForTests();
  useComposerDraftStore.persist.clearStorage();
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    promotedDraftRedirects: {},
    promotedRetainedDrafts: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  vi.spyOn(toastManager, "add").mockReturnValue("toast");
  vi.mocked(readEnvironment).mockReturnValue(environment);
  vi.mocked(readEnvironmentProviders).mockReturnValue([provider]);
  vi.mocked(readThreadShell).mockReturnValue(null);
  vi.mocked(readProject).mockImplementation((ref) => projectFixture(ref.environmentId));
  vi.mocked(runAtomCommand).mockResolvedValue(AsyncResult.success({ isRepo: true }));
  vi.mocked(ensureWorktreeLayoutApproved).mockResolvedValue({ status: "proceed" });
  vi.mocked(prepareTurnAttachments).mockResolvedValue([]);
});

afterEach(() => {
  useComposerDraftStore.persist.clearStorage();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each([localId, remoteId])(
  "launches with changes made after arming on %s",
  async (environmentId) => {
    const { store, draftId, target, threadId } = newDraft(environmentId);
    const options = createOptions();
    vi.mocked(getDesktopSuperwhisperBridge).mockReturnValue(options.bridge);
    store.setNewThreadWorkstream(draftId, "old-workstream");
    store.setModelSelection(draftId, { instanceId: providerId, model: "gpt-5.4" });
    await armSuperwhisperTarget(target);
    store.setNewThreadWorkstream(draftId, "new-workstream");
    store.setDraftThreadContext(draftId, {
      envMode: "worktree",
      workspaceExplicit: true,
      branch: "feature/new-base",
      startFromOrigin: true,
      worktreeRepositories: ["/workspace/another"],
      runtimeMode: "full-access",
      interactionMode: "plan",
    });
    store.setModelSelection(
      draftId,
      {
        instanceId: providerId,
        model: "gpt-5.5",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      { explicit: true, replaceOptions: true },
    );
    const file = new File(["image"], "context.png", { type: "image/png" });
    const image = {
      type: "image",
      id: "new-image",
      name: file.name,
      file,
      mimeType: file.type,
      sizeBytes: file.size,
      previewUrl: "data:image/png;base64,aW1hZ2U=",
    } as const;
    store.addImage(draftId, image);
    store.setPrompt(draftId, "New written prefix  ");
    const uploaded = {
      type: "image" as const,
      id: "uploaded-image",
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      dataUrl: image.previewUrl,
    };
    vi.mocked(prepareTurnAttachments).mockResolvedValueOnce([uploaded]);
    const delivery = deliveryFixture(target, `fresh-context-${environmentId}`);
    await dispatchSuperwhisperTranscript(delivery, options);

    expect(readEnvironmentProviders).toHaveBeenCalledWith(environmentId);
    expect(prepareTurnAttachments).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId,
        attachments: [image],
      }),
    );
    expect(options.sendTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        environmentId,
        input: expect.objectContaining({
          threadId,
          modelSelection: {
            instanceId: providerId,
            model: "gpt-5.5",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          runtimeMode: "full-access",
          interactionMode: "plan",
          bootstrap: expect.objectContaining({
            createThread: expect.objectContaining({ branch: "feature/new-base" }),
            prepareWorktree: expect.objectContaining({
              baseBranch: "feature/new-base",
              startFromOrigin: true,
              repositories: [{ path: "/workspace/another" }],
            }),
          }),
          message: expect.objectContaining({
            text: "New written prefix\n\nA formatted recording.",
            attachments: [uploaded],
            context: expect.objectContaining({
              records: [expect.objectContaining({ kind: "image" })],
            }),
          }),
        }),
      }),
    );
    expect(store.getDraftSession(draftId)).toBeNull();
    expect(store.getPromotedDraftRedirect(draftId)).toEqual(
      scopeThreadRef(environmentId, threadId),
    );
    expect(assignNewThreadWorkstream).toHaveBeenCalledWith(
      { environmentId, id: threadId },
      "new-workstream",
      expect.any(Function),
    );
    expect(options.navigate).not.toHaveBeenCalled();
    vi.mocked(assignNewThreadWorkstream).mock.calls[0]![2]();
    expect(options.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
    expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledExactlyOnceWith({
      armId: delivery.armId,
      deliveryId: delivery.deliveryId,
    });
  },
);

it("follows a promoted draft across a reload and queues into its busy linked thread", async () => {
  const { store, draftId, target, project, threadId } = newDraft(remoteId);
  const ref = scopeThreadRef(remoteId, threadId);
  store.retainDraftThread(draftId);
  store.markDraftThreadPromoting(draftId, ref);
  store.finalizePromotedDraftThread(draftId);
  store.setPrompt(ref, "In the promoted thread");
  flushComposerDraftStorage();
  useComposerDraftStore.setState({ promotedDraftRedirects: {}, promotedRetainedDrafts: {} });
  await useComposerDraftStore.persist.rehydrate();
  const runId = RunId.make("busy");
  vi.mocked(readThreadShell).mockReturnValue(
    presentThreadShell(remoteId, {
      ...makeThreadProjectionFixture().thread,
      id: threadId,
      projectId: project.id,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      latestRunId: runId,
      activeRunId: runId,
      itemCount: 1,
      visibleItemCount: 1,
      modelSelection: { instanceId: providerId, model: "gpt-5.5" },
      status: "running",
      providerInstanceId: providerId,
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
    }),
  );
  const options = createOptions(ref);
  await dispatchSuperwhisperTranscript(deliveryFixture(target, "existing-busy"), options);
  expect(options.sendTurn).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: remoteId,
      input: expect.objectContaining({
        threadId,
        dispatchMode: "queue",
        message: expect.objectContaining({
          text: "In the promoted thread\n\nA formatted recording.",
        }),
      }),
    }),
  );
  expect(options.sendTurn.mock.calls[0]?.[0].input.bootstrap).toBeUndefined();
  const toast = vi.mocked(toastManager.add).mock.calls.at(-1)?.[0];
  expect(toast?.type).toBe("success");
  expect(toast?.title).toBeDefined();
  expect(toast?.description).toBeUndefined();
  expect(toast?.timeout).toBe(2_500);
  expect(toast?.actionProps).toBeUndefined();
  expect(options.navigate).not.toHaveBeenCalled();
});

it.each(["cancelled", "held", "expired"] as const)(
  "ignores late deliveries for a %s arm",
  async (state) => {
    const { store, draftId, target } = newDraft();
    const options = createOptions();
    const delivery = deliveryFixture(target, `late-${state}`);
    store.setPrompt(draftId, "Unchanged");
    useSuperwhisperStore.getState().removeArm(delivery.armId, state);
    await dispatchSuperwhisperTranscript(delivery, options);
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Unchanged");
    expect(options.sendTurn).not.toHaveBeenCalled();
    expect(options.bridge.acknowledgeDelivery).not.toHaveBeenCalled();
  },
);

it("honors a cancel click racing the transition to delivering", async () => {
  const { store, draftId, target } = newDraft();
  const options = createOptions();
  vi.mocked(getDesktopSuperwhisperBridge).mockReturnValue(options.bridge);
  const delivery = deliveryFixture(target, "cancel-delivering");
  useSuperwhisperStore.getState().upsertArm({
    ...armFixture(target),
    state: "delivering",
    deliveryId: delivery.deliveryId,
  });
  const cancelling = cancelSuperwhisperArm(delivery.armId);
  await dispatchSuperwhisperTranscript(delivery, options);
  await cancelling;
  expect(options.bridge.cancel).toHaveBeenCalledExactlyOnceWith({ armId: delivery.armId });
  expect(store.getComposerDraft(draftId)).toBeNull();
  expect(options.sendTurn).not.toHaveBeenCalled();
});

it("preserves edits made while the draft checkout is pending without sending them", async () => {
  const { store, draftId, target, project } = newDraft();
  const options = createOptions();
  const checkout = Promise.withResolvers<boolean>();
  trackPendingDraftCheckout(draftId, scopeProjectRef(localId, project.id), checkout.promise);
  const delivery = deliveryFixture(target, "edit-during-checkout");
  const sending = dispatchSuperwhisperTranscript(delivery, options);
  expect(store.getComposerDraft(draftId)?.prompt).toBe(delivery.text);
  store.setPrompt(draftId, "Still editing");
  checkout.resolve(true);
  await sending;
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Still editing");
  expect(prepareTurnAttachments).not.toHaveBeenCalled();
  expect(options.sendTurn).not.toHaveBeenCalled();
  expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledOnce();
});

it("rolls back only the transcript when cancelled during preparation", async () => {
  const { store, target, draftId } = newDraft();
  const options = createOptions();
  const delivery = deliveryFixture(target, "cancel-preparing");
  store.setPrompt(draftId, "Keep this  ");
  vi.mocked(prepareTurnAttachments).mockImplementationOnce(async () => {
    useSuperwhisperStore.getState().removeArm(delivery.armId, "cancelled");
    return [];
  });
  await dispatchSuperwhisperTranscript(delivery, options);
  expect(prepareTurnAttachments).toHaveBeenCalledOnce();
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this  ");
  expect(options.sendTurn).not.toHaveBeenCalled();
  expect(options.bridge.acknowledgeDelivery).not.toHaveBeenCalled();
});

it("checks cancellation again at the prepared turn dispatch boundary", async () => {
  const { store, target, draftId } = newDraft();
  const options = createOptions();
  const delivery = deliveryFixture(target, "cancel-before-dispatch");
  store.setPrompt(draftId, "Keep this");
  const dispatched = vi.fn();
  options.sendTurn.mockImplementationOnce(async ({ beforeDispatch }) => {
    useSuperwhisperStore.getState().removeArm(delivery.armId, "cancelled");
    await beforeDispatch?.({} as Parameters<NonNullable<typeof beforeDispatch>>[0]);
    dispatched();
    return AsyncResult.success({ sequence: 1 });
  });
  await dispatchSuperwhisperTranscript(delivery, options);
  expect(options.sendTurn).toHaveBeenCalledOnce();
  expect(dispatched).not.toHaveBeenCalled();
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this");
  expect(store.getDraftSession(draftId)?.promotedTo).toBeNull();
});

it("allows an in-flight delivery to finish after a delivered event", async () => {
  const { target } = newDraft();
  const options = createOptions();
  const delivery = deliveryFixture(target, "already-delivered");
  const inFlight = dispatchSuperwhisperTranscript(delivery, options);
  useSuperwhisperStore.getState().removeArm(delivery.armId, "delivered");
  await inFlight;
  await dispatchSuperwhisperTranscript(delivery, options);
  expect(options.sendTurn).toHaveBeenCalledOnce();
  expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledOnce();
});

it.each(["rejected", "false"])(
  "retries only the %s acknowledgement while the arm is still delivering",
  async (failure) => {
    const { target } = newDraft();
    const options = createOptions();
    const { bridge } = options;
    if (failure === "rejected") {
      bridge.acknowledgeDelivery.mockRejectedValueOnce(new Error("IPC interrupted"));
    } else {
      bridge.acknowledgeDelivery.mockResolvedValueOnce({ acknowledged: false });
    }
    const delivery = deliveryFixture(target, `replayed-delivery-${failure}`);
    useSuperwhisperStore.getState().upsertArm({
      ...armFixture(target),
      state: "delivering",
      deliveryId: delivery.deliveryId,
    });
    await Promise.all([
      dispatchSuperwhisperTranscript(delivery, options),
      dispatchSuperwhisperTranscript(delivery, options),
    ]);
    expect(bridge.getStatus).not.toHaveBeenCalled();
    expect(bridge.acknowledgeDelivery).toHaveBeenCalledTimes(2);
    expect(useSuperwhisperStore.getState().armsById).toEqual({});
    await dispatchSuperwhisperTranscript(delivery, options);
    await dispatchSuperwhisperTranscript(delivery, options);
    expect(options.sendTurn).toHaveBeenCalledTimes(1);
    expect(bridge.acknowledgeDelivery).toHaveBeenCalledTimes(2);
  },
);

it("reconciles after bounded acknowledgement retries and only acknowledges a later replay", async () => {
  const { target } = newDraft();
  const options = createOptions();
  const { bridge } = options;
  const delivery = deliveryFixture(target, "ack-exhausted");
  useSuperwhisperStore.getState().upsertArm({
    ...armFixture(target),
    state: "delivering",
    deliveryId: delivery.deliveryId,
  });
  bridge.acknowledgeDelivery.mockResolvedValue({ acknowledged: false });
  await dispatchSuperwhisperTranscript(delivery, options);
  expect(bridge.acknowledgeDelivery).toHaveBeenCalledTimes(3);
  expect(bridge.getStatus).toHaveBeenCalledOnce();
  expect(useSuperwhisperStore.getState().armsById).toEqual({});
  bridge.acknowledgeDelivery.mockResolvedValue({ acknowledged: true });
  await dispatchSuperwhisperTranscript(delivery, options);
  expect(bridge.acknowledgeDelivery).toHaveBeenCalledTimes(4);
  expect(options.sendTurn).toHaveBeenCalledOnce();
});

it.each(["disconnected", "rejected"] as const)(
  "keeps the draft, transcript and attachments after %s",
  async (failure) => {
    const { store, draftId, target } = newDraft(remoteId);
    const options = createOptions();
    const file = new File(["data"], "context.png", { type: "image/png" });
    const image = {
      type: "image",
      id: "saved",
      name: file.name,
      file,
      mimeType: file.type,
      sizeBytes: file.size,
      previewUrl: "data:image/png;base64,ZGF0YQ==",
    } as const;
    store.addImage(draftId, image);
    store.setNewThreadWorkstream(draftId, "keep-workstream");
    store.setPrompt(draftId, "Keep this setup");
    if (failure === "disconnected") {
      vi.mocked(readEnvironment).mockReturnValue({
        ...environment,
        connection: { phase: "offline", error: null, traceId: null },
      });
    } else
      options.sendTurn.mockImplementationOnce(async ({ beforeDispatch }) => {
        await beforeDispatch?.({} as Parameters<NonNullable<typeof beforeDispatch>>[0]);
        expect(store.getComposerDraft(draftId)?.prompt ?? "").toBe("");
        return AsyncResult.failure(
          Cause.fail(
            new OrchestrationDispatchCommandError({ message: "The server rejected the send" }),
          ),
        );
      });
    const delivery = deliveryFixture(target, `failed-${failure}`);
    await dispatchSuperwhisperTranscript(delivery, options);

    expect(store.getDraftSession(draftId)).toMatchObject({
      retained: true,
      promotedTo: null,
      newThreadWorkstreamId: "keep-workstream",
    });
    expect(store.getComposerDraft(draftId)).toMatchObject({
      prompt: "Keep this setup\n\nA formatted recording.",
      images: [image],
    });
    const toast = vi.mocked(toastManager.add).mock.calls.at(-1)?.[0];
    expect(toast?.type).toBe("error");
    expect(toast?.description).toEqual(expect.any(String));
    expect(toast?.timeout).toBeUndefined();
    expect(toast?.actionProps).toBeUndefined();
    expect(options.navigate).not.toHaveBeenCalled();
    expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledOnce();
  },
);

it("acknowledges a discarded target without recreating its draft", async () => {
  const { store, draftId, target } = newDraft();
  store.clearDraftThread(draftId);
  const options = createOptions();
  await dispatchSuperwhisperTranscript(deliveryFixture(target, "discarded"), options);
  expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledOnce();
  expect(options.sendTurn).not.toHaveBeenCalled();
  expect(store.getDraftSession(draftId)).toBeNull();
});

it.each(["missing-workspace-code", "checkout-recovery-request"] as const)(
  "fails fast and acknowledges when an existing thread needs checkout recovery (%s)",
  async (scenario) => {
    const project = projectFixture(localId);
    const threadId = ThreadId.make(`missing-${scenario}`);
    const ref = scopeThreadRef(localId, threadId);
    const target = { kind: "thread", environmentId: localId, threadId } as const;
    const baseThread = makeThreadProjectionFixture().thread;
    vi.mocked(readThreadShell).mockReturnValue(
      presentThreadShell(localId, {
        ...baseThread,
        id: threadId,
        projectId: project.id,
        worktreePath: "/workspace/deleted-worktree",
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        latestRunId: RunId.make("failed-run"),
        activeRunId: null,
        itemCount: 2,
        visibleItemCount: 2,
        modelSelection: { instanceId: providerId, model: "gpt-5.5" },
        status: "failed",
        providerInstanceId: providerId,
        lastError:
          scenario === "missing-workspace-code"
            ? "Workspace folder not found: /workspace/deleted-worktree"
            : null,
        lastErrorCode: scenario === "missing-workspace-code" ? WORKSPACE_MISSING_ERROR_CODE : null,
        pendingRuntimeRequest:
          scenario === "checkout-recovery-request"
            ? {
                id: RuntimeRequestId.make("checkout-recovery:run-1"),
                kind: "user_input",
                createdAt: baseThread.updatedAt,
              }
            : null,
        latestVisibleMessage: null,
        latestUserMessageAt: null,
        hasActionableProposedPlan: false,
      }),
    );
    const options = createOptions(ref);
    const delivery = deliveryFixture(target, `missing-checkout-${scenario}`);
    await dispatchSuperwhisperTranscript(delivery, options);

    expect(options.sendTurn).not.toHaveBeenCalled();
    expect(useComposerDraftStore.getState().getComposerDraft(ref)?.prompt).toBe(delivery.text);
    expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledExactlyOnceWith({
      armId: delivery.armId,
      deliveryId: delivery.deliveryId,
    });
    const toast = vi.mocked(toastManager.add).mock.calls.at(-1)?.[0];
    expect(toast?.type).toBe("error");
    expect(toast?.description).toBe("The workspace folder could not be accessed.");
  },
);

it("blocks duplicate auto-sends for one folderId across arms and reload", async () => {
  const entries = new Map<string, string>();
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      entries.set(key, value);
    },
    removeItem: (key: string) => {
      entries.delete(key);
    },
  };
  vi.stubGlobal("localStorage", storage);

  const first = newDraft(localId);
  const firstOptions = createOptions();
  const firstDelivery = {
    ...deliveryFixture(first.target, "first-send-delivery"),
    armId: "arm-first",
    folderId: "recording-1765770001",
  };
  await dispatchSuperwhisperTranscript(firstDelivery, firstOptions);
  expect(firstOptions.sendTurn).toHaveBeenCalledOnce();
  expect(useSuperwhisperStore.getState().lastAutoSentRecording).toMatchObject({
    folderId: "recording-1765770001",
    deliveryId: "first-send-delivery",
  });
  const savedLedger = storage.getItem("jones.superwhisper.lastAutoSend.v1");
  expect(savedLedger).toContain("recording-1765770001");

  // Simulate a fresh renderer reload with the persisted localStorage ledger intact.
  useSuperwhisperStore.getState().resetForTests();
  if (savedLedger) storage.setItem("jones.superwhisper.lastAutoSend.v1", savedLedger);

  const secondThreadId = ThreadId.make("second-thread");
  const secondRef = scopeThreadRef(localId, secondThreadId);
  const secondTarget = {
    kind: "thread",
    environmentId: localId,
    threadId: secondThreadId,
  } as const;
  useComposerDraftStore.getState().setPrompt(secondRef, "Existing draft");
  const secondOptions = createOptions(secondRef);
  const duplicateDelivery = {
    ...deliveryFixture(secondTarget, "second-send-delivery"),
    armId: "arm-second",
    folderId: "recording-1765770001",
  };
  await dispatchSuperwhisperTranscript(duplicateDelivery, secondOptions);

  expect(secondOptions.sendTurn).not.toHaveBeenCalled();
  expect(useComposerDraftStore.getState().getComposerDraft(secondRef)?.prompt).toBe(
    "Existing draft",
  );
  expect(secondOptions.bridge.acknowledgeDelivery).toHaveBeenCalledExactlyOnceWith({
    armId: "arm-second",
    deliveryId: "second-send-delivery",
  });
  const toast = vi.mocked(toastManager.add).mock.calls.at(-1)?.[0];
  expect(toast?.type).toBe("warning");
});

it("allows Superwhisper provider handoff on an idle started thread", async () => {
  const claudeId = ProviderInstanceId.make("claudeAgent");
  const claudeProvider: ServerProvider = {
    ...provider,
    instanceId: claudeId,
    driver: ProviderDriverKind.make("claudeAgent"),
    models: [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus",
        isCustom: false,
        capabilities: { optionDescriptors: [] },
      },
    ],
  };
  vi.mocked(readEnvironmentProviders).mockReturnValue([provider, claudeProvider]);
  const project = projectFixture(localId);
  const threadId = ThreadId.make("handoff-thread");
  const ref = scopeThreadRef(localId, threadId);
  const target = { kind: "thread", environmentId: localId, threadId } as const;
  const baseThread = makeThreadProjectionFixture().thread;
  vi.mocked(readThreadShell).mockReturnValue(
    presentThreadShell(localId, {
      ...baseThread,
      id: threadId,
      projectId: project.id,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      latestRunId: RunId.make("prior-codex-run"),
      activeRunId: null,
      activeProviderThreadId: ProviderThreadId.make("provider-thread-1"),
      itemCount: 4,
      visibleItemCount: 4,
      modelSelection: { instanceId: providerId, model: "gpt-5.5" },
      status: "completed",
      providerInstanceId: providerId,
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
    }),
  );
  useComposerDraftStore
    .getState()
    .setModelSelection(ref, { instanceId: claudeId, model: "claude-opus-5-5" }, { explicit: true });
  const options = createOptions(ref);
  await dispatchSuperwhisperTranscript(deliveryFixture(target, "provider-handoff"), options);

  expect(options.sendTurn).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      environmentId: localId,
      input: expect.objectContaining({
        threadId,
        modelSelection: expect.objectContaining({
          instanceId: claudeId,
          model: "claude-opus-5-5",
        }),
        modelSelectionExplicit: true,
      }),
    }),
  );
});

it("sends when an enabled available provider has a warning status", async () => {
  const warningProvider: ServerProvider = {
    ...provider,
    status: "warning",
    auth: { status: "unknown" },
  };
  vi.mocked(readEnvironmentProviders).mockReturnValue([warningProvider]);
  const { target, threadId } = newDraft(localId);
  const options = createOptions();
  await dispatchSuperwhisperTranscript(deliveryFixture(target, "warning-provider"), options);

  expect(options.sendTurn).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      environmentId: localId,
      input: expect.objectContaining({
        threadId,
        modelSelection: expect.objectContaining({ instanceId: providerId }),
      }),
    }),
  );
});
