/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { decodePreparedThreadTurn } from "@t3tools/client-runtime/jones/preparedThreadTurn";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "@t3tools/client-runtime/state/shell";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { initialMessageCommandId } from "@t3tools/contracts/jones/deliveryEvidence";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "@effect/vitest";
import { afterEach, beforeEach, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  document: JSON.stringify({ schemaVersion: 1, drafts: {} }),
  manager: null as unknown as ReturnType<
    typeof import("../../state/thread-outbox-manager").createThreadOutboxManager
  >,
  persisted: new Map<string, unknown>(),
  remove: vi.fn(async () => {}),
  write: vi.fn(async () => {}),
  writeDraft: vi.fn<(value: string) => void>(),
}));
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../mobileOrchestrator/dispatcherRecoveryStore", () => ({
  retainAcceptedDispatcherRequest: vi.fn(async () => {}),
}));
vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
  },
  File: class {
    constructor(
      _directory: unknown,
      readonly name: string,
    ) {}

    get exists() {
      return this.name === "drafts.json";
    }
    parentDirectory = null;
    create() {}
    moveSync() {}
    async text() {
      return harness.document;
    }
    write(value: string) {
      harness.writeDraft(value);
      harness.document = value;
    }
  },
  Paths: { document: "/synthetic-c3-drafts" },
}));
vi.mock("../../lib/composerImages", () => ({ removePersistedComposerAttachmentFile: vi.fn() }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "c3-unique-draft", randomHex: () => "c3abcd" }));
vi.mock("../../lib/attachmentUpload", () => ({ prepareTurnAttachments: vi.fn() }));
vi.mock("../../state/composer-attachment-uploads", () => ({
  uploadComposerAttachmentShared: vi.fn(),
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => [],
  useServerConfigs: () => new Map(),
  useThreadShells: () => [],
}));
vi.mock("../../state/projects", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentProjects: { projectsAtom: Atom.make([]) } };
});
vi.mock("../../state/workspace", async () => {
  const { Atom } = await import("effect/reactivity");
  return { workspaceConnections: { environmentsAtom: Atom.make([]) } };
});
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return { serverEnvironment: { configValueAtom: Atom.family(() => Atom.make(null)) } };
});
// Delivery asks the host whether a queued message's thread exists; the runtime behind that answer
// needs native modules, so every thread these fixtures queue for is reported as present.
vi.mock("../../state/orchestration", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    orchestrationEnvironment: {
      threadLinkMetadata: ({
        input,
      }: {
        readonly input: { readonly threadIds: ReadonlyArray<string> };
      }) =>
        Atom.make(() =>
          AsyncResult.success(
            Object.fromEntries(input.threadIds.map((id) => [id, { title: id, projectId: null }])),
          ),
        ),
    },
  };
});
vi.mock("../../state/git", () => ({ gitEnvironment: {} }));
vi.mock("../../state/threads", () => ({ threadEnvironment: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => async () => undefined }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set(),
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteConnectionStatus: () => ({ connectedEnvironments: [] }),
}));
vi.mock("../../state/use-thread-outbox", async () => {
  const { Atom } = await import("effect/reactivity");
  const { appAtomRegistry } = await import("../../state/atom-registry");
  const editingQueuedMessageIdsAtom = Atom.make<Readonly<Record<string, true>>>({}).pipe(
    Atom.keepAlive,
  );
  return {
    editingQueuedMessageIdsAtom,
    dispatchingQueuedMessageIdsAtom: Atom.make<Readonly<Record<MessageId, true>>>({}).pipe(
      Atom.keepAlive,
    ),
    holdEditingQueuedMessage: (id: MessageId) =>
      appAtomRegistry.set(editingQueuedMessageIdsAtom, {
        ...appAtomRegistry.get(editingQueuedMessageIdsAtom),
        [id]: true,
      }),
    releaseEditingQueuedMessage: (id: MessageId) => {
      const next = { ...appAtomRegistry.get(editingQueuedMessageIdsAtom) };
      delete next[id];
      appAtomRegistry.set(editingQueuedMessageIdsAtom, next);
    },
    useThreadOutboxMessages: () => ({}),
    useThreadOutboxShellStatuses: () => new Map(),
  };
});
vi.mock("../../state/thread-outbox", async () => {
  const { createThreadOutboxManager } = await import("../../state/thread-outbox-manager");
  const { appAtomRegistry } = await import("../../state/atom-registry");
  const { encodeQueuedThreadMessage, decodeQueuedThreadMessage } =
    await import("../../state/thread-outbox-model");
  const manager = (harness.manager = createThreadOutboxManager({
    registry: appAtomRegistry,
    storage: {
      load: async () => ({
        messages: Array.from(harness.persisted.values(), decodeQueuedThreadMessage),
        errors: [],
      }),
      write: async (message) => {
        await harness.write();
        harness.persisted.set(message.messageId, encodeQueuedThreadMessage(message));
      },
      remove: async (message) => {
        await harness.remove();
        harness.persisted.delete(message.messageId);
      },
    },
  }));
  return {
    threadOutboxManager: manager,
    flushThreadOutbox: () => manager.serialize(async () => {}),
    confirmThreadOutboxMessageQueued: manager.confirmQueued,
    updateThreadOutboxMessage: manager.update,
    modifyThreadOutboxMessage: manager.modify,
    threadOutboxRevision: manager.revisionOf,
  };
});

