import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { decodePreparedThreadTurn } from "@t3tools/client-runtime/jones/preparedThreadTurn";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { initialMessageCommandId } from "@t3tools/contracts/jones/deliveryEvidence";
import {
  OrchestrationV2DispatchCommandError,
  OrchestrationV2ThreadLaunchError,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { useComposerDraftStore } from "../../composerDraftStore";
import { clearSubmittedComposer } from "../../components/chat/composerSendRecovery";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";
import { fileContextReference } from "../../lib/composerContextRecords";
import {
  canCopyPendingMessage,
  copyPendingMessage,
  createCopyFailedMessageAction,
  createPendingComposerRecovery,
  notifyFailedSendKeptDraft,
} from "./composerRecovery";
import { toastManager } from "../../components/ui/toast";
import {
  copiedComposerAttachmentFile,
  rememberCopiedComposerAttachments,
} from "~/lib/copiedComposerAttachments";
import { createPendingSendStore } from "./store";
import {
  adoptSavedSends,
  hasSavedSend,
  savedChatMessage,
  saveSend,
  type SavedSend,
} from "./savedSends";
import {
  bindRecoveredRejectedTurn,
  freshPreparedTurnAfterRejection,
  sendPendingTurn,
} from "./send";

const target = scopeThreadRef(EnvironmentId.make("web-recovery"), ThreadId.make("thread"));
const messageId = MessageId.make("original-message");
const commandId = CommandId.make("original-command");
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
const input: StartThreadTurnInput = {
  threadId: target.threadId,
  runtimeMode: "full-access",
  interactionMode: "default",
  message: { messageId, role: "user", text: "original draft", attachments: [] },
};
const prepared = decodePreparedThreadTurn({
  method: "orchestration.dispatchCommand",
  payload: {
    type: "message.dispatch",
    commandId,
    threadId: target.threadId,
    messageId,
    text: input.message.text,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "start_immediately" },
    runtimeMode: "full-access",
    interactionMode: "default",
  },
});
const failure = (status?: "accepted" | "rejected") =>
  AsyncResult.failure(
    Cause.fail(
      new OrchestrationV2DispatchCommandError({
        commandId,
        commandType: "message.dispatch",
        message: "Dispatch response failed",
        ...(status
          ? {
              deliveryEvidence: {
                kind: "dispatch" as const,
                commandId,
                commandType: "message.dispatch",
                threadId: target.threadId,
                status,
              },
            }
          : {}),
      }),
    ),
  );
function setup() {
  const store = createPendingSendStore();
  const drafts = useComposerDraftStore.getState();
  drafts.setModelSelection(target, selection, { explicit: true });
  drafts.setPrompt(target, input.message.text);
  const file = new File(["image"], "recovery.png", { type: "image/png" });
  const image = {
    type: "image" as const,
    id: "image",
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    file,
    previewUrl: URL.createObjectURL(file),
  };
  onTestFinished(() => URL.revokeObjectURL(image.previewUrl));
  drafts.addImages(target, [image]);
  const attachmentFile = new File(["document"], "recovery.txt", { type: "text/plain" });
  drafts.addFiles(target, [
    {
      type: "file",
      id: "document",
      name: attachmentFile.name,
      mimeType: attachmentFile.type,
      sizeBytes: attachmentFile.size,
      file: attachmentFile,
    },
  ]);
  const snapshot = drafts.getComposerDraft(target)!;
  const promptRef = { current: snapshot.prompt };
  const owner = {
    routeThreadKey: "original-route",
    currentRouteThreadKeyRef: { current: "original-route" },
    composerDraftTarget: target,
    promptRef,
    isCurrentSend: () => true,
    resetCursor: vi.fn(),
  };
  const cleared = clearSubmittedComposer({ ...owner, expectedDraft: snapshot })!;
  const images = { current: [] as typeof snapshot.images };
  const files = { current: [] as typeof snapshot.files };
  const recovery = createPendingComposerRecovery(() => ({
    ...owner,
    expectedDraft: cleared.draft,
    backgroundDraftOpened: false,
    composerImagesRef: images,
    composerFilesRef: files,
    composerTerminalContextsRef: { current: [] },
    snapshot,
  }));
  const key = store.admit(target.environmentId, target.threadId, {
    id: messageId,
    role: "user",
    text: input.message.text,
    runId: null,
    createdAt: "2026-11-02T20:00:00Z",
    updatedAt: "2026-11-02T20:00:00Z",
    streaming: false,
  });
  store.whenRejected(target.environmentId, target.threadId, messageId, recovery.rejected);
  store.whenAccepted(target.environmentId, target.threadId, messageId, recovery.accepted);
  return { store, drafts, key, promptRef, images, files };
}
const projection = {
  messages: [{ id: messageId }],
  runs: [],
  visibleTurnItems: [],
} as unknown as OrchestrationV2ThreadProjection;

