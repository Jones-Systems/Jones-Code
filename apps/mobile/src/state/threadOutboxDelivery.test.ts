import {
  acknowledgedThreadMessagesAtom,
  pruneCaughtUpAcknowledgedThreadMessages,
} from "./acknowledged-thread-messages";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import {
  CommandId,
  ComposerContextId,
  EnvironmentId,
  MessageId,
  ProjectId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { afterEach, beforeEach, vi } from "vite-plus/test";

import type { PreparedTurnAttachments } from "../lib/attachmentUpload";

const harness = vi.hoisted(() => ({
  canOperate: true,
  retainAccepted: vi.fn(async (_message: QueuedThreadMessage) => {}),
  threadState: null as unknown as import("effect/reactivity").Atom.Writable<{
    readonly data: import("effect/Option").Option<{
      readonly messages: ReadonlyArray<{ readonly id: string }>;
    }>;
    readonly sequence: number;
  }>,
  manager: null as unknown as ReturnType<
    typeof import("./thread-outbox-manager").createThreadOutboxManager
  >,
  removePersistedFile: vi.fn(async () => undefined),
  removeOutboxMessage: vi.fn(async (_message: QueuedThreadMessage) => undefined),
  prepareTurnAttachments: vi.fn<typeof import("../lib/attachmentUpload").prepareTurnAttachments>(),
  draftFile: (() => {
    let document = "";
    let writeError: Error | null = null;
    return {
      setDocument(value: unknown) {
        document = JSON.stringify(value);
      },
      getDocument(): unknown {
        return JSON.parse(document);
      },
      setWriteError(error: Error | null) {
        writeError = error;
      },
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
          return document;
        }

        write(value: string) {
          if (writeError) {
            throw writeError;
          }
          document = value;
        }
      },
    };
  })(),
}));

vi.mock("../jones/mobileOrchestrator/dispatcherRecoveryStore", () => ({
  retainAcceptedDispatcherRequest: harness.retainAccepted,
}));

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));

vi.mock("expo-file-system", () => ({
  Directory: harness.draftFile.Directory,
  File: harness.draftFile.File,
  Paths: { document: "/documents" },
}));

vi.mock("../lib/composerImages", () => ({
  removePersistedComposerAttachmentFile: harness.removePersistedFile,
}));

vi.mock("../lib/uuid", () => ({
  uuidv4: () => "00000000-0000-4000-8000-000000000000",
  randomHex: () => "abcd",
}));

vi.mock("../lib/attachmentUpload", () => ({
  prepareTurnAttachments: harness.prepareTurnAttachments,
}));
vi.mock("./composer-attachment-uploads", () => ({ uploadComposerAttachmentShared: vi.fn() }));

vi.mock("./projects", () => ({ environmentProjects: {} }));

vi.mock("./workspace", () => ({ workspaceConnections: {} }));

vi.mock("./server", async () => {
  const { Atom } = await import("effect/reactivity");
  return { serverEnvironment: { configValueAtom: Atom.family(() => Atom.make(null)) } };
});

vi.mock("./git", () => ({ gitEnvironment: {} }));

vi.mock("./threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  harness.threadState = Atom.make({
    data: Option.none<{ readonly messages: ReadonlyArray<{ readonly id: string }> }>(),
    sequence: 0,
  }).pipe(Atom.keepAlive);
  return {
    threadEnvironment: {},
    environmentThreadDetails: { stateAtom: () => harness.threadState },
  };
});

vi.mock("./session", () => ({
  environmentSession: {},
  readEnvironmentScope: () => harness.canOperate,
  sessionHasScope: () => harness.canOperate,
}));

vi.mock("./shell", () => ({ environmentShell: {} }));

vi.mock("./use-thread-outbox", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./use-thread-outbox")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    threadOutboxShellStatusesAtom: Atom.make(new Map()),
  };
});

vi.mock("./thread-outbox", async () => {
  const { createThreadOutboxManager } = await import("./thread-outbox-manager");
  const { appAtomRegistry } = await import("./atom-registry");
  harness.manager = createThreadOutboxManager({
    registry: appAtomRegistry,
    storage: {
      load: async () => ({ messages: [], errors: [] }),
      write: async () => undefined,
      remove: (message) => harness.removeOutboxMessage(message),
    },
  });
  const manager = harness.manager;
  return {
    threadOutboxManager: manager,
    flushThreadOutbox: async () => undefined,
    confirmThreadOutboxMessageQueued: (message: never) => manager.confirmQueued(message),
    updateThreadOutboxMessage: (message: never, expectedRevision?: number) =>
      manager.update(message, expectedRevision),
    threadOutboxRevision: (messageId: never) => manager.revisionOf(messageId),
  };
});

import * as Option from "effect/Option";
import {
  orchestratorDraftKey,
  orchestratorRecoveryDraftKey,
  orchestratorRequest,
} from "../jones/mobileOrchestrator/draft";
import {
  reconcileOrchestratorDraftSubmissions,
  editSavedOrchestratorRequest,
} from "../jones/mobileOrchestrator/draftSubmission";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { pendingThreadCreationOutcomesAtom } from "./pending-thread-creation";
import type { QueuedThreadMessage } from "./thread-outbox-model";
import { clearThreadComposerError, threadComposerErrorsAtom } from "./thread-composer-error";
import * as composerDrafts from "./use-composer-drafts";
import { startComposerDraftOperation } from "./composerDraftOperations";
import { recoverFailedThreadDraft } from "./recover-failed-thread-draft";
import { dispatchingQueuedMessageIdsAtom, editingQueuedMessageIdsAtom } from "./use-thread-outbox";
import {
  buildQueuedThreadCreationStartTurnInput,
  completeQueuedMessageDelivery,
  type DeliveryRetry,
  prepareQueuedMessageAttachments,
  recoverEditedCreationAfterDelivery,
  restoreRejectedQueuedMessage,
} from "./threadOutboxDelivery";

function queuedMessage(input: {
  readonly messageId: string;
  readonly text: string;
  readonly fileUri?: string;
}): QueuedThreadMessage {
  return {
    environmentId: EnvironmentId.make("environment-1"),
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make(input.messageId),
    commandId: CommandId.make(`command-${input.messageId}`),
    text: input.text,
    issuance: { state: "unissued" },
    attachments: input.fileUri
      ? [
          {
            id: `file-${input.messageId}`,
            type: "file",
            name: "report.pdf",
            mimeType: "application/pdf",
            sizeBytes: 42,
            fileUri: input.fileUri,
          },
        ]
      : [],
    createdAt: "2026-08-24T12:00:00.000Z",
  };
}

function withReusedFileUpload(
  message: QueuedThreadMessage,
  attachmentId: string,
): QueuedThreadMessage {
  return {
    ...message,
    attachments: message.attachments.map((attachment) =>
      attachment.type === "file"
        ? {
            ...attachment,
            uploadedAttachmentId: attachmentId,
            uploadEnvironmentId: message.environmentId,
          }
        : attachment,
    ),
  };
}

function remainingMessages(): ReadonlyArray<QueuedThreadMessage> {
  return Object.values(appAtomRegistry.get(harness.manager.queuedMessagesByThreadKeyAtom)).flat();
}

