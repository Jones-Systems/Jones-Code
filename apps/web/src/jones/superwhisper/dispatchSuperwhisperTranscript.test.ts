/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { decodePreparedThreadTurn } from "@t3tools/client-runtime/jones/preparedThreadTurn";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import type { AnyRouter } from "@tanstack/react-router";
import {
  MessageId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { COMPOSER_CONTEXT_KINDS } from "@t3tools/contracts/composerContext";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import { WORKSPACE_MISSING_ERROR_CODE } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  threadContextRecord,
  workstreamContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  DraftId,
  flushComposerDraftStorage,
  useComposerDraftStore,
} from "../../composerDraftStore";
import {
  draftFanoutSelectionsAtom,
  prepareTurnAttachments,
} from "../../components/chat/chatViewSend";
import { clearSubmittedComposer } from "../../components/chat/composerSendRecovery";
import { pendingDraftWork } from "../../components/chat/pendingDraftWork";
import {
  addPreparingComposerImages,
  joinPreparedImagesToDraft,
  removePreparingComposerImages,
} from "../../components/chat/preparingComposerImages";
import { toastManager } from "../../components/ui/toast";
import { fileContextReference } from "../../lib/composerContextRecords";
import { trackPendingDraftCheckout } from "../../lib/draftWorkspaceDefaults";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProject, readThreadShell } from "../../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../../state/environments";
import { environmentThreadDetails } from "../../state/threads";
import { makeThreadFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import { ensureWorktreeLayoutApproved } from "../../worktreeLayoutApproval";
import { assignNewThreadWorkstream } from "../composer/newThreadWorkstream";
import { saveSend } from "../pendingSends/savedSends";
import { sendPendingTurn } from "../pendingSends/send";
import { pendingSends } from "../pendingSends/store";
import { armSuperwhisperTarget, cancelSuperwhisperArm } from "./armSuperwhisperTarget";
import { readDeliveryRecord, recordDeliveryStep } from "./captureRecords";
import { readComposerEnterDraft } from "./composerEnterDraft";
import {
  clearComposerCursor,
  insertSuperwhisperTranscript,
  migrateComposerCursor,
  readComposerCursor,
  recordComposerCursor,
  rehydrateComposerCursorsForTests,
} from "./composerCursor";
import {
  dispatchSuperwhisperTranscript,
  sendLateTranscriptAlone,
} from "./dispatchSuperwhisperTranscript";
import {
  countHandSendsOfStartsForTests,
  rehydrateLateTranscripts,
  useLateTranscripts,
} from "./lateTranscriptReview";
import type {
  SuperwhisperForgetLossesRequest,
  SuperwhisperLoss,
} from "@t3tools/contracts/jones/superwhisper";
import { chooseCuts, splitTranscript, type QuestionMark } from "./splitTranscript";
import { lossReportingEnvironmentsAtom, reportSuperwhisperLosses } from "./superwhisperLosses";
import { getDesktopSuperwhisperBridge, useSuperwhisperStore } from "./superwhisperStore";
import {
  armFixture,
  bridgeFixture,
  createdAt,
  deliveryFixture,
  fileFixture,
  localId,
  projectFixture,
  providerId,
  remoteId,
  screenshotFixture,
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

const recordingThreadId = ThreadId.make("recording-thread");

function newDraft(environmentId = localId) {
  const project = projectFixture(environmentId);
  const draftId = DraftId.make("recording-draft");
  const threadId = recordingThreadId;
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
  useLateTranscripts.setState({ entries: [] });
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("composer draft classification for Enter", () => {
  const ref = scopeThreadRef(localId, ThreadId.make("enter-draft-classification"));
  const pr = "https://github.com/Jones-Systems/Jones-Code/pull/2258";
  const issue = "https://github.com/Jones-Systems/Jones-Code/issues/1";
  const fileMention = serializeComposerFileLink("src/notes.txt");
  const chip = (kind: (typeof COMPOSER_CONTEXT_KINDS)[number]) =>
    formatInlineContextReference({ kind, contextId: `${kind}_enter`, label: "Context chip" });

  it.each(COMPOSER_CONTEXT_KINDS)("classifies an inline %s chip", (kind) => {
    const result = readComposerEnterDraft(ref, chip(kind), false);
    expect(result.hasTextOrHeldSend).toBe(kind === "skill");
    expect(result.itemDraft !== null).toBe(kind !== "skill");
  });

  it.each([
    fileMention,
    serializeComposerFileLink("project notes/"),
    pr,
    `<${pr}>`,
    `[Release PR](${pr})`,
    issue,
    `[Issue](${issue})`,
    `${chip("thread")}; ${fileMention} | ${pr}, ${chip("response")}`,
  ])("treats %s as draft items", (prompt) => {
    expect(readComposerEnterDraft(ref, prompt, false)).toEqual({
      hasTextOrHeldSend: false,
      itemDraft: expect.objectContaining({ prompt }),
    });
  });

  it.each([
    "/review",
    "$review ",
    `${chip("thread")} /review`,
    `${pr} $review`,
    `Check ${fileMention}`,
    `Use [this PR](${pr})`,
    `\`${pr}\``,
    "https://example.test/requirements",
  ])("keeps %s as typed text", (prompt) => {
    expect(readComposerEnterDraft(ref, prompt, false)).toEqual({
      hasTextOrHeldSend: true,
      itemDraft: null,
    });
  });

  it("distinguishes an empty prompt, a non-inline attachment, and a held send", () => {
    const store = useComposerDraftStore.getState();
    expect(readComposerEnterDraft(ref, "  ", false)).toEqual({
      hasTextOrHeldSend: false,
      itemDraft: null,
    });
    store.addFiles(ref, [fileFixture("non-inline")], { appendReference: false });
    try {
      expect(readComposerEnterDraft(ref, "  ", false).itemDraft).not.toBeNull();
      expect(readComposerEnterDraft(ref, "  ", true)).toEqual({
        hasTextOrHeldSend: true,
        itemDraft: null,
      });
    } finally {
      store.clearComposerContent(ref);
    }
  });
});

it.each(["importing", "compressing", "uploading"] as const)(
  "sends the transcript and screenshot together when the screenshot is %s",
  async (stage) => {
    const threadId = ThreadId.make(`screenshot-${stage}`);
    const ref = scopeThreadRef(localId, threadId);
    const key = scopedThreadKey(ref);
    const target = { kind: "thread", ...ref } as const;
    const store = useComposerDraftStore.getState();
    const projection = makeThreadProjectionFixture().thread;
    vi.mocked(readThreadShell).mockReturnValue(
      presentThreadShell(localId, {
        ...projection,
        id: threadId,
        latestRunId: null,
        activeRunId: null,
        status: "completed",
        itemCount: 0,
        visibleItemCount: 0,
        pendingRuntimeRequest: null,
        latestVisibleMessage: null,
        latestUserMessageAt: null,
        hasActionableProposedPlan: false,
      }),
    );
    const image = screenshotFixture(threadId);
    const uploaded = {
      type: image.type,
      id: `${image.id}-uploaded`,
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
    };
    if (stage === "importing") pendingDraftWork.begin(key);
    if (stage === "compressing") addPreparingComposerImages(key, [{ ...image, hidden: false }]);
    if (stage === "uploading") store.addImage(ref, image);

    const waitingForImport = Promise.withResolvers<void>();
    const wait = pendingDraftWork.wait.bind(pendingDraftWork);
    using _wait = vi.spyOn(pendingDraftWork, "wait").mockImplementation((...args) => {
      const result = wait(...args);
      if (result) waitingForImport.resolve();
      return result;
    });
    const uploadRequested = Promise.withResolvers<void>();
    const uploadFinished = Promise.withResolvers<void>();
    vi.mocked(prepareTurnAttachments).mockImplementation(async ({ attachments }) => {
      uploadRequested.resolve();
      await uploadFinished.promise;
      return attachments.map(() => uploaded);
    });
    const options = createOptions(ref);
    const delivery = deliveryFixture(target, `screenshot-${stage}`);
    const sending = dispatchSuperwhisperTranscript(delivery, options);
    try {
      if (stage === "importing") {
        await Promise.race([waitingForImport.promise, uploadRequested.promise, sending]);
        expect(prepareTurnAttachments).not.toHaveBeenCalled();
        store.addImage(ref, image);
        pendingDraftWork.end(key);
      }
      if (stage === "compressing") {
        await vi.waitFor(() => expect(store.getComposerDraft(ref)?.prompt).toBe(delivery.text));
        expect(options.bridge.acknowledgeDelivery).not.toHaveBeenCalled();
        joinPreparedImagesToDraft(() => store.addImage(ref, image));
        removePreparingComposerImages(key, new Set([image.id]));
      }
      await Promise.race([uploadRequested.promise, sending]);
      expect(prepareTurnAttachments).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          draftTarget: ref,
          attachments: [expect.objectContaining(image)],
        }),
      );
      expect(options.sendTurn).not.toHaveBeenCalled();
      uploadFinished.resolve();
      await sending;
      expect(options.sendTurn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          input: expect.objectContaining({
            threadId,
            message: expect.objectContaining({ text: delivery.text, attachments: [uploaded] }),
          }),
        }),
      );
      expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledOnce();
    } finally {
      if (stage === "importing" && pendingDraftWork.has(key)) pendingDraftWork.end(key);
      if (stage === "compressing") removePreparingComposerImages(key, new Set([image.id]));
      uploadFinished.resolve();
      await sending;
    }
  },
);