import { appAtomRegistry } from "../../state/atom-registry";
import { makeThreadShellFixture } from "../../test-fixtures";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import * as drafts from "../../state/use-composer-drafts";
import {
  pendingThreadCreationOutcomesAtom,
  resolvePendingThreadCreation,
} from "../../state/pending-thread-creation";
import { restoredNewTaskDraftKey } from "../../state/new-task-draft-key";
import { threadComposerErrorsAtom } from "../../state/thread-composer-error";
import { editingQueuedMessageIdsAtom } from "../../state/use-thread-outbox";
import { restoreRejectedQueuedMessage } from "../../state/threadOutboxDelivery";
import { recoverFailedThreadDraft } from "../../state/recover-failed-thread-draft";
import { editPendingThreadMessage } from "../../state/edit-pending-thread-message";
import {
  acceptedQueuedThreadDelivery,
  deliverQueuedThreadTurn,
  observeQueuedThreadDelivery,
  queuedThreadDeliveryStatus,
  withIssuedQueuedThreadTurn,
} from "./outboxDelivery";
import { captureFollowUpModelSelection } from "./modelSelection";

function rejectedCreation(creationAccepted: boolean) {
  const original: QueuedThreadMessage = {
    environmentId: EnvironmentId.make("c3-recovery-env"),
    threadId: ThreadId.make("c3-recovery-thread"),
    commandId: CommandId.make("c3-recovery-command"),
    messageId: MessageId.make("c3-recovery-message"),
    text: "Rejected prompt",
    attachments: [
      {
        type: "file",
        id: "c3-file",
        name: "report.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
        fileUri: "file:///synthetic-c3/report.txt",
      },
    ],
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.1-sol",
      options: [{ id: "reasoningEffort", value: "max" }],
    },
    modelSelectionExplicit: true,
    runtimeMode: "full-access",
    interactionMode: "default",
    creation: {
      projectId: ProjectId.make("c3-recovery-project"),
      workspaceMode: "worktree",
      branch: null,
      worktreePath: null,
    },
    issuance: { state: "unissued" },
    createdAt: "2026-11-02T12:00:00.000Z",
  };
  const prepared = decodePreparedThreadTurn({
    method: ORCHESTRATION_V2_WS_METHODS.launchThread,
    payload: {
      commandId: original.commandId,
      threadId: original.threadId,
      projectId: original.creation!.projectId,
      title: "Recovery",
      generateTitle: true,
      creationSource: "mobile",
      modelSelection: original.modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "worktree", branch: "frozen-branch" },
      initialMessage: { messageId: original.messageId, text: original.text, attachments: [] },
    },
  });
  return observeQueuedThreadDelivery(withIssuedQueuedThreadTurn(original, prepared), {
    kind: "launch",
    commandId: original.commandId,
    projectId: original.creation!.projectId,
    creation: creationAccepted
      ? { status: "accepted", threadId: original.threadId }
      : { status: "rejected" },
    initialMessage: {
      status: creationAccepted ? "rejected" : "unknown",
      commandId: initialMessageCommandId(original.commandId),
      messageId: original.messageId,
    },
  });
}
function issuedFollowUp() {
  const { creation: _creation, ...message } = rejectedCreation(true);
  const queuedMessage = {
    ...message,
    attachments: message.attachments.map((attachment) => ({
      ...attachment,
      uploadedAttachmentId: "uploaded-c3-file",
      uploadEnvironmentId: message.environmentId,
    })),
  };
  const prepared = decodePreparedThreadTurn({
    method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    payload: {
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "mobile",
      commandId: message.commandId,
      threadId: message.threadId,
      messageId: message.messageId,
      text: message.text,
      attachments: [
        {
          type: "file",
          id: ChatAttachmentId.make("uploaded-c3-file"),
          name: "report.txt",
          mimeType: "text/plain",
          sizeBytes: 4,
        },
      ],
      modelSelection: message.modelSelection,
      modelSelectionExplicit: true,
      dispatchMode: { type: "queue_after_active" },
    },
  });
  return withIssuedQueuedThreadTurn(
    { ...queuedMessage, issuance: { state: "unissued" } },
    prepared,
  );
}
const keyOf = (message: QueuedThreadMessage) => `${message.environmentId}:${message.threadId}`;
const queued = () =>
  Object.values(appAtomRegistry.get(harness.manager.queuedMessagesByThreadKeyAtom)).flat();

