/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
// Jones selection-intent and queued-creation delivery cases. They lived in the upstream
// threadOutboxDelivery test until the e36c0a741a import dropped them; this file keeps
// them beside the Jones builders they exercise.
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { upgradeLegacyContextMessage } from "@t3tools/shared/composerContextLegacy";
import { describe, expect, it } from "@effect/vitest";
import { afterEach, beforeEach, vi } from "vite-plus/test";

import type { PreparedTurnAttachments } from "../../lib/attachmentUpload";

const harness = vi.hoisted(() => ({
  threadState: null as unknown as import("effect/reactivity").Atom.Writable<{
    readonly data: import("effect/Option").Option<{
      readonly messages: ReadonlyArray<{ readonly id: string }>;
    }>;
    readonly sequence: number;
  }>,
  manager: null as unknown as ReturnType<
    typeof import("../../state/thread-outbox-manager").createThreadOutboxManager
  >,
  removeOutboxMessage: vi.fn(async (_message: QueuedThreadMessage) => undefined),
  draftFile: (() => {
    const files = new Map<string, string>();
    return {
      reset() {
        files.clear();
        files.set("drafts.json", JSON.stringify({ schemaVersion: 1, drafts: {} }));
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
          return files.has(this.name);
        }
        parentDirectory = null;

        create() {
          files.set(this.name, "");
        }

        moveSync() {}

        async text() {
          const document = files.get(this.name);
          if (document === undefined) throw new Error("Missing draft file");
          return document;
        }

        write(value: string) {
          files.set(this.name, value);
        }
      },
    };
  })(),
}));

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../mobileOrchestrator/dispatcherRecoveryStore", () => ({
  retainAcceptedDispatcherRequest: vi.fn(async () => {}),
}));

vi.mock("expo-file-system", () => ({
  Directory: harness.draftFile.Directory,
  File: harness.draftFile.File,
  Paths: { document: "/documents" },
}));

vi.mock("../../lib/composerImages", () => ({
  removePersistedComposerAttachmentFile: vi.fn(async () => undefined),
}));

vi.mock("../../lib/uuid", () => ({
  uuidv4: () => "00000000-0000-4000-8000-000000000000",
  randomHex: () => "abcd",
}));

vi.mock("../../lib/attachmentUpload", () => ({ prepareTurnAttachments: vi.fn() }));
vi.mock("../../state/composer-attachment-uploads", () => ({
  uploadComposerAttachmentShared: vi.fn(),
}));

vi.mock("../../state/projects", () => ({ environmentProjects: {} }));

vi.mock("../../state/workspace", () => ({ workspaceConnections: {} }));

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

vi.mock("../../state/threads", async () => {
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

vi.mock("../../state/session", () => ({
  environmentSession: {},
  readEnvironmentScope: () => true,
  sessionHasScope: () => true,
}));

vi.mock("../../state/use-thread-outbox", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    editingQueuedMessageIdsAtom: Atom.make<Record<string, boolean>>({}).pipe(Atom.keepAlive),
    dispatchingQueuedMessageIdsAtom: Atom.make({}).pipe(Atom.keepAlive),
    retryingQueuedMessageIdsAtom: Atom.make({}).pipe(Atom.keepAlive),
    threadOutboxShellStatusesAtom: Atom.make(new Map()),
  };
});

