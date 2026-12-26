import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { decodePreparedThreadTurn } from "@t3tools/client-runtime/jones/preparedThreadTurn";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import {
  OrchestrationV2DispatchCommandError,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useComposerDraftStore } from "../../composerDraftStore";
import { clearSubmittedComposer } from "../../components/chat/composerSendRecovery";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { createPendingComposerRecovery, notifyFailedSendKeptDraft } from "./composerRecovery";
import { toastManager } from "../../components/ui/toast";
import {
  copiedComposerAttachmentFile,
  rememberCopiedComposerAttachments,
} from "~/lib/copiedComposerAttachments";
import { createPendingSendStore } from "./store";
import { sendPendingTurn } from "./send";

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