describe("web receipt recovery through send and draft stores", () => {
  const initialState = useComposerDraftStore.getState();
  afterEach(() => {
    useComposerDraftStore.getState().clearComposerContent(target);
    useComposerDraftStore.setState(initialState, true);
  });

  it.each([false, true])(
    "restores exact rejection and attachments, including rejection after frozen Retry: %s",
    async (retry) => {
      const { store, drafts, images, files, key } = setup();
      const prepare = vi.fn(async () => AsyncResult.success(prepared));
      const dispatch = vi.fn(async (_value: typeof prepared) => failure("rejected"));
      if (retry) dispatch.mockResolvedValueOnce(failure());
      await sendPendingTurn({
        environmentId: target.environmentId,
        input,
        store,
        prepare,
        dispatch,
      });
      if (retry) {
        expect(store.getSnapshot()[0]).toMatchObject({
          delivery: "uncertain",
          working: true,
          prepared,
        });
        expect(drafts.getComposerDraft(target)?.prompt).toBe("");
        const originalRetry = store.getSnapshot()[0]!.retry!;
        await originalRetry();
        await originalRetry();
        expect(dispatch).toHaveBeenCalledTimes(2);
      }
      expect(store.getSnapshot()[0]).toMatchObject({
        delivery: "failed",
        working: false,
        inFlight: false,
      });
      expect(store.getSnapshot()[0]?.retry).toBeUndefined();
      expect(drafts.getComposerDraft(target)?.prompt).toBe(input.message.text);
      expect(images.current).toHaveLength(1);
      expect(images.current[0]?.file).toBeDefined();
      expect(files.current[0]?.file).toBeDefined();
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(dispatch.mock.calls.every(([value]) => value === prepared)).toBe(true);
      store.dismiss(key);
    },
  );

  it.each([false, true])(
    "late acceptance removes only unchanged restored content; newer content: %s",
    async (newer) => {
      const { store, drafts, key, images, files } = setup();
      await sendPendingTurn({
        environmentId: target.environmentId,
        input,
        store,
        prepare: async () => AsyncResult.success(prepared),
        dispatch: async () => failure("rejected"),
      });
      const nextSelection = { ...selection, model: "gpt-6-astra" };
      drafts.setModelSelection(target, nextSelection, { explicit: true });
      if (newer) drafts.setPrompt(target, "newer unsent draft");
      store.reconcile(target.environmentId, target.threadId, projection);
      expect(store.getSnapshot()[0]?.delivery).toBe("accepted");
      expect(drafts.getComposerDraft(target)?.prompt).toBe(newer ? "newer unsent draft" : "");
      expect(images.current).toHaveLength(newer ? 1 : 0);
      expect(files.current).toHaveLength(newer ? 1 : 0);
      expect(drafts.getComposerDraft(target)).toMatchObject({
        activeProvider: selection.instanceId,
        modelSelectionExplicit: true,
        modelSelectionByProvider: { [selection.instanceId]: nextSelection },
      });
      store.dismiss(key);
    },
  );

  it.each(["accepted", "rejected"] as const)(
    "preserves newer edits through a failed response proving %s",
    async (status) => {
      const { store, drafts, key } = setup();
      drafts.setPrompt(target, "newer text while waiting");
      await sendPendingTurn({
        environmentId: target.environmentId,
        input,
        store,
        prepare: async () => AsyncResult.success(prepared),
        dispatch: async () => failure(status),
      });
      expect(drafts.getComposerDraft(target)?.prompt).toBe("newer text while waiting");
      store.reconcile(target.environmentId, target.threadId, projection);
      expect(store.getSnapshot()[0]?.delivery).toBe("accepted");
      expect(drafts.getComposerDraft(target)?.prompt).toBe("newer text while waiting");
      store.finish(key, {
        kind: "dispatch",
        commandId,
        commandType: "message.dispatch",
        threadId: target.threadId,
        status: "rejected",
      });
      expect(store.getSnapshot()[0]?.delivery).toBe("accepted");
      expect(drafts.getComposerDraft(target)?.prompt).toBe("newer text while waiting");
      store.dismiss(key);
    },
  );

  it("offers Copy only when full content and context are restorable, and omits Copy on uncertain delivery", async () => {
    const added: Array<Parameters<typeof toastManager.add>[0]> = [];
    const addSpy = vi.spyOn(toastManager, "add").mockImplementation((options) => {
      added.push(options);
      return "toast-id";
    });
    const written: Array<Record<string, Blob>> = [];
    const writeSpy = vi.fn(async (items: ReadonlyArray<ClipboardItem>) => {
      for (const item of items) {
        const entry: Record<string, Blob> = {};
        for (const type of item.types) entry[type] = await item.getType(type);
        written.push(entry);
      }
    });
    const writeTextSpy = vi.fn(async () => undefined);
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { clipboard: { write: writeSpy, writeText: writeTextSpy } });
    class FakeClipboardItem {
      readonly types: ReadonlyArray<string>;
      readonly #data: Record<string, Blob>;
      constructor(data: Record<string, Blob>) {
        this.#data = data;
        this.types = Object.keys(data);
      }
      async getType(type: string) {
        return this.#data[type]!;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    const m = ((value: string) => value) as unknown as Parameters<
      typeof notifyFailedSendKeptDraft
    >[0]["m"];
    const file = new File(["png"], "shot.png", { type: "image/png" });
    const image = {
      type: "image" as const,
      id: "shot-1",
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
      previewUrl: URL.createObjectURL(file),
    };
    onTestFinished(() => {
      addSpy.mockRestore();
      rememberCopiedComposerAttachments(target.environmentId, new Map());
      URL.revokeObjectURL(image.previewUrl);
      vi.unstubAllGlobals();
    });

    // Image-only with a copyable attachment offers Copy without a leading blank line and dismisses.
    const imageOnlyDismissable = notifyFailedSendKeptDraft({
      environmentId: target.environmentId,
      threadId: target.threadId,
      draftText: "",
      outgoingMessageContext: undefined,
      attachments: [image],
      m,
    });
    expect(imageOnlyDismissable).toBe(true);
    expect(added[0]).toMatchObject({
      type: "error",
      title: "Message not sent",
      description: "Your new draft was kept. Copy the failed message to send it again.",
      timeout: 0,
      actionProps: { children: "Copy message" },
    });
    (added[0]?.actionProps as { onClick?: () => void } | undefined)?.onClick?.();
    await vi.waitFor(() => expect(written).toHaveLength(1));
    const imageOnlyPlain = await written[0]!["text/plain"]!.text();
    expect(imageOnlyPlain.startsWith("\n")).toBe(false);
    expect(imageOnlyPlain).toContain("shot.png");

    const textWithImageDismissable = notifyFailedSendKeptDraft({
      environmentId: target.environmentId,
      threadId: target.threadId,
      draftText: "Describe this",
      outgoingMessageContext: undefined,
      attachments: [image],
      m,
    });
    expect(textWithImageDismissable).toBe(true);
    expect(added[1]).toMatchObject({
      type: "error",
      title: "Message not sent",
      description: "Your new draft was kept. Copy the failed message to send it again.",
      timeout: 0,
      actionProps: { children: "Copy message" },
    });
    (added[1]?.actionProps as { onClick?: () => void } | undefined)?.onClick?.();
    await vi.waitFor(() => expect(written).toHaveLength(2));
    const plain = await written[1]!["text/plain"]!.text();
    expect(plain).toContain("Describe this");
    const rawFragment = await written[1]![COMPOSER_CONTEXT_CLIPBOARD_MIME]!.text();
    const fragment = decodeComposerContextFragment(rawFragment);
    expect(fragment?.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "image", label: "shot.png", attachmentId: "shot-1" }),
      ]),
    );
    expect(copiedComposerAttachmentFile(target.environmentId, "shot-1")).toBe(file);

    const uncopyableFile = {
      type: "file" as const,
      id: "unbacked-file-1",
      name: "notes.pdf",
      mimeType: "application/pdf",
      sizeBytes: 12,
      file: null,
    };
    const uncopyableDismissable = notifyFailedSendKeptDraft({
      environmentId: target.environmentId,
      threadId: target.threadId,
      draftText: "See attached",
      outgoingMessageContext: undefined,
      attachments: [uncopyableFile],
      m,
    });
    expect(uncopyableDismissable).toBe(false);
    expect(added[2]).toMatchObject({
      type: "error",
      title: "Message not sent",
      description: "Your new draft was kept.",
      timeout: 0,
    });
    expect(added[2]?.actionProps).toBeUndefined();

    // Non-inline reply target (ResponseContextRecord) would be dropped by copying, so keep the row.
    const replyToDismissable = notifyFailedSendKeptDraft({
      environmentId: target.environmentId,
      threadId: target.threadId,
      draftText: "Follow up on that",
      outgoingMessageContext: {
        records: [
          {
            version: 1,
            kind: "response",
            contextId: ComposerContextId.make("reply-ctx-1"),
            label: "Earlier reply",
            itemId: TurnItemId.make("turn-item-1"),
            citation: {
              version: 1,
              environmentId: target.environmentId,
              threadId: target.threadId,
              messageId: MessageId.make("assistant-msg-1"),
              text: "Some assistant text",
              start: 0,
              end: 19,
              prefix: "",
              suffix: "",
            },
          },
        ],
      },
      attachments: [],
      m,
    });
    expect(replyToDismissable).toBe(false);
    expect(added[3]).toMatchObject({
      type: "error",
      title: "Message not sent",
      description: "Your new draft was kept.",
      timeout: 0,
    });
    expect(added[3]?.actionProps).toBeUndefined();

    // Other non-inline context records (e.g. non-inline terminal context) also keep the row.
    const nonInlineTerminalDismissable = notifyFailedSendKeptDraft({
      environmentId: target.environmentId,
      threadId: target.threadId,
      draftText: "Explain this failure",
      outgoingMessageContext: {
        records: [
          {
            version: 1,
            kind: "terminal",
            contextId: ComposerContextId.make("term-ctx-1"),
            label: "Terminal 1",
            terminalId: "term-1",
            terminalLabel: "Terminal 1",
            lineStart: 1,
            lineEnd: 2,
            text: "error output",
          },
        ],
      },
      attachments: [],
      m,
    });
    expect(nonInlineTerminalDismissable).toBe(false);
    expect(added[4]?.actionProps).toBeUndefined();

    // Top-level message context (e.g. checkoutRecreation) cannot be copied, so keep the row.
    const topLevelContextDismissable = notifyFailedSendKeptDraft({
      environmentId: target.environmentId,
      threadId: target.threadId,
      draftText: "Recreate checkout",
      outgoingMessageContext: {
        records: [],
        checkoutRecreation: { requested: true },
      },
      attachments: [],
      m,
    });
    expect(topLevelContextDismissable).toBe(false);
    expect(added[5]?.actionProps).toBeUndefined();

    const uncertainDismissable = notifyFailedSendKeptDraft({
      environmentId: target.environmentId,
      threadId: target.threadId,
      draftText: "Describe this",
      outgoingMessageContext: undefined,
      attachments: [image],
      m,
      uncertain: true,
    });
    expect(uncertainDismissable).toBe(false);
    expect(added[6]).toMatchObject({
      type: "warning",
      title: "Message may not have been sent",
      description: "Your new draft was kept.",
      timeout: 0,
    });
    expect(added[6]?.actionProps).toBeUndefined();
  });
});