it("sends the transcript with a thread chip, a workstream chip, a PR link, and a file", async () => {
  const { store, draftId, threadId, target } = newDraft();
  const thread = threadContextRecord(
    scopeThreadRef(localId, ThreadId.make("linked-thread")),
    "Linked thread",
  );
  const workstream = workstreamContextRecord("linked-workstream", "Release workstream");
  const file = fileFixture("release-notes");
  const pullRequest = "[Release PR](https://github.com/Jones-Systems/Jones-Code/pull/2258)";
  const mentions = [thread, workstream, fileContextReference(file)].map(
    formatInlineContextReference,
  );
  store.addThreadContexts(draftId, [thread], { appendReference: false });
  store.addWorkstreamContexts(draftId, [workstream], { appendReference: false });
  store.addFiles(draftId, [file], { appendReference: false });
  store.setPrompt(draftId, [...mentions, pullRequest].join("\n"));
  const { id: _id, file: _bytes, ...fileMetadata } = file;
  const uploaded = { ...fileMetadata, id: "uploaded-release-notes" };
  vi.mocked(prepareTurnAttachments).mockResolvedValueOnce([uploaded]);
  const options = createOptions();
  const delivery = deliveryFixture(target, "linked-draft-items");

  await dispatchSuperwhisperTranscript(delivery, options);

  expect(prepareTurnAttachments).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ draftTarget: draftId, attachments: [file] }),
  );
  expect(options.sendTurn).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      input: expect.objectContaining({
        threadId,
        message: expect.objectContaining({
          attachments: [uploaded],
          context: expect.objectContaining({
            records: [
              expect.objectContaining(thread),
              expect.objectContaining(workstream),
              expect.objectContaining({ kind: "file", attachmentId: uploaded.id }),
            ],
          }),
        }),
      }),
    }),
  );
  const message = options.sendTurn.mock.calls[0]![0].input.message;
  for (const text of [delivery.text, ...mentions, pullRequest])
    expect(message.text).toContain(text);
  expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledOnce();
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
        attachments: [expect.objectContaining(image)],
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

describe("a recording that outlives its message", () => {
  beforeEach(() => {
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
      removeItem: (key: string) => saved.delete(key),
    });
  });
  const late = () => useLateTranscripts.getState().entries;
  /** What the Send button does to the composer. */
  const sendByHand = (
    target: Parameters<typeof clearSubmittedComposer>[0]["composerDraftTarget"],
  ) =>
    expect(
      clearSubmittedComposer({
        routeThreadKey: "route",
        currentRouteThreadKeyRef: { current: "elsewhere" },
        composerDraftTarget: target,
        promptRef: { current: "" },
        expectedDraft: useComposerDraftStore.getState().getComposerDraft(target),
        isCurrentSend: () => true,
        resetCursor: () => {},
      }),
    ).not.toBeNull();

  it.each(["an armed recording", "a recording that is still starting"])(
    "keeps %s away from the next message once its own was sent by hand",
    async (phase) => {
      const { store, draftId, target, threadId } = newDraft();
      const ref = scopeThreadRef(localId, threadId);
      const options = createOptions(ref);
      const armed = Promise.withResolvers<ReturnType<typeof armFixture>>();
      options.bridge.arm.mockReturnValue(armed.promise);
      vi.mocked(getDesktopSuperwhisperBridge).mockReturnValue(options.bridge);
      const arming = armSuperwhisperTarget(target);
      if (phase === "an armed recording") {
        armed.resolve(armFixture(target));
        await arming;
      }
      store.setPrompt(draftId, "Message A");
      sendByHand(draftId);
      armed.resolve(armFixture(target));
      await arming;
      expect(countHandSendsOfStartsForTests()).toBe(0);
      store.markDraftThreadPromoting(draftId, ref);
      store.finalizePromotedDraftThread(draftId);
      store.setPrompt(ref, "Message B");
      const before = store.getComposerDraft(ref);

      const delivery = deliveryFixture(target, `late-${phase}`);
      await dispatchSuperwhisperTranscript(delivery, options);

      expect(options.sendTurn).not.toHaveBeenCalled();
      expect(store.getComposerDraft(ref)).toBe(before);
      expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledOnce();
      expect(lastToast()).toMatchObject({ type: "warning" });
      // A reload still has the words.
      useLateTranscripts.setState({ entries: [] });
      rehydrateLateTranscripts();
      expect(late()).toMatchObject([
        { delivery: { text: delivery.text, target: { kind: "thread", ...ref } } },
      ]);
    },
  );

  it("leaves a late recording with Superwhisper until its words are saved here", async () => {
    const { store, draftId, target, threadId } = newDraft();
    const options = createOptions(scopeThreadRef(localId, threadId));
    vi.mocked(getDesktopSuperwhisperBridge).mockReturnValue(options.bridge);
    options.bridge.arm.mockResolvedValue(armFixture(target));
    await armSuperwhisperTarget(target);
    store.setPrompt(draftId, "Message A");
    sendByHand(draftId);
    const delivery = deliveryFixture(target, "late-unsaved");
    const { setItem } = localStorage;
    localStorage.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };

    await dispatchSuperwhisperTranscript(delivery, options);
    expect(options.bridge.acknowledgeDelivery).not.toHaveBeenCalled();

    localStorage.setItem = setItem;
    await dispatchSuperwhisperTranscript(delivery, options);
    expect(late()).toMatchObject([{ delivery: { text: delivery.text } }]);
    expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledOnce();
    expect(options.sendTurn).not.toHaveBeenCalled();
  });

  it("sends the reviewed words alone and keeps them when that fails", async () => {
    const { store, draftId, target, threadId } = newDraft();
    const ref = scopeThreadRef(localId, threadId);
    const options = createOptions(ref);
    useSuperwhisperStore.getState().upsertArm(armFixture(target));
    store.setPrompt(draftId, "Message A");
    sendByHand(draftId);
    store.setPrompt(draftId, "Message B");
    const delivery = deliveryFixture(target, "late-send-alone");
    await dispatchSuperwhisperTranscript(delivery, options);

    options.sendTurn.mockImplementationOnce(async ({ environmentId, input: { message } }) => {
      const messageId = message.messageId!;
      pendingSends.admit(environmentId, threadId, {
        id: messageId,
        role: "user",
        text: message.text,
        streaming: false,
        runId: null,
        createdAt,
        updatedAt: createdAt,
      });
      pendingSends.failBeforeDispatch(environmentId, threadId, messageId);
      return AsyncResult.failure(Cause.die(new Error("Refused")));
    });
    await sendLateTranscriptAlone(late()[0]!, options);
    expect(late()).toHaveLength(1);
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Message B");

    await sendLateTranscriptAlone(late()[0]!, options);
    expect(options.sendTurn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          // The refused id would only repeat its refusal.
          message: expect.objectContaining({
            text: delivery.text,
            messageId: `superwhisper:${delivery.deliveryId}:1`,
          }),
        }),
      }),
    );
    expect(late()).toEqual([]);
    expect(store.getComposerDraft(ref)?.prompt).toBe("Message B");
  });

  it.each([
    { to: "another computer", environmentId: remoteId, held: true },
    { to: "another project on the same computer", environmentId: localId, held: false },
  ])("handles a draft moved to $to", async ({ to, environmentId, held }) => {
    const { store, draftId, target } = newDraft();
    const options = createOptions();
    useSuperwhisperStore.getState().upsertArm(armFixture(target));
    store.setPrompt(draftId, "Moved draft");
    const project = projectFixture(environmentId, "destination");
    store.setLogicalProjectDraftThreadId(
      "destination",
      scopeProjectRef(environmentId, project.id),
      draftId,
    );
    vi.mocked(readProject).mockReturnValue(project);

    await dispatchSuperwhisperTranscript(deliveryFixture(target, `moved-${to}`), options);

    expect(options.sendTurn).toHaveBeenCalledTimes(held ? 0 : 1);
    expect(late()).toHaveLength(held ? 1 : 0);
    if (held) expect(store.getComposerDraft(draftId)?.prompt).toBe("Moved draft");
  });

  it("still sends by itself with text typed while it was recording", async () => {
    const { store, draftId, target } = newDraft();
    const options = createOptions();
    useSuperwhisperStore.getState().upsertArm(armFixture(target));
    store.setPrompt(draftId, "First");
    store.setPrompt(draftId, "First, edited");
    const delivery = deliveryFixture(target, "same-message");
    await dispatchSuperwhisperTranscript(delivery, options);
    expect(options.sendTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          message: expect.objectContaining({ text: `First, edited\n\n${delivery.text}` }),
        }),
      }),
    );
    expect(late()).toEqual([]);
  });

  it.each(["rejected", "ended"] as const)(
    "forgets a hand-send tracked during arming when bridge.arm settles as %s",
    async (outcome) => {
      const { store, draftId, target } = newDraft();
      const options = createOptions();
      const armed = Promise.withResolvers<ReturnType<typeof armFixture>>();
      options.bridge.arm.mockReturnValue(armed.promise);
      vi.mocked(getDesktopSuperwhisperBridge).mockReturnValue(options.bridge);

      const arming = armSuperwhisperTarget(target);
      store.setPrompt(draftId, "Message A");
      sendByHand(draftId);
      expect(countHandSendsOfStartsForTests()).toBe(1);

      if (outcome === "rejected") {
        armed.reject(new Error("Desktop arm failed"));
      } else {
        armed.resolve({ ...armFixture(target, "ended-arm"), state: "held", reason: "Unavailable" });
      }
      await arming;
      expect(countHandSendsOfStartsForTests()).toBe(0);
    },
  );
});