vi.mock("../../state/thread-outbox", async () => {
  const { createThreadOutboxManager } = await import("../../state/thread-outbox-manager");
  const { appAtomRegistry } = await import("../../state/atom-registry");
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

import { appAtomRegistry } from "../../state/atom-registry";
import { acknowledgedThreadMessagesAtom } from "../../state/acknowledged-thread-messages";
import { pendingThreadCreationOutcomesAtom } from "../../state/pending-thread-creation";
import {
  decodeQueuedThreadMessage,
  encodeQueuedThreadMessage,
  resolveQueuedThreadSettings,
  type QueuedThreadMessage,
} from "../../state/thread-outbox-model";
import { threadComposerErrorsAtom } from "../../state/thread-composer-error";
import * as composerDrafts from "../../state/use-composer-drafts";
import { editingQueuedMessageIdsAtom } from "../../state/use-thread-outbox";
import {
  completeQueuedMessageDelivery,
  type DeliveryRetry,
  recoverEditedCreationAfterDelivery,
  restoreRejectedQueuedMessage,
} from "../../state/threadOutboxDelivery";
import { buildQueuedThreadCreationStartTurnInput } from "./queuedCreation";
import { buildQueuedFollowUpStartTurnInput } from "./queuedFollowUp";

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

function remainingMessages(): ReadonlyArray<QueuedThreadMessage> {
  return Object.values(appAtomRegistry.get(harness.manager.queuedMessagesByThreadKeyAtom)).flat();
}

/** True once a delivery step handled its message, false when it asks to retry. */
const handled = (step: Effect.Effect<void, DeliveryRetry>) =>
  step.pipe(Effect.as(true), Effect.catchTags({ DeliveryRetry: () => Effect.succeed(false) }));

beforeEach(() => {
  appAtomRegistry.set(acknowledgedThreadMessagesAtom, []);
  appAtomRegistry.set(harness.threadState, { data: Option.none(), sequence: 0 });
  harness.draftFile.reset();
});

afterEach(() => {
  appAtomRegistry.set(harness.manager.queuedMessagesByThreadKeyAtom, {});
  appAtomRegistry.set(composerDrafts.composerDraftsAtom, {});
  appAtomRegistry.set(composerDrafts.composerCloudDraftsAtom, { accountId: null, signedOut: {} });
  appAtomRegistry.set(editingQueuedMessageIdsAtom, {});
  appAtomRegistry.set(pendingThreadCreationOutcomesAtom, {});
  appAtomRegistry.set(threadComposerErrorsAtom, {});
  harness.removeOutboxMessage.mockClear();
});

describe("queued mobile selection intent", () => {
  it.each([
    [true, 3],
    [false, 3],
    [undefined, 1],
    [undefined, 2],
    [undefined, 3],
    [undefined, 4],
  ] as const)(
    "forwards explicitness %s from version %s storage to delivery",
    async (flag, version) => {
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.1-sol",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      const encoded = JSON.parse(
        JSON.stringify(
          encodeQueuedThreadMessage({
            ...queuedMessage({ messageId: `selection-${version}-${flag}`, text: "Continue" }),
            modelSelection,
            ...(flag === undefined ? {} : { modelSelectionExplicit: flag }),
          }),
        ),
      );
      expect(encoded.schemaVersion).toBe(3);
      if (flag === undefined) delete encoded.issuance;
      const stored = decodeQueuedThreadMessage(
        JSON.parse(JSON.stringify({ ...encoded, schemaVersion: version })),
      );
      await harness.manager.enqueue(stored);
      const [enqueued] = remainingMessages();
      expect(enqueued).toEqual(stored);
      if (!enqueued) throw new Error("Expected the stored outbox entry");
      const input = buildQueuedFollowUpStartTurnInput({
        message: enqueued,
        settings: { modelSelection, runtimeMode: "full-access", interactionMode: "default" },
        attachments: [],
        inlineMessageContext: true,
      });

      // Equal model values carry different intent; delivery must preserve the stored flag.
      expect(input.modelSelection).toEqual(modelSelection);
      expect(input.commandId).toBe(stored.commandId);
      expect(input.message.messageId).toBe(stored.messageId);
      if (flag === undefined) {
        expect(stored).not.toHaveProperty("issuance");
        expect(stored).not.toHaveProperty("modelSelectionExplicit");
        expect(input).not.toHaveProperty("modelSelectionExplicit");
      } else {
        expect(stored.issuance).toEqual({ state: "unissued" });
        expect(input.modelSelectionExplicit).toBe(flag);
      }
    },
  );
});

describe.each(["rejected", "delivered"] as const)("%s outbox selection recovery", (kind) => {
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
  const newerSelection = { ...selection, model: "gpt-6.1-astra" };
  const recover = (message: QueuedThreadMessage): Effect.Effect<string | boolean> =>
    kind === "rejected"
      ? restoreRejectedQueuedMessage(message, "rejected")
      : handled(recoverEditedCreationAfterDelivery(message));
  const recovered = kind === "rejected" ? "restored" : true;

  it.effect.each([true, false, undefined])("restores only explicit queued picks (%s)", (flag) =>
    Effect.gen(function* () {
      const message = decodeQueuedThreadMessage(
        JSON.parse(
          JSON.stringify(
            encodeQueuedThreadMessage({
              ...queuedMessage({
                messageId: `restore-selection-${kind}-${flag}`,
                text: "Recover me",
              }),
              modelSelection: selection,
              ...(flag === undefined ? {} : { modelSelectionExplicit: flag }),
            }),
          ),
        ),
      );
      yield* Effect.promise(() => harness.manager.enqueue(message));

      expect(yield* recover(message)).toBe(recovered);

      const draft = composerDrafts.getComposerDraftSnapshot(
        `${message.environmentId}:${message.threadId}`,
      );
      expect(draft.text).toBe(message.text);
      expect(draft.modelSelection).toEqual(flag === true ? selection : undefined);
      expect(remainingMessages()).toEqual([]);
    }),
  );

  it.effect.each(["newer", "same", "clear", "clear-content", "clear-all", "other-draft"] as const)(
    "preserves owner %s interaction while the recovered content persists",
    (interaction) =>
      Effect.gen(function* () {
        const message: QueuedThreadMessage = {
          ...queuedMessage({
            messageId: `restore-race-${kind}-${interaction}`,
            text: "Recover me",
          }),
          modelSelection: selection,
          modelSelectionExplicit: true,
        };
        const draftKey = `${message.environmentId}:${message.threadId}`;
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
        try {
          yield* Effect.promise(() => harness.manager.enqueue(message));
          const recovery = yield* Effect.forkChild(recover(message), { startImmediately: true });
          yield* Effect.raceFirst(
            Effect.promise(() => mergeCompleted.promise),
            Fiber.join(recovery).pipe(
              Effect.flatMap((result) =>
                Effect.die(new Error(`Recovery finished before merging the draft (${result})`)),
              ),
            ),
          );
          if (interaction === "clear-content") {
            composerDrafts.clearComposerDraftContent(draftKey, { clearModelSelection: true });
          } else if (interaction === "clear-all") {
            composerDrafts.clearComposerDraft(draftKey);
          } else if (interaction === "other-draft") {
            composerDrafts.clearComposerDraft(`${draftKey}:other`);
          } else {
            composerDrafts.updateComposerDraftSettings(draftKey, {
              modelSelection:
                interaction === "newer"
                  ? newerSelection
                  : interaction === "same"
                    ? selection
                    : undefined,
            });
          }
          releaseRecovery.resolve();
          expect(yield* Fiber.join(recovery)).toBe(recovered);

          expect(composerDrafts.getComposerDraftSnapshot(draftKey).modelSelection).toEqual(
            interaction === "newer"
              ? newerSelection
              : interaction === "same" || interaction === "other-draft"
                ? selection
                : undefined,
          );
          expect(remainingMessages()).toEqual([]);
        } finally {
          releaseRecovery.resolve();
          mergeSpy.mockRestore();
        }
      }),
  );
});

describe("queued follow-up model selection", () => {
  it.each([false, true, undefined])(
    "forwards persisted selection intent (%s) with stable replay identity and message content",
    (modelSelectionExplicit) => {
      const captured = { instanceId: ProviderInstanceId.make("before"), model: "old-model" };
      const current = {
        instanceId: ProviderInstanceId.make("after"),
        model: "new-model",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      const message = decodeQueuedThreadMessage(
        encodeQueuedThreadMessage({
          ...queuedMessage({
            messageId: "follow-up",
            text: "send this",
            fileUri: "file:///notes.pdf",
          }),
          modelSelection: captured,
          ...(modelSelectionExplicit === undefined ? {} : { modelSelectionExplicit }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          dispatchMode: "queue",
          context: {
            version: 1,
            records: [
              {
                version: 1,
                kind: "terminal",
                contextId: ComposerContextId.make("build-output"),
                label: "Build",
                terminalId: "main",
                terminalLabel: "Terminal",
                lineStart: 1,
                lineEnd: 1,
                text: "failed build",
              },
            ],
          },
        }),
      );
      const attachments: PreparedTurnAttachments["attachments"] = [
        {
          type: "file",
          id: "uploaded-file",
          name: "notes.pdf",
          mimeType: "application/pdf",
          sizeBytes: 42,
        },
      ];
      const settings = resolveQueuedThreadSettings(message, {
        modelSelection: current,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const input = buildQueuedFollowUpStartTurnInput({
        message,
        settings,
        attachments,
        inlineMessageContext: true,
      });
      expect(input).toMatchObject({
        commandId: message.commandId,
        threadId: message.threadId,
        createdAt: message.createdAt,
        dispatchMode: "queue",
        modelSelection: modelSelectionExplicit === false ? current : captured,
        runtimeMode: "approval-required",
        interactionMode: "plan",
        message: {
          messageId: message.messageId,
          text: message.text,
          attachments,
          context: message.context,
        },
      });
      if (modelSelectionExplicit === undefined) {
        expect(input).not.toHaveProperty("modelSelectionExplicit");
      } else {
        expect(input.modelSelectionExplicit).toBe(modelSelectionExplicit);
      }
    },
  );

  it.effect("preserves a later draft pick while restoring an inherited rejected message", () =>
    Effect.gen(function* () {
      const message: QueuedThreadMessage = {
        ...queuedMessage({ messageId: "later-pick", text: "retry me" }),
        modelSelection: { instanceId: ProviderInstanceId.make("before"), model: "old-model" },
        modelSelectionExplicit: false,
      };
      const later = { instanceId: ProviderInstanceId.make("later"), model: "later-model" };
      const key = `${message.environmentId}:${message.threadId}`;
      composerDrafts.updateComposerDraftSettings(key, { modelSelection: later });
      yield* Effect.promise(() => harness.manager.enqueue(message));
      expect(yield* restoreRejectedQueuedMessage(message, "rejected")).toBe("restored");
      expect(composerDrafts.getComposerDraftSnapshot(key).modelSelection).toEqual(later);
    }),
  );

  it.effect(
    "preserves an archived selection-intent edit when an older payload finishes delivery",
    () =>
      Effect.gen(function* () {
        const message: QueuedThreadMessage = {
          ...queuedMessage({ messageId: "intent-edited-during-sign-out", text: "Original" }),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
          modelSelectionExplicit: false,
        };
        yield* Effect.promise(() => harness.manager.enqueue(message));
        const deliveryRevision = harness.manager.revisionOf(message.messageId);
        const edited = { ...message, modelSelectionExplicit: true };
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
});

describe("queued worktree creation command", () => {
  it.each([true, false])(
    "preserves queued context and uploaded attachments at delivery (%s)",
    (inlineMessageContext) => {
      const terminal = {
        version: 1 as const,
        kind: "terminal" as const,
        contextId: ComposerContextId.make("build-output"),
        label: "Build output",
        terminalId: "main",
        terminalLabel: "Terminal",
        lineStart: 4,
        lineEnd: 5,
        text: "build failed\nretry",
      };
      const image = {
        version: 1 as const,
        kind: "image" as const,
        contextId: ComposerContextId.make("screenshot"),
        label: "Screenshot",
        attachmentId: "draft-photo",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 123,
      };
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" };
      const uploadedAttachment = {
        type: "image" as const,
        id: "server-photo",
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
      };
      const context = { version: 1 as const, records: [terminal, image] };
      const creation = {
        projectId: ProjectId.make("project"),
        workspaceMode: "worktree" as const,
        branch: null,
        worktreePath: null,
      };
      const message = decodeQueuedThreadMessage(
        encodeQueuedThreadMessage({
          ...queuedMessage({
            messageId: "context-worktree",
            text: context.records.map(formatComposerContextReference).join(" "),
          }),
          modelSelection,
          creation,
          context,
          attachments: [
            {
              ...uploadedAttachment,
              id: image.attachmentId,
              fileUri: "file:///draft-photo.png",
              previewUri: "file:///draft-photo.png",
            },
          ],
        }),
      );
      const input = buildQueuedThreadCreationStartTurnInput({
        message,
        creation,
        projectCwd: "/current/workspace",
        attachments: [uploadedAttachment],
        settings: { modelSelection, runtimeMode: "full-access", interactionMode: "default" },
        serverResolvesWorktreeBase: true,
        inlineMessageContext,
      });

      expect(input.message.attachments).toEqual([uploadedAttachment]);
      if (inlineMessageContext) {
        expect(input.message.text).toBe(message.text);
        expect(input.message.context?.records).toEqual([
          terminal,
          { ...image, attachmentId: uploadedAttachment.id },
        ]);
      } else {
        expect(input.message).not.toHaveProperty("context");
        expect(input.message.text).not.toContain("t3-context://");
        expect(
          upgradeLegacyContextMessage(input.message.text).records.find(
            (record) => record.kind === "terminal",
          ),
        ).toMatchObject({
          text: terminal.text,
          lineStart: terminal.lineStart,
          lineEnd: terminal.lineEnd,
        });
      }
      expect(message.context).toEqual(context);
    },
  );

  it.each([true, false])(
    "delivers persisted automatic intent with current server support (%s)",
    (serverResolvesWorktreeBase) => {
      const message = decodeQueuedThreadMessage(
        encodeQueuedThreadMessage({
          ...queuedMessage({ messageId: "automatic-worktree", text: "  queued task  " }),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
          creation: {
            projectId: ProjectId.make("project"),
            workspaceMode: "worktree",
            branch: null,
            worktreePath: null,
            startFromOrigin: true,
          },
        }),
      );
      const input = buildQueuedThreadCreationStartTurnInput({
        message,
        creation: message.creation!,
        projectCwd: "/current/workspace",
        attachments: [],
        settings: {
          modelSelection: message.modelSelection!,
          runtimeMode: "full-access",
          interactionMode: "default",
        },
        serverResolvesWorktreeBase,
      });

      expect(input.bootstrap.prepareWorktree).toMatchObject({
        projectCwd: "/current/workspace",
        startFromOrigin: true,
      });
      expect(input.bootstrap.prepareWorktree).not.toHaveProperty("baseBranch");
      expect(input.bootstrap.createThread.branch).toBeNull();
      expect(input.serverResolvesWorktreeBase).toBe(serverResolvesWorktreeBase);
      expect(input.commandId).toBe(message.commandId);
      expect(input.threadId).toBe(message.threadId);
      expect(input.message.messageId).toBe(message.messageId);
      expect(input.createdAt).toBe(message.createdAt);
      expect(input.message.text).toBe("queued task");
    },
  );

  it("keeps a persisted explicit base and origin setting when delivered to an older server", () => {
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" };
    const message = decodeQueuedThreadMessage(
      encodeQueuedThreadMessage({
        ...queuedMessage({ messageId: "explicit-worktree", text: "queued task" }),
        modelSelection,
        creation: {
          projectId: ProjectId.make("project"),
          workspaceMode: "worktree",
          branch: "upstream/release",
          worktreePath: null,
          startFromOrigin: false,
        },
      }),
    );
    const input = buildQueuedThreadCreationStartTurnInput({
      message,
      creation: message.creation!,
      projectCwd: "/current/workspace",
      attachments: [],
      settings: { modelSelection, runtimeMode: "full-access", interactionMode: "default" },
      serverResolvesWorktreeBase: false,
    });

    expect(input.bootstrap.prepareWorktree).toMatchObject({
      baseBranch: "upstream/release",
      startFromOrigin: false,
    });
    expect(input.bootstrap.createThread.branch).toBe("upstream/release");
  });
});