describe("a message saved until its server confirms it", () => {
  const createdAt = "2027-01-01T20:00:00.000Z";
  const full = decodePreparedThreadTurn({
    ...prepared,
    payload: {
      ...prepared.payload,
      attachments: [
        { type: "file", id: "uploaded-doc", name: "doc.txt", mimeType: "text/plain", sizeBytes: 8 },
      ],
      context: {
        version: 1,
        records: [
          {
            version: 1,
            contextId: ComposerContextId.make("context_reply"),
            kind: "response",
            label: "Reply",
            itemId: TurnItemId.make("answer"),
            citation: {
              version: 1,
              environmentId: target.environmentId,
              threadId: target.threadId,
              messageId: MessageId.make("answer"),
              text: "Quoted answer",
              start: 0,
              end: 13,
              prefix: "",
              suffix: "",
            },
          },
        ],
      },
    },
  });
  let storage: Record<string, string>;
  beforeEach(() => {
    const methods = {
      getItem: (key: string) => storage[key] ?? null,
      setItem: (key: string, value: string) => {
        storage[key] = value;
      },
      removeItem: (key: string) => {
        delete storage[key];
      },
    };
    storage = Object.create(methods) as Record<string, string>;
    vi.stubGlobal("localStorage", storage);
  });
  afterEach(() => vi.unstubAllGlobals());
  const phase = () => {
    const text = Object.values(storage)[0];
    return text === undefined ? null : (JSON.parse(text) as SavedSend).phase;
  };
  const send = (
    store: ReturnType<typeof createPendingSendStore>,
    dispatch: Parameters<typeof sendPendingTurn>[0]["dispatch"],
    onSaved = async () => {},
  ) =>
    sendPendingTurn({
      environmentId: target.environmentId,
      input: { ...input, createdAt },
      store,
      prepare: async () => AsyncResult.success(full),
      save: (prepared, createdAt) => saveSend(target.environmentId, createdAt, prepared),
      onSaved,
      dispatch,
    });

  it("is saved whole before its draft lets go and marked issued only as it leaves", async () => {
    const store = createPendingSendStore();
    const phases: Array<string | null> = [];
    await send(
      store,
      async (_prepared, onIssuing) => {
        phases.push(phase());
        onIssuing?.();
        phases.push(phase());
        return failure();
      },
      async () => void phases.push(phase()),
    );
    expect(phases).toEqual(["prepared", "prepared", "issuing"]);
    expect(store.getSnapshot()[0]?.delivery).toBe("uncertain");

    // What the next window reads.
    const saved = JSON.parse(Object.values(storage)[0]!) as SavedSend;
    const restored = decodePreparedThreadTurn(saved.prepared);
    expect(restored).toEqual(full);
    expect(savedChatMessage({ ...saved, prepared: restored })).toMatchObject({
      id: messageId,
      text: input.message.text,
      attachments: [{ id: "uploaded-doc" }],
      context: { records: [{ citation: { text: "Quoted answer" } }] },
      createdAt,
    });

    store.reconcile(target.environmentId, target.threadId, projection);
    expect(phase()).toBeNull();
  });

  it("is not sent and keeps its draft when it does not fit", async () => {
    vi.stubGlobal(
      "localStorage",
      Object.assign(Object.create(storage), {
        setItem: () => {
          throw new DOMException("full", "QuotaExceededError");
        },
      }),
    );
    const store = createPendingSendStore();
    const dispatch = vi.fn(async () => AsyncResult.success({ sequence: 1 }));
    const released = vi.fn(async () => {});
    const result = await send(store, dispatch, released);
    expect(result._tag === "Failure" && String(Cause.squash(result.cause))).toContain(
      "could not save the message",
    );
    expect(dispatch).not.toHaveBeenCalled();
    expect(released).not.toHaveBeenCalled();
    expect(store.getSnapshot()[0]).toMatchObject({ delivery: "failed", issued: false });
  });

  it("outlives a rejection until its draft is back or it is dismissed", async () => {
    for (const settle of ["forgetSaved", "dismiss"] as const) {
      const store = createPendingSendStore();
      await send(store, async () => failure("rejected"));
      expect(phase()).toBe("rejected");
      store[settle](store.getSnapshot()[0]!.key);
      expect(phase()).toBeNull();
    }
  });

  it("is resumed only when it provably never left, and left alone when it cannot be read", async () => {
    const adopted = () => {
      const seen: boolean[] = [];
      adoptSavedSends((_key, _saved, provenUnissued) => seen.push(provenUnissued));
      return seen;
    };
    const own = createPendingSendStore();
    await send(own, async () => failure());
    const [key, text] = Object.entries(storage)[0]!;
    own.dismiss(own.getSnapshot()[0]!.key);

    vi.stubGlobal("navigator", {});
    storage[key] = text;
    expect(phase()).toBe("prepared");
    // Without locks another window may be sending it.
    expect(adopted()).toEqual([false]);
    storage[key] = text.replace('"version":1', '"version":2');
    expect(adopted()).toEqual([]);
    expect(hasSavedSend(messageId)).toBe(false);
    expect(storage[key]).toBeDefined();
  });

  it("resends a kept confirmed-rejected dispatch with a fresh command and message identity", async () => {
    const store = createPendingSendStore();
    const dispatch = vi
      .fn<Parameters<typeof sendPendingTurn>[0]["dispatch"]>()
      .mockResolvedValueOnce(failure("rejected"))
      .mockResolvedValueOnce(AsyncResult.success({ sequence: 2 }));
    await send(store, dispatch);
    const failed = store.getSnapshot()[0]!;
    expect(failed.delivery).toBe("failed");
    expect(failed.retry).toBeUndefined();
    expect(failed.resend).toBeTypeOf("function");

    await failed.resend!();
    expect(dispatch).toHaveBeenCalledTimes(2);
    const firstSent = dispatch.mock.calls[0]![0];
    const secondSent = dispatch.mock.calls[1]![0];
    expect(secondSent.method).toBe("orchestration.dispatchCommand");
    expect(secondSent.payload.commandId).not.toBe(firstSent.payload.commandId);
    if (
      firstSent.method !== "orchestration.dispatchCommand" ||
      secondSent.method !== "orchestration.dispatchCommand"
    ) {
      throw new Error("Expected dispatch commands");
    }
    expect(secondSent.payload.messageId).not.toBe(firstSent.payload.messageId);
    expect(secondSent.payload.attachments).toEqual(firstSent.payload.attachments);
    expect(secondSent.payload.context).toEqual(firstSent.payload.context);
    expect(store.getSnapshot()).toHaveLength(1);
    expect(store.getSnapshot()[0]).toMatchObject({
      delivery: "accepted",
      message: { id: secondSent.payload.messageId },
    });
    expect(phase()).toBeNull();
  });

  it("handles launch rejection resend safely without duplicating accepted thread creation", async () => {
    const launchThreadId = ThreadId.make("launch-target-thread");
    const launchCommandId = CommandId.make("launch-command-1");
    const launchMessageId = MessageId.make("launch-message-1");
    const projectId = ProjectId.make("launch-project");
    const launchPrepared = decodePreparedThreadTurn({
      method: "orchestration.launchThread",
      payload: {
        commandId: launchCommandId,
        creationSource: "web",
        threadId: launchThreadId,
        projectId,
        title: "Launch test",
        generateTitle: false,
        modelSelection: selection,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: {
          messageId: launchMessageId,
          text: "First launch prompt",
          attachments: [
            {
              type: "file",
              id: "uploaded-doc",
              name: "doc.txt",
              mimeType: "text/plain",
              sizeBytes: 8,
            },
          ],
        },
      },
    });

    // When creation succeeded and only the initial message was rejected, resend as message.dispatch.
    const acceptedCreationEvidence = {
      kind: "launch" as const,
      commandId: launchCommandId,
      projectId,
      creation: { status: "accepted" as const, threadId: launchThreadId },
      initialMessage: {
        status: "rejected" as const,
        commandId: initialMessageCommandId(launchCommandId),
        messageId: launchMessageId,
      },
    };
    const store = createPendingSendStore();
    const dispatch = vi
      .fn<Parameters<typeof sendPendingTurn>[0]["dispatch"]>()
      .mockResolvedValueOnce(
        AsyncResult.failure(
          Cause.fail(
            new OrchestrationV2ThreadLaunchError({
              commandId: launchCommandId,
              projectId,
              message: "Initial message rejected",
              deliveryEvidence: acceptedCreationEvidence,
            }),
          ),
        ),
      )
      .mockResolvedValueOnce(AsyncResult.success({ sequence: 2 }));
    await sendPendingTurn({
      environmentId: target.environmentId,
      input: {
        ...input,
        threadId: launchThreadId,
        createdAt,
        message: { ...input.message, messageId: launchMessageId, text: "First launch prompt" },
      },
      store,
      prepare: async () => AsyncResult.success(launchPrepared),
      dispatch,
    });
    const failedLaunch = store.getSnapshot()[0]!;
    expect(failedLaunch.delivery).toBe("failed");
    expect(failedLaunch.retry).toBeUndefined();
    expect(failedLaunch.resend).toBeTypeOf("function");

    await failedLaunch.resend!();
    expect(dispatch).toHaveBeenCalledTimes(2);
    const second = dispatch.mock.calls[1]![0];
    expect(second.method).toBe("orchestration.dispatchCommand");
    if (second.method !== "orchestration.dispatchCommand") {
      throw new Error("Expected message.dispatch after accepted thread creation");
    }
    expect(second.payload.threadId).toBe(launchThreadId);
    expect(second.payload.commandId).not.toBe(launchCommandId);
    expect(second.payload.messageId).not.toBe(launchMessageId);
    expect(second.payload.attachments).toEqual([
      expect.objectContaining({ id: "uploaded-doc", name: "doc.txt" }),
    ]);

    // When thread creation itself was rejected, resend as a fresh launchThread.
    const rejectedCreation = freshPreparedTurnAfterRejection(
      launchPrepared,
      { ...acceptedCreationEvidence, creation: { status: "rejected" } },
      true,
    );
    expect(rejectedCreation?.method).toBe("orchestration.launchThread");
    expect(rejectedCreation?.payload.commandId).not.toBe(launchCommandId);
    if (rejectedCreation?.method === "orchestration.launchThread") {
      expect(rejectedCreation.payload.initialMessage.messageId).not.toBe(launchMessageId);
    }

    // After reload with no deliveryEvidence, a rejected launchThread must not attach resend.
    const reloaded = createPendingSendStore();
    const savedLaunchKey = saveSend(target.environmentId, createdAt, launchPrepared)!;
    const reloadedKey = reloaded.admit(target.environmentId, launchThreadId, {
      id: launchMessageId,
      role: "user",
      text: "First launch prompt",
      runId: null,
      createdAt,
      updatedAt: createdAt,
      streaming: false,
    });
    reloaded.savedAs(reloadedKey, savedLaunchKey, true);
    const reloadedOnRejected = vi.fn();
    reloaded.whenRejected(
      target.environmentId,
      launchThreadId,
      launchMessageId,
      reloadedOnRejected,
    );
    bindRecoveredRejectedTurn({
      environmentId: target.environmentId,
      threadId: launchThreadId,
      messageId: launchMessageId,
      key: reloadedKey,
      prepared: launchPrepared,
      dispatch: async () => AsyncResult.success({ sequence: 1 }),
      store: reloaded,
    });
    expect(reloadedOnRejected).toHaveBeenCalledTimes(1);
    expect(reloaded.getSnapshot()[0]).toMatchObject({
      delivery: "failed",
      issued: true,
      working: false,
      inFlight: false,
      retry: undefined,
    });
    expect(reloaded.getSnapshot()[0]?.resend).toBeUndefined();

    // After reload, a rejected dispatchCommand still attaches resend and dispatches a fresh attempt.
    const reloadedDispatchStore = createPendingSendStore();
    const savedDispatchKey = saveSend(target.environmentId, createdAt, full)!;
    const reloadedDispatchKey = reloadedDispatchStore.admit(target.environmentId, target.threadId, {
      id: messageId,
      role: "user",
      text: input.message.text,
      runId: null,
      createdAt,
      updatedAt: createdAt,
      streaming: false,
    });
    reloadedDispatchStore.savedAs(reloadedDispatchKey, savedDispatchKey, true);
    const recoveredDispatch = vi.fn<Parameters<typeof sendPendingTurn>[0]["dispatch"]>(async () =>
      AsyncResult.success({ sequence: 3 }),
    );
    bindRecoveredRejectedTurn({
      environmentId: target.environmentId,
      threadId: target.threadId,
      messageId,
      key: reloadedDispatchKey,
      prepared: full,
      dispatch: recoveredDispatch,
      save: (nextPrepared, nextCreatedAt) =>
        saveSend(target.environmentId, nextCreatedAt, nextPrepared),
      store: reloadedDispatchStore,
    });
    const reloadedDispatchEntry = reloadedDispatchStore.getSnapshot()[0]!;
    expect(reloadedDispatchEntry).toMatchObject({
      delivery: "failed",
      issued: true,
      working: false,
      inFlight: false,
      retry: undefined,
    });
    expect(reloadedDispatchEntry.resend).toBeTypeOf("function");
    await reloadedDispatchEntry.resend!();
    expect(recoveredDispatch).toHaveBeenCalledTimes(1);
    const resent = recoveredDispatch.mock.calls[0]![0];
    expect(resent.method).toBe("orchestration.dispatchCommand");
    expect(resent.payload.commandId).not.toBe(full.payload.commandId);
    expect(reloadedDispatchStore.getSnapshot()[0]?.delivery).toBe("accepted");
  });

  it("preserves resend and server-backed Copy when save fails with QuotaExceededError during resend", async () => {
    const store = createPendingSendStore();
    const dispatch = vi
      .fn<Parameters<typeof sendPendingTurn>[0]["dispatch"]>()
      .mockResolvedValueOnce(failure("rejected"))
      .mockResolvedValueOnce(AsyncResult.success({ sequence: 2 }));
    await send(store, dispatch);
    const failed = store.getSnapshot()[0]!;
    expect(failed.resend).toBeTypeOf("function");

    const quotaStorage = Object.assign(Object.create(storage), {
      setItem: () => {
        throw new DOMException("full", "QuotaExceededError");
      },
    });
    vi.stubGlobal("localStorage", quotaStorage);

    const retryResult = await failed.resend!();
    expect(retryResult).toMatchObject({ _tag: "Failure" });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toHaveLength(1);
    const afterQuotaFailure = store.getSnapshot()[0]!;
    expect(afterQuotaFailure).toMatchObject({
      delivery: "failed",
      issued: false,
      working: false,
      inFlight: false,
      retry: undefined,
    });
    expect(afterQuotaFailure.savedKey).toBeUndefined();
    expect(afterQuotaFailure.prepared).toBeDefined();
    expect(afterQuotaFailure.resend).toBeTypeOf("function");
    expect(canCopyPendingMessage(afterQuotaFailure)).toBe(true);

    // Once storage is available again, retrying succeeds.
    vi.stubGlobal("localStorage", storage);
    await afterQuotaFailure.resend!();
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot()[0]?.delivery).toBe("accepted");
  });

  it("copies prepared server attachments in live windows and omits uncopyable pre-prepare attachments", async () => {
    const written: Array<Record<string, Blob>> = [];
    const writeSpy = vi.fn(async (items: ReadonlyArray<ClipboardItem>) => {
      for (const item of items) {
        const entry: Record<string, Blob> = {};
        for (const type of item.types) entry[type] = await item.getType(type);
        written.push(entry);
      }
    });
    const writeTextSpy = vi.fn(async () => undefined);
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { clipboard: { write: writeSpy, writeText: writeTextSpy } });
    class FakeClipboardItem {
      readonly types: ReadonlyArray<string>;
      readonly #data: Record<string, Blob>;
      constructor(data: Record<string, Blob>) {
        this.#data = data;
        this.types = Object.keys(data);
      }
      async getType(type: string) {
        return this.#data[type]!;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    const m = ((value: string) => value) as unknown as Parameters<typeof copyPendingMessage>[1];

    // Live entry with prepared server attachment copies the server attachment id, not local id.
    copyPendingMessage(
      {
        environmentId: target.environmentId,
        threadId: target.threadId,
        message: {
          id: messageId,
          role: "user",
          text: input.message.text,
          attachments: [
            {
              type: "file",
              id: "local-draft-id",
              name: "doc.txt",
              mimeType: "text/plain",
              sizeBytes: 8,
              downloadable: false,
            },
          ],
          runId: null,
          createdAt,
          updatedAt: createdAt,
          streaming: false,
        },
        prepared: full,
        savedKey: undefined,
        copy: undefined,
      },
      m,
    );
    await vi.waitFor(() => expect(written).toHaveLength(1));
    const preparedFragment = decodeComposerContextFragment(
      await written[0]![COMPOSER_CONTEXT_CLIPBOARD_MIME]!.text(),
    );
    expect(preparedFragment?.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "file", attachmentId: "uploaded-doc" }),
      ]),
    );

    // Pre-prepare failed row with text + uncopyable file copies text without broken file chips.
    const uncopyableFile = {
      type: "file" as const,
      id: "unbacked-file-1",
      name: "notes.pdf",
      mimeType: "application/pdf",
      sizeBytes: 12,
      file: null,
    };
    const textCopyAction = createCopyFailedMessageAction({
      environmentId: target.environmentId,
      threadId: target.threadId,
      draftText: "See attached",
      outgoingMessageContext: undefined,
      attachments: [uncopyableFile],
      m,
    });
    expect(textCopyAction).toBeTypeOf("function");
    textCopyAction!();
    await vi.waitFor(() => expect(writeTextSpy).toHaveBeenCalledWith("See attached"));

    // Attachment-only with only uncopyable files has nothing copyable.
    expect(
      createCopyFailedMessageAction({
        environmentId: target.environmentId,
        threadId: target.threadId,
        draftText: "",
        outgoingMessageContext: undefined,
        attachments: [uncopyableFile],
        m,
      }),
    ).toBeNull();
    expect(
      canCopyPendingMessage({
        environmentId: target.environmentId,
        message: {
          id: messageId,
          role: "user",
          text: "",
          attachments: [
            {
              type: "file",
              id: "unbacked-file-1",
              name: "notes.pdf",
              mimeType: "application/pdf",
              sizeBytes: 12,
              downloadable: false,
            },
          ],
          runId: null,
          createdAt,
          updatedAt: createdAt,
          streaming: false,
        },
        savedKey: undefined,
        copy: undefined,
      }),
    ).toBe(false);

    // ATTACHMENT_ONLY_BOOTSTRAP_PROMPT with uncopyable attachments is not copyable.
    expect(
      createCopyFailedMessageAction({
        environmentId: target.environmentId,
        threadId: target.threadId,
        draftText: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        outgoingMessageContext: undefined,
        attachments: [uncopyableFile],
        m,
      }),
    ).toBeNull();
    expect(
      canCopyPendingMessage({
        environmentId: target.environmentId,
        message: {
          id: messageId,
          role: "user",
          text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
          attachments: [
            {
              type: "file",
              id: "unbacked-file-1",
              name: "notes.pdf",
              mimeType: "application/pdf",
              sizeBytes: 12,
              downloadable: false,
            },
          ],
          runId: null,
          createdAt,
          updatedAt: createdAt,
          streaming: false,
        },
        savedKey: undefined,
        copy: undefined,
      }),
    ).toBe(false);

    // Ultrathink attachment-only bootstrap prompt with uncopyable attachments is not copyable on its own,
    // while keeping Ultrathink + chip when a copyable attachment is present.
    const ultrathinkBootstrap = `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`;
    expect(
      createCopyFailedMessageAction({
        environmentId: target.environmentId,
        threadId: target.threadId,
        draftText: ultrathinkBootstrap,
        outgoingMessageContext: undefined,
        attachments: [uncopyableFile],
        m,
      }),
    ).toBeNull();
    expect(
      canCopyPendingMessage({
        environmentId: target.environmentId,
        message: {
          id: messageId,
          role: "user",
          text: ultrathinkBootstrap,
          attachments: [
            {
              type: "file",
              id: "unbacked-file-1",
              name: "notes.pdf",
              mimeType: "application/pdf",
              sizeBytes: 12,
              downloadable: false,
            },
          ],
          runId: null,
          createdAt,
          updatedAt: createdAt,
          streaming: false,
        },
        savedKey: undefined,
        copy: undefined,
      }),
    ).toBe(false);
    expect(
      canCopyPendingMessage({
        environmentId: target.environmentId,
        message: {
          id: messageId,
          role: "user",
          text: ultrathinkBootstrap,
          runId: null,
          createdAt,
          updatedAt: createdAt,
          streaming: false,
        },
        savedKey: "saved-key",
        copy: undefined,
      }),
    ).toBe(false);
    const ultrathinkImageFile = new File(["png"], "shot.png", { type: "image/png" });
    const ultrathinkImage = {
      type: "image" as const,
      id: "ut-shot-1",
      name: ultrathinkImageFile.name,
      mimeType: ultrathinkImageFile.type,
      sizeBytes: ultrathinkImageFile.size,
      file: ultrathinkImageFile,
      previewUrl: "",
    };
    const ultrathinkWithImage = createCopyFailedMessageAction({
      environmentId: target.environmentId,
      threadId: target.threadId,
      draftText: ultrathinkBootstrap,
      outgoingMessageContext: undefined,
      attachments: [ultrathinkImage],
      m,
    });
    expect(ultrathinkWithImage).not.toBeNull();
    writeSpy.mockClear();
    written.length = 0;
    ultrathinkWithImage!();
    await vi.waitFor(() => expect(written).toHaveLength(1));
    expect(await written[0]!["text/plain"]!.text()).toMatch(/^Ultrathink:\n.*shot\.png/);

    // Inline uncopyable attachment chip alone is not copyable; text + inline chip strips the chip.
    const uncopyableChip = formatInlineContextReference(fileContextReference(uncopyableFile));
    expect(
      createCopyFailedMessageAction({
        environmentId: target.environmentId,
        threadId: target.threadId,
        draftText: uncopyableChip,
        outgoingMessageContext: undefined,
        attachments: [uncopyableFile],
        m,
      }),
    ).toBeNull();
    expect(
      canCopyPendingMessage({
        environmentId: target.environmentId,
        message: {
          id: messageId,
          role: "user",
          text: uncopyableChip,
          attachments: [
            {
              type: "file",
              id: "unbacked-file-1",
              name: "notes.pdf",
              mimeType: "application/pdf",
              sizeBytes: 12,
              downloadable: false,
            },
          ],
          runId: null,
          createdAt,
          updatedAt: createdAt,
          streaming: false,
        },
        savedKey: undefined,
        copy: undefined,
      }),
    ).toBe(false);

    writeTextSpy.mockClear();
    const inlineTextCopy = createCopyFailedMessageAction({
      environmentId: target.environmentId,
      threadId: target.threadId,
      draftText: `Review ${uncopyableChip} please`,
      outgoingMessageContext: undefined,
      attachments: [uncopyableFile],
      m,
    });
    expect(inlineTextCopy).toBeTypeOf("function");
    inlineTextCopy!();
    await vi.waitFor(() => expect(writeTextSpy).toHaveBeenCalledWith("Review please"));

    writeTextSpy.mockClear();
    const fallbackInlineEntry = {
      environmentId: target.environmentId,
      threadId: target.threadId,
      message: {
        id: messageId,
        role: "user" as const,
        text: `Review ${uncopyableChip} please`,
        attachments: [
          {
            type: "file" as const,
            id: "unbacked-file-1",
            name: "notes.pdf",
            mimeType: "application/pdf",
            sizeBytes: 12,
            downloadable: false,
          },
        ],
        runId: null,
        createdAt,
        updatedAt: createdAt,
        streaming: false,
      },
      savedKey: undefined,
      copy: undefined,
    };
    expect(canCopyPendingMessage(fallbackInlineEntry)).toBe(true);
    copyPendingMessage(fallbackInlineEntry, m);
    await vi.waitFor(() => expect(writeTextSpy).toHaveBeenCalledWith("Review please"));

    // Cross-environment ready uploads must never be treated as copyable for another environment.
    const previousUploads = useAttachmentUploadStore.getState();
    const otherEnvironmentId = EnvironmentId.make("other-env");
    try {
      useAttachmentUploadStore.setState({
        uploadsByImageId: {
          "cross-env-file": {
            status: "ready",
            environmentId: otherEnvironmentId,
            attachmentId: "server-other-env-id",
          },
          "same-env-file": {
            status: "ready",
            environmentId: target.environmentId,
            attachmentId: "server-same-env-id",
          },
        },
      });
      const crossEnvDraftFile = {
        type: "file" as const,
        id: "cross-env-file",
        name: "secret.pdf",
        mimeType: "application/pdf",
        sizeBytes: 12,
        file: null,
      };
      const crossEnvChip = formatInlineContextReference(fileContextReference(crossEnvDraftFile));
      expect(
        createCopyFailedMessageAction({
          environmentId: target.environmentId,
          threadId: target.threadId,
          draftText: crossEnvChip,
          outgoingMessageContext: undefined,
          attachments: [crossEnvDraftFile],
          m,
        }),
      ).toBeNull();
      expect(
        createCopyFailedMessageAction({
          environmentId: target.environmentId,
          threadId: target.threadId,
          draftText: "",
          outgoingMessageContext: undefined,
          attachments: [
            {
              ...crossEnvDraftFile,
              id: "persisted-other-env-file",
              uploadedAttachmentId: "server-other-persisted-id",
              uploadEnvironmentId: otherEnvironmentId,
            },
          ],
          m,
        }),
      ).toBeNull();
      expect(
        canCopyPendingMessage({
          environmentId: target.environmentId,
          message: {
            id: messageId,
            role: "user",
            text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
            attachments: [
              {
                type: "file",
                id: "cross-env-file",
                name: "secret.pdf",
                mimeType: "application/pdf",
                sizeBytes: 12,
                downloadable: false,
              },
            ],
            runId: null,
            createdAt,
            updatedAt: createdAt,
            streaming: false,
          },
          savedKey: undefined,
          copy: undefined,
        }),
      ).toBe(false);

      // Same-environment ready upload IS copyable and copies the server attachment id.
      const sameEnvEntry = {
        environmentId: target.environmentId,
        threadId: target.threadId,
        message: {
          id: messageId,
          role: "user" as const,
          text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
          attachments: [
            {
              type: "file" as const,
              id: "same-env-file",
              name: "ready.pdf",
              mimeType: "application/pdf",
              sizeBytes: 12,
              downloadable: false,
            },
          ],
          runId: null,
          createdAt,
          updatedAt: createdAt,
          streaming: false,
        },
        savedKey: undefined,
        copy: undefined,
      };
      expect(canCopyPendingMessage(sameEnvEntry)).toBe(true);
      const writtenBefore = written.length;
      copyPendingMessage(sameEnvEntry, m);
      await vi.waitFor(() => expect(written).toHaveLength(writtenBefore + 1));
      const sameEnvPlain = await written[writtenBefore]!["text/plain"]!.text();
      expect(sameEnvPlain).not.toContain(ATTACHMENT_ONLY_BOOTSTRAP_PROMPT);
      expect(sameEnvPlain).toContain("ready.pdf");
      const sameEnvFragment = decodeComposerContextFragment(
        await written[writtenBefore]![COMPOSER_CONTEXT_CLIPBOARD_MIME]!.text(),
      );
      expect(sameEnvFragment?.records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "file", attachmentId: "server-same-env-id" }),
        ]),
      );
    } finally {
      useAttachmentUploadStore.setState(previousUploads);
    }
  });
});