describe("Superwhisper loss reporting for drafts", () => {
  it("reports a live draft loss without environmentId to its draft session's server and leaves discarded unbound losses alone", async () => {
    const { store, draftId } = newDraft(localId);
    store.retainDraftThread(draftId);
    const promotedDraftId = DraftId.make("promoted-loss-draft");
    const promotedThreadId = ThreadId.make("promoted-loss-thread");
    const promotedRef = scopeThreadRef(localId, promotedThreadId);
    store.setProjectDraftThreadId(
      scopeProjectRef(localId, projectFixture(localId).id),
      promotedDraftId,
      { threadId: promotedThreadId, createdAt },
    );
    store.markDraftThreadPromoting(promotedDraftId, promotedRef);
    store.finalizePromotedDraftThread(promotedDraftId);

    const baseLoss: Omit<SuperwhisperLoss, "captureId" | "draftId"> = {
      environmentId: null,
      threadId: null,
      failureCode: "recording_stalled",
      phase: "recording",
      hadAudio: true,
      ageMs: 500,
      deliveryId: null,
      appVersion: "1.2.3",
    };
    const kept: SuperwhisperLoss[] = [
      { ...baseLoss, captureId: "live-draft-loss", draftId },
      { ...baseLoss, captureId: "promoted-draft-loss", draftId: promotedDraftId },
      { ...baseLoss, captureId: "discarded-unbound-loss", draftId: "gone-draft" },
    ];
    const { bridge } = bridgeFixture();
    const forgotten: string[] = [];
    const listLosses = vi.fn(async () => kept);
    const forgetLosses = vi.fn(async ({ captureIds }: SuperwhisperForgetLossesRequest) => {
      forgotten.push(...captureIds);
    });
    const fullBridge = { ...bridge, listLosses, forgetLosses };
    const send = vi.fn(async () => true);

    const originalGet = appAtomRegistry.get.bind(appAtomRegistry);
    using _registryGet = vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) => {
      if (atom === lossReportingEnvironmentsAtom) return JSON.stringify([localId]) as never;
      return originalGet(atom);
    });

    await reportSuperwhisperLosses(fullBridge, send);

    expect(send).toHaveBeenCalledExactlyOnceWith(localId, {
      losses: [
        {
          captureId: "live-draft-loss",
          threadId: null,
          failureCode: "recording_stalled",
          phase: "recording",
          hadAudio: true,
          ageMs: 500,
          deliveryId: null,
          appVersion: "1.2.3",
        },
        {
          captureId: "promoted-draft-loss",
          threadId: promotedThreadId,
          failureCode: "recording_stalled",
          phase: "recording",
          hadAudio: true,
          ageMs: 500,
          deliveryId: null,
          appVersion: "1.2.3",
        },
      ],
    });
    expect(forgotten).toEqual(["live-draft-loss", "promoted-draft-loss"]);
  });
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

describe("Superwhisper draft model selections", () => {
  const local = scopeThreadRef(localId, recordingThreadId);
  const remote = scopeThreadRef(remoteId, recordingThreadId);
  const localPicks = draftFanoutSelectionsAtom(scopedThreadKey(local));
  const remotePicks = draftFanoutSelectionsAtom(scopedThreadKey(remote));
  const models = [
    { instanceId: providerId, model: "gpt-5.4" },
    { instanceId: providerId, model: "gpt-5.5" },
  ];

  afterEach(() => {
    appAtomRegistry.set(localPicks, null);
    appAtomRegistry.set(remotePicks, null);
  });

  it.each([
    { scenario: "two picked models", picks: models, duringPreparation: false },
    { scenario: "no picks in multiple-model mode", picks: [], duringPreparation: false },
    { scenario: "picks made during preparation", picks: models, duringPreparation: true },
  ])(
    "keeps the transcript in a draft with $scenario",
    async ({ scenario, picks, duringPreparation }) => {
      const { store, draftId, target } = newDraft(remoteId);
      const options = createOptions(local);
      const delivery = deliveryFixture(target, scenario);
      store.setPrompt(draftId, "Written draft");
      if (duringPreparation) {
        vi.mocked(prepareTurnAttachments).mockImplementationOnce(async () => {
          appAtomRegistry.set(remotePicks, picks);
          return [];
        });
      } else {
        appAtomRegistry.set(remotePicks, picks);
      }

      await dispatchSuperwhisperTranscript(delivery, options);

      expect(options.sendTurn).not.toHaveBeenCalled();
      expect(prepareTurnAttachments).toHaveBeenCalledTimes(duringPreparation ? 1 : 0);
      expect(store.getComposerDraft(draftId)?.prompt).toBe(`Written draft\n\n${delivery.text}`);
      expect(appAtomRegistry.get(remotePicks)).toBe(picks);
      expect(lastToast()).toMatchObject({
        type: "error",
        description: "Review the draft and send it.",
      });
      expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledOnce();
    },
  );

  it("keeps the transcript when picks arrive at the dispatch boundary", async () => {
    const { store, draftId, target } = newDraft(remoteId);
    const options = createOptions(local);
    const delivery = deliveryFixture(target, "fanout-before-dispatch");
    const dispatched = vi.fn();
    options.sendTurn.mockImplementationOnce(async ({ beforeDispatch }) => {
      appAtomRegistry.set(remotePicks, models);
      await beforeDispatch?.({} as Parameters<NonNullable<typeof beforeDispatch>>[0]);
      dispatched();
      return AsyncResult.success({ sequence: 1 });
    });

    await dispatchSuperwhisperTranscript(delivery, options);

    expect(options.sendTurn).toHaveBeenCalledOnce();
    expect(dispatched).not.toHaveBeenCalled();
    expect(store.getComposerDraft(draftId)?.prompt).toBe(delivery.text);
    expect(store.getDraftSession(draftId)?.promotedTo).toBeNull();
    expect(appAtomRegistry.get(remotePicks)).toBe(models);
    expect(lastToast()).toMatchObject({
      type: "error",
      description: "Review the draft and send it.",
    });
  });

  it("sends to a single-model draft while the visible draft has picks", async () => {
    const { target } = newDraft(remoteId);
    const options = createOptions(local);
    const delivery = deliveryFixture(target, "single-model-destination");
    appAtomRegistry.set(localPicks, models);

    await dispatchSuperwhisperTranscript(delivery, options);

    expect(options.sendTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        environmentId: remoteId,
        input: expect.objectContaining({
          threadId: remote.threadId,
          message: expect.objectContaining({ text: delivery.text }),
        }),
      }),
    );
    expect(appAtomRegistry.get(localPicks)).toBe(models);
  });

  it("sends to an existing thread even with picks left on its key", async () => {
    const project = projectFixture(localId);
    vi.mocked(readThreadShell).mockReturnValue(
      makeThreadFixture({ ...local, id: local.threadId, projectId: project.id }),
    );
    const options = createOptions(local);
    const delivery = deliveryFixture({ ...local, kind: "thread" }, "existing-thread-with-picks");
    appAtomRegistry.set(localPicks, models);

    await dispatchSuperwhisperTranscript(delivery, options);

    expect(options.sendTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          threadId: local.threadId,
          message: expect.objectContaining({ text: delivery.text }),
        }),
      }),
    );
    expect(options.sendTurn.mock.calls[0]?.[0].input.bootstrap).toBeUndefined();
    expect(appAtomRegistry.get(localPicks)).toBe(models);
  });

  it("replays a send while leaving the next draft and its picks alone", async () => {
    const nextDraft = "My next draft";
    const { store, delivery, ref, ...options } = reloadedDuring(
      "sending",
      "replay-with-picks",
      nextDraft,
    );
    appAtomRegistry.set(localPicks, models);

    await dispatchSuperwhisperTranscript(delivery, options);

    const messageId = `superwhisper:${delivery.deliveryId}`;
    expect(options.sendTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          commandId: messageId,
          message: expect.objectContaining({ messageId, text: delivery.text }),
        }),
      }),
    );
    expect(store.getComposerDraft(ref)?.prompt).toBe(nextDraft);
    expect(appAtomRegistry.get(localPicks)).toBe(models);
  });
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