beforeEach(async () => {
  harness.document = JSON.stringify({ schemaVersion: 1, drafts: {} });
  await drafts.waitForComposerDraftsLoaded();
  harness.remove.mockReset().mockResolvedValue(undefined);
  harness.write.mockReset().mockResolvedValue(undefined);
  harness.writeDraft.mockReset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await drafts.flushComposerDrafts();
  appAtomRegistry.set(drafts.composerDraftsAtom, {});
  appAtomRegistry.set(drafts.composerCloudDraftsAtom, { accountId: null, signedOut: {} });
  appAtomRegistry.set(harness.manager.queuedMessagesByThreadKeyAtom, {});
  appAtomRegistry.set(editingQueuedMessageIdsAtom, {});
  appAtomRegistry.set(pendingThreadCreationOutcomesAtom, {});
  appAtomRegistry.set(threadComposerErrorsAtom, {});
  harness.persisted.clear();
});

describe("mobile evidence-aware editable recovery", () => {
  it("keeps an uncertain follow-up under its frozen identity through the production pending-message edit path", async () => {
    const message = issuedFollowUp();
    await harness.manager.enqueue(message);
    drafts.setComposerDraftText(keyOf(message), "Separate newer draft");
    const before = drafts.getComposerDraftSnapshot(keyOf(message));
    const dispatch = vi
      .fn()
      .mockRejectedValueOnce(new Error("Committed response lost"))
      .mockResolvedValue(undefined);
    const deliver = (queuedMessage: QueuedThreadMessage) =>
      deliverQueuedThreadTurn({
        message: queuedMessage,
        revision: harness.manager.revisionOf(queuedMessage.messageId),
        queue: { ...harness.manager, current: queued },
        canDispatch: () => true,
        dispatch,
      });
    expect((await deliver(message))?.status).toBe("unknown");
    const uncertain = queued()[0]!;
    expect(await editPendingThreadMessage(uncertain)).toBe(false);
    expect(drafts.getComposerDraftSnapshot(keyOf(message))).toEqual(before);
    expect(queued()).toEqual([uncertain]);
    expect((await deliver(uncertain))?.status).toBe("accepted");
    if (message.issuance?.state !== "issued") throw new Error("Missing frozen follow-up");
    expect(dispatch.mock.calls.map(([request]) => request)).toEqual([
      message.issuance.prepared,
      message.issuance.prepared,
    ]);
    for (const [request] of dispatch.mock.calls) expect(request).toBe(message.issuance.prepared);
  });

  it("does not transfer a legacy unknown follow-up into a new ordinary draft", async () => {
    const { issuance: _issuance, ...legacy } = issuedFollowUp();
    await harness.manager.enqueue(legacy);
    drafts.setComposerDraftText(keyOf(legacy), "Keep the newer draft");
    const before = drafts.getComposerDraftSnapshot(keyOf(legacy));
    expect(await editPendingThreadMessage(legacy)).toBe(false);
    expect(queued()).toEqual([legacy]);
    expect(drafts.getComposerDraftSnapshot(keyOf(legacy))).toEqual(before);
    expect(harness.remove).not.toHaveBeenCalled();
  });

  it.each(["merge", "remove"])(
    "withdraws a pending-message edit after late acceptance during %s and keeps newer editor state",
    async (phase) => {
      const issued = issuedFollowUp();
      if (issued.issuance?.state !== "issued") throw new Error("Missing frozen follow-up");
      const message = observeQueuedThreadDelivery(issued, {
        kind: "dispatch",
        commandId: issued.commandId,
        commandType: "message.dispatch",
        threadId: issued.threadId,
        status: "rejected",
      });
      await harness.manager.enqueue(message);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      if (phase === "merge") {
        const merge = drafts.mergeComposerDraftContent;
        vi.spyOn(drafts, "mergeComposerDraftContent").mockImplementationOnce(async (...args) => {
          const result = await merge(...args);
          started.resolve();
          await release.promise;
          return result;
        });
      } else
        harness.remove.mockImplementationOnce(async () => {
          started.resolve();
          await release.promise;
        });
      const editing = editPendingThreadMessage(message);
      let saving: Promise<void> = Promise.resolve();
      try {
        await started.promise;
        drafts.setComposerDraftText(keyOf(message), "Newer editor text");
        const newer = drafts.updateComposerDraftSettings(keyOf(message), {
          modelSelection: { ...message.modelSelection!, model: "newer-model" },
          runtimeMode: "approval-required",
        });
        const extra = {
          ...message.attachments[0]!,
          id: "newer-file",
          name: "newer.txt",
          fileUri: "file:///synthetic-c3/newer.txt",
        };
        drafts.appendComposerDraftAttachments(keyOf(message), [extra]);
        const accepted = observeQueuedThreadDelivery(
          message,
          acceptedQueuedThreadDelivery(message),
        );
        saving = harness.manager.enqueue({ ...accepted, text: "Newer saved queue edit" });
        release.resolve();
        expect(await editing).toBe(false);
        await saving;
        expect(queuedThreadDeliveryStatus(queued()[0]!)).toBe("accepted");
        expect(queued()[0]?.text).toBe("Newer saved queue edit");
        expect(queued()[0]?.issuance).toMatchObject({
          state: "issued",
          prepared: issued.issuance.prepared,
        });
        const current = drafts.getComposerDraftSnapshot(keyOf(message));
        expect(current.text).toBe("Newer editor text");
        expect(current.attachments).toEqual([extra]);
        expect(current.modelSelection).toBe(newer.modelSelection);
        expect(current.runtimeMode).toBe("approval-required");
        expect(appAtomRegistry.get(editingQueuedMessageIdsAtom)).toEqual({});
      } finally {
        release.resolve();
        await editing;
        await saving;
      }
    },
  );

  it.effect.each([true, false])(
    "restores rejection while retaining the proven target (creation accepted: %s)",
    (creationAccepted) =>
      Effect.gen(function* () {
        const message = rejectedCreation(creationAccepted);
        yield* Effect.promise(() => harness.manager.enqueue(message));
        expect(yield* restoreRejectedQueuedMessage(message, "Refused by admission")).toBe(
          "restored",
        );
        const draftKey = creationAccepted
          ? keyOf(message)
          : restoredNewTaskDraftKey(message.messageId);
        const restored = drafts.getComposerDraftSnapshot(draftKey);
        expect(restored.text).toContain(message.text);
        expect(restored.attachments).toEqual(message.attachments);
        expect(restored.modelSelection).toEqual(message.modelSelection);
        expect(queued()).toEqual([]);
        if (creationAccepted) {
          expect(restored.workspaceSelection).toBeUndefined();
          expect(
            drafts.getComposerDraftSnapshot(restoredNewTaskDraftKey(message.messageId)).text,
          ).toBe("");
          expect(
            resolvePendingThreadCreation({
              threadKey: keyOf(message),
              pending: { message, outcome: { kind: "failed", message, reason: "Refused" } },
              previous: null,
              detail: null,
            }),
          ).toBeNull();
          // A deliberate corrected send owns new message/command keys in the existing thread.
          const corrected = {
            ...message,
            creation: undefined,
            issuance: { state: "unissued" as const },
            text: "Corrected prompt",
            commandId: CommandId.make("new-deliberate-command"),
            messageId: MessageId.make("new-deliberate-message"),
          };
          yield* Effect.promise(() => harness.manager.enqueue(corrected));
          expect(queued()[0]).toMatchObject({
            threadId: message.threadId,
            commandId: corrected.commandId,
            messageId: corrected.messageId,
          });
        } else expect(restored.workspaceSelection?.mode).toBe("worktree");
      }),
  );

  it.effect(
    "lets late acceptance defeat recovery without erasing newer text, attachments or selection",
    () =>
      Effect.gen(function* () {
        const message = rejectedCreation(true);
        yield* Effect.promise(() => harness.manager.enqueue(message));
        const merged = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const merge = drafts.mergeComposerDraftContent;
        vi.spyOn(drafts, "mergeComposerDraftContent").mockImplementation(async (...args) => {
          const result = await merge(...args);
          merged.resolve();
          await release.promise;
          return result;
        });
        const restoring = yield* Effect.forkChild(
          restoreRejectedQueuedMessage(message, "Stale refusal"),
          { startImmediately: true },
        );
        yield* Effect.gen(function* () {
          yield* Effect.promise(() => merged.promise);
          drafts.setComposerDraftText(keyOf(message), "Newer unsent content");
          const later = drafts.updateComposerDraftSettings(keyOf(message), {
            modelSelection: { ...message.modelSelection!, model: "newer-model" },
            runtimeMode: "approval-required",
          });
          const extra = {
            ...message.attachments[0]!,
            id: "newer-file",
            name: "new.txt",
            fileUri: "file:///synthetic-c3/new.txt",
          };
          drafts.appendComposerDraftAttachments(keyOf(message), [extra]);
          observeQueuedThreadDelivery(message, acceptedQueuedThreadDelivery(message));
          release.resolve();
          expect(yield* Fiber.join(restoring)).toBe("deferred");
          const current = drafts.getComposerDraftSnapshot(keyOf(message));
          expect(current.text).toBe("Newer unsent content");
          expect(current.attachments).toEqual([extra]);
          expect(current.modelSelection).toBe(later.modelSelection);
          expect(current.runtimeMode).toBe("approval-required");
          expect(queuedThreadDeliveryStatus(queued()[0]!)).toBe("accepted");
          expect(appAtomRegistry.get(pendingThreadCreationOutcomesAtom)).toEqual({});
        }).pipe(
          Effect.ensuring(
            Effect.sync(release.resolve).pipe(Effect.andThen(Fiber.await(restoring))),
          ),
        );
      }),
  );

  it.effect("fences a stale removal after an editor save and late acceptance during storage", () =>
    Effect.gen(function* () {
      const message = rejectedCreation(true);
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const removing = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      harness.remove.mockImplementationOnce(async () => {
        removing.resolve();
        await release.promise;
      });
      const restoring = yield* Effect.forkChild(
        restoreRejectedQueuedMessage(message, "Stale refusal"),
        { startImmediately: true },
      );
      yield* Effect.gen(function* () {
        yield* Effect.promise(() => removing.promise);
        const accepted = observeQueuedThreadDelivery(
          message,
          acceptedQueuedThreadDelivery(message),
        );
        const editorSave = harness.manager.enqueue({
          ...accepted,
          text: "Latest saved editor revision",
        });
        release.resolve();
        expect(yield* Fiber.join(restoring)).toBe("deferred");
        yield* Effect.promise(() => editorSave);
        expect(queued()[0]?.text).toBe("Latest saved editor revision");
        expect(queuedThreadDeliveryStatus(queued()[0]!)).toBe("accepted");
        expect(harness.persisted.get(message.messageId)).toMatchObject({
          text: "Latest saved editor revision",
        });
      }).pipe(
        Effect.ensuring(Effect.sync(release.resolve).pipe(Effect.andThen(Fiber.await(restoring)))),
      );
    }),
  );

  it.each([false, true])(
    "preserves newer source edits or late acceptance in failed-task recovery (accepted: %s)",
    async (accepted) => {
      const message = rejectedCreation(false);
      drafts.setComposerDraftText(keyOf(message), "Source recovery text");
      const copied = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const merge = drafts.mergeComposerDraftContent;
      vi.spyOn(drafts, "mergeComposerDraftContent").mockImplementation(async (...args) => {
        const result = await merge(...args);
        copied.resolve();
        await release.promise;
        return result;
      });
      const recovering = recoverFailedThreadDraft(message);
      try {
        await copied.promise;
        drafts.setComposerDraftText(keyOf(message), "Newer source text");
        const newer = drafts.updateComposerDraftSettings(keyOf(message), {
          modelSelection: message.modelSelection,
        });
        if (accepted) observeQueuedThreadDelivery(message, acceptedQueuedThreadDelivery(message));
        release.resolve();
        await recovering;
        expect(drafts.getComposerDraftSnapshot(keyOf(message)).text).toBe("Newer source text");
        expect(drafts.getComposerDraftSnapshot(keyOf(message)).modelSelection).toBe(
          newer.modelSelection,
        );
        expect(
          drafts.getComposerDraftSnapshot(restoredNewTaskDraftKey(message.messageId)).text,
        ).toBe(accepted ? "" : "Source recovery text");
      } finally {
        release.resolve();
        await recovering;
      }
    },
  );

  it("withdraws both recovery merges after acceptance while a late paste is saving", async () => {
    const message = rejectedCreation(false);
    const sourceKey = keyOf(message);
    const targetKey = restoredNewTaskDraftKey(message.messageId);
    drafts.setComposerDraftText(sourceKey, "Source recovery text");
    drafts.setComposerDraftText(targetKey, "Original recovery draft");
    const firstSaved = Promise.withResolvers<void>();
    const resumeFirst = Promise.withResolvers<void>();
    const pasteSaved = Promise.withResolvers<void>();
    const resumePaste = Promise.withResolvers<void>();
    const merge = drafts.mergeComposerDraftContent;
    vi.spyOn(drafts, "mergeComposerDraftContent")
      .mockImplementationOnce(async (...args) => {
        const result = await merge(...args);
        firstSaved.resolve();
        await resumeFirst.promise;
        return result;
      })
      .mockImplementationOnce(async (...args) => {
        const result = await merge(...args);
        pasteSaved.resolve();
        await resumePaste.promise;
        return result;
      });
    const recovering = recoverFailedThreadDraft(message);
    try {
      await firstSaved.promise;
      drafts.appendComposerDraftAttachments(sourceKey, message.attachments, {
        appendReference: true,
      });
      const sourceWithPaste = drafts.getComposerDraftSnapshot(sourceKey);
      resumeFirst.resolve();
      await pasteSaved.promise;
      const targetWithPaste = drafts.getComposerDraftSnapshot(targetKey);
      drafts.setComposerDraftText(targetKey, `${targetWithPaste.text}\n\nNewer editor text`);
      observeQueuedThreadDelivery(message, acceptedQueuedThreadDelivery(message));
      resumePaste.resolve();
      await recovering;
      expect(drafts.getComposerDraftSnapshot(sourceKey)).toEqual(sourceWithPaste);
      expect(drafts.getComposerDraftSnapshot(targetKey)).toMatchObject({
        text: "Original recovery draft\n\nNewer editor text",
        attachments: [],
      });
    } finally {
      resumeFirst.resolve();
      resumePaste.resolve();
      await recovering;
    }
  });

  it("retries a failed late-paste save without duplicating the recovered text", async () => {
    const message = rejectedCreation(false);
    const sourceKey = keyOf(message);
    const targetKey = restoredNewTaskDraftKey(message.messageId);
    drafts.setComposerDraftText(sourceKey, "Source recovery text");
    drafts.setComposerDraftText(targetKey, "Original recovery draft");
    const copied = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const merge = drafts.mergeComposerDraftContent;
    vi.spyOn(drafts, "mergeComposerDraftContent").mockImplementationOnce(async (...args) => {
      const result = await merge(...args);
      copied.resolve();
      await release.promise;
      return result;
    });
    const recovering = recoverFailedThreadDraft(message);
    try {
      await copied.promise;
      drafts.appendComposerDraftAttachments(sourceKey, message.attachments, {
        appendReference: true,
      });
      const sourceWithPaste = drafts.getComposerDraftSnapshot(sourceKey);
      harness.writeDraft.mockImplementationOnce(() => {
        throw new Error("disk full");
      });
      const failed = expect(recovering).rejects.toThrow("Composer draft persistence");
      release.resolve();
      await failed;
      expect(drafts.getComposerDraftSnapshot(sourceKey)).toEqual(sourceWithPaste);

      await recoverFailedThreadDraft(message);
      expect(drafts.getComposerDraftSnapshot(targetKey)).toMatchObject({
        text: `Original recovery draft\n\n${sourceWithPaste.text}`,
        attachments: message.attachments,
      });
      expect(drafts.getComposerDraftSnapshot(sourceKey).text).toBe("");
    } finally {
      release.resolve();
      await recovering.catch(() => {});
    }
  });

  it.each([false, true])(
    "consumes only the durable enqueue's picker identity (equal reselection: %s)",
    async (reselect) => {
      const message = rejectedCreation(true);
      const key = keyOf(message);
      const pick = message.modelSelection!;
      const saved = { ...pick, model: "concurrent-saved-B" };
      drafts.updateComposerDraftSettings(key, { modelSelection: pick });
      const submitted = drafts.getComposerDraftSnapshot(key).modelSelection;
      const shell = makeThreadShellFixture({
        environmentId: message.environmentId,
        id: message.threadId,
        projectId: message.creation!.projectId,
        title: "Recovery",
        providerInstanceId: pick.instanceId,
        modelSelection: pick,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const noPendingThreadIdsAtom = Atom.make((): ReadonlySet<ThreadId> => new Set());
      const releaseReconciliation = drafts.subscribeComposerDraftModelReconciliation({
        registry: appAtomRegistry,
        pendingThreadIdsAtom: () => noPendingThreadIdsAtom,
        threadRefsAtom: Atom.make([
          { environmentId: message.environmentId, threadId: message.threadId },
        ]),
        threadShellAtom: () => Atom.make(shell),
        shellStateAtom: () =>
          Atom.make(
            AsyncResult.success<EnvironmentShellState>({
              ...EMPTY_SHELL_STATE,
              status: "live",
              snapshot: Option.some({
                schemaVersion: 1,
                snapshotSequence: 0,
                projects: [],
                threads: [shell.source],
                archivedThreads: [],
              }),
            }),
          ),
      });
      try {
        expect(drafts.getComposerDraftSnapshot(key).modelSelection).toBe(submitted);
        expect(captureFollowUpModelSelection(submitted, saved)).toEqual({
          modelSelection: submitted,
          modelSelectionExplicit: true,
        });
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        harness.write.mockImplementationOnce(async () => {
          started.resolve();
          await release.promise;
        });
        const enqueuing = harness.manager.enqueue({
          ...message,
          creation: undefined,
          issuance: { state: "unissued" },
          ...captureFollowUpModelSelection(submitted, saved),
        });
        drafts.clearComposerDraftContent(key, { deferAttachmentCleanup: true });
        try {
          await started.promise;
          // The exact same catalog object may be returned by an intentional picker action.
          const later = reselect
            ? drafts.updateComposerDraftSettings(key, { modelSelection: pick }).modelSelection
            : undefined;
          drafts.setComposerDraftText(key, "Later draft");
          release.resolve();
          await enqueuing;
          drafts.consumeSubmittedComposerModelPick(key, submitted);
          expect(drafts.getComposerDraftSnapshot(key).modelSelection).toBe(later);
          expect(drafts.getComposerDraftSnapshot(key).text).toBe("Later draft");
          expect(queued()[0]?.modelSelection).toEqual(pick);
          expect(queued()[0]?.modelSelectionExplicit).toBe(true);
          if (reselect) expect(later).not.toBe(submitted);
        } finally {
          release.resolve();
          await enqueuing;
        }
      } finally {
        releaseReconciliation();
      }
    },
  );
});