it("keeps selected repositories and the plain-folder base when preparing a saved worktree", () => {
  const message = queuedMessage({ messageId: "multi-repo-task", text: "Search all sources" });
  const creation = {
    projectId: ProjectId.make("project-1"),
    workspaceMode: "worktree",
    branch: null,
    worktreePath: null,
    repositories: ["/workspace/api", "/workspace/client"],
    startsFromRepositoryDefaults: true,
  } as const;
  expect(
    buildQueuedThreadCreationStartTurnInput({
      message: { ...message, creation },
      creation,
      projectCwd: "/workspace",
      attachments: [],
      settings: {
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      serverResolvesWorktreeBase: true,
    }).bootstrap.prepareWorktree,
  ).toMatchObject({
    projectCwd: "/workspace",
    baseBranch: "HEAD",
    repositories: [{ path: "/workspace/api" }, { path: "/workspace/client" }],
  });
});

beforeEach(() => {
  appAtomRegistry.set(acknowledgedThreadMessagesAtom, []);
  appAtomRegistry.set(harness.threadState, { data: Option.none(), sequence: 0 });
  harness.canOperate = true;
  harness.draftFile.setDocument({ schemaVersion: 1, drafts: {} });
});

afterEach(() => {
  appAtomRegistry.set(harness.manager.queuedMessagesByThreadKeyAtom, {});
  appAtomRegistry.set(composerDrafts.composerDraftsAtom, {});
  appAtomRegistry.set(composerDrafts.composerCloudDraftsAtom, { accountId: null, signedOut: {} });
  appAtomRegistry.set(editingQueuedMessageIdsAtom, {});
  appAtomRegistry.set(pendingThreadCreationOutcomesAtom, {});
  appAtomRegistry.set(threadComposerErrorsAtom, {});
  harness.draftFile.setWriteError(null);
  harness.removePersistedFile.mockClear();
  harness.removeOutboxMessage.mockClear();
  harness.prepareTurnAttachments.mockReset();
});

/** True once a delivery step handled its message, false when it asks to retry. */
const handled = (step: Effect.Effect<void, DeliveryRetry>) =>
  step.pipe(Effect.as(true), Effect.catchTags({ DeliveryRetry: () => Effect.succeed(false) }));

describe("thread outbox attachment preparation", () => {
  it.effect("keeps a denied message queued without starting its attachment upload", () =>
    Effect.gen(function* () {
      const message = queuedMessage({
        messageId: "denied-queued-message",
        text: "Keep this queued",
        fileUri: "file:///documents/keep.pdf",
      });
      yield* Effect.promise(() => harness.manager.enqueue(message));
      harness.prepareTurnAttachments.mockReturnValueOnce(
        Effect.succeed({
          status: "ready",
          attachments: [],
          draftAttachments: message.attachments,
          pendingAttachmentIds: [],
        }),
      );
      harness.canOperate = false;
      expect(yield* prepareQueuedMessageAttachments(message)).toEqual({
        status: "abandoned",
      });
      expect(harness.prepareTurnAttachments).not.toHaveBeenCalled();
      expect(remainingMessages()).toEqual([message]);
    }),
  );

  it.effect("abandons reused uploads when an editor saves changed text during verification", () =>
    Effect.gen(function* () {
      const message = withReusedFileUpload(
        queuedMessage({
          messageId: "message-reused-upload-race",
          text: "original text",
          fileUri: "file:///documents/t3-composer-attachments/reused.pdf",
        }),
        "pending-reused-upload",
      );
      const preparationStarted = Promise.withResolvers<void>();
      const preparationBarrier = Promise.withResolvers<PreparedTurnAttachments>();
      harness.prepareTurnAttachments.mockImplementationOnce(() =>
        Effect.promise(() => {
          preparationStarted.resolve();
          return preparationBarrier.promise;
        }),
      );
      yield* Effect.promise(() => harness.manager.enqueue(message));
      appAtomRegistry.set(editingQueuedMessageIdsAtom, { [message.messageId]: true });

      const preparation = yield* Effect.forkChild(prepareQueuedMessageAttachments(message), {
        startImmediately: true,
      });
      yield* Effect.promise(() => preparationStarted.promise);
      const edited = { ...message, text: "saved editor text" };
      yield* Effect.promise(() => harness.manager.update(edited));
      appAtomRegistry.set(editingQueuedMessageIdsAtom, {});
      preparationBarrier.resolve({
        status: "ready",
        attachments: [],
        draftAttachments: message.attachments,
        pendingAttachmentIds: ["pending-reused-upload"],
      });

      expect(yield* Fiber.join(preparation)).toEqual({ status: "abandoned" });
      expect(remainingMessages()).toEqual([edited]);
    }),
  );

  it.effect("uses the known next revision after persisting uploaded references", () =>
    Effect.gen(function* () {
      const message = queuedMessage({
        messageId: "message-new-upload-revision",
        text: "upload this file",
        fileUri: "file:///documents/t3-composer-attachments/new.pdf",
      });
      const uploadedAttachments = message.attachments.map((attachment) =>
        attachment.type === "file"
          ? {
              ...attachment,
              uploadedAttachmentId: "pending-new-upload",
              uploadEnvironmentId: message.environmentId,
            }
          : attachment,
      );
      harness.prepareTurnAttachments.mockImplementationOnce((input) =>
        Effect.gen(function* () {
          expect(yield* input.persistUploadedReferences!(uploadedAttachments)).toBe("persisted");
          return {
            status: "ready",
            attachments: [],
            draftAttachments: uploadedAttachments,
            pendingAttachmentIds: ["pending-new-upload"],
          } as const;
        }),
      );
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const revision = harness.manager.revisionOf(message.messageId);

      const result = yield* prepareQueuedMessageAttachments(message);

      expect(result).toMatchObject({
        status: "ready",
        persistedMessage: { attachments: uploadedAttachments },
        deliveryRevision: revision + 1,
      });
      expect(harness.manager.revisionOf(message.messageId)).toBe(revision + 1);
    }),
  );

  it.effect("does not prepare a payload that was already replaced", () =>
    Effect.gen(function* () {
      const message = queuedMessage({ messageId: "message-stale-before-upload", text: "old" });
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const edited = { ...message, text: "new" };
      yield* Effect.promise(() => harness.manager.update(edited));

      expect(yield* prepareQueuedMessageAttachments(message)).toEqual({
        status: "abandoned",
      });
      expect(harness.prepareTurnAttachments).not.toHaveBeenCalled();
      expect(remainingMessages()).toEqual([edited]);
    }),
  );
});

describe("thread outbox drain delivery cleanup", () => {
  it.effect(
    "drops caught-up acknowledged rows at the next delivery without subscribing to the thread",
    () =>
      Effect.gen(function* () {
        const first = queuedMessage({ messageId: "awaiting-echo", text: "Delivered" });
        const second = queuedMessage({ messageId: "next-delivery", text: "Also delivered" });
        yield* Effect.promise(() => harness.manager.enqueue(first));
        yield* Effect.promise(() => harness.manager.enqueue(second));

        expect(
          yield* completeQueuedMessageDelivery(
            first,
            harness.manager.revisionOf(first.messageId),
            7,
          ),
        ).toBe("removed");
        expect(appAtomRegistry.get(acknowledgedThreadMessagesAtom)).toEqual([
          { ...first, sequence: 7 },
        ]);

        // The thread applied the message, but its bounded window does not hold it.
        appAtomRegistry.set(harness.threadState, {
          data: Option.some({ messages: [{ id: "unrelated" }] }),
          sequence: 7,
        });
        expect(appAtomRegistry.get(acknowledgedThreadMessagesAtom)).toHaveLength(1);

        expect(
          yield* completeQueuedMessageDelivery(
            second,
            harness.manager.revisionOf(second.messageId),
            9,
          ),
        ).toBe("removed");
        expect(appAtomRegistry.get(acknowledgedThreadMessagesAtom)).toEqual([
          { ...second, sequence: 9 },
        ]);
      }),
  );

  it.effect(
    "drops an acknowledged row once the open thread catches up, so a reload cannot resurrect it",
    () =>
      Effect.gen(function* () {
        const message = queuedMessage({ messageId: "paged-out-later", text: "Delivered" });
        yield* Effect.promise(() => harness.manager.enqueue(message));
        yield* completeQueuedMessageDelivery(
          message,
          harness.manager.revisionOf(message.messageId),
          7,
        );

        pruneCaughtUpAcknowledgedThreadMessages(
          scopedThreadKey(message.environmentId, message.threadId),
          {
            sequence: 6,
            messages: [],
          },
        );
        expect(appAtomRegistry.get(acknowledgedThreadMessagesAtom)).toEqual([
          { ...message, sequence: 7 },
        ]);

        pruneCaughtUpAcknowledgedThreadMessages(
          scopedThreadKey(message.environmentId, message.threadId),
          {
            sequence: 7,
            messages: [],
          },
        );
        expect(appAtomRegistry.get(acknowledgedThreadMessagesAtom)).toEqual([]);
      }),
  );

  it.effect("removes an acknowledged outbox item even when the sign-out archive write fails", () =>
    Effect.gen(function* () {
      const message = queuedMessage({ messageId: "archive-write-failure", text: "Delivered" });
      yield* Effect.promise(() => harness.manager.enqueue(message));
      yield* Effect.promise(() =>
        composerDrafts.archiveCloudComposerDrafts("account-a", new Set([message.environmentId]), [
          message.environmentId,
        ]),
      );
      harness.draftFile.setWriteError(new Error("Draft storage unavailable"));

      expect(
        yield* completeQueuedMessageDelivery(
          message,
          harness.manager.revisionOf(message.messageId),
          undefined,
        ),
      ).toBe("removed");
      expect(remainingMessages()).toEqual([]);

      harness.draftFile.setWriteError(null);
      yield* Effect.promise(() => composerDrafts.flushComposerDrafts());
      appAtomRegistry.set(composerDrafts.composerCloudDraftsAtom, {
        accountId: null,
        signedOut: {},
      });
      composerDrafts.resetComposerDraftsLoadState();
      yield* Effect.promise(() => composerDrafts.restoreCloudComposerDrafts("account-a"));
      expect(remainingMessages()).toEqual([]);
    }),
  );

  it.effect.each([false, true])(
    "does not restore a message delivered after the sign-out snapshot (outbox already cleared: %s)",
    (cleared) =>
      Effect.gen(function* () {
        const message = queuedMessage({
          messageId: "delivered-during-sign-out",
          text: "Already delivered",
        });
        yield* Effect.promise(() => harness.manager.enqueue(message));
        const deliveryRevision = harness.manager.revisionOf(message.messageId);
        yield* Effect.promise(() =>
          composerDrafts.archiveCloudComposerDrafts("account-a", new Set([message.environmentId]), [
            message.environmentId,
          ]),
        );
        expect(
          appAtomRegistry.get(composerDrafts.composerCloudDraftsAtom).signedOut["account-a"]
            ?.queuedMessages,
        ).toEqual([message]);

        if (cleared) {
          yield* Effect.promise(() => harness.manager.clearEnvironment(message.environmentId));
        }
        expect(yield* completeQueuedMessageDelivery(message, deliveryRevision, undefined)).toBe(
          cleared ? "edited" : "removed",
        );

        appAtomRegistry.set(composerDrafts.composerCloudDraftsAtom, {
          accountId: null,
          signedOut: {},
        });
        composerDrafts.resetComposerDraftsLoadState();
        yield* Effect.promise(() => composerDrafts.restoreCloudComposerDrafts("account-a"));
        expect(remainingMessages()).toEqual([]);
      }),
  );

  it.effect("preserves an archived edit when an older payload finishes delivery", () =>
    Effect.gen(function* () {
      const message = queuedMessage({ messageId: "edited-during-sign-out", text: "Original" });
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const deliveryRevision = harness.manager.revisionOf(message.messageId);
      const edited = { ...message, text: "Keep this edit" };
      yield* Effect.promise(() => harness.manager.update(edited));
      yield* Effect.promise(() =>
        composerDrafts.archiveCloudComposerDrafts("account-a", new Set([message.environmentId]), [
          message.environmentId,
        ]),
      );
      yield* Effect.promise(() => harness.manager.clearEnvironment(message.environmentId));
      expect(yield* completeQueuedMessageDelivery(message, deliveryRevision, undefined)).toBe(
        "edited",
      );
      yield* Effect.promise(() => composerDrafts.restoreCloudComposerDrafts("account-a"));
      expect(remainingMessages()).toEqual([edited]);
    }),
  );

  it.effect("retries only cleanup after an acknowledged send removal fails", () =>
    Effect.gen(function* () {
      const message = queuedMessage({ messageId: "message-acknowledged", text: "delivered" });
      harness.removeOutboxMessage.mockRejectedValueOnce(new Error("storage unavailable"));
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const revision = harness.manager.revisionOf(message.messageId);

      expect(yield* completeQueuedMessageDelivery(message, revision)).toBe("failed");
      expect(remainingMessages()).toEqual([message]);

      expect(yield* completeQueuedMessageDelivery(message, revision)).toBe("removed");
      expect(remainingMessages()).toEqual([]);
    }),
  );

  it.effect(
    "keeps an edited message and its files when delivery cleanup loses the revision race",
    () =>
      Effect.gen(function* () {
        const message = queuedMessage({
          messageId: "message-edited",
          text: "original",
          fileUri: "file:///documents/t3-composer-attachments/report.pdf",
        });
        yield* Effect.promise(() => harness.manager.enqueue(message));
        const deliveryRevision = harness.manager.revisionOf(message.messageId);
        const edited = { ...message, text: "edited while the turn delivered" };
        yield* Effect.promise(() => harness.manager.update(edited));

        expect(yield* completeQueuedMessageDelivery(message, deliveryRevision, undefined)).toBe(
          "edited",
        );

        expect(remainingMessages()).toEqual([edited]);
        expect(harness.removePersistedFile).not.toHaveBeenCalled();
      }),
  );

  it.effect("removes the delivered message when no edit was accepted", () =>
    Effect.gen(function* () {
      const message = queuedMessage({ messageId: "message-clean", text: "hello" });
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const deliveryRevision = harness.manager.revisionOf(message.messageId);

      expect(yield* completeQueuedMessageDelivery(message, deliveryRevision, undefined)).toBe(
        "removed",
      );

      expect(remainingMessages()).toEqual([]);
      expect(appAtomRegistry.get(acknowledgedThreadMessagesAtom)).toEqual([message]);
    }),
  );

  it.effect("keeps a delivered message when its editor opens during storage removal", () =>
    Effect.gen(function* () {
      const message = queuedMessage({
        messageId: "message-editor-removal-race",
        text: "keep editor changes",
        fileUri: "file:///documents/t3-composer-attachments/editor-race.pdf",
      });
      const removeStarted = Promise.withResolvers<void>();
      const removeBarrier = Promise.withResolvers<void>();
      harness.removeOutboxMessage.mockImplementationOnce(async () => {
        removeStarted.resolve();
        await removeBarrier.promise;
      });
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const deliveryRevision = harness.manager.revisionOf(message.messageId);

      const cleanup = yield* Effect.forkChild(
        completeQueuedMessageDelivery(message, deliveryRevision, undefined),
        { startImmediately: true },
      );
      yield* Effect.promise(() => removeStarted.promise);
      appAtomRegistry.set(editingQueuedMessageIdsAtom, { [message.messageId]: true });
      removeBarrier.resolve();

      expect(yield* Fiber.join(cleanup)).toBe("edited");
      expect(remainingMessages()).toEqual([message]);
      expect(harness.removePersistedFile).not.toHaveBeenCalled();
    }),
  );
});

describe("thread outbox delivered creation recovery", () => {
  it.effect("keeps an edit accepted while the older payload is persisted to the draft", () =>
    Effect.gen(function* () {
      const message = queuedMessage({
        messageId: "message-recovery-race",
        text: "original queued text",
        fileUri: "file:///documents/t3-composer-attachments/report.pdf",
      });
      const originalMergeComposerDraftContent = composerDrafts.mergeComposerDraftContent;
      const mergeCompleted = Promise.withResolvers<void>();
      const releaseRecovery = Promise.withResolvers<void>();
      const mergeSpy = vi
        .spyOn(composerDrafts, "mergeComposerDraftContent")
        .mockImplementation(async (draftKey, content) => {
          const result = await originalMergeComposerDraftContent(draftKey, content);
          mergeCompleted.resolve();
          await releaseRecovery.promise;
          return result;
        });

      try {
        yield* Effect.promise(() => harness.manager.enqueue(message));
        const recovery = yield* Effect.forkChild(
          handled(recoverEditedCreationAfterDelivery(message)),
          { startImmediately: true },
        );
        yield* Effect.promise(() => mergeCompleted.promise);

        const newer = { ...message, text: "edited while recovery persisted the draft" };
        yield* Effect.promise(() => harness.manager.update(newer));

        releaseRecovery.resolve();
        expect(yield* Fiber.join(recovery)).toBe(false);

        expect(remainingMessages()).toEqual([newer]);
        expect(
          composerDrafts.getComposerDraftSnapshot(`${message.environmentId}:${message.threadId}`),
        ).toMatchObject({ text: message.text, attachments: [] });
        expect(harness.removePersistedFile).not.toHaveBeenCalled();
      } finally {
        releaseRecovery.resolve();
        mergeSpy.mockRestore();
      }
    }),
  );

  it.effect("leaves recovery to an editor that opens while the draft persists", () =>
    Effect.gen(function* () {
      const message = queuedMessage({
        messageId: "message-recovery-editor",
        text: "recover this text",
        fileUri: "file:///documents/t3-composer-attachments/editor.pdf",
      });
      const originalMergeComposerDraftContent = composerDrafts.mergeComposerDraftContent;
      const mergeCompleted = Promise.withResolvers<void>();
      const releaseRecovery = Promise.withResolvers<void>();
      const mergeSpy = vi
        .spyOn(composerDrafts, "mergeComposerDraftContent")
        .mockImplementation(async (draftKey, content) => {
          const result = await originalMergeComposerDraftContent(draftKey, content);
          mergeCompleted.resolve();
          await releaseRecovery.promise;
          return result;
        });

      try {
        yield* Effect.promise(() => harness.manager.enqueue(message));
        const recovery = yield* Effect.forkChild(
          handled(recoverEditedCreationAfterDelivery(message)),
          { startImmediately: true },
        );
        yield* Effect.promise(() => mergeCompleted.promise);
        appAtomRegistry.set(editingQueuedMessageIdsAtom, { [message.messageId]: true });

        releaseRecovery.resolve();
        expect(yield* Fiber.join(recovery)).toBe(true);

        expect(remainingMessages()).toEqual([message]);
        expect(
          composerDrafts.getComposerDraftSnapshot(`${message.environmentId}:${message.threadId}`),
        ).toMatchObject({ text: message.text, attachments: [] });
        expect(harness.removePersistedFile).not.toHaveBeenCalled();
      } finally {
        releaseRecovery.resolve();
        mergeSpy.mockRestore();
      }
    }),
  );

  it.effect("retries a failed removal without duplicating recovered draft content", () =>
    Effect.gen(function* () {
      const message = queuedMessage({
        messageId: "message-recovery-removal",
        text: "recover once",
        fileUri: "file:///documents/t3-composer-attachments/retry.pdf",
      });
      const draftKey = `${message.environmentId}:${message.threadId}`;
      const removeSpy = vi
        .spyOn(harness.manager, "remove")
        .mockRejectedValueOnce(new Error("storage unavailable"));

      try {
        yield* Effect.promise(() => harness.manager.enqueue(message));

        expect(yield* handled(recoverEditedCreationAfterDelivery(message))).toBe(false);
        expect(remainingMessages()).toEqual([message]);

        expect(yield* handled(recoverEditedCreationAfterDelivery(message))).toBe(true);

        const draft = composerDrafts.getComposerDraftSnapshot(draftKey);
        expect(draft.text).toBe(message.text);
        expect(draft.attachments).toEqual(message.attachments);
        expect(remainingMessages()).toEqual([]);
        expect(harness.removePersistedFile).not.toHaveBeenCalled();
      } finally {
        removeSpy.mockRestore();
      }
    }),
  );

  it.effect("keeps the queue entry when the recovered draft cannot persist", () =>
    Effect.gen(function* () {
      const message = queuedMessage({
        messageId: "message-recovery-persistence",
        text: "recover after persistence returns",
      });
      yield* Effect.promise(() => harness.manager.enqueue(message));
      harness.draftFile.setWriteError(new Error("disk full"));

      expect(yield* handled(recoverEditedCreationAfterDelivery(message))).toBe(false);

      expect(remainingMessages()).toEqual([message]);
    }),
  );
});

describe("thread outbox recovery rollback", () => {
  it.effect("does not restore a submitted pick consumed while recovery content persists", () =>
    Effect.gen(function* () {
      const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
      const message: QueuedThreadMessage = {
        ...queuedMessage({ messageId: "rollback-consumed-pick", text: "Queued text" }),
        modelSelection: selection,
        modelSelectionExplicit: true,
      };
      const draftKey = `${message.environmentId}:${message.threadId}`;
      composerDrafts.setComposerDraftText(draftKey, "Typed before");
      const submitted = composerDrafts.updateComposerDraftSettings(draftKey, {
        modelSelection: selection,
      }).modelSelection;
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const originalMerge = composerDrafts.mergeComposerDraftContent;
      const mergeCompleted = Promise.withResolvers<void>();
      const releaseRecovery = Promise.withResolvers<void>();
      const mergeSpy = vi
        .spyOn(composerDrafts, "mergeComposerDraftContent")
        .mockImplementation(async (...args) => {
          const result = await originalMerge(...args);
          mergeCompleted.resolve();
          await releaseRecovery.promise;
          return result;
        });
      harness.removeOutboxMessage.mockImplementationOnce(async () => {
        expect(composerDrafts.getComposerDraftSnapshot(draftKey).modelSelection).toBeUndefined();
        appAtomRegistry.set(editingQueuedMessageIdsAtom, { [message.messageId]: true });
      });
      const recovery = yield* Effect.forkChild(restoreRejectedQueuedMessage(message, "rejected"), {
        startImmediately: true,
      });
      yield* Effect.gen(function* () {
        yield* Effect.promise(() => mergeCompleted.promise);
        composerDrafts.consumeSubmittedComposerModelPick(draftKey, submitted);
        releaseRecovery.resolve();
        expect(yield* Fiber.join(recovery)).toBe("deferred");

        expect(composerDrafts.getComposerDraftSnapshot(draftKey)).toMatchObject({
          text: "Typed before",
          attachments: [],
        });
        expect(composerDrafts.getComposerDraftSnapshot(draftKey).modelSelection).toBeUndefined();
        expect(remainingMessages()).toEqual([message]);
      }).pipe(
        Effect.ensuring(
          Effect.sync(releaseRecovery.resolve).pipe(
            Effect.andThen(Fiber.await(recovery)),
            Effect.ensuring(Effect.sync(() => mergeSpy.mockRestore())),
          ),
        ),
      );
    }),
  );

  it.effect.each(["newer", "same", "clear"] as const)(
    "preserves a %s owner pick when queue removal defers and the merge rolls back",
    (interaction) =>
      Effect.gen(function* () {
        const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
        const ownerSelection =
          interaction === "newer"
            ? { ...selection, model: "gpt-6.1-astra" }
            : interaction === "same"
              ? selection
              : undefined;
        const message: QueuedThreadMessage = {
          ...queuedMessage({ messageId: `rollback-selection-${interaction}`, text: "Queued text" }),
          modelSelection: selection,
          modelSelectionExplicit: true,
        };
        const draftKey = `${message.environmentId}:${message.threadId}`;
        appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
          [draftKey]: { text: "Typed before", attachments: [] },
        });
        yield* Effect.promise(() => harness.manager.enqueue(message));
        harness.removeOutboxMessage.mockImplementationOnce(async () => {
          expect(composerDrafts.getComposerDraftSnapshot(draftKey).modelSelection).toEqual(
            selection,
          );
          composerDrafts.updateComposerDraftSettings(draftKey, { modelSelection: ownerSelection });
          appAtomRegistry.set(editingQueuedMessageIdsAtom, { [message.messageId]: true });
        });

        expect(yield* restoreRejectedQueuedMessage(message, "rejected")).toBe("deferred");

        expect(composerDrafts.getComposerDraftSnapshot(draftKey)).toMatchObject({
          text: "Typed before",
          attachments: [],
        });
        expect(composerDrafts.getComposerDraftSnapshot(draftKey).modelSelection).toEqual(
          ownerSelection,
        );
        expect(remainingMessages()).toEqual([message]);
      }),
  );

  it.effect(
    "preserves equal-valued reselection by a synchronous subscriber during restoration",
    () =>
      Effect.gen(function* () {
        const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
        const message: QueuedThreadMessage = {
          ...queuedMessage({ messageId: "rollback-synchronous-pick", text: "Queued text" }),
          modelSelection: selection,
          modelSelectionExplicit: true,
        };
        const draftKey = `${message.environmentId}:${message.threadId}`;
        yield* Effect.promise(() => harness.manager.enqueue(message));
        let reselected: QueuedThreadMessage["modelSelection"];
        const unsubscribe = appAtomRegistry.subscribe(
          composerDrafts.composerDraftsAtom,
          (drafts) => {
            const restored = drafts[draftKey]?.modelSelection;
            if (restored !== undefined) {
              expect(restored).toEqual(selection);
              unsubscribe();
              reselected = composerDrafts.updateComposerDraftSettings(draftKey, {
                modelSelection: selection,
              }).modelSelection;
              expect(reselected).not.toBe(restored);
              appAtomRegistry.set(editingQueuedMessageIdsAtom, { [message.messageId]: true });
            }
          },
        );
        yield* Effect.gen(function* () {
          expect(yield* restoreRejectedQueuedMessage(message, "rejected")).toBe("deferred");

          expect(composerDrafts.getComposerDraftSnapshot(draftKey).modelSelection).toEqual(
            selection,
          );
          expect(composerDrafts.getComposerDraftSnapshot(draftKey).modelSelection).toBe(reselected);
          expect(composerDrafts.getComposerDraftSnapshot(draftKey).text).toBe("");
          expect(remainingMessages()).toEqual([message]);
        }).pipe(Effect.ensuring(Effect.sync(unsubscribe)));
      }),
  );

  it("reopens a rejected task with setup edits and every attachment, even above the send cap", async () => {
    const message = queuedMessage({ messageId: "failed-setup", text: "Original prompt" });
    const sourceKey = `${message.environmentId}:${message.threadId}`;
    const targetKey = "new-task:restored-failed-setup";
    const files = Array.from(
      { length: 10 },
      (_, index) =>
        queuedMessage({
          messageId: `attachment-${index}`,
          text: "",
          fileUri: `file:///file-${index}`,
        }).attachments[0]!,
    );
    appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
      [targetKey]: { text: message.text, attachments: files.slice(0, 8) },
      [sourceKey]: { text: "Please include tests", attachments: files.slice(8) },
    });
    await recoverFailedThreadDraft(message);
    expect(composerDrafts.getComposerDraftSnapshot(targetKey)).toMatchObject({
      text: "Original prompt\n\nPlease include tests",
      attachments: files,
    });
    expect(composerDrafts.getComposerDraftSnapshot(sourceKey)).toMatchObject({
      text: "",
      attachments: [],
    });
    await recoverFailedThreadDraft(message);
    expect(composerDrafts.getComposerDraftSnapshot(targetKey).text).toBe(
      "Original prompt\n\nPlease include tests",
    );
  });

  it("keeps a late attachment and its reference when recovery fills the context limit", async () => {
    const message: QueuedThreadMessage = {
      ...queuedMessage({ messageId: "failed-full-context", text: "Original prompt" }),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
      creation: {
        projectId: ProjectId.make("project-1"),
        workspaceMode: "local",
        branch: null,
        worktreePath: null,
      },
    };
    const sourceKey = `${message.environmentId}:${message.threadId}`;
    const targetKey = "new-task:restored-failed-full-context";
    await composerDrafts.waitForComposerDraftsLoaded();
    const contextDraft = (start: number) => {
      const records = Array.from({ length: 100 }, (_, index) => ({
        version: 1 as const,
        contextId: ComposerContextId.make(`skill-${start + index}`),
        kind: "skill" as const,
        label: "Skill",
        name: "skill",
      }));
      return {
        text: records
          .map((record) => `[Skill](t3-context://v1/skill/${record.contextId})`)
          .join(" "),
        context: { version: 1 as const, records },
        attachments: [],
      };
    };
    appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
      [targetKey]: contextDraft(0),
      [sourceKey]: contextDraft(100),
    });
    const saving = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const write = harness.draftFile.File.prototype.write;
    const writeSpy = vi
      .spyOn(harness.draftFile.File.prototype, "write")
      .mockImplementationOnce(async function (value) {
        write(value);
        saving.resolve();
        await resume.promise;
      });
    const attachment = {
      id: "late-paste",
      type: "image" as const,
      name: "pasted.png",
      mimeType: "image/png",
      sizeBytes: 1,
      dataUrl: "data:image/png;base64,AA==",
      previewUri: "data:image/png;base64,AA==",
    };
    try {
      const recovering = recoverFailedThreadDraft(message);
      await saving.promise;
      composerDrafts.appendComposerDraftAttachments(sourceKey, [attachment], {
        appendReference: true,
      });
      resume.resolve();
      await recovering;
      const restored = composerDrafts.getComposerDraftSnapshot(targetKey);
      expect(restored.attachments).toContainEqual(attachment);
      expect(restored.context?.records).toHaveLength(201);
      const imageRecord = restored.context?.records.find(
        (record) => "attachmentId" in record && record.attachmentId === attachment.id,
      );
      expect(imageRecord).toBeDefined();
      expect(restored.text).toContain(`/${imageRecord!.contextId})`);
      expect(composerDrafts.getComposerDraftSnapshot(sourceKey).attachments).toEqual([]);
    } finally {
      resume.resolve();
      writeSpy.mockRestore();
      await composerDrafts.flushComposerDrafts();
    }
  });

  it("cancels a paste that finishes preparing after recovery returns", async () => {
    const message = queuedMessage({ messageId: "failed-unfinished-paste", text: "Original" });
    const sourceKey = `${message.environmentId}:${message.threadId}`;
    appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
      [sourceKey]: { text: "Follow-up", attachments: [] },
    });
    const paste = startComposerDraftOperation(sourceKey);
    try {
      await recoverFailedThreadDraft(message);
      expect(paste.signal.aborted).toBe(true);
    } finally {
      paste.finish();
      await composerDrafts.flushComposerDrafts();
    }
  });

  it("keeps setup edits recoverable when saving their recovery draft fails", async () => {
    const message = queuedMessage({ messageId: "failed-save", text: "Original prompt" });
    const sourceKey = `${message.environmentId}:${message.threadId}`;
    appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
      "new-task:restored-failed-save": { text: message.text, attachments: [] },
      [sourceKey]: { text: "Follow-up", attachments: [] },
    });
    harness.draftFile.setWriteError(new Error("disk full"));
    await expect(recoverFailedThreadDraft(message)).rejects.toThrow("Composer draft persistence");
    expect(composerDrafts.getComposerDraftSnapshot(sourceKey).text).toBe("Follow-up");
    harness.draftFile.setWriteError(null);
    await recoverFailedThreadDraft(message);
    expect(composerDrafts.getComposerDraftSnapshot("new-task:restored-failed-save").text).toBe(
      "Original prompt\n\nFollow-up",
    );
  });

  it.effect("restores a rejected new task as its own draft for the project", () =>
    Effect.gen(function* () {
      const message: QueuedThreadMessage = {
        ...queuedMessage({ messageId: "message-creation-restore", text: "new task text" }),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
        creation: {
          projectId: ProjectId.make("project-1"),
          workspaceMode: "local",
          branch: null,
          worktreePath: null,
        },
      };
      yield* Effect.promise(() => harness.manager.enqueue(message));

      expect(yield* restoreRejectedQueuedMessage(message, "rejected by server")).toBe("restored");

      expect(
        composerDrafts.getComposerDraftSnapshot(`new-task:restored-${message.messageId}`),
      ).toMatchObject({
        text: message.text,
        attachments: message.attachments,
        modelSelection: message.modelSelection,
        project: {
          environmentId: message.environmentId,
          projectId: message.creation!.projectId,
          createdAt: message.createdAt,
        },
      });
      expect(remainingMessages()).toEqual([]);
      expect(appAtomRegistry.get(threadComposerErrorsAtom)).toEqual({});
      expect(
        appAtomRegistry.get(pendingThreadCreationOutcomesAtom)[
          `${message.environmentId}:${message.threadId}`
        ],
      ).toEqual({ kind: "failed", message, reason: "rejected by server" });
    }),
  );

  it.effect("keeps an accepted dispatcher message until the recovery reference is durable", () =>
    Effect.gen(function* () {
      const message = {
        ...queuedMessage({
          messageId: "accepted-message",
          text: orchestratorRequest("Route me", "request"),
        }),
        fromOrchestrator: true as const,
      };
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const [current] = remainingMessages();
      if (!current) throw new Error("Missing accepted row");
      const revision = harness.manager.revisionOf(message.messageId);
      harness.retainAccepted.mockRejectedValueOnce(new Error("Preferences unavailable"));
      expect(yield* completeQueuedMessageDelivery(current, revision)).toBe("failed");
      expect(remainingMessages()).toEqual([current]);
      expect(harness.retainAccepted).toHaveBeenLastCalledWith(current);
      expect(yield* completeQueuedMessageDelivery(current, revision)).toBe("removed");
      expect(remainingMessages()).toEqual([]);
    }),
  );

  it.effect("returns a rejected Orchestrator request to its own draft without changing Chats", () =>
    Effect.gen(function* () {
      const prompt = "Please follow up on the VPS task.";
      const message: QueuedThreadMessage = {
        ...queuedMessage({
          messageId: "mobile-router-failed",
          text: orchestratorRequest(prompt, "route-1"),
        }),
        fromOrchestrator: true,
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
        modelSelectionExplicit: true,
      };
      const threadKey = scopedThreadKey(message.environmentId, message.threadId);
      const draftKey = orchestratorDraftKey(message);
      const otherDraftKey = orchestratorDraftKey({
        ...message,
        environmentId: EnvironmentId.make("other-dispatcher"),
      });
      appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
        [threadKey]: { text: "My Chats draft", attachments: [], runtimeMode: "approval-required" },
        [otherDraftKey]: { text: "Draft for a different environment", attachments: [] },
      });
      const chatDraft = composerDrafts.getComposerDraftSnapshot(threadKey);
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const [current] = remainingMessages();
      if (!current) throw new Error("Missing queued row");

      harness.removeOutboxMessage.mockRejectedValueOnce(new Error("Failed before queue removal"));
      expect(yield* restoreRejectedQueuedMessage(current, "rejected")).toBe("retry");

      // Replaying after a restart must not prepend the same request again.
      appAtomRegistry.set(
        composerDrafts.composerDraftsAtom,
        composerDrafts.decodePersistedComposerState(harness.draftFile.getDocument()).drafts,
      );
      expect(yield* restoreRejectedQueuedMessage(current, "rejected")).toBe("restored");
      expect(composerDrafts.getComposerDraftSnapshot(threadKey)).toEqual(chatDraft);
      expect(composerDrafts.getComposerDraftSnapshot(otherDraftKey).text).toBe(
        "Draft for a different environment",
      );
      const recovered = composerDrafts.getComposerDraftSnapshot(draftKey);
      expect(recovered.text).toBe(prompt);
      expect(recovered.orchestratorFailure).toEqual({
        messageId: message.messageId,
        text: prompt,
        reason: "rejected",
      });
      expect(recovered.runtimeMode).toBeUndefined();
      expect(recovered.modelSelection).toBeUndefined();
      expect(remainingMessages()).toEqual([]);
      expect(appAtomRegistry.get(threadComposerErrorsAtom)[draftKey]?.messageId).toBe(
        message.messageId,
      );
      expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]).toBeUndefined();
    }),
  );

  it.each([
    { queued: false, recovery: false },
    { queued: true, recovery: false },
    { queued: false, recovery: true },
    { queued: true, recovery: true },
  ])(
    "reconciles a saved draft handoff after restart (queued: $queued, recovery: $recovery)",
    async ({ queued, recovery }) => {
      const text = "Send this prompt just once";
      const message: QueuedThreadMessage = {
        ...queuedMessage({
          messageId: `orchestrator-handoff-${queued}`,
          text: orchestratorRequest(text, "route-handoff"),
        }),
        fromOrchestrator: true,
      };
      const key = recovery ? orchestratorRecoveryDraftKey(message) : orchestratorDraftKey(message);
      await composerDrafts.waitForComposerDraftsLoaded();
      composerDrafts.setComposerDraftText(key, text);
      expect(composerDrafts.stageOrchestratorSubmission(key, message.messageId, text)).toBe(true);
      composerDrafts.setComposerDraftText(key, "Subsequent edit");
      await composerDrafts.flushComposerDrafts();
      if (queued) await harness.manager.enqueue(message);

      appAtomRegistry.set(
        composerDrafts.composerDraftsAtom,
        composerDrafts.decodePersistedComposerState(harness.draftFile.getDocument()).drafts,
      );
      await reconcileOrchestratorDraftSubmissions(false);
      if (!queued) {
        expect(composerDrafts.getComposerDraftSnapshot(key).orchestratorSubmission?.messageId).toBe(
          message.messageId,
        );
      }
      await reconcileOrchestratorDraftSubmissions(true);
      const saved = composerDrafts.decodePersistedComposerState(harness.draftFile.getDocument())
        .drafts[key];
      expect(saved?.orchestratorSubmission).toBeUndefined();
      expect(saved?.text).toBe("Subsequent edit");
      expect(remainingMessages()).toEqual(queued ? [expect.objectContaining(message)] : []);
    },
  );

  it("only moves the exact unissued request back into its own dispatcher draft", async () => {
    const message = {
      ...queuedMessage({
        messageId: "queued-orchestrator",
        text: orchestratorRequest("Edit me", "edit-orchestrator"),
      }),
      fromOrchestrator: true as const,
    };
    await composerDrafts.waitForComposerDraftsLoaded();
    await harness.manager.enqueue(message);
    const [current] = remainingMessages();
    if (!current) throw new Error("Missing saved request");
    await expect(editSavedOrchestratorRequest(message)).rejects.toThrow();
    appAtomRegistry.set(dispatchingQueuedMessageIdsAtom, { [current.messageId]: true });
    await expect(editSavedOrchestratorRequest(current)).rejects.toThrow();
    appAtomRegistry.set(dispatchingQueuedMessageIdsAtom, {});
    await editSavedOrchestratorRequest(current);
    expect(composerDrafts.getComposerDraftSnapshot(orchestratorDraftKey(current)).text).toBe(
      "Edit me",
    );
    expect(remainingMessages()).toEqual([]);
  });

  const orchestratorImage = (id: string) => ({
    id,
    type: "image" as const,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 1,
    dataUrl: "data:image/png;base64,AA==",
    previewUri: "data:image/png;base64,AA==",
  });

  it.each([false, true])(
    "hands only the submitted Orchestrator images to the outbox (queued: %s)",
    async (queued) => {
      const submitted = orchestratorImage(`submitted-${queued}`);
      const pastedLater = orchestratorImage(`later-${queued}`);
      const message: QueuedThreadMessage = {
        ...queuedMessage({
          messageId: `orchestrator-images-${queued}`,
          text: orchestratorRequest("", "route-images"),
        }),
        attachments: [submitted],
        fromOrchestrator: true,
      };
      const key = orchestratorDraftKey(message);
      await composerDrafts.waitForComposerDraftsLoaded();
      composerDrafts.appendComposerDraftAttachments(key, [submitted]);
      // A request needs content, and may only take attachments its draft holds.
      expect(composerDrafts.stageOrchestratorSubmission(key, message.messageId, "")).toBe(false);
      expect(
        composerDrafts.stageOrchestratorSubmission(key, message.messageId, "", ["missing"]),
      ).toBe(false);
      expect(
        composerDrafts.stageOrchestratorSubmission(key, message.messageId, "", [submitted.id]),
      ).toBe(true);
      // The staged image keeps its draft owner until the outbox row exists.
      expect(composerDrafts.getComposerDraftSnapshot(key).attachments).toEqual([submitted]);
      composerDrafts.appendComposerDraftAttachments(key, [pastedLater]);
      composerDrafts.setComposerDraftText(key, "Next request");
      await composerDrafts.flushComposerDrafts();
      if (queued) await harness.manager.enqueue(message);

      appAtomRegistry.set(
        composerDrafts.composerDraftsAtom,
        composerDrafts.decodePersistedComposerState(harness.draftFile.getDocument()).drafts,
      );
      await reconcileOrchestratorDraftSubmissions(true);
      const saved = composerDrafts.decodePersistedComposerState(harness.draftFile.getDocument())
        .drafts[key];
      expect(saved?.orchestratorSubmission).toBeUndefined();
      expect(saved?.attachments).toEqual(queued ? [pastedLater] : [submitted, pastedLater]);
      expect(saved?.text).toBe("Next request");
      expect(remainingMessages()).toEqual(queued ? [expect.objectContaining(message)] : []);
    },
  );

  it.effect("returns a rejected Orchestrator request's images to its draft", () =>
    Effect.gen(function* () {
      const sent = orchestratorImage("sent-image");
      const drafted = orchestratorImage("drafted-image");
      const message: QueuedThreadMessage = {
        ...queuedMessage({
          messageId: "mobile-router-images",
          text: orchestratorRequest("Route this screenshot.", "route-2"),
        }),
        attachments: [sent],
        fromOrchestrator: true,
      };
      const draftKey = orchestratorDraftKey(message);
      appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
        [draftKey]: {
          text: "",
          attachments: Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) =>
            orchestratorImage(`full-${index}`),
          ),
        },
      });
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const [current] = remainingMessages();
      if (!current) throw new Error("Missing queued row");

      // The draft cannot exceed what one message may carry, so the request waits in the outbox.
      expect(yield* restoreRejectedQueuedMessage(current, "rejected")).toBe("blocked");
      expect(remainingMessages()).toEqual([current]);

      appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
        [draftKey]: { text: "Next request", attachments: [drafted] },
      });
      expect(yield* restoreRejectedQueuedMessage(current, "rejected")).toBe("restored");
      const recovered = composerDrafts.getComposerDraftSnapshot(draftKey);
      expect(recovered.text).toBe("Route this screenshot.\n\nNext request");
      expect(recovered.attachments).toEqual([drafted, sent]);
      expect(remainingMessages()).toEqual([]);
      composerDrafts.dismissOrchestratorFailure(draftKey, MessageId.make("stale"), true);
      expect(composerDrafts.getComposerDraftSnapshot(draftKey)).toEqual(recovered);
      composerDrafts.dismissOrchestratorFailure(draftKey, message.messageId, true);
      expect(composerDrafts.getComposerDraftSnapshot(draftKey)).toMatchObject({
        text: "Next request",
        attachments: [drafted],
        lastOrchestratorRecoveryId: message.messageId,
        orchestratorFailure: undefined,
      });
    }),
  );

  it("moves an unassigned Orchestrator draft's images to its first dispatcher", () => {
    const image = orchestratorImage("unassigned-image");
    const from = "mobile-orchestrator:draft";
    const to = orchestratorDraftKey({ environmentId: "environment-1", threadId: "thread-1" });
    appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
      [from]: { text: "", attachments: [image] },
    });
    composerDrafts.assignOrchestratorDraft(from, to);
    expect(composerDrafts.getComposerDraftSnapshot(from).attachments).toEqual([]);
    expect(composerDrafts.getComposerDraftSnapshot(to).attachments).toEqual([image]);

    // A dispatcher that already holds a draft keeps it.
    appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
      [from]: { text: "", attachments: [image] },
      [to]: { text: "", attachments: [orchestratorImage("kept-image")] },
    });
    composerDrafts.assignOrchestratorDraft(from, to);
    expect(composerDrafts.getComposerDraftSnapshot(from).attachments).toEqual([image]);
  });

  it.effect("keeps the draft unchanged when a standalone goal command is rejected", () =>
    Effect.gen(function* () {
      const message: QueuedThreadMessage = {
        ...queuedMessage({ messageId: "goal-rejected", text: "/goal clear" }),
        restoreToDraft: false,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
        runtimeMode: "full-access",
      };
      const threadKey = `${message.environmentId}:${message.threadId}`;
      appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
        [threadKey]: { text: "Keep my draft", attachments: [], runtimeMode: "approval-required" },
      });
      const draft = composerDrafts.getComposerDraftSnapshot(threadKey);
      yield* Effect.promise(() => harness.manager.enqueue(message));
      expect(yield* restoreRejectedQueuedMessage(message, "rejected")).toBe("restored");
      expect(composerDrafts.getComposerDraftSnapshot(threadKey)).toEqual(draft);
      expect(remainingMessages()).toEqual([]);
      expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]).toEqual({
        message: "rejected",
        messageId: message.messageId,
      });
    }),
  );

  it.effect.each([true, false, undefined])(
    "restores a rejected follow-up with its selection intent (%s) and no creation outcome",
    (modelSelectionExplicit) =>
      Effect.gen(function* () {
        const message: QueuedThreadMessage = {
          ...queuedMessage({ messageId: "message-followup-restore", text: "follow up" }),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
          ...(modelSelectionExplicit === undefined ? {} : { modelSelectionExplicit }),
        };
        yield* Effect.promise(() => harness.manager.enqueue(message));

        expect(yield* restoreRejectedQueuedMessage(message, "rejected")).toBe("restored");

        const threadKey = `${message.environmentId}:${message.threadId}`;
        expect(composerDrafts.getComposerDraftSnapshot(threadKey).modelSelection).toEqual(
          modelSelectionExplicit === true ? message.modelSelection : undefined,
        );
        expect(appAtomRegistry.get(pendingThreadCreationOutcomesAtom)).toEqual({});
        expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]).toEqual({
          message: "rejected",
          messageId: message.messageId,
        });
      }),
  );

  it.effect("leaves no error when the restored text is resent before recovery finishes", () =>
    Effect.gen(function* () {
      const message = queuedMessage({ messageId: "message-resent", text: "resend me" });
      const threadKey = `${message.environmentId}:${message.threadId}`;
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const unsubscribe = appAtomRegistry.subscribe(composerDrafts.composerDraftsAtom, (drafts) => {
        if (drafts[threadKey]?.text === "resend me") {
          unsubscribe();
          clearThreadComposerError(threadKey);
          void composerDrafts.clearComposerDraftContent(threadKey);
        }
      });

      expect(yield* restoreRejectedQueuedMessage(message, "rejected")).toBe("restored");

      expect(appAtomRegistry.get(threadComposerErrorsAtom)).toEqual({});
    }),
  );

  it.effect("withdraws the error when an edit makes the recovery back out", () =>
    Effect.gen(function* () {
      const message = queuedMessage({ messageId: "message-edited-mid-recovery", text: "edit me" });
      const threadKey = `${message.environmentId}:${message.threadId}`;
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const unsubscribe = appAtomRegistry.subscribe(composerDrafts.composerDraftsAtom, (drafts) => {
        if (drafts[threadKey]?.text === "edit me") {
          unsubscribe();
          appAtomRegistry.set(editingQueuedMessageIdsAtom, { [message.messageId]: true });
        }
      });

      expect(yield* restoreRejectedQueuedMessage(message, "rejected")).toBe("deferred");

      expect(appAtomRegistry.get(threadComposerErrorsAtom)).toEqual({});
      expect(remainingMessages()).toEqual([message]);
    }),
  );

  it.effect("rolls a failed recovery merge back and keeps the queued image for the retry", () =>
    Effect.gen(function* () {
      const fileUri = "file:///documents/t3-composer-attachments/queued.png";
      const attachment = {
        id: "queued-image",
        type: "image" as const,
        name: "queued.png",
        mimeType: "image/png",
        sizeBytes: 1,
        fileUri,
        previewUri: fileUri,
      };
      const message = {
        ...queuedMessage({ messageId: "message-restore", text: "queued text" }),
        attachments: [attachment],
      };
      const draftKey = `${message.environmentId}:${message.threadId}`;
      appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
        [draftKey]: { text: "typed offline", attachments: [] },
      });
      yield* Effect.promise(() => harness.manager.enqueue(message));

      harness.draftFile.setWriteError(new Error("disk full"));
      expect(yield* restoreRejectedQueuedMessage(message, "too large")).toBe("retry");

      expect(composerDrafts.getComposerDraftSnapshot(draftKey).text).toBe("typed offline");
      expect(composerDrafts.getComposerDraftSnapshot(draftKey).attachments).toEqual([]);
      expect(remainingMessages()).toEqual([message]);

      harness.draftFile.setWriteError(null);
      expect(yield* restoreRejectedQueuedMessage(message, "too large")).toBe("restored");

      expect(composerDrafts.getComposerDraftSnapshot(draftKey).text).toBe(
        "typed offline\n\nqueued text",
      );
      expect(composerDrafts.getComposerDraftSnapshot(draftKey).attachments).toEqual([attachment]);
      expect(remainingMessages()).toEqual([]);
      expect(harness.removePersistedFile).not.toHaveBeenCalled();
      expect(appAtomRegistry.get(threadComposerErrorsAtom)[draftKey]?.message).toBe("too large");
    }),
  );
});