it.each(["during preparation", "at dispatch", "with an edited transcript"] as const)(
  "stays quiet when the owner sends the draft themselves %s",
  async (moment) => {
    const { store, draftId, target, threadId } = newDraft();
    const ref = scopeThreadRef(localId, threadId);
    const options = createOptions();
    const delivery = {
      ...deliveryFixture(target, `hand-sent-${moment}`),
      folderId: `hand-sent-${moment}`,
    };
    const handId = MessageId.make(`by-hand-${moment}`);
    const ownId = MessageId.make(`superwhisper:${delivery.deliveryId}`);
    const message = (id: MessageId, text: string) => ({
      id,
      role: "user" as const,
      text,
      runId: null,
      createdAt,
      updatedAt: createdAt,
      streaming: false,
    });
    const sendByHand = () => {
      const text = moment === "with an edited transcript" ? "Edited first" : delivery.text;
      const key = pendingSends.admit(localId, threadId, message(handId, text));
      store.markDraftThreadPromoting(draftId, ref);
      store.clearComposerContent(draftId);
      store.finalizePromotedDraftThread(draftId);
      // The thread can show the message, which drops the entry, before preparation ends.
      pendingSends.dismiss(key);
    };
    if (moment === "at dispatch") {
      options.sendTurn.mockImplementationOnce(async ({ beforeDispatch }) => {
        pendingSends.admit(localId, threadId, message(ownId, delivery.text));
        sendByHand();
        await expect(
          beforeDispatch?.({} as Parameters<NonNullable<typeof beforeDispatch>>[0]),
        ).rejects.toThrow();
        pendingSends.failBeforeDispatch(localId, threadId, ownId);
        return AsyncResult.failure(
          Cause.fail(new OrchestrationDispatchCommandError({ message: "The draft changed" })),
        );
      });
    } else {
      vi.mocked(prepareTurnAttachments).mockImplementationOnce(async () => {
        sendByHand();
        return [];
      });
    }
    await dispatchSuperwhisperTranscript(delivery, options);

    expect(toastManager.add).not.toHaveBeenCalled();
    expect(options.sendTurn).toHaveBeenCalledTimes(moment === "at dispatch" ? 1 : 0);
    expect(pendingSends.get(localId, threadId, ownId)).toBeUndefined();
    expect(store.getComposerDraft(ref)?.prompt ?? "").toBe("");
    expect(
      useSuperwhisperStore.getState().isDuplicateAutoSentFolder(delivery.folderId, "again"),
    ).toBe(true);
    expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledOnce();
  },
);

it("still reports a failed send when an unrelated message leaves the transcript in the draft", async () => {
  const { store, draftId, target, threadId } = newDraft();
  const options = createOptions();
  const delivery = deliveryFixture(target, "unrelated-send");
  vi.mocked(prepareTurnAttachments).mockImplementationOnce(async () => {
    const id = MessageId.make("unrelated");
    const key = pendingSends.admit(localId, threadId, {
      id,
      role: "user",
      text: "Something else",
      runId: null,
      createdAt,
      updatedAt: createdAt,
      streaming: false,
    });
    pendingSends.dismiss(key);
    throw new Error("Upload failed");
  });
  await dispatchSuperwhisperTranscript(delivery, options);
  expect(vi.mocked(toastManager.add).mock.calls.at(-1)?.[0]?.type).toBe("error");
  expect(store.getComposerDraft(draftId)?.prompt).toBe(delivery.text);
});

it("checks for a repository without waiting for the remote", async () => {
  const { store, draftId, target } = newDraft();
  store.setDraftThreadContext(draftId, { envMode: "worktree", branch: "main" });
  await dispatchSuperwhisperTranscript(deliveryFixture(target, "local-status"), createOptions());
  expect(runAtomCommand).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    expect.objectContaining({ input: expect.objectContaining({ localOnly: true }) }),
    expect.anything(),
  );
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
    store.addImages(draftId, [image, { ...image, id: "removed", name: "removed.png" }]);
    store.removeImage(draftId, "removed");
    store.setModelSelection(
      draftId,
      { instanceId: providerId, model: "gpt-5.4" },
      { explicit: true },
    );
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
    // The words may name picture 2, which was removed, so the next picture is 3.
    store.addImage(draftId, { ...image, id: "next", name: "next.png" });
    expect(store.getComposerDraft(draftId)?.images).toMatchObject([
      { id: "saved", pictureNumber: 1 },
      { id: "next", pictureNumber: 3 },
    ]);
  },
);

it.each([
  "next draft with a file",
  "next draft with a completed upload",
  "empty composer",
  "edited merged draft",
  "rejected send",
] as const)("reconciles a Superwhisper send with %s", async (scenario) => {
  const threadId = ThreadId.make(`recover-${scenario}`);
  const ref = scopeThreadRef(localId, threadId);
  const store = useComposerDraftStore.getState();
  const options = createOptions(ref);
  const delivery = deliveryFixture({ ...ref, kind: "thread" }, `recover-${scenario}`);
  const file = fileFixture("next-draft-file");
  const linkedThread = threadContextRecord(ref, "A thread link for the next draft");
  const messageId = MessageId.make(`superwhisper:${delivery.deliveryId}`);
  vi.mocked(readThreadShell).mockReturnValue(makeThreadFixture({ ...ref, id: threadId }));
  store.setPrompt(ref, "Draft A");
  const submittedText = `Draft A\n\n${delivery.text}`;
  const message = {
    id: messageId,
    role: "user" as const,
    text: submittedText,
    runId: null,
    createdAt,
    updatedAt: createdAt,
    streaming: false,
  };
  let beforeRestore: ReturnType<typeof store.getComposerDraft> = null;
  options.sendTurn.mockImplementationOnce(async ({ beforeDispatch }) => {
    const key = pendingSends.admit(localId, threadId, message);
    await beforeDispatch?.({} as Parameters<NonNullable<typeof beforeDispatch>>[0]);
    expect(store.getComposerDraft(ref)?.prompt ?? "").toBe("");
    pendingSends.issuing(key);
    if (scenario !== "empty composer" && scenario !== "rejected send") {
      store.setPrompt(ref, "  Draft B with its own text\n");
      store.addFiles(ref, [file], { appendReference: true });
      store.addThreadContexts(ref, [linkedThread], { appendReference: true });
      beforeRestore = store.getComposerDraft(ref);
    }
    pendingSends.finish(key, scenario === "rejected send" ? "rejected" : "unknown");
    return AsyncResult.failure(
      Cause.fail(new OrchestrationDispatchCommandError({ message: "Send failed" })),
    );
  });

  try {
    await dispatchSuperwhisperTranscript(delivery, options);
    const pending = pendingSends.get(localId, threadId, messageId);
    expect(options.sendTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          message: expect.objectContaining({ messageId, text: submittedText }),
        }),
      }),
    );
    const merged = store.getComposerDraft(ref);
    expect(merged?.prompt).toContain(submittedText);
    if (scenario === "rejected send") {
      expect(pending?.delivery).toBe("failed");
      expect(merged?.prompt).toBe(submittedText);
      return;
    }
    expect(pending?.delivery).toBe("uncertain");
    if (scenario === "edited merged draft") store.setPrompt(ref, `${merged!.prompt}\nAn edit`);
    let expected = scenario === "edited merged draft" ? store.getComposerDraft(ref) : beforeRestore;
    if (scenario === "next draft with a completed upload") {
      const attachmentId = "uploaded-next-draft-file";
      store.setFileUpload(ref, file.id, localId, attachmentId);
      expect(expected).not.toBeNull();
      expected = {
        ...expected!,
        files: [{ ...file, uploadedAttachmentId: attachmentId, uploadEnvironmentId: localId }],
      };
    }
    const projection = makeThreadProjectionFixture();
    pendingSends.reconcile(localId, threadId, {
      ...projection,
      messages: [
        {
          ...message,
          threadId,
          nodeId: null,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          createdAt: projection.updatedAt,
          updatedAt: projection.updatedAt,
        },
      ],
    });

    expect(pendingSends.get(localId, threadId, messageId)?.delivery).toBe("accepted");
    expect(store.getComposerDraft(ref)).toEqual(expected);
    if (scenario === "next draft with a file") {
      expect(store.getComposerDraft(ref)?.files[0]?.file).toBe(file.file);
    }
    await dispatchSuperwhisperTranscript(delivery, options);
    expect(options.sendTurn).toHaveBeenCalledOnce();
  } finally {
    const pending = pendingSends.get(localId, threadId, messageId);
    if (pending) pendingSends.dismiss(pending.key);
  }
});

/** Storage as an earlier window left it, with this delivery at a step. */
function reloadedDuring(step: "drafted" | "sending", id: string, left: string) {
  const entries = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  });
  const { store, draftId, target, threadId } = newDraft();
  if (left) store.setPrompt(draftId, left);
  const delivery = deliveryFixture(target, id);
  recordDeliveryStep(delivery, step);
  return { store, draftId, delivery, ref: scopeThreadRef(localId, threadId), ...createOptions() };
}
const lastToast = () => vi.mocked(toastManager.add).mock.calls.at(-1)?.[0];

it.each(["", "My next message"])(
  "after a reload, leaves a transcript its owner took out of the draft: %j",
  async (left) => {
    const { store, draftId, delivery, ...options } = reloadedDuring("drafted", `t-${left}`, left);
    await dispatchSuperwhisperTranscript(delivery, options);
    expect(options.sendTurn).not.toHaveBeenCalled();
    expect(store.getComposerDraft(draftId)?.prompt ?? "").toBe(left);
    expect(lastToast()?.description).toMatch(/^Jones Code closed while sending it\. Check the/);
    expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledOnce();
  },
);

it.each(["accepted", "rejected", "accepted late"] as const)(
  "after a reload during a send, repeats only the transcript beside the next message: %s",
  async (outcome) => {
    const { store, draftId, delivery, ref, ...options } = reloadedDuring(
      "sending",
      `beside-${outcome}`,
      "Half",
    );
    // Typing goes on while the message is prepared.
    vi.mocked(prepareTurnAttachments).mockImplementationOnce(async () => {
      store.setPrompt(draftId, "Half-typed");
      return [];
    });
    if (outcome !== "accepted") {
      options.sendTurn.mockImplementationOnce(async ({ beforeDispatch }) => {
        await beforeDispatch?.({} as Parameters<NonNullable<typeof beforeDispatch>>[0]);
        return AsyncResult.failure(
          Cause.fail(new OrchestrationDispatchCommandError({ message: "No reply" })),
        );
      });
    }
    const whenAccepted = vi.spyOn(pendingSends, "whenAccepted");
    await dispatchSuperwhisperTranscript(delivery, options);
    const messageId = `superwhisper:${delivery.deliveryId}`;
    expect(options.sendTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          commandId: messageId,
          message: expect.objectContaining({ messageId, text: delivery.text }),
        }),
      }),
    );
    if (outcome !== "accepted") {
      expect(store.getComposerDraft(draftId)?.prompt).toBe(`Half-typed\n\n${delivery.text}`);
      expect(lastToast()?.type).toBe("error");
    }
    if (outcome === "accepted late") whenAccepted.mock.calls[0]![3]();
    if (outcome !== "rejected") {
      expect(store.getComposerDraft(ref)?.prompt).toBe("Half-typed");
      expect(lastToast()?.type).toBe("success");
    }
  },
);

it("keeps an interrupted recording's whole message and never sends its words again", async () => {
  const storage = stubMemoryStorage();
  const { store, draftId, threadId, target } = newDraft();
  const { id: _id, file: _bytes, ...metadata } = fileFixture("notes");
  store.addFiles(draftId, [fileFixture("notes")], { appendReference: false });
  store.setPrompt(draftId, "Typed before");
  const uploaded = { ...metadata, id: "uploaded-notes" };
  vi.mocked(prepareTurnAttachments).mockResolvedValueOnce([uploaded]);
  const prepare = (input: Parameters<SendTurn>[0]["input"]) =>
    decodePreparedThreadTurn({
      method: "orchestration.dispatchCommand",
      payload: {
        type: "message.dispatch",
        commandId: input.commandId,
        threadId: input.threadId,
        messageId: input.message.messageId,
        text: input.message.text,
        attachments: input.message.attachments,
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      },
    });
  const issued = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const options = createOptions();
  options.sendTurn.mockImplementationOnce(({ environmentId, input, beforeDispatch }) =>
    sendPendingTurn({
      environmentId,
      input,
      ...(beforeDispatch ? { beforeDispatch } : {}),
      prepare: async () => AsyncResult.success(prepare(input)),
      save: (prepared, savedAt) => saveSend(environmentId, savedAt, prepared),
      dispatch: async (_prepared, onIssuing) => {
        onIssuing?.();
        issued.resolve();
        await reply.promise;
        return AsyncResult.failure(
          Cause.fail(new OrchestrationDispatchCommandError({ message: "No reply" })),
        );
      },
    }),
  );
  const delivery = deliveryFixture(target, "interrupted");
  const messageId = MessageId.make(`superwhisper:${delivery.deliveryId}`);
  const delivering = dispatchSuperwhisperTranscript(delivery, options);
  await issued.promise;

  // A renderer killed here leaves the whole message, and a repeated delivery has nothing to send.
  const savedKey = Object.keys(storage).find((key) => key.includes(messageId))!;
  const saved = storage.getItem(savedKey)!;
  const { payload } = JSON.parse(saved).prepared;
  expect(payload).toMatchObject({ messageId, attachments: [{ id: uploaded.id }] });
  expect(payload.text).toContain("Typed before");
  expect(payload.text).toContain(delivery.text);
  expect(readDeliveryRecord(delivery).step).toBe("handled");
  expect(options.bridge.acknowledgeDelivery).not.toHaveBeenCalled();

  const ref = scopeThreadRef(localId, threadId);
  store.setPrompt(draftId, "Message B");
  reply.resolve();
  await delivering;
  expect(store.getComposerDraft(ref)?.prompt).toBe("Message B");
  expect(pendingSends.get(localId, threadId, messageId)?.delivery).toBe("uncertain");
  expect(lastToast()).toMatchObject({ type: "warning" });
  expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledOnce();

  // The same recording delivered to a window that only has the saved message.
  const again = { ...deliveryFixture(target, "interrupted-again"), armId: "arm-again" };
  storage.setItem(
    savedKey.replace(delivery.deliveryId, again.deliveryId),
    saved.replaceAll(delivery.deliveryId, again.deliveryId),
  );
  await dispatchSuperwhisperTranscript(again, options);
  expect(options.sendTurn).toHaveBeenCalledOnce();
  expect(store.getComposerDraft(ref)?.prompt).toBe("Message B");
  expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledTimes(2);
  pendingSends.dismiss(pendingSends.get(localId, threadId, messageId)!.key);
});

it.each(["matching suffix", "matching insertion range"] as const)(
  "leaves the next draft untouched when replaying a send with a %s",
  async (match) => {
    const { store, draftId, delivery, ref, ...options } = reloadedDuring("sending", match, "");
    const prompt =
      match === "matching suffix"
        ? `My next draft ends with this.\n\n${delivery.text}`
        : `${delivery.text}\n\nMore of my next draft.`;
    store.setPrompt(draftId, prompt);
    const nextDraft = store.getComposerDraft(draftId);
    if (match === "matching insertion range") {
      recordDeliveryStep(delivery, "sending", {
        insertedRange: { start: 0, end: delivery.text.length },
      });
    }

    await dispatchSuperwhisperTranscript(delivery, options);

    expect(store.getComposerDraft(ref)).toEqual(nextDraft);
    const messageId = `superwhisper:${delivery.deliveryId}`;
    expect(options.sendTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          commandId: messageId,
          message: expect.objectContaining({ messageId, text: delivery.text }),
        }),
      }),
    );
  },
);

it("leaves an archived thread's draft alone when replaying a send", async () => {
  const { store, draftId, delivery, ref, ...options } = reloadedDuring(
    "sending",
    "replayed-into-archive",
    "The next draft",
  );
  store.markDraftThreadPromoting(draftId, ref);
  store.finalizePromotedDraftThread(draftId);
  const nextDraft = store.getComposerDraft(ref);
  const projection = makeThreadProjectionFixture();
  vi.spyOn(environmentThreadDetails, "statusAtom").mockReturnValue(Atom.make("live") as never);
  vi.spyOn(environmentThreadDetails, "quietThreadAtom").mockReturnValue(
    Atom.make({
      projection: {
        ...projection,
        thread: { ...projection.thread, id: ref.threadId, archivedAt: projection.updatedAt },
      },
    }) as never,
  );

  await dispatchSuperwhisperTranscript(delivery, options);

  expect(store.getComposerDraft(ref)).toEqual(nextDraft);
  expect(options.sendTurn).not.toHaveBeenCalled();
  expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledOnce();
});

it.each(["not created yet", "deleted", "deleted while open"] as const)(
  "says a thread was deleted unless a draft is still becoming it: %s",
  async (state) => {
    vi.useFakeTimers();
    const { store, draftId, threadId } = newDraft();
    const ref = scopeThreadRef(localId, threadId);
    if (state === "not created yet") store.markDraftThreadPromoting(draftId, ref);
    else store.clearDraftThread(draftId);
    // The client reports all three as deleted until the server sends the thread itself.
    const status = Atom.keepAlive(Atom.make("deleted"));
    const detail = Atom.keepAlive(Atom.make<unknown>(null));
    vi.spyOn(environmentThreadDetails, "statusAtom").mockReturnValue(status as never);
    vi.spyOn(environmentThreadDetails, "quietThreadAtom").mockReturnValue(detail as never);
    for (const kind of ["thread", "question"] as const) {
      const ask = { requestId: RuntimeRequestId.make("r"), questionId: "q" };
      const target = { environmentId: localId, threadId, ...ask, kind };
      const ids = { armId: kind, folderId: kind };
      const delivery = { ...deliveryFixture(target, `${state}-${kind}`), ...ids };
      const options = createOptions();
      appAtomRegistry.set(status, "deleted");
      appAtomRegistry.set(detail, null);
      const sending = dispatchSuperwhisperTranscript(delivery, options);
      await vi.advanceTimersByTimeAsync(100);
      if (state === "deleted") {
        const projection = makeThreadProjectionFixture();
        const thread = { ...projection.thread, deletedAt: createdAt };
        appAtomRegistry.set(detail, { projection: { ...projection, thread } });
        appAtomRegistry.set(status, "live");
      }
      await vi.advanceTimersByTimeAsync(20_000);
      await sending;
      const kept = useComposerDraftStore.getState().getComposerDraft(ref)?.prompt;
      const { title, description } = lastToast()!;
      if (state !== "not created yet") {
        expect(description).toMatch(/^This thread was deleted\. The recording is still available/);
        // A link would make the title an element.
        expect(title).toBe("Couldn't send Superwhisper recording");
        expect(kept).toBeUndefined();
      } else {
        expect(description).toBe(
          kind === "thread"
            ? "The destination thread is unavailable."
            : "The question couldn't be loaded.",
        );
        expect(kept).toBe(delivery.text);
        useComposerDraftStore.getState().setPrompt(ref, "");
      }
      expect(options.sendTurn).not.toHaveBeenCalled();
    }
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

// Splitting one transcript between questions

const START = 1_800_000_000_000;

/** `[text, startSeconds, endSeconds]` */
type Word = readonly [string, number, number];

function timedDelivery(words: ReadonlyArray<Word>, text?: string, rawText?: string) {
  const spoken = words.map(([word]) => word).join(" ");
  return {
    text: text ?? spoken,
    rawText: rawText ?? spoken,
    timeline: {
      recordingStartedAtMs: START,
      segments: words.map(([word, start, end]) => ({
        text: word,
        startMs: start * 1_000,
        endMs: end * 1_000,
      })),
    },
    recordingEndedAtMs: START + 60_000,
  };
}
const mark = (questionId: string, seconds: number): QuestionMark => ({
  questionId,
  pressedAt: START + seconds * 1_000,
});
const parts = (...args: Parameters<typeof splitTranscript>) =>
  Object.fromEntries(splitTranscript(...args).textByQuestionId);

/** Speech at one word per 0.3 s, pausing 1 s after each sentence. */
function speech(text: string): Word[] {
  let at = 0.2;
  return text.split(" ").map((word) => {
    const start = at;
    const end = start + 0.25;
    at = end + (/[.?!]$/.test(word) ? 1 : 0.05);
    return [word, start, end] as const;
  });
}
const endOf = (words: ReadonlyArray<Word>, index: number) => words[index]![2];

describe("chooseCuts", () => {
  const segments = (words: ReadonlyArray<Word>) => timedDelivery(words).timeline.segments;

  it("prefers a sentence end to a longer pause, then the longest pause, then the closest gap", () => {
    const words: Word[] = [
      ["one", 0, 0.5],
      ["two.", 0.6, 1],
      ["three", 1.1, 1.5],
      ["four", 2.2, 2.6],
      ["five", 2.7, 3],
    ];
    expect(chooseCuts(segments(words), [1_600])).toEqual([2]);
    const unpunctuated = words.map(([word, a, b]) => [word.replace(".", ""), a, b] as const);
    expect(chooseCuts(segments(unpunctuated), [1_600])).toEqual([3]);
    const even: Word[] = [0, 1, 2, 3, 4].map((i) => [`w${i}`, i * 0.5, i * 0.5 + 0.4] as const);
    expect(chooseCuts(segments(even), [1_050])).toEqual([2]);
  });

  it("uses the nearest gap when none is within reach, never a point inside a word", () => {
    const words: Word[] = [
      ["a", 0, 0.2],
      ["loooong", 0.3, 9],
      ["b", 9.1, 9.3],
    ];
    expect(chooseCuts(segments(words), [4_000])).toEqual([1]);
    expect(chooseCuts(segments(words), [6_000])).toEqual([2]);
  });

  it("keeps two close presses in order", () => {
    const words = speech("Yes. No. Maybe so then.");
    const cuts = chooseCuts(segments(words), [endOf(words, 0) * 1_000, endOf(words, 1) * 1_000]);
    expect(cuts).toEqual([1, 2]);
  });
});

describe("splitTranscript", () => {
  it("gives a single question the whole delivered text, however often it was pressed", () => {
    const words = speech("um use blue.");
    expect(parts(timedDelivery(words, "Use blue."), [mark("q1", 0), mark("q1", 0.5)])).toEqual({
      q1: "Use blue.",
    });
  });

  it("splits the cleaned-up text where the speaker moved on, snapping to the sentence end", () => {
    const words = speech("um use the blue one. for the second uh keep it small.");
    const result = splitTranscript(
      timedDelivery(words, "Use the blue one. For the second, keep it small."),
      // Pressed a little late, after the next sentence had begun.
      [mark("q1", 1), mark("q2", endOf(words, 4) + 1.3)],
    );
    expect(result.mode).toBe("split");
    expect(Object.fromEntries(result.textByQuestionId)).toEqual({
      q1: "Use the blue one.",
      q2: "For the second, keep it small.",
    });
  });

  it("gives the first question speech from before it was pressed", () => {
    const words = speech("Use blue. Keep it small.");
    expect(parts(timedDelivery(words), [mark("q1", 1.5), mark("q2", 1.6)])).toEqual({
      q1: "Use blue.",
      q2: "Keep it small.",
    });
  });

  it("shares the next speech between questions pressed with none in between", () => {
    const words = speech("Use blue. Keep it small.");
    const second = endOf(words, 1) + 0.5;
    expect(
      parts(timedDelivery(words), [mark("q1", -2), mark("q2", -1), mark("q3", second)]),
    ).toEqual({
      q1: "Use blue.",
      q2: "Use blue.",
      q3: "Keep it small.",
    });
  });

  it("leaves a question pressed after the last word unanswered", () => {
    const words = speech("Use blue.");
    expect(parts(timedDelivery(words, "Use blue!"), [mark("q1", 0), mark("q2", 9)])).toEqual({
      q1: "Use blue!",
    });
  });

  it("joins both parts of a question the speaker came back to", () => {
    const words = speech("Use blue. Keep it small. Actually use green.");
    expect(
      parts(timedDelivery(words), [
        mark("q1", 0),
        mark("q2", endOf(words, 1) + 0.4),
        mark("q1", endOf(words, 4) + 0.4),
      ]),
    ).toEqual({ q1: "Use blue.\n\nActually use green.", q2: "Keep it small." });
  });

  it("uses the raw words for every part when one cut does not line up", () => {
    const words = speech("Use blue. Keep it small. Ship on Friday.");
    const marks = [
      mark("q1", 0),
      mark("q2", endOf(words, 1) + 0.4),
      mark("q3", endOf(words, 4) + 0.4),
    ];
    // The rewrite lost the second answer, so only the first cut can be found in it.
    expect(
      parts(timedDelivery(words, "Use blue. Wholly different ending entirely."), marks),
    ).toEqual({
      q1: "Use blue.",
      q2: "Keep it small.",
      q3: "Ship on Friday.",
    });
  });

  it("splits unspaced scripts exactly", () => {
    const words: Word[] = [
      ["青を", 0, 0.5],
      ["使う。", 0.5, 1],
      ["小さく", 2, 2.5],
      ["する。", 2.5, 3],
    ];
    expect(
      parts(timedDelivery(words, "青を使う。小さくする。", "青を使う。小さくする。"), [
        mark("q1", 0),
        mark("q2", 1.5),
      ]),
    ).toEqual({ q1: "青を使う。", q2: "小さくする。" });
  });

  it("falls back to the timed words when the raw text disagrees with them too", () => {
    const words = speech("alpha beta. gamma delta.");
    expect(
      parts(timedDelivery(words, "nothing alike here", "nor is this"), [
        mark("q1", 0),
        mark("q2", endOf(words, 1) + 0.4),
      ]),
    ).toEqual({ q1: "alpha beta.", q2: "gamma delta." });
  });

  it("gives every question all of it without a timeline", () => {
    const untimed = { ...timedDelivery(speech("Use blue. Keep it small.")), timeline: null };
    const result = splitTranscript(untimed, [mark("q1", 0), mark("q2", 1)]);
    expect(result.mode).toBe("shared");
    expect(Object.fromEntries(result.textByQuestionId)).toEqual({
      q1: "Use blue. Keep it small.",
      q2: "Use blue. Keep it small.",
    });
  });

  it("ignores a press made after an untimed recording had ended", () => {
    const untimed = { ...timedDelivery(speech("Use blue.")), timeline: null };
    expect(parts(untimed, [mark("q1", 0), mark("q2", 63)])).toEqual({ q1: "Use blue." });
  });

  it("returns nothing for an empty transcript", () => {
    expect(parts({ ...timedDelivery([]), text: "  " }, [mark("q1", 0), mark("q2", 1)])).toEqual({});
  });

  it("neither loses nor repeats a word, wherever the presses fall", () => {
    const words = speech(
      "First answer is the blue one. Second we keep it small and simple. Third ship it on Friday. Fourth nothing else to add.",
    );
    const spoken = words.map(([word]) => word);
    const cleaned = spoken.join(" ").replace("the blue one", "the bright blue one");
    const duration = words.at(-1)![2];
    for (const text of [spoken.join(" "), cleaned, "A rewrite with no words in common"]) {
      for (let a = 0.4; a < duration; a += 0.7) {
        for (let b = a + 0.1; b < duration; b += 1.1) {
          const { textByQuestionId } = splitTranscript(timedDelivery(words, text), [
            mark("q1", 0),
            mark("q2", a),
            mark("q3", b),
          ]);
          const joined = [...textByQuestionId.values()];
          // Presses with no words between them share one part, which counts once.
          const once = [...new Set(joined)].join(" ");
          expect([spoken.join(" "), cleaned]).toContain(once);
        }
      }
    }
  });
});

function stubMemoryStorage() {
  // Its keys list like those of a real Storage.
  const storage = Object.create({
    getItem: (key: string) => storage[key] ?? null,
    setItem: (key: string, value: string) => void (storage[key] = value),
    removeItem: (key: string) => void delete storage[key],
  }) as Storage;
  vi.stubGlobal("localStorage", storage);
  return storage;
}

describe("remembered chat cursor delivery", () => {
  it("inserts at the remembered cursor position, sends the full message, and clears the cursor", async () => {
    const { store, draftId, target, threadId } = newDraft(localId);
    const options = createOptions();
    const initialDraft = "First paragraph.\n\nSecond paragraph.";
    store.setPrompt(draftId, initialDraft);
    recordComposerCursor(target, initialDraft, { start: 17, end: 17 });

    const delivery = deliveryFixture(target, "cursor-middle");
    await dispatchSuperwhisperTranscript(delivery, options);

    expect(options.sendTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        environmentId: localId,
        input: expect.objectContaining({
          threadId,
          message: expect.objectContaining({
            text: "First paragraph.\nA formatted recording.\nSecond paragraph.",
          }),
        }),
      }),
    );
    expect(readComposerCursor(target)).toBeNull();
  });

  it("recognizes a mid-draft transcript after reload without duplicating it", async () => {
    const storage = stubMemoryStorage();
    const { store, draftId, target } = newDraft(localId);
    const options = createOptions();
    const delivery = deliveryFixture(target, "cursor-reload-middle");
    const drafted = `Before.\n${delivery.text}\nAfter.`;
    store.setPrompt(draftId, drafted);
    recordDeliveryStep(delivery, "drafted", {
      insertedRange: { start: 8, end: 8 + delivery.text.length },
    });
    expect(storage.getItem("jones.superwhisper.captures.v1")).not.toContain(delivery.text);

    await dispatchSuperwhisperTranscript(delivery, options);

    expect(options.sendTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          message: expect.objectContaining({ text: drafted }),
        }),
      }),
    );
    expect(storage.getItem("jones.superwhisper.captures.v1")).toBeNull();
  });

  it("treats a mid-draft transcript edited before reload as already taken", async () => {
    stubMemoryStorage();
    const { store, draftId, target } = newDraft(localId);
    const options = createOptions();
    const delivery = deliveryFixture(target, "cursor-reload-edited");
    const edited = "Before.\nOwner edited text.\nAfter.";
    store.setPrompt(draftId, edited);
    recordDeliveryStep(delivery, "drafted", {
      insertedRange: { start: 8, end: 8 + delivery.text.length },
    });

    await dispatchSuperwhisperTranscript(delivery, options);

    expect(options.sendTurn).not.toHaveBeenCalled();
    expect(store.getComposerDraft(draftId)?.prompt).toBe(edited);
    expect(options.bridge.acknowledgeDelivery).toHaveBeenCalledOnce();
  });

  it("restores both the pre-insertion draft and remembered cursor if cancelled during preparation", async () => {
    const { store, draftId, target } = newDraft(localId);
    const options = createOptions();
    vi.mocked(getDesktopSuperwhisperBridge).mockReturnValue(options.bridge);
    const initialDraft = "Top line.\n\nBottom line.";
    store.setPrompt(draftId, initialDraft);
    recordComposerCursor(target, initialDraft, { start: 10, end: 10 });

    const delivery = deliveryFixture(target, "cursor-cancel-prep");
    const arm = { ...armFixture(target, delivery.armId), state: "delivering" } as const;
    useSuperwhisperStore.getState().upsertArm(arm, true);

    const prepGate = Promise.withResolvers<[]>();
    vi.mocked(prepareTurnAttachments).mockReturnValueOnce(prepGate.promise);
    const dispatching = dispatchSuperwhisperTranscript(delivery, options);
    await vi.waitFor(() =>
      expect(store.getComposerDraft(draftId)?.prompt).toBe(
        `Top line.\n${delivery.text}\nBottom line.`,
      ),
    );
    await cancelSuperwhisperArm(delivery.armId);
    prepGate.resolve([]);
    await dispatching;

    expect(options.sendTurn).not.toHaveBeenCalled();
    expect(store.getComposerDraft(draftId)?.prompt).toBe(initialDraft);
    expect(readComposerCursor(target)?.selection).toEqual({ start: 10, end: 10 });
  });

  it("uses the pre-promotion draft cursor when delivering to a promoted thread", async () => {
    const { store, draftId, target, threadId } = newDraft(localId);
    const ref = scopeThreadRef(localId, threadId);
    const initialDraft = "Header.\n\nFooter.";
    store.retainDraftThread(draftId);
    recordComposerCursor(target, initialDraft, { start: 8, end: 8 });
    store.markDraftThreadPromoting(draftId, ref);
    store.finalizePromotedDraftThread(draftId);
    store.setPrompt(ref, initialDraft);
    vi.mocked(readThreadShell).mockReturnValue(
      presentThreadShell(localId, {
        ...makeThreadProjectionFixture().thread,
        id: threadId,
        projectId: projectFixture(localId).id,
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        latestRunId: null,
        activeRunId: null,
        itemCount: 1,
        visibleItemCount: 1,
        modelSelection: { instanceId: providerId, model: "gpt-5.5" },
        status: "idle",
        providerInstanceId: providerId,
        pendingRuntimeRequest: null,
        latestVisibleMessage: null,
        latestUserMessageAt: null,
        hasActionableProposedPlan: false,
      }),
    );

    const options = createOptions(ref);
    await dispatchSuperwhisperTranscript(deliveryFixture(target, "cursor-promoted"), options);

    expect(options.sendTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          threadId,
          message: expect.objectContaining({
            text: "Header.\nA formatted recording.\nFooter.",
          }),
        }),
      }),
    );
  });

  it("falls back to paragraph append when no cursor was recorded", () => {
    const result = insertSuperwhisperTranscript("Existing draft  ", "Spoken note.", null);
    expect(result).toEqual({
      prompt: "Existing draft\n\nSpoken note.",
      insertedRange: { start: 14, end: 28 },
      usedRecordedCursor: false,
    });
  });

  it("inserts at a recorded caret in the middle, start, end, and blank lines with natural spacing", () => {
    const ref = scopeThreadRef(localId, ThreadId.make("cursor-cases-thread"));
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly draft: string;
      readonly caret: number;
      readonly transcript: string;
      readonly expected: string;
    }> = [
      {
        name: "blank line between paragraphs",
        draft: "First paragraph.\n\nSecond paragraph.",
        caret: 17,
        transcript: "Middle thought.",
        expected: "First paragraph.\nMiddle thought.\nSecond paragraph.",
      },
      {
        name: "between two spaces",
        draft: "Please fix  and run tests.",
        caret: 11,
        transcript: "the login bug",
        expected: "Please fix the login bug and run tests.",
      },
      {
        name: "right after a word before a space",
        draft: "Please fix the bug.",
        caret: 10,
        transcript: "right away",
        expected: "Please fix right away the bug.",
      },
      {
        name: "right after a space before a word",
        draft: "Please fix the bug.",
        caret: 11,
        transcript: "the login issue.",
        expected: "Please fix the login issue. the bug.",
      },
      {
        name: "start of draft before existing text",
        draft: "Second sentence.",
        caret: 0,
        transcript: "First sentence.",
        expected: "First sentence. Second sentence.",
      },
      {
        name: "start of draft before a newline",
        draft: "\nSecond line.",
        caret: 0,
        transcript: "First line.",
        expected: "First line.\nSecond line.",
      },
      {
        name: "end of draft after a word",
        draft: "Can you check this",
        caret: 18,
        transcript: "in the login file?",
        expected: "Can you check this in the login file?",
      },
      {
        name: "end of draft after trailing space",
        draft: "Can you check this ",
        caret: 19,
        transcript: "in the login file?",
        expected: "Can you check this in the login file?",
      },
      {
        name: "end of draft after blank line",
        draft: "Context:\n\n",
        caret: 10,
        transcript: "Fix the bug.",
        expected: "Context:\n\nFix the bug.",
      },
      {
        name: "before an @file mention",
        draft: "Check @AGENTS.md please",
        caret: 6,
        transcript: "the rules in",
        expected: "Check the rules in @AGENTS.md please",
      },
      {
        name: "right after an @file mention",
        draft: "Check @AGENTS.md",
        caret: 16,
        transcript: "for guidance.",
        expected: "Check @AGENTS.md for guidance.",
      },
      {
        name: "inside empty parentheses",
        draft: "See () for details.",
        caret: 5,
        transcript: "the logs",
        expected: "See (the logs) for details.",
      },
      {
        name: "inside parentheses before a word",
        draft: "See (details) here.",
        caret: 5,
        transcript: "all",
        expected: "See (all details) here.",
      },
      {
        name: "before a comma",
        draft: "Hello, world.",
        caret: 5,
        transcript: "there",
        expected: "Hello there, world.",
      },
      {
        name: "before a quoted transcript",
        draft: "Please say",
        caret: 10,
        transcript: '"hello"',
        expected: 'Please say "hello"',
      },
      {
        name: "CJK text without adding spaces",
        draft: "確認してください",
        caret: 2,
        transcript: "すぐに",
        expected: "確認すぐにしてください",
      },
    ];

    for (const testCase of cases) {
      recordComposerCursor(ref, testCase.draft, {
        start: testCase.caret,
        end: testCase.caret,
      });
      const result = insertSuperwhisperTranscript(
        testCase.draft,
        testCase.transcript,
        readComposerCursor(ref),
      );
      expect(result.prompt, testCase.name).toBe(testCase.expected);
      expect(result.usedRecordedCursor, testCase.name).toBe(true);
      expect(
        result.prompt.slice(result.insertedRange.start, result.insertedRange.end).trim(),
        testCase.name,
      ).toBe(testCase.transcript.trim());
    }
  });

  it("replaces a partial selection while keeping a select-all draft intact", () => {
    const ref = scopeThreadRef(localId, ThreadId.make("cursor-selection-thread"));
    const draft = "Please replace old text here.";
    recordComposerCursor(ref, draft, { start: 15, end: 23 });
    expect(insertSuperwhisperTranscript(draft, "new words", readComposerCursor(ref)).prompt).toBe(
      "Please replace new words here.",
    );

    // Selection that swallowed the trailing space still keeps words separated.
    recordComposerCursor(ref, draft, { start: 15, end: 24 });
    expect(insertSuperwhisperTranscript(draft, "new words", readComposerCursor(ref)).prompt).toBe(
      "Please replace new words here.",
    );

    // Select-all is treated like a leftover copy selection and keeps the existing draft.
    recordComposerCursor(ref, draft, { start: 0, end: draft.length });
    expect(insertSuperwhisperTranscript(draft, "Added note.", readComposerCursor(ref)).prompt).toBe(
      "Please replace old text here. Added note.",
    );
  });

  it("maps the recorded position across external edits without splitting inline tokens", () => {
    const ref = scopeThreadRef(localId, ThreadId.make("cursor-shifted-thread"));
    const original = "Check @AGENTS.md please";
    recordComposerCursor(ref, original, { start: 16, end: 16 });
    const shifted = "Urgent: Check @AGENTS.md please";
    const result = insertSuperwhisperTranscript(shifted, "right now", readComposerCursor(ref));
    expect(result.prompt).toBe("Urgent: Check @AGENTS.md right now please");

    const beforeToken = "Look at @README.md now";
    recordComposerCursor(ref, beforeToken, { start: 12, end: 12 });
    const rewritten = "Look at @AGENTS.md now";
    const safe = insertSuperwhisperTranscript(rewritten, "carefully", readComposerCursor(ref));
    expect(safe.prompt).toContain("@AGENTS.md");
    expect(safe.prompt).toBe("Look at @AGENTS.md carefully now");
  });

  it("persists offsets across reloads without storing prompt text", () => {
    const storage = stubMemoryStorage();
    const ref = scopeThreadRef(localId, ThreadId.make("cursor-persist-thread"));
    const secretDraft = "Top secret draft body.\n\nFooter.";
    recordComposerCursor(ref, secretDraft, { start: 23, end: 23 });
    const raw = storage.getItem("jones.superwhisper.composerCursor.v1");
    expect(raw).not.toBeNull();
    expect(raw).not.toContain("Top secret");
    expect(raw).not.toContain("Footer");

    rehydrateComposerCursorsForTests();
    const rehydrated = readComposerCursor(ref);
    expect(rehydrated?.text).toBeNull();
    expect(insertSuperwhisperTranscript(secretDraft, "Inserted.", rehydrated).prompt).toBe(
      "Top secret draft body.\nInserted.\nFooter.",
    );

    // If the draft changed after reload without a new cursor placement, fall back cleanly.
    expect(
      insertSuperwhisperTranscript("Different draft after reload", "Inserted.", rehydrated).prompt,
    ).toBe("Different draft after reload\n\nInserted.");
  });

  it("migrates a draft cursor on promotion, clears when emptied, and prefers newer cross-window offsets", () => {
    const storage = stubMemoryStorage();
    const draftId = DraftId.make("cursor-migrate-draft");
    const ref = scopeThreadRef(localId, ThreadId.make("cursor-migrate-thread"));
    const draft = "Line one.\n\nLine two.";
    recordComposerCursor(draftId, draft, { start: 10, end: 10 });
    migrateComposerCursor(draftId, ref);
    expect(readComposerCursor(draftId)).toBeNull();
    expect(readComposerCursor(ref)?.selection).toEqual({ start: 10, end: 10 });

    recordComposerCursor(ref, "", { start: 0, end: 0 });
    expect(readComposerCursor(ref)).toBeNull();

    recordComposerCursor(ref, draft, { start: 4, end: 4 });
    clearComposerCursor(ref);
    expect(readComposerCursor(ref)).toBeNull();

    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const sharedDraft = "Alpha beta gamma";
    recordComposerCursor(ref, sharedDraft, { start: 5, end: 5 });

    // Simulate a pop-out window writing a newer position into shared localStorage.
    vi.setSystemTime(2_000);
    const stored = JSON.parse(storage.getItem("jones.superwhisper.composerCursor.v1")!);
    const key = `thread:${ref.environmentId}:${ref.threadId}`;
    stored[key] = { ...stored[key], start: 10, end: 10, updatedAt: 2_000 };
    storage.setItem("jones.superwhisper.composerCursor.v1", JSON.stringify(stored));

    const result = insertSuperwhisperTranscript(sharedDraft, "delta", readComposerCursor(ref));
    expect(result.prompt).toBe("Alpha beta delta gamma");
  });
});
