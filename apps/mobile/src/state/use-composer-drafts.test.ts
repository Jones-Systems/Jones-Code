import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  connectionRoutes,
  entryWithRoutes,
  EnvironmentRegistry,
  PrimaryConnectionTarget,
  RELAY_ROUTE_ID,
  RelayConnectionTarget,
  routesAfterRemoving,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { subscribeMovedThreadDrafts } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { pastedSecretReference } from "@t3tools/client-runtime/secret-request";
import { createEnvironmentThreadShellAtoms } from "@t3tools/client-runtime/state/threads";
import {
  applyShellStreamEvent,
  createEnvironmentSnapshotAtom,
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  type EnvironmentShellStatus,
} from "@t3tools/client-runtime/state/shell";
import {
  v2ShellSnapshot,
  v2ThreadShell,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ForwardCompatibleArray,
  MessageId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId, ComposerContextRecord } from "@t3tools/contracts/composerContext";
import { ProviderOptionSelection } from "@t3tools/contracts/model";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2Command,
  OrchestrationV2ThreadLaunchInput,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { onTestFinished, vi } from "vite-plus/test";

import { buildIncomingShareDraft } from "../features/sharing/incoming-share-model";
import { composerContextSendBlockReason } from "../lib/composerContext";

const composerDraftFileMocks = vi.hoisted(() => {
  const MAIN_FILE = "drafts.json";
  const AUTO_ARCHIVE_FILE = "signed-out-auto-account-outbox.json";
  const documents = new Map([[MAIN_FILE, JSON.stringify({ schemaVersion: 1, drafts: {} })]]);
  let archiveWriteError: Error | null = null;
  let readError: Error | null = null;
  let writeError: Error | null = null;
  let releaseRead: (() => void) | null = null;
  let readBarrier = Promise.resolve();
  let nextWriteBarrier: Promise<void> | null = null;
  let onWrite: (() => void) | null = null;
  const writes: string[] = [];
  const readImage = vi.fn(async () => "YWJj");

  const storage = {
    readImage,
    blockRead() {
      readBarrier = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
    },
    releaseRead() {
      releaseRead?.();
      releaseRead = null;
    },
    getDocument() {
      return documents.get(MAIN_FILE) ?? "";
    },
    getAutoArchive() {
      return documents.get(AUTO_ARCHIVE_FILE);
    },
    setAutoArchive(value: unknown) {
      documents.set(AUTO_ARCHIVE_FILE, JSON.stringify(value));
    },
    getQueuedMessage(messageId: string) {
      return documents.get(`${encodeURIComponent(messageId)}.json`);
    },
    setDocument(value: unknown) {
      documents.set(MAIN_FILE, JSON.stringify(value));
    },
    resetOtherDocuments() {
      for (const name of documents.keys()) {
        if (name !== MAIN_FILE) documents.delete(name);
      }
      archiveWriteError = null;
    },
    setArchiveWriteError(error: Error | null) {
      archiveWriteError = error;
    },
    setReadError(error: Error | null) {
      readError = error;
    },
    setWriteError(error: Error | null) {
      writeError = error;
    },
    setNextWriteBarrier(barrier: Promise<void> | null) {
      nextWriteBarrier = barrier;
    },
    setOnWrite(callback: (() => void) | null) {
      onWrite = callback;
    },
    getWrites(): ReadonlyArray<string> {
      return writes;
    },
    resetWrites() {
      writes.length = 0;
    },
    Directory: class {
      constructor(
        _parent: unknown,
        readonly name?: string,
      ) {}

      create() {}

      list(): { readonly name: string }[] {
        if (this.name !== "thread-outbox") return [];
        return [...documents.keys()]
          .filter((name) => name !== MAIN_FILE && name !== AUTO_ARCHIVE_FILE)
          .map((name) => new storage.File(this, name));
      }
    },
    File: class {
      size = 3;
      parentDirectory = null;
      uri = "file:///documents/attachment.png";
      private staged: string | undefined;

      constructor(
        _directory: unknown,
        readonly name = MAIN_FILE,
      ) {}

      get exists() {
        return this.name !== AUTO_ARCHIVE_FILE || documents.has(this.name);
      }

      create() {}

      delete() {
        documents.delete(this.name);
      }

      async copy() {}

      moveSync(destination: { readonly name: string }) {
        if (this.staged === undefined) throw new Error("Missing staged draft contents");
        documents.set(destination.name, this.staged);
        writes.push(this.staged);
        onWrite?.();
      }

      async text() {
        await readBarrier;
        if (readError) throw readError;
        return documents.get(this.name) ?? "";
      }

      async base64() {
        return readImage();
      }

      write(value: string) {
        if (this.name.startsWith(`${AUTO_ARCHIVE_FILE}.`) && archiveWriteError) {
          throw archiveWriteError;
        }
        if (writeError) throw writeError;
        if (nextWriteBarrier) {
          const barrier = nextWriteBarrier;
          nextWriteBarrier = null;
          return barrier.then(() => {
            this.staged = value;
          });
        }
        this.staged = value;
      }
    },
  };
  return storage;
});

const composerAttachmentCleanupMocks = vi.hoisted(() => ({
  remove: vi.fn(async (_uri: string) => undefined),
  releaseUploads: vi.fn(async () => undefined),
}));

const pickMedia = vi.hoisted(() => vi.fn());
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: pickMedia }));

vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));

const incomingShareStorageMocks = vi.hoisted(() => ({
  load: vi.fn<typeof import("../features/sharing/incoming-share-storage").loadIncomingShareDrafts>(
    async () => [],
  ),
}));

vi.mock("expo-file-system", () => ({
  Directory: composerDraftFileMocks.Directory,
  File: composerDraftFileMocks.File,
  FileMode: {},
  Paths: { cache: { uri: "file:///cache" }, document: { uri: "file:///documents" } },
}));

vi.mock("../lib/composerImages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/composerImages")>()),
  removePersistedComposerAttachmentFile: composerAttachmentCleanupMocks.remove,
}));

const showDialog = vi.hoisted(() => vi.fn());
vi.mock("../components/ui/Dialog", () => ({ alert: showDialog }));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid", randomHex: () => "0000" }));
vi.mock("./assets", () => ({ assetEnvironment: {} }));
vi.mock("./attachments", () => ({ attachmentEnvironment: {} }));
vi.mock("./session", () => ({ environmentSession: {} }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  createRuntimeCommand: () => ({}),
  createEnvironmentRpcCommand: () => Symbol("rpc-command"),
  executeAtomQuery: () => {
    throw new Error("Unexpected network query in the inline read test");
  },
  runAtomCommand: () => {
    throw new Error("Unexpected network command in the inline read test");
  },
  squashAtomCommandFailure: (result: { readonly error: unknown }) => result.error,
}));

vi.mock("../lib/attachmentUpload", () => ({
  releasePendingAttachmentUploads: composerAttachmentCleanupMocks.releaseUploads,
}));

vi.mock("../features/sharing/incoming-share-storage", () => ({
  loadIncomingShareDrafts: incomingShareStorageMocks.load,
}));

import type { DraftComposerAttachment } from "../lib/composerImages";
import { retainComposerAttachmentFileForPreview } from "../lib/composerAttachmentPreviewRetention";
import { preserveCloudDraftsAndRemoveEnvironments } from "../features/cloud/cloud-drafts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { appAtomRegistry } from "./atom-registry";
import { startComposerDraftOperation } from "./composerDraftOperations";
import { questionAttachmentDraftKey } from "./question-attachments";
import {
  appendUnsentQuestionAttachments,
  moveQuestionAttachmentsToThread,
  pickQuestionAttachments,
  resolveQuestionImagePreparations,
} from "./question-attachment-preparation";
import { enqueueThreadOutboxMessage, threadOutboxManager } from "./thread-outbox";
import { createThreadOutboxManager } from "./thread-outbox-manager";
import { expoThreadOutboxStorage } from "./thread-outbox-storage";
import { archiveAndClearCloudOutbox, clearThreadOutboxEnvironment } from "./thread-outbox-removal";
import { withLaunchingThreads } from "./pending-thread-creation";
import {
  decodeQueuedThreadMessage,
  QueuedThreadMessageSchema,
  type QueuedThreadMessage,
} from "./thread-outbox-model";
import { decodePreparedThreadTurn } from "@t3tools/client-runtime/jones/preparedThreadTurn";
import {
  acceptedQueuedThreadDelivery,
  observeQueuedThreadDelivery,
  withIssuedQueuedThreadTurn,
} from "../jones/threadConfiguration/outboxDelivery";
import { DraftComposerAttachmentSchema } from "../lib/composer-image-schema";
import {
  appendComposerDraftAttachments,
  captureComposerDraftInsertion,
  removeComposerDraftAttachment,
  countComposerDraftAttachmentsAfterSelection,
  getComposerDraftAfterSelection,
  archiveCloudComposerDrafts,
  beginCloudOutboxArchive,
  clearComposerDraftContent,
  clearComposerDraftContentState,
  consumeSubmittedComposerModelPick,
  subscribeComposerDraftModelReconciliation,
  clearComposerDraftsEnvironment,
  composerDraftsAtom,
  composerCloudDraftsAtom,
  createNewTaskDraft,
  createComposerDraftContextHistory,
  findLocalComposerClipboardAttachment,
  setComposerDraftContext,
  decodePersistedComposerState,
  ensureComposerDraftsLoaded,
  type ComposerDraft,
  findNewTaskDraftKeys,
  flushComposerDrafts,
  getComposerCloudAccountId,
  getComposerDraftSnapshot,
  mergeComposerDraftContentState,
  migrateLegacyNewTaskDraft,
  moveComposerDraftContent,
  unsentComposerDraftKeysAtom,
  modelOptionMemoryAtom,
  releaseUnusedComposerAttachmentFiles,
  removeComposerDraftsForEnvironment,
  replaceComposerDraftAttachments,
  resetComposerDraftsLoadState,
  restoreCloudComposerDrafts,
  retargetNewTaskDraft,
  setComposerContextImporting,
  setComposerDraftText,
  cutComposerDraftImageIds,
  insertComposerDraftContext,
  rememberComposerDraftSelection,
  setComposerDraftAttachmentUpload,
  waitForComposerDraftsLoaded,
  stickyComposerModelSelectionAtom,
  undoComposerDraftMergeState,
  updateComposerDraftSettings,
} from "./use-composer-drafts";

const DRAFT: ComposerDraft = {
  text: "hello",
  attachments: [],
};

// Embedded v1 composer document and v1–v4 outbox reader from 4ed713e00.
const embeddedComposerDraft = Schema.Struct({
  importedHistoryCorrelation: Schema.optional(Schema.String),
  text: Schema.String,
  context: Schema.optional(
    Schema.Struct({
      version: Schema.Literal(1),
      records: ForwardCompatibleArray(ComposerContextRecord),
    }),
  ),
  attachments: Schema.Array(DraftComposerAttachmentSchema),
  importedShareIds: Schema.optional(Schema.Array(Schema.String)),
  modelSelection: Schema.optional(ModelSelection),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  freshContext: Schema.optional(Schema.Boolean),
  workspaceSelection: Schema.optional(
    Schema.Struct({
      mode: Schema.Literals(["local", "worktree"]),
      branch: Schema.NullOr(Schema.String),
      worktreePath: Schema.NullOr(Schema.String),
      startFromOrigin: Schema.optional(Schema.Boolean),
      pullRequestReference: Schema.optional(Schema.String),
      followsCurrentCheckout: Schema.optional(Schema.Boolean),
    }),
  ),
  project: Schema.optional(
    Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId, createdAt: Schema.String }),
  ),
});
const embeddedQueuedCreation =
  QueuedThreadMessageSchema.fields.creation.schema.members[0].mapFields(
    ({ repositories: _repositories, startsFromRepositoryDefaults: _defaults, ...fields }) => fields,
  );
const [embeddedAuto, embeddedRoot, embeddedExisting, currentWorktree] =
  OrchestrationV2ThreadLaunchWorkspaceStrategy.members;
const embeddedLaunchInput = OrchestrationV2ThreadLaunchInput.mapFields(
  ({ accountRouting: _routing, ...fields }) => ({
    ...fields,
    workspaceStrategy: Schema.Union([
      embeddedAuto,
      embeddedRoot,
      embeddedExisting,
      currentWorktree.mapFields(({ repositories: _repositories, ...worktree }) => worktree),
    ]),
  }),
);
const embeddedPreparedTurn = Schema.Union([
  Schema.Struct({
    method: Schema.Literal(ORCHESTRATION_V2_WS_METHODS.launchThread),
    payload: embeddedLaunchInput,
  }),
  Schema.Struct({
    method: Schema.Literal(ORCHESTRATION_V2_WS_METHODS.dispatchCommand),
    payload: OrchestrationV2Command,
  }),
]).check(
  Schema.makeFilter((value) =>
    value.method === ORCHESTRATION_V2_WS_METHODS.launchThread
      ? value.payload.threadId !== undefined &&
        value.payload.creationSource !== undefined &&
        value.payload.generateTitle !== undefined &&
        value.payload.initialMessage?.messageId !== undefined
      : value.payload.type === "message.dispatch" &&
        value.payload.createdBy === "user" &&
        value.payload.dispatchMode.type !== "defer_start",
  ),
);
const [embeddedUnissued, currentIssued] =
  QueuedThreadMessageSchema.fields.issuance.schema.members[0].members;
const embeddedQueuedMessage = QueuedThreadMessageSchema.mapFields(
  ({ accountRouting: _routing, restoreToDraft: _restore, ...fields }) => ({
    ...fields,
    schemaVersion: Schema.Literals([1, 2, 3, 4]),
    creation: Schema.optional(embeddedQueuedCreation),
    issuance: Schema.optional(
      Schema.Union([
        embeddedUnissued,
        currentIssued.mapFields((fields) => ({
          ...fields,
          prepared: Schema.toCodecJson(embeddedPreparedTurn),
        })),
      ]),
    ),
  }),
);
const decodeEmbeddedComposerDocument = Schema.decodeUnknownSync(
  Schema.Struct({
    schemaVersion: Schema.Literal(1),
    drafts: Schema.Record(Schema.String, embeddedComposerDraft),
    stickyModelSelection: Schema.optional(ModelSelection),
    modelOptionMemory: Schema.optional(
      Schema.Record(
        Schema.String,
        Schema.Record(Schema.String, Schema.Array(ProviderOptionSelection)),
      ),
    ),
    cloudAccountId: Schema.optional(Schema.String),
    signedOutDrafts: Schema.optional(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          drafts: Schema.Record(Schema.String, embeddedComposerDraft),
          queuedMessages: Schema.Array(embeddedQueuedMessage),
        }),
      ),
    ),
  }),
);

function archivedAutoLaunch() {
  const queued = {
    environmentId: EnvironmentId.make("cloud-environment"),
    threadId: ThreadId.make("auto-thread"),
    messageId: MessageId.make("auto-message"),
    commandId: CommandId.make("auto-command"),
    text: "Start this task with Auto",
    attachments: [],
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex_personal"),
      model: "gpt-5.4",
    },
    accountRouting: { mode: "auto" },
    creation: {
      projectId: ProjectId.make("project"),
      workspaceMode: "local",
      branch: null,
      worktreePath: null,
    },
    issuance: { state: "unissued" },
    createdAt: "2026-08-31T12:00:00.000Z",
  } satisfies QueuedThreadMessage;
  return withIssuedQueuedThreadTurn(
    queued,
    decodePreparedThreadTurn({
      method: ORCHESTRATION_V2_WS_METHODS.launchThread,
      payload: {
        commandId: queued.commandId,
        threadId: queued.threadId,
        projectId: queued.creation.projectId,
        title: "Auto launch",
        creationSource: "mobile",
        generateTitle: true,
        accountRouting: queued.accountRouting,
        modelSelection: queued.modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: { messageId: queued.messageId, text: queued.text, attachments: [] },
      },
    }),
  );
}

it.each(["picker open", "reading image"] as const)(
  "recovers only accepted screenshots when a question is cancelled while %s",
  async (stage) => {
    const questionKey = questionAttachmentDraftKey(
      EnvironmentId.make("environment"),
      ThreadId.make("thread"),
      RuntimeRequestId.make("input"),
      "language",
    );
    const threadKey = "environment:thread";
    const screenshot = {
      canceled: false,
      assets: [
        {
          uri: "file:///picker/screenshot.png",
          fileName: "screenshot.png",
          type: "image",
          mimeType: "image/png",
        },
      ],
    } as const;
    const opened = Promise.withResolvers<void>();
    const selection = Promise.withResolvers<typeof screenshot>();
    const reading = Promise.withResolvers<void>();
    const bytes = Promise.withResolvers<string>();
    composerDraftFileMocks.readImage.mockImplementationOnce(() => {
      reading.resolve();
      return bytes.promise;
    });
    pickMedia.mockImplementationOnce(() => {
      opened.resolve();
      return selection.promise;
    });
    const picking = pickQuestionAttachments({
      key: questionKey,
      kind: "library",
      isActive: () => true,
      append: (attachments) => appendComposerDraftAttachments(questionKey, attachments),
    });
    if (stage === "reading image") {
      selection.resolve(screenshot);
      await Promise.race([reading.promise, picking]);
    } else {
      await Promise.race([opened.promise, picking]);
    }
    resolveQuestionImagePreparations(questionKey, threadKey);
    selection.resolve(screenshot);
    // A 1x1 PNG header: preparation rejects image bytes that neither expose dimensions nor decode.
    bytes.resolve("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ");
    await picking;

    expect(getComposerDraftSnapshot(questionKey).attachments).toEqual([]);
    expect(getComposerDraftSnapshot(threadKey).attachments).toEqual(
      stage === "picker open"
        ? []
        : [
            expect.objectContaining({
              type: "image",
              name: "screenshot.png",
              fileUri: "file:///documents/attachment.png",
            }),
          ],
    );
  },
);

afterEach(() => {
  vi.useRealTimers();
  resetComposerDraftsLoadState();
  composerDraftFileMocks.setDocument({ schemaVersion: 1, drafts: {} });
  composerDraftFileMocks.resetOtherDocuments();
  composerDraftFileMocks.setReadError(null);
  composerDraftFileMocks.setWriteError(null);
  composerDraftFileMocks.setNextWriteBarrier(null);
  composerDraftFileMocks.setOnWrite(null);
  composerDraftFileMocks.resetWrites();
  composerDraftFileMocks.readImage.mockReset();
  composerDraftFileMocks.readImage.mockResolvedValue("YWJj");
  appAtomRegistry.set(composerDraftsAtom, {});
  appAtomRegistry.set(composerCloudDraftsAtom, { accountId: null, signedOut: {} });
  appAtomRegistry.set(stickyComposerModelSelectionAtom, null);
  appAtomRegistry.set(modelOptionMemoryAtom, {});
  appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
  composerAttachmentCleanupMocks.remove.mockClear();
  composerAttachmentCleanupMocks.releaseUploads.mockReset();
  composerAttachmentCleanupMocks.releaseUploads.mockResolvedValue(undefined);
  incomingShareStorageMocks.load.mockReset();
  incomingShareStorageMocks.load.mockResolvedValue([]);
});

function modelReconciliationHarness(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  initialStatus: EnvironmentShellStatus = "live",
) {
  const tasks: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      tasks.push(task);
      return () => {};
    },
  });
  onTestFinished(() => registry.dispose());
  const flush = () => {
    for (let task = tasks.shift(); task !== undefined; task = tasks.shift()) task();
  };
  const selectedThreadId = ThreadId.make("another-selected-thread");
  const initialSnapshot: OrchestrationV2ShellSnapshot = {
    ...v2ShellSnapshot,
    threads: [
      { ...v2ThreadShell, id: threadId },
      { ...v2ThreadShell, id: selectedThreadId },
    ],
  };
  const shellStateAtom = Atom.make<EnvironmentShellState>({
    ...EMPTY_SHELL_STATE,
    snapshot: Option.some(initialSnapshot),
    status: initialStatus,
  });
  const shellResultAtom = Atom.map(shellStateAtom, AsyncResult.success);
  const snapshotAtom = createEnvironmentSnapshotAtom(() => shellResultAtom)(environmentId);
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map([
      [
        environmentId,
        {
          target: new PrimaryConnectionTarget({
            environmentId,
            label: "Environment",
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
    ]),
  });
  const noPendingThreadIdsAtom = Atom.make((): ReadonlySet<ThreadId> => new Set());
  const shells = createEnvironmentThreadShellAtoms({
    catalogValueAtom,
    connectionPhaseAtom: () => Atom.make("connected" as const),
    snapshotAtom: () => snapshotAtom,
    shellStateAtom: () => Atom.make({ status: "live" as const, removedAt: new Map() }),
    threadFamilyAtom: () => Atom.make(AsyncResult.initial()),
    hiddenThreadTagsAtom: () => Atom.make(null),
    threadGroupsEnabledAtom: () => Atom.make(true),
  });
  const selectedShell = shells.threadShellAtom({ environmentId, threadId: selectedThreadId });
  onTestFinished(registry.mount(selectedShell));
  onTestFinished(
    subscribeComposerDraftModelReconciliation({
      registry,
      threadShellAtom: shells.threadShellAtom,
      threadRefsAtom: shells.threadRefsAtom,
      shellStateAtom: () => shellResultAtom,
      pendingThreadIdsAtom: () => noPendingThreadIdsAtom,
    }),
  );
  flush();
  return {
    flush,
    setStatus(status: EnvironmentShellStatus) {
      registry.set(shellStateAtom, { ...registry.get(shellStateAtom), status });
      flush();
    },
    update(changes: Partial<OrchestrationV2ThreadShell>, status?: EnvironmentShellStatus) {
      const state = registry.get(shellStateAtom);
      const snapshot = Option.getOrThrow(state.snapshot);
      registry.set(shellStateAtom, {
        ...state,
        status: status ?? state.status,
        snapshot: Option.some(
          applyShellStreamEvent(snapshot, {
            kind: "thread.updated",
            location: "active",
            sequence: snapshot.snapshotSequence + 1,
            thread: { ...snapshot.threads[0]!, ...changes },
          }),
        ),
      });
      flush();
      expect(registry.get(selectedShell)?.id).toBe(selectedThreadId);
    },
    model: () => registry.get(shells.threadShellAtom({ environmentId, threadId }))!.modelSelection,
  };
}

describe("mobile composer drafts", () => {
  it("restores file chips from visible legacy drafts", async () => {
    const file = {
      type: "file" as const,
      id: "legacy-file",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 10,
      fileUri: "file:///notes.txt",
    };
    const image = { ...file, id: "photo", name: "photo.png", mimeType: "image/png" };
    const video = { ...file, id: "video", name: "clip.mp4", mimeType: "video/mp4" };
    const legacy = { text: "Review these", attachments: [file, image, video] };
    const document = {
      schemaVersion: 1,
      drafts: { thread: legacy },
    };
    const decoded = decodePersistedComposerState(document);
    const restored = decoded.drafts.thread;
    expect(restored?.text).toBe("Review these [notes.txt](t3-context://v1/file/legacy-file) ");
    expect(restored?.attachments).toEqual(legacy.attachments);
    expect(restored?.context?.records).toEqual([
      expect.objectContaining({ kind: "file", attachmentId: file.id }),
    ]);
    expect(
      decodePersistedComposerState({ schemaVersion: 1, drafts: { thread: restored } }).drafts
        .thread,
    ).toEqual(restored);
    appAtomRegistry.set(composerDraftsAtom, { thread: restored! });
    setComposerDraftText("thread", "Review these");
    expect(getComposerDraftSnapshot("thread").attachments).toMatchObject([image, video]);
    await releaseUnusedComposerAttachmentFiles([file]);
  });
  it.each([true])(
    "restores deleted file chips and releases undo history (uploaded: %s)",
    async (uploaded) => {
      const key = "environment:undo-file";
      const file = {
        type: "file" as const,
        id: "undo-file",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
        fileUri: "file:///documents/t3-composer-attachments/undo-file.txt",
        ...(uploaded
          ? {
              uploadedAttachmentId: "pending-upload",
              uploadEnvironmentId: EnvironmentId.make("environment"),
            }
          : {}),
      };
      appendComposerDraftAttachments(key, [file], { appendReference: true });
      const original = getComposerDraftSnapshot(key);
      const history = createComposerDraftContextHistory();
      const changeText = (text: string) => {
        const restored = history.restore(text, getComposerDraftSnapshot(key));
        setComposerDraftText(key, text);
        setComposerDraftContext(key, restored.context);
        appendComposerDraftAttachments(key, restored.attachments, { restore: true });
      };
      try {
        changeText("");
        expect(getComposerDraftSnapshot(key).attachments).toEqual([]);
        await releaseUnusedComposerAttachmentFiles([file]);
        expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalledWith(file.fileUri);
        changeText(original.text);
        expect(getComposerDraftSnapshot(key).context).toEqual(original.context);
        expect(getComposerDraftSnapshot(key).attachments).toEqual([
          { ...file, uploadedAttachmentId: undefined, uploadEnvironmentId: undefined },
        ]);
        changeText("");
        const environmentId = EnvironmentId.make("environment");
        expect(
          findLocalComposerClipboardAttachment([environmentId], environmentId, "pending-upload")
            ?.id,
        ).toBe(file.id);
      } finally {
        history.dispose();
      }
      await releaseUnusedComposerAttachmentFiles([file]);
      expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(file.fileUri);
    },
  );

  it("consumes the submitted pick after enqueue while preserving new draft content and settings", async () => {
    const key = "environment-1:thread-1";
    const pick = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
    const submitted = updateComposerDraftSettings(key, { modelSelection: pick }).modelSelection;
    expect(submitted).toEqual(pick);
    clearComposerDraftContent(key, { deferAttachmentCleanup: true });
    setComposerDraftText(key, "next unsent message");
    updateComposerDraftSettings(key, { runtimeMode: "approval-required", interactionMode: "plan" });
    consumeSubmittedComposerModelPick(key, submitted);
    expect(getComposerDraftSnapshot(key)).toMatchObject({
      text: "next unsent message",
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    expect(getComposerDraftSnapshot(key).modelSelection).toBeUndefined();
    await flushComposerDrafts();
    const persisted = decodePersistedComposerState(
      JSON.parse(composerDraftFileMocks.getDocument()),
    );
    expect(persisted.drafts[key]?.modelSelection).toBeUndefined();
  });

  it.each(["same", "different"])(
    "preserves a later %s picker edit when the submitted pick is consumed",
    (choice) => {
      const key = "environment-1:thread-1";
      const pick = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
      const submitted = updateComposerDraftSettings(key, { modelSelection: pick }).modelSelection;
      clearComposerDraftContent(key, { deferAttachmentCleanup: true });
      const later = updateComposerDraftSettings(key, {
        modelSelection: choice === "same" ? pick : { ...pick, model: "other-model" },
      }).modelSelection;
      expect(later).not.toBe(submitted);
      consumeSubmittedComposerModelPick(key, submitted);
      expect(getComposerDraftSnapshot(key).modelSelection).toBe(later);
      consumeSubmittedComposerModelPick(key, undefined);
      expect(getComposerDraftSnapshot(key).modelSelection).toBe(later);
    },
  );

  it("retains a pick matching cached and live state until its enqueue is acknowledged", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const threadId = ThreadId.make("thread-1");
    const key = `${environmentId}:${threadId}`;
    const h = modelReconciliationHarness(environmentId, threadId, "cached");
    const pick = h.model();
    updateComposerDraftSettings(key, { modelSelection: pick });
    h.flush();
    const before = getComposerDraftSnapshot(key);
    expect(before.modelSelection).toEqual(pick);

    for (const status of ["empty", "synchronizing", "cached"] as const) {
      h.setStatus(status);
      expect(getComposerDraftSnapshot(key)).toEqual(before);
    }
    h.update({ modelSelection: { ...pick, model: "remote-model" } }, "live");
    expect(getComposerDraftSnapshot(key)).toEqual(before);
    h.update({ modelSelection: pick }, "synchronizing");
    expect(getComposerDraftSnapshot(key)).toEqual(before);
    h.setStatus("live");
    expect(getComposerDraftSnapshot(key)).toEqual(before);
    consumeSubmittedComposerModelPick(key, before.modelSelection);
    expect(appAtomRegistry.get(composerDraftsAtom)[key]).toBeUndefined();
  });

  it("releases an inactive thread pick only after its matching enqueue is acknowledged", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const threadId = ThreadId.make("thread-1");
    const key = `${environmentId}:${threadId}`;
    const pick = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
    setComposerDraftText(key, "keep this unsent follow-up");
    appendComposerDraftAttachments(
      key,
      [
        {
          type: "file",
          id: "file",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 4,
          fileUri: "file:///notes.txt",
        },
      ],
      { appendReference: true },
    );
    updateComposerDraftSettings(key, {
      modelSelection: pick,
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    const before = getComposerDraftSnapshot(key);
    const remoteKey = `environment-remote:${threadId}`;
    updateComposerDraftSettings(remoteKey, { modelSelection: pick });
    const remoteBefore = getComposerDraftSnapshot(remoteKey);
    const h = modelReconciliationHarness(environmentId, threadId);

    h.update({ status: "queued" });
    expect(getComposerDraftSnapshot(key)).toEqual(before);
    h.update({
      status: "running",
      modelSelection: { ...pick, options: [{ id: "fastMode", value: false }] },
    });
    expect(getComposerDraftSnapshot(key)).toEqual(before);
    expect(getComposerDraftSnapshot(remoteKey)).toEqual(remoteBefore);
    consumeSubmittedComposerModelPick(key, before.modelSelection);
    expect(getComposerDraftSnapshot(key)).toEqual({ ...before, modelSelection: undefined });
    expect(getComposerDraftSnapshot(remoteKey)).toEqual(remoteBefore);

    h.update({
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      },
    });
    expect(getComposerDraftSnapshot(key).modelSelection ?? h.model()).toEqual(h.model());
    expect(getComposerDraftSnapshot(key)).toEqual({ ...before, modelSelection: undefined });
  });

  it("retains an unavailable provider pick through differing durable model updates", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const threadId = ThreadId.make("thread-1");
    const key = `${environmentId}:${threadId}`;
    const pick: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-secondary"),
      model: "gpt-5.5",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ],
    };
    updateComposerDraftSettings(key, { modelSelection: pick });
    const before = getComposerDraftSnapshot(key);
    const h = modelReconciliationHarness(environmentId, threadId);
    expect(getComposerDraftSnapshot(key)).toEqual(before);
    for (const modelSelection of [
      { ...pick, instanceId: ProviderInstanceId.make("codex") },
      { ...pick, model: "gpt-5.4" },
      { ...pick, options: [{ id: "reasoningEffort", value: "high" }] },
      {
        ...pick,
        options: [
          { id: "reasoningEffort", value: "low" },
          { id: "fastMode", value: true },
        ],
      },
    ]) {
      h.update({ modelSelection });
      expect(getComposerDraftSnapshot(key)).toEqual(before);
    }
    h.update({ modelSelection: { ...pick, options: pick.options!.toReversed() } });
    expect(getComposerDraftSnapshot(key)).toEqual(before);
    consumeSubmittedComposerModelPick(key, before.modelSelection);
    expect(appAtomRegistry.get(composerDraftsAtom)[key]).toBeUndefined();
  });

  it("drops chips and records for attachments a replace no longer keeps", () => {
    const key = "new-task:draft-1";
    const kept = {
      type: "file" as const,
      id: "kept-file",
      name: "kept.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
      fileUri: "file:///kept.txt",
    };
    const dropped = {
      type: "file" as const,
      id: "dropped-file",
      name: "dropped.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
      fileUri: "file:///dropped.txt",
    };
    appendComposerDraftAttachments(key, [kept, dropped], { appendReference: true });

    const before = getComposerDraftSnapshot(key);
    expect(before.text).toContain("dropped.txt");
    expect(before.context?.records).toHaveLength(2);

    replaceComposerDraftAttachments(key, [kept]);

    const after = getComposerDraftSnapshot(key);
    expect(after.attachments.map((attachment) => attachment.id)).toEqual([kept.id]);
    expect(after.text).not.toContain("dropped.txt");
    expect(after.context?.records.map((record) => record.contextId)).toEqual([
      before.context?.records[0]?.contextId,
    ]);
  });

  it("sends a first attachment still being copied to the machine its thread moved to", () => {
    const from = { environmentId: EnvironmentId.make("left"), threadId: ThreadId.make("thread") };
    const to = { environmentId: EnvironmentId.make("joined"), threadId: ThreadId.make("moved") };
    const shellAtom = Atom.make<Pick<EnvironmentThreadShell, "handoff">>({ handoff: null }).pipe(
      Atom.keepAlive,
    );
    onTestFinished(
      subscribeMovedThreadDrafts({
        registry: appAtomRegistry,
        draftKeysAtom: unsentComposerDraftKeysAtom,
        threadRefsAtom: Atom.make([from]),
        threadShellAtom: () => shellAtom,
        catalogValueAtom: Atom.make({ isReady: true, entries: new Map() }),
        move: (source, target) =>
          moveComposerDraftContent(scopedThreadKey(source), scopedThreadKey(target)),
      }),
    );
    // A model picked for the thread leaves a draft with nothing written in it.
    updateComposerDraftSettings(scopedThreadKey(from), { runtimeMode: "full-access" });
    const pick = startComposerDraftOperation(scopedThreadKey(from));
    onTestFinished(pick.finish);
    pick.startAttachmentImport();

    appAtomRegistry.set(shellAtom, {
      handoff: { state: "departed", handoffId: "handoff", label: "Joined", ...to },
    });

    expect(pick.draftKey()).toBe(scopedThreadKey(to));
    expect(pick.signal.aborted).toBe(false);
  });

  it("keeps attachments in the order they were added when an earlier one is ready last", () => {
    const key = "environment:added-order";
    const file = (id: string) => ({
      type: "file" as const,
      id,
      name: `${id}.txt`,
      mimeType: "text/plain",
      sizeBytes: 1,
      fileUri: `file:///${id}.txt`,
    });
    // A long pasted text is still being written when a picked file is ready.
    const paste = startComposerDraftOperation(key);
    const pick = startComposerDraftOperation(key);
    appendComposerDraftAttachments(key, [file("picked")], { addition: pick.addition });
    pick.finish();
    appendComposerDraftAttachments(key, [file("pasted")], { addition: paste.addition });
    paste.finish();
    appendComposerDraftAttachments(key, [file("restored")], { restore: true });

    expect(getComposerDraftSnapshot(key).attachments.map(({ id }) => id)).toEqual([
      "pasted",
      "picked",
      "restored",
    ]);
  });

  it.each([
    { name: "notes.txt", mimeType: "text/plain" },
    { name: "document-photo.png", mimeType: "image/png" },
  ])(
    "removes $name after its last reference is deleted, while retaining native images",
    async ({ name, mimeType }) => {
      const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
      onTestFinished(() => outboxLoad.mockRestore());
      const cleanup = Promise.withResolvers<void>();
      composerAttachmentCleanupMocks.remove.mockImplementationOnce(async () => {
        cleanup.resolve();
      });
      const key = "environment-1:remove-context-files";
      const file = {
        id: "file-1",
        type: "file" as const,
        name,
        mimeType,
        sizeBytes: 4,
        fileUri: `file:///${name}`,
      };
      const image = {
        ...file,
        id: "image-1",
        type: "image" as const,
        name: "image.png",
        mimeType: "image/png",
        fileUri: "file:///image.png",
        previewUri: "file:///image.png",
      };
      appendComposerDraftAttachments(key, [file, image], { appendReference: true });
      const fileLink = formatComposerContextReference(
        getComposerDraftSnapshot(key).context!.records[0]!,
      );
      setComposerDraftText(key, `${fileLink} ${fileLink}`);
      expect(getComposerDraftSnapshot(key).attachments).toMatchObject([file, image]);
      setComposerDraftText(key, fileLink);
      expect(getComposerDraftSnapshot(key).attachments).toMatchObject([file, image]);
      expect(
        countComposerDraftAttachmentsAfterSelection(key, {
          text: fileLink,
          start: 0,
          end: fileLink.length,
        }),
      ).toBe(1);
      setComposerDraftText(key, "plain text");
      expect(getComposerDraftSnapshot(key).attachments).toMatchObject([image]);
      await cleanup.promise;
    },
  );
  it.each(["environment-1:thread"])(
    "preserves the captured paste selection across async writes in %s",
    async (key) => {
      const file = {
        id: "paste",
        type: "file" as const,
        name: "pasted-text.txt",
        mimeType: "text/plain",
        sizeBytes: 40_000,
        fileUri: "file:///paste.txt",
      };
      setComposerDraftText(key, "before selected after");
      const insertion = captureComposerDraftInsertion(key, { start: 7, end: 15 });
      const write = Promise.withResolvers<typeof file>();
      const pending = write.promise.then((attachment) =>
        appendComposerDraftAttachments(key, [attachment], { appendReference: true, insertion }),
      );
      rememberComposerDraftSelection(key, insertion.text, { start: 0, end: 6 });
      rememberComposerDraftSelection("another-draft", "unrelated", { start: 0, end: 9 });
      write.resolve(file);
      expect(await pending).toBe(0);
      const draft = getComposerDraftSnapshot(key);
      expect(draft.text).toBe("before [pasted-text.txt](t3-context://v1/file/paste) after");
      expect(draft.attachments).toEqual([file]);
    },
  );

  describe("image chips without prompt text", () => {
    const image = {
      id: "photo",
      type: "image" as const,
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 4,
      fileUri: "file:///photo.png",
      previewUri: "file:///photo.png",
    };
    const pickedImage = {
      id: "picked-image",
      type: "file" as const,
      name: "scan.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 4,
      fileUri: "file:///scan.jpg",
    };
    const video = {
      id: "clip",
      type: "file" as const,
      name: "clip.mp4",
      mimeType: "video/mp4",
      sizeBytes: 4,
      fileUri: "file:///clip.mp4",
    };
    const notes = {
      id: "notes",
      type: "file" as const,
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      fileUri: "file:///notes.txt",
    };
    const options = { appendReference: true, skipImageReferencesWithoutText: true } as const;

    it("adds image chips only once the prompt has text, and always chips other files", () => {
      const key = "environment-1:image-only-draft";
      expect(appendComposerDraftAttachments(key, [image, pickedImage, video, notes], options)).toBe(
        0,
      );
      const empty = getComposerDraftSnapshot(key);
      expect(empty.text).toBe(
        "[clip.mp4](t3-context://v1/file/clip) [notes.txt](t3-context://v1/file/notes) ",
      );
      expect(empty.attachments).toMatchObject([image, pickedImage, video, notes]);

      const textKey = "environment-1:image-with-text-draft";
      setComposerDraftText(textKey, "Look at ");
      const insertion = captureComposerDraftInsertion(textKey, { start: 8, end: 8 });
      expect(appendComposerDraftAttachments(textKey, [image], { ...options, insertion })).toBe(0);
      expect(getComposerDraftSnapshot(textKey).text).toBe(
        "Look at ![photo.png](t3-context://v1/image/photo) ",
      );
    });
  });

  it("moves none of a question's images when the thread draft has no room for every chip", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const records = Array.from({ length: 199 }, (_, index) => ({
      version: 1 as const,
      kind: "terminal" as const,
      contextId: ComposerContextId.make(`terminal-${index}`),
      label: `Output ${index}`,
      terminalId: "main",
      terminalLabel: "Terminal",
      lineStart: 1,
      lineEnd: 1,
      text: "Build failed",
    }));
    const threadKey = "environment-1:full-context-thread";
    const thread = {
      text: records.map(formatComposerContextReference).join(" "),
      attachments: [],
      context: { version: 1 as const, records },
    };
    appAtomRegistry.set(composerDraftsAtom, { [threadKey]: thread });
    const images = ["shade", "tint"].map((id) => ({
      id,
      type: "image" as const,
      name: `${id}.png`,
      mimeType: "image/png",
      sizeBytes: id.length,
      fileUri: `file:///${id}.png`,
      previewUri: `file:///${id}.png`,
    }));
    const questionKey = "environment-1:question-draft";
    appendComposerDraftAttachments(questionKey, images);

    expect(moveQuestionAttachmentsToThread(questionKey, threadKey)).toBe(false);
    expect(getComposerDraftSnapshot(threadKey)).toEqual(thread);
    expect(getComposerDraftSnapshot(questionKey).attachments).toMatchObject(images);
    await releaseUnusedComposerAttachmentFiles(images);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    // A stopped question has nowhere else to keep them, so they go past the caps.
    expect(appendUnsentQuestionAttachments(threadKey, images, { uncapped: true })).toBe(0);
    expect(getComposerDraftSnapshot(threadKey).attachments).toMatchObject(images);

    appAtomRegistry.set(composerDraftsAtom, {
      [threadKey]: thread,
      [questionKey]: { text: "", attachments: images },
    });
    setComposerDraftText(threadKey, "");
    expect(moveQuestionAttachmentsToThread(questionKey, threadKey)).toBe(true);
    expect(getComposerDraftSnapshot(threadKey).attachments).toMatchObject(images);
    expect(getComposerDraftSnapshot(questionKey).attachments).toEqual([]);
  });

  it("releases a selected file when replaced by attachment", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const cleanup = Promise.withResolvers<void>();
    composerAttachmentCleanupMocks.remove.mockImplementationOnce(async () => {
      cleanup.resolve();
      return undefined;
    });
    const key = "environment-1:replace-file";
    const files = Array.from({ length: 100 }, (_, index) => ({
      id: `file-${index}`,
      type: "file" as const,
      name: `notes-${index}.txt`,
      mimeType: "text/plain",
      sizeBytes: 4,
      fileUri: `file:///notes-${index}.txt`,
    }));
    appendComposerDraftAttachments(key, files, { appendReference: true });
    const firstLink = "[notes-0.txt](t3-context://v1/file/file-0)";
    const insertion = captureComposerDraftInsertion(key, { start: 0, end: firstLink.length });
    expect(countComposerDraftAttachmentsAfterSelection(key, insertion)).toBe(99);
    expect(getComposerDraftAfterSelection(key, insertion).context?.records).toHaveLength(99);
    const replacement = { ...files[0]!, id: "replacement", fileUri: "file:///replacement.txt" };
    expect(
      appendComposerDraftAttachments(key, [replacement], { appendReference: true, insertion }),
    ).toBe(0);
    const draft = getComposerDraftSnapshot(key);
    expect(draft.attachments.map((file) => file.id)).not.toContain("file-0");
    expect(draft.attachments.slice(0, 99)).toEqual(files.slice(1));
    expect(draft.context?.records.some((record) => record.contextId === "file-0")).toBe(false);
    await cleanup.promise;
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(files[0]!.fileUri);
  });

  it("inserts an attachment inside an opening bold delimiter without breaking it", () => {
    const key = "environment-1:bold-thread";
    const file = {
      id: "bold",
      type: "file" as const,
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      fileUri: "file:///notes.txt",
    };
    setComposerDraftText(key, "**bold**");
    const insertion = captureComposerDraftInsertion(key, { start: 2, end: 2 });
    appendComposerDraftAttachments(key, [file], { appendReference: true, insertion });
    expect(getComposerDraftSnapshot(key).text).toBe(
      "**[notes.txt](t3-context://v1/file/bold) bold**",
    );
  });

  it("inserts context at the saved caret and retains its payload through persistence and restore", () => {
    const draftKey = "context-environment:context-thread";
    const record = {
      version: 1 as const,
      kind: "terminal" as const,
      contextId: ComposerContextId.make("context-terminal"),
      label: "Build output",
      terminalId: "main",
      terminalLabel: "Terminal",
      lineStart: 1,
      lineEnd: 1,
      text: "Build failed",
    };
    const reference = "[Build output](t3-context://v1/terminal/context-terminal)";
    setComposerDraftText(draftKey, "Fix this next");
    rememberComposerDraftSelection(draftKey, "Fix this next", { start: 4, end: 8 });
    insertComposerDraftContext(draftKey, {
      text: reference,
      context: { version: 1, records: [record] },
    });
    const draft = getComposerDraftSnapshot(draftKey);
    expect(draft.text).toBe(`Fix ${reference} next`);
    const decoded = decodePersistedComposerState(
      JSON.parse(JSON.stringify({ schemaVersion: 1, drafts: { [draftKey]: draft } })),
    ).drafts[draftKey];
    expect(decoded?.context?.records).toEqual([record]);
    const restored = mergeComposerDraftContentState(
      { [draftKey]: { text: "Additional work", attachments: [] } },
      draftKey,
      decoded!,
    );
    expect(restored[draftKey]?.text).toContain(reference);
    expect(restored[draftKey]?.context?.records).toEqual([record]);
    expect(clearComposerDraftContentState(restored, draftKey)[draftKey]?.context).toBeUndefined();
    setComposerDraftText(draftKey, "Fix next");
    expect(getComposerDraftSnapshot(draftKey).context).toBeUndefined();
  });

  it("keeps a removed picture's number unused after the draft is saved and read again", () => {
    const key = "environment-1:numbered-pictures";
    const photo = (id: string) => ({
      type: "image" as const,
      id,
      name: `${id}.png`,
      mimeType: "image/png",
      sizeBytes: 1,
      fileUri: `file:///${id}.png`,
      previewUri: `file:///${id}.png`,
    });
    setComposerDraftText(key, "Use screenshot 3");
    appendComposerDraftAttachments(key, ["a", "b", "c"].map(photo));
    removeComposerDraftAttachment(key, "b");
    removeComposerDraftAttachment(key, "c");
    const saved = JSON.parse(
      JSON.stringify({ schemaVersion: 1, drafts: { [key]: getComposerDraftSnapshot(key) } }),
    );
    appAtomRegistry.set(composerDraftsAtom, decodePersistedComposerState(saved).drafts);
    appendComposerDraftAttachments(key, [photo("d")]);
    expect(getComposerDraftSnapshot(key).attachments).toMatchObject([
      { id: "a", pictureNumber: 1 },
      { id: "d", pictureNumber: 4 },
    ]);
  });

  it("keeps one photo when its cut chip is pasted back into the draft", () => {
    const key = "environment-1:cut-photo";
    const photo = {
      type: "image" as const,
      id: "photo",
      name: "harbor-chart.png",
      mimeType: "image/png",
      sizeBytes: 38_000,
      fileUri: "file:///documents/t3-composer-attachments/photo.png",
      previewUri: "file:///documents/t3-composer-attachments/photo.png",
    };
    setComposerDraftText(key, "Main five ");
    appendComposerDraftAttachments(key, [photo], { appendReference: true });
    const [chip] = getComposerDraftSnapshot(key).context!.records;
    // Cutting the chip leaves the photo in the strip.
    setComposerDraftText(key, "Main five ");
    expect(getComposerDraftSnapshot(key).attachments).toMatchObject([photo]);

    // The copied chip names the draft's photo, so the paste reuses it instead of importing a copy.
    const environmentId = EnvironmentId.make("environment-1");
    const cut = cutComposerDraftImageIds(getComposerDraftSnapshot(key), environmentId);
    expect([...cut]).toEqual([["photo", "photo"]]);
    const record = { ...chip!, contextId: ComposerContextId.make("pasted") };
    insertComposerDraftContext(key, {
      text: formatComposerContextReference(record),
      context: { version: 1, records: [record] },
    });

    expect(getComposerDraftSnapshot(key).attachments).toMatchObject([photo]);
    expect(getComposerDraftSnapshot(key).context?.records).toEqual([record]);
    // A pasted chip that names this photo by its uploaded id reuses it too.
    expect(
      cutComposerDraftImageIds(
        {
          ...getComposerDraftSnapshot(key),
          context: undefined,
          attachments: [
            { ...photo, uploadedAttachmentId: "server-photo", uploadEnvironmentId: environmentId },
          ],
        },
        environmentId,
      ).get("server-photo"),
    ).toBe("photo");
    // A photo still referenced by a chip is never reused.
    expect(cutComposerDraftImageIds(getComposerDraftSnapshot(key), environmentId).size).toBe(0);
  });

  it("drops duplicate attachments, releases their files, and keeps them on restore", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const cleanup = Promise.withResolvers<void>();
    composerAttachmentCleanupMocks.remove.mockImplementationOnce(async () => {
      cleanup.resolve();
    });
    const makeVideo = (id: string) => ({
      id,
      type: "file" as const,
      name: "clip.mov",
      mimeType: "video/quicktime",
      sizeBytes: 42,
      fileUri: `file:///documents/t3-composer-attachments/${id}.mov`,
    });
    const draftKey = "new-task:environment-1:project-duplicates";
    appAtomRegistry.set(composerDraftsAtom, {
      [draftKey]: { text: "", attachments: [makeVideo("held")] },
    });

    expect(
      appendComposerDraftAttachments(draftKey, [makeVideo("again"), makeVideo("again-2")]),
    ).toBe(0);
    expect(appAtomRegistry.get(composerDraftsAtom)[draftKey]?.attachments).toEqual([
      makeVideo("held"),
    ]);
    await cleanup.promise;
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(makeVideo("again").fileUri);

    appendComposerDraftAttachments(draftKey, [makeVideo("restored")], { restore: true });
    expect(appAtomRegistry.get(composerDraftsAtom)[draftKey]?.attachments).toHaveLength(2);

    // Every native paste is named pasted-image.png, so only the bytes tell two pastes apart.
    const makePaste = (id: string, base64: string) => ({
      id,
      type: "image" as const,
      name: "pasted-image.png",
      mimeType: "image/png",
      sizeBytes: 3,
      dataUrl: `data:image/png;base64,${base64}`,
      previewUri: `data:image/png;base64,${base64}`,
    });
    const pasteKey = "new-task:environment-1:project-pastes";
    appendComposerDraftAttachments(pasteKey, [makePaste("red", "AQID")]);
    appendComposerDraftAttachments(pasteKey, [
      makePaste("blue", "BAUG"),
      makePaste("red-2", "AQID"),
    ]);
    expect(
      appAtomRegistry.get(composerDraftsAtom)[pasteKey]?.attachments.map(({ id }) => id),
    ).toEqual(["red", "blue"]);

    // Each paste is stored under a new file name, so only the content digest catches a repeat.
    const makeStoredPaste = (id: string, contentDigest?: string) => ({
      id,
      type: "image" as const,
      name: "pasted-image.png",
      mimeType: "image/png",
      sizeBytes: 3,
      fileUri: `file:///documents/t3-composer-attachments/${id}-pasted-image.png`,
      previewUri: `file:///documents/t3-composer-attachments/${id}-pasted-image.png`,
      ...(contentDigest === undefined ? {} : { contentDigest }),
    });
    const storedKey = "new-task:environment-1:project-stored-pastes";
    appendComposerDraftAttachments(storedKey, [makeStoredPaste("red", "digest-red")]);
    const repeatCleanup = Promise.withResolvers<void>();
    onTestFinished(() => {
      composerAttachmentCleanupMocks.remove.mockImplementation(async () => undefined);
    });
    composerAttachmentCleanupMocks.remove.mockImplementation(async (uri) => {
      if (uri === makeStoredPaste("red-2").fileUri) repeatCleanup.resolve();
      return undefined;
    });
    appendComposerDraftAttachments(storedKey, [
      makeStoredPaste("green", "digest-green"),
      makeStoredPaste("red-2", "digest-red"),
      makeStoredPaste("legacy"),
    ]);
    expect(
      appAtomRegistry.get(composerDraftsAtom)[storedKey]?.attachments.map(({ id }) => id),
    ).toEqual(["red", "green", "legacy"]);
    await repeatCleanup.promise;
  });

  it("keeps shared attachment files until every draft releases them", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const file = {
      id: "file-1",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/report.pdf",
    };
    appAtomRegistry.set(composerDraftsAtom, {
      source: { text: "First draft", attachments: [file] },
      copied: { text: "Second draft", attachments: [file] },
    });

    await releaseUnusedComposerAttachmentFiles([file]);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    appAtomRegistry.set(composerDraftsAtom, {
      copied: { text: "Second draft", attachments: [file] },
    });
    await releaseUnusedComposerAttachmentFiles([file]);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    appAtomRegistry.set(composerDraftsAtom, {});
    await releaseUnusedComposerAttachmentFiles([file]);
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(file.fileUri);
  });

  it("retains a referenced file-backed image and releases it once unreferenced", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const image = {
      id: "image-1",
      type: "image" as const,
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 3,
      fileUri: "file:///documents/t3-composer-attachments/photo.png",
      previewUri: "file:///documents/t3-composer-attachments/photo.png",
    };
    appAtomRegistry.set(composerDraftsAtom, {
      "environment-1:thread-1": { text: "look at this", attachments: [image] },
    });

    await releaseUnusedComposerAttachmentFiles([image]);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    appAtomRegistry.set(composerDraftsAtom, {});
    appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {
      "environment-1:thread-1": [
        {
          environmentId: EnvironmentId.make("environment-1"),
          threadId: ThreadId.make("thread-1"),
          messageId: MessageId.make("queued-image"),
          commandId: CommandId.make("command-image"),
          text: "look at this",
          attachments: [image],
          createdAt: "2026-08-31T12:00:00.000Z",
        },
      ],
    });
    await releaseUnusedComposerAttachmentFiles([image]);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
    await releaseUnusedComposerAttachmentFiles([image]);
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledExactlyOnceWith(image.fileUri);
  });

  it("retains offline image bytes and newer edits when an early upload finishes", async () => {
    const key = "environment-1:thread-1";
    const image = {
      id: "photo",
      type: "image" as const,
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 3,
      dataUrl: "data:image/png;base64,YWJj",
      previewUri: "file:///photo.png",
    };
    const second = { ...image, id: "second", name: "second.png" };
    const uploaded = {
      ...image,
      uploadedAttachmentId: "pending-photo",
      uploadEnvironmentId: EnvironmentId.make("environment-1"),
    };
    composerDraftFileMocks.setDocument({ schemaVersion: 1, drafts: {} });
    appendComposerDraftAttachments(key, [image]);
    setComposerDraftText(key, "Edited while uploading");
    appendComposerDraftAttachments(key, [second]);
    expect(setComposerDraftAttachmentUpload(key, uploaded)).toBe(true);
    await flushComposerDrafts();

    appAtomRegistry.set(composerDraftsAtom, {});
    resetComposerDraftsLoadState();
    await waitForComposerDraftsLoaded();
    expect(getComposerDraftSnapshot(key)).toMatchObject({
      text: "Edited while uploading",
      attachments: [uploaded, second],
    });
    expect(setComposerDraftAttachmentUpload(key, { ...uploaded, id: "removed-photo" })).toBe(false);
    expect(getComposerDraftSnapshot(key).attachments).toHaveLength(2);
  });

  it.each(["file", "image"] as const)(
    "keeps signed-out %s attachments through cleanup and restart, and restores only the owning account",
    async (type) => {
      const load = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
      onTestFinished(() => load.mockRestore());
      await waitForComposerDraftsLoaded();
      const environmentId = EnvironmentId.make("cloud-environment");
      const key = `${environmentId}:thread-1`;
      const name = type === "image" ? "notes.png" : "notes.pdf";
      const metadata = {
        id: "local-notes",
        name,
        mimeType: type === "image" ? "image/png" : "application/pdf",
        sizeBytes: 42,
        fileUri: `file:///documents/t3-composer-attachments/${name}`,
        uploadEnvironmentId: environmentId,
        uploadedAttachmentId: "pending-notes",
      };
      const file =
        type === "image"
          ? { ...metadata, type, previewUri: metadata.fileUri }
          : { ...metadata, type };
      const queued = {
        environmentId,
        threadId: ThreadId.make("thread-2"),
        messageId: MessageId.make("queued-1"),
        commandId: CommandId.make("command-1"),
        text: "Send later",
        attachments: [file],
        createdAt: "2026-08-31T12:00:00.000Z",
      };
      appAtomRegistry.set(composerDraftsAtom, {
        [key]: { text: "Unsent notes", attachments: [file] },
        "direct-environment:thread-1": DRAFT,
        "pending-task:queued-1": { text: "Edited queued task", attachments: [file] },
      });
      appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, { queued: [queued] });
      await archiveCloudComposerDrafts("account-a", new Set([environmentId]), [
        environmentId,
        EnvironmentId.make("direct-environment"),
      ]);
      expect(appAtomRegistry.get(composerDraftsAtom)).toEqual({
        "direct-environment:thread-1": DRAFT,
      });

      appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
      await clearComposerDraftsEnvironment(environmentId);
      await releaseUnusedComposerAttachmentFiles([file]);
      expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();
      expect(composerAttachmentCleanupMocks.releaseUploads).not.toHaveBeenCalled();

      appAtomRegistry.set(composerDraftsAtom, {});
      appAtomRegistry.set(composerCloudDraftsAtom, { accountId: null, signedOut: {} });
      resetComposerDraftsLoadState();
      await waitForComposerDraftsLoaded();
      await restoreCloudComposerDrafts("account-b");
      expect(getComposerDraftSnapshot(key).attachments).toEqual([]);
      expect(appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)).toEqual({});
      const enqueue = vi.spyOn(threadOutboxManager, "enqueue").mockResolvedValue();
      onTestFinished(() => enqueue.mockRestore());
      await restoreCloudComposerDrafts("account-a");
      expect(getComposerDraftSnapshot(key)).toEqual(
        type === "image"
          ? {
              text: "Unsent notes",
              attachments: [{ ...file, pictureNumber: 1 }],
              lastPictureNumber: 1,
            }
          : {
              text: "Unsent notes [notes.pdf](t3-context://v1/file/local-notes) ",
              attachments: [file],
              context: {
                version: 1,
                records: [
                  {
                    version: 1,
                    contextId: file.id,
                    kind: "file",
                    label: file.name,
                    attachmentId: file.id,
                    name: file.name,
                    mimeType: file.mimeType,
                    sizeBytes: file.sizeBytes,
                  },
                ],
              },
            },
      );
      expect(getComposerDraftSnapshot("pending-task:queued-1").text).toBe(
        type === "image"
          ? "Edited queued task"
          : "Edited queued task [notes.pdf](t3-context://v1/file/local-notes) ",
      );
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(queued);
      expect(appAtomRegistry.get(composerCloudDraftsAtom).signedOut).toEqual({});
      const persisted = decodePersistedComposerState(
        JSON.parse(composerDraftFileMocks.getDocument()),
      );
      expect(persisted.drafts[key]?.attachments).toMatchObject([file]);
      expect(persisted.cloudDrafts.accountId).toBe("account-a");
    },
  );

  it.each([false, true])(
    "keeps Auto isolated across downgrade and restores the original issued command once (live row retained: %s)",
    async (alreadyQueued) => {
      const load = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
      const enqueue = vi.spyOn(threadOutboxManager, "enqueue");
      onTestFinished(() => {
        load.mockRestore();
        enqueue.mockRestore();
      });
      const auto = archivedAutoLaunch();
      const ordinary: QueuedThreadMessage = {
        environmentId: auto.environmentId,
        threadId: ThreadId.make("ordinary-thread"),
        messageId: MessageId.make("ordinary-message"),
        commandId: CommandId.make("ordinary-command"),
        text: "Send later",
        attachments: [],
        createdAt: auto.createdAt,
      };
      const directKey = "direct-environment:direct-thread";
      const cloudKey = `${auto.environmentId}:draft-thread`;
      appAtomRegistry.set(composerDraftsAtom, { [directKey]: DRAFT, [cloudKey]: DRAFT });
      appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {
        queued: [auto, ordinary],
      });
      await archiveCloudComposerDrafts("owner", new Set([auto.environmentId]), [
        auto.environmentId,
      ]);

      const siblingBeforeDowngrade = composerDraftFileMocks.getAutoArchive()!;
      const archive = JSON.parse(siblingBeforeDowngrade);
      expect(archive).toMatchObject({
        schemaVersion: 1,
        accounts: { owner: [{ schemaVersion: 5, accountRouting: { mode: "auto" } }] },
      });
      const main = decodeEmbeddedComposerDocument(JSON.parse(composerDraftFileMocks.getDocument()));
      expect(main.drafts).toEqual({ [directKey]: DRAFT });
      expect(main.signedOutDrafts?.owner?.drafts).toEqual({ [cloudKey]: DRAFT });
      expect(main.signedOutDrafts?.owner?.queuedMessages).toEqual([
        { ...ordinary, schemaVersion: 3 },
      ]);
      for (const schemaVersion of [1, 2, 3, 4]) {
        const legacy = {
          ...main,
          signedOutDrafts: {
            owner: { drafts: {}, queuedMessages: [{ ...ordinary, schemaVersion }] },
          },
        };
        expect(
          decodePersistedComposerState(legacy).cloudDrafts.signedOut.owner?.queuedMessages,
        ).toEqual([ordinary]);
      }
      expect(() =>
        decodeEmbeddedComposerDocument({
          ...main,
          signedOutDrafts: { owner: { drafts: {}, queuedMessages: archive.accounts.owner } },
        }),
      ).toThrow();

      // The old app reads and rewrites the main file while the Auto archive is still on disk.
      const edited = { text: "Edited on the older build", attachments: [] };
      composerDraftFileMocks.setDocument({ ...main, drafts: { [directKey]: edited } });
      const retained = observeQueuedThreadDelivery(auto, acceptedQueuedThreadDelivery(auto));
      appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
      if (alreadyQueued) {
        await threadOutboxManager.enqueue(retained);
        enqueue.mockClear();
      }
      appAtomRegistry.set(composerDraftsAtom, {});
      appAtomRegistry.set(composerCloudDraftsAtom, { accountId: null, signedOut: {} });
      resetComposerDraftsLoadState();
      await restoreCloudComposerDrafts("other-account");
      expect(enqueue).not.toHaveBeenCalled();
      expect(composerDraftFileMocks.getAutoArchive()).toBe(siblingBeforeDowngrade);
      expect(getComposerDraftSnapshot(directKey)).toEqual(edited);
      expect(getComposerDraftSnapshot(cloudKey).text).toBe("");

      await restoreCloudComposerDrafts("owner");
      expect(
        enqueue.mock.calls.filter(([message]) => message.messageId === auto.messageId),
      ).toEqual(alreadyQueued ? [] : [[auto]]);
      const restoredAuto = Object.values(
        appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
      )
        .flat()
        .filter((message) => message.messageId === auto.messageId);
      expect(restoredAuto).toEqual([alreadyQueued ? retained : auto]);
      const queuedFile = composerDraftFileMocks.getQueuedMessage(auto.messageId)!;
      expect(decodeQueuedThreadMessage(JSON.parse(queuedFile))).toEqual(
        alreadyQueued ? retained : auto,
      );
      expect(getComposerDraftSnapshot(cloudKey)).toEqual(DRAFT);
      expect(JSON.parse(composerDraftFileMocks.getAutoArchive()!)).toEqual({
        schemaVersion: 1,
        accounts: {},
        restoredOwner: { accountId: "owner", environmentIds: [auto.environmentId] },
      });

      resetComposerDraftsLoadState();
      await restoreCloudComposerDrafts("owner");
      expect(enqueue).toHaveBeenCalledTimes(alreadyQueued ? 1 : 2);
    },
  );

  it("clears the copied outbox revision and retains a newer issued Auto request", async () => {
    const issued = archivedAutoLaunch();
    const unissued = { ...issued, issuance: { state: "unissued" } } satisfies QueuedThreadMessage;
    const other = {
      ...unissued,
      messageId: MessageId.make("unchanged-during-archive"),
      commandId: CommandId.make("unchanged-during-archive"),
    };
    await threadOutboxManager.enqueue(unissued);
    await threadOutboxManager.enqueue(other);
    const revision = threadOutboxManager.revisionOf(unissued.messageId);
    const environments = new Set([issued.environmentId]);
    const release = beginCloudOutboxArchive(environments);
    const issuance = Promise.withResolvers<boolean>();
    composerDraftFileMocks.setOnWrite(() => {
      composerDraftFileMocks.setOnWrite(null);
      void threadOutboxManager.update(issued, revision).then(issuance.resolve, issuance.reject);
    });
    try {
      await archiveCloudComposerDrafts("owner", environments, environments);
      await expect(issuance.promise).resolves.toBe(true);
      expect(JSON.parse(composerDraftFileMocks.getAutoArchive()!)).toMatchObject({
        accounts: {
          owner: [{ issuance: { state: "unissued" } }, { issuance: { state: "unissued" } }],
        },
      });

      await clearThreadOutboxEnvironment(issued.environmentId);
      expect(composerDraftFileMocks.getQueuedMessage(other.messageId)).toBeUndefined();
      const queuedFile = composerDraftFileMocks.getQueuedMessage(issued.messageId)!;
      expect(decodeQueuedThreadMessage(JSON.parse(queuedFile))).toEqual(issued);
    } finally {
      release();
    }

    await restoreCloudComposerDrafts("owner");
    const restored = Object.values(
      appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
    ).flat();
    expect(restored).toHaveLength(2);
    expect(restored).toEqual(expect.arrayContaining([issued, other]));
  });

  it("archives a newer row before signing out and keeps it private to the original account", async () => {
    const issued = archivedAutoLaunch();
    const unissued = { ...issued, issuance: { state: "unissued" } } satisfies QueuedThreadMessage;
    await threadOutboxManager.enqueue(unissued);
    const environments = new Set([issued.environmentId]);
    const release = beginCloudOutboxArchive(environments);
    const revision = threadOutboxManager.revisionOf(issued.messageId);
    const updated = Promise.withResolvers<boolean>();
    composerDraftFileMocks.setOnWrite(() => {
      composerDraftFileMocks.setOnWrite(null);
      void threadOutboxManager.update(issued, revision).then(updated.resolve, updated.reject);
    });
    try {
      await expect(enqueueThreadOutboxMessage(unissued)).rejects.toThrow();
      await archiveAndClearCloudOutbox("owner", environments, [...environments]);
      await expect(updated.promise).resolves.toBe(true);
      expect(appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)).toEqual({});
      expect(composerDraftFileMocks.getQueuedMessage(issued.messageId)).toBeUndefined();
      expect(JSON.parse(composerDraftFileMocks.getAutoArchive()!)).toMatchObject({
        accounts: { owner: [{ issuance: { state: "issued" } }] },
      });
    } finally {
      release();
    }

    await restoreCloudComposerDrafts("other");
    expect(appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)).toEqual({});
    await restoreCloudComposerDrafts("owner");
    expect(
      Object.values(appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)).flat(),
    ).toEqual([issued]);
  });

  it.effect.each(["disconnected", "relay", "direct", "embedded rewrite"] as const)(
    "preserves ownership after a disconnected restore and a second sign-out (%s)",
    (route) =>
      Effect.gen(function* () {
        const auto = archivedAutoLaunch();
        const model = auto.modelSelection!;
        const explicit: QueuedThreadMessage = {
          environmentId: auto.environmentId,
          threadId: ThreadId.make("restored-explicit-thread"),
          messageId: MessageId.make("restored-explicit-message"),
          commandId: CommandId.make("restored-explicit-command"),
          text: "Explicitly selected model",
          modelSelection: model,
          modelSelectionExplicit: true,
          attachments: [],
          createdAt: auto.createdAt,
        };
        const draftOnlyEnvironment = EnvironmentId.make("archived-draft-only-environment");
        const draftKey = scopedThreadKey({
          environmentId: draftOnlyEnvironment,
          threadId: ThreadId.make("private-draft"),
        });
        const pendingKey = `pending-task:${auto.messageId}`;
        const draft = {
          ...DRAFT,
          text: "Private account A draft",
          ...(route !== "embedded rewrite" && { automaticAccountModel: model }),
        };
        const relay = (environmentId: EnvironmentId): ConnectionCatalogEntry => ({
          target: new RelayConnectionTarget({ environmentId, label: "Synthetic environment" }),
          profile: Option.none(),
          enabled: true,
        });
        const entries = yield* SubscriptionRef.make<
          ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
        >(
          new Map([
            [auto.environmentId, relay(auto.environmentId)],
            [draftOnlyEnvironment, relay(draftOnlyEnvironment)],
          ]),
        );
        const registryFixture = {
          unlisted: Effect.succeed([]),
          entries,
          removeRelayEnvironments: () =>
            SubscriptionRef.update(
              entries,
              (current) =>
                new Map(
                  [...current].flatMap(([id, entry]) => {
                    const remaining = routesAfterRemoving(connectionRoutes(entry), RELAY_ROUTE_ID);
                    return remaining.length === 0
                      ? []
                      : [[id, entryWithRoutes(entry, remaining)] as const];
                  }),
                ),
            ),
        } satisfies Pick<
          EnvironmentRegistry.EnvironmentRegistry["Service"],
          "entries" | "unlisted" | "removeRelayEnvironments"
        >;
        const registry = EnvironmentRegistry.EnvironmentRegistry.of(
          registryFixture as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"],
        );
        const signOut = (accountId: string) =>
          preserveCloudDraftsAndRemoveEnvironments(accountId).pipe(
            Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
          );
        const queuedAtom = threadOutboxManager.queuedMessagesByThreadKeyAtom;
        const liveMessages = () => Object.values(appAtomRegistry.get(queuedAtom)).flat();
        const launchingThreads = () =>
          withLaunchingThreads({
            threads: [],
            launches: liveMessages(),
            hiddenThreadKeys: new Set(),
          });

        yield* Effect.promise(() => restoreCloudComposerDrafts("account-a"));
        appAtomRegistry.set(composerDraftsAtom, { [draftKey]: draft, [pendingKey]: draft });
        yield* Effect.promise(() => threadOutboxManager.enqueue(auto));
        yield* Effect.promise(() => threadOutboxManager.enqueue(explicit));
        yield* signOut("account-a");
        expect(yield* SubscriptionRef.get(entries)).toEqual(new Map());
        expect(liveMessages()).toEqual([]);

        yield* Effect.promise(() => restoreCloudComposerDrafts("account-a"));
        expect(liveMessages()).toEqual(expect.arrayContaining([auto, explicit]));
        expect(launchingThreads()).toEqual([
          expect.objectContaining({ title: auto.text, modelSelection: model }),
        ]);
        expect(getComposerDraftSnapshot(draftKey)).toEqual(draft);
        expect(appAtomRegistry.get(composerCloudDraftsAtom).signedOut).toEqual({});

        if (route === "embedded rewrite") {
          const embedded = decodeEmbeddedComposerDocument(
            JSON.parse(composerDraftFileMocks.getDocument()),
          );
          expect(embedded.cloudAccountId).toBe("account-a");
          expect(embedded).not.toHaveProperty("restoredCloudEnvironmentIds");
          composerDraftFileMocks.setDocument(embedded);
        }
        const rehydratedOutbox = createThreadOutboxManager({
          registry: appAtomRegistry,
          storage: expoThreadOutboxStorage,
        });
        appAtomRegistry.set(queuedAtom, {});
        appAtomRegistry.set(composerDraftsAtom, {});
        appAtomRegistry.set(composerCloudDraftsAtom, { accountId: null, signedOut: {} });
        resetComposerDraftsLoadState();
        expect(yield* Effect.promise(() => rehydratedOutbox.load())).toBe(true);
        appAtomRegistry.set(
          queuedAtom,
          appAtomRegistry.get(rehydratedOutbox.queuedMessagesByThreadKeyAtom),
        );
        yield* Effect.promise(() => waitForComposerDraftsLoaded());
        expect(liveMessages()).toEqual(expect.arrayContaining([auto, explicit]));
        expect(getComposerDraftSnapshot(pendingKey)).toEqual(draft);

        const updatedExplicit = { ...explicit, text: "Edited after restore" };
        expect(yield* Effect.promise(() => threadOutboxManager.update(updatedExplicit))).toBe(true);
        if (route === "disconnected") {
          composerDraftFileMocks.setArchiveWriteError(new Error("Synthetic archive write failure"));
          expect(yield* Effect.flip(signOut("account-a"))).toMatchObject({
            _tag: "CloudDraftArchiveError",
          });
          yield* Effect.promise(() =>
            expect(restoreCloudComposerDrafts("account-b")).rejects.toThrow(),
          );
          expect(liveMessages()).toEqual(expect.arrayContaining([auto, updatedExplicit]));
          composerDraftFileMocks.setArchiveWriteError(null);
        } else if (route === "relay" || route === "direct") {
          const relayEntry = relay(auto.environmentId);
          const direct = {
            connectionId: "explicit-direct",
            environmentId: auto.environmentId,
            label: "Paired direct route",
          };
          const entry =
            route === "relay"
              ? relayEntry
              : {
                  ...relayEntry,
                  alternateRoutes: [
                    {
                      target: new BearerConnectionTarget(direct),
                      profile: Option.some(
                        new BearerConnectionProfile({
                          ...direct,
                          httpBaseUrl: "http://192.0.2.1/",
                          wsBaseUrl: "ws://192.0.2.1/",
                        }),
                      ),
                    },
                  ],
                };
          yield* SubscriptionRef.set(entries, new Map([[auto.environmentId, entry]]));
        }
        yield* signOut("account-a");
        yield* Effect.promise(() => restoreCloudComposerDrafts("account-b"));
        expect(getComposerDraftSnapshot(draftKey).automaticAccountModel).toBeUndefined();
        if (route === "direct") {
          expect(liveMessages()).toEqual(expect.arrayContaining([auto, updatedExplicit]));
          expect(getComposerDraftSnapshot(pendingKey)).toEqual(draft);
        } else {
          yield* SubscriptionRef.set(
            entries,
            new Map([[auto.environmentId, relay(auto.environmentId)]]),
          );
          expect(liveMessages()).toEqual([]);
          expect(launchingThreads()).toEqual([]);
          expect(getComposerDraftSnapshot(pendingKey).text).toBe("");
          for (const message of [auto, updatedExplicit]) {
            const mutate = vi.fn(() => message);
            expect(
              yield* Effect.promise(() => threadOutboxManager.modify(message.messageId, mutate)),
            ).toBe(false);
            expect(mutate).not.toHaveBeenCalled();
            expect(composerDraftFileMocks.getQueuedMessage(message.messageId)).toBeUndefined();
          }
        }
        expect(getComposerDraftSnapshot(draftKey).text).toBe("");

        yield* signOut("account-b");
        yield* Effect.promise(() => restoreCloudComposerDrafts("account-a"));
        expect(liveMessages()).toHaveLength(2);
        expect(liveMessages()).toEqual(expect.arrayContaining([auto, updatedExplicit]));
        expect(getComposerDraftSnapshot(draftKey)).toEqual(draft);
        expect(getComposerDraftSnapshot(pendingKey)).toEqual(draft);
      }),
  );

  it.each(["manual", "auto", "untouched"] as const)(
    "restores a coherent model selection with a %s live draft",
    async (liveMode) => {
      const environmentId = EnvironmentId.make("cloud-environment");
      const key = `${environmentId}:selection-merge`;
      const auto = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
      const manual = { instanceId: ProviderInstanceId.make("codex-other"), model: "gpt-5.5" };
      const archivedSelection =
        liveMode === "auto" ? { modelSelection: manual } : { automaticAccountModel: auto };
      const liveSelection =
        liveMode === "manual"
          ? { modelSelection: manual }
          : liveMode === "auto"
            ? { automaticAccountModel: auto }
            : {};
      appAtomRegistry.set(composerDraftsAtom, { [key]: { ...DRAFT, ...archivedSelection } });
      await archiveCloudComposerDrafts("owner", new Set([environmentId]), [environmentId]);
      appAtomRegistry.set(composerDraftsAtom, {
        [key]: { text: "new text", attachments: [], ...liveSelection },
      });

      await restoreCloudComposerDrafts("owner");
      const restored = getComposerDraftSnapshot(key);
      expect(restored.text).toBe("new text\n\nhello");
      expect(restored.modelSelection).toEqual(liveMode === "manual" ? manual : undefined);
      expect(restored.automaticAccountModel).toEqual(liveMode === "manual" ? undefined : auto);
    },
  );

  it("keeps the live Auto row when the sibling archive write fails", async () => {
    const load = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => load.mockRestore());
    const auto = archivedAutoLaunch();
    appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, { queued: [auto] });
    const originalDraftsFile = composerDraftFileMocks.getDocument();
    composerDraftFileMocks.setArchiveWriteError(new Error("Auto archive unavailable"));

    const archive = () =>
      archiveCloudComposerDrafts("owner", new Set([auto.environmentId]), [auto.environmentId]);
    await expect(archive()).rejects.toMatchObject({
      operation: "write",
      fileName: "signed-out-auto-account-outbox.json",
    });
    expect(composerDraftFileMocks.getAutoArchive()).toBeUndefined();
    expect(composerDraftFileMocks.getDocument()).toBe(originalDraftsFile);
    expect(appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)).toEqual({
      queued: [auto],
    });

    composerDraftFileMocks.setArchiveWriteError(null);
    await archive();
    expect(JSON.parse(composerDraftFileMocks.getAutoArchive()!)).toMatchObject({
      accounts: { owner: [{ commandId: auto.commandId, schemaVersion: 5 }] },
    });
  });

  it("keeps an unreadable Auto row in its archive without blocking saved drafts", async () => {
    const load = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => load.mockRestore());
    const key = "environment-1:readable";
    const row = { schemaVersion: 999, accountRouting: { mode: "auto" }, text: "Another build" };
    composerDraftFileMocks.setDocument({
      schemaVersion: 1,
      drafts: { [key]: DRAFT },
      cloudAccountId: "owner",
    });
    composerDraftFileMocks.setAutoArchive({ schemaVersion: 1, accounts: { owner: [row] } });

    await expect(getComposerCloudAccountId()).resolves.toBe("owner");
    expect(getComposerDraftSnapshot(key)).toEqual(DRAFT);
    await restoreCloudComposerDrafts("owner");
    expect(JSON.parse(composerDraftFileMocks.getAutoArchive()!).accounts).toEqual({ owner: [row] });
    expect(
      JSON.parse(composerDraftFileMocks.getDocument()).signedOutDrafts.owner.queuedMessages,
    ).toEqual([]);
  });

  it("fails sign-out preservation before cleanup if a durable backup cannot be written", async () => {
    const load = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => load.mockRestore());
    await waitForComposerDraftsLoaded();
    appAtomRegistry.set(composerDraftsAtom, { "environment-1:thread-1": DRAFT });
    composerDraftFileMocks.setWriteError(new Error("Storage is full"));
    await expect(
      archiveCloudComposerDrafts("account-a", new Set([EnvironmentId.make("environment-1")]), [
        EnvironmentId.make("environment-1"),
      ]),
    ).rejects.toThrow();
    expect(
      appAtomRegistry.get(composerCloudDraftsAtom).signedOut["account-a"]?.drafts[
        "environment-1:thread-1"
      ],
    ).toEqual(DRAFT);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();
    composerDraftFileMocks.setWriteError(null);
    await archiveCloudComposerDrafts(null, new Set([EnvironmentId.make("environment-1")]), [
      EnvironmentId.make("environment-1"),
    ]);
    expect(
      decodePersistedComposerState(JSON.parse(composerDraftFileMocks.getDocument())).cloudDrafts
        .signedOut["account-a"]?.drafts["environment-1:thread-1"],
    ).toEqual(DRAFT);
  });

  it.each(["file", "image"] as const)(
    "keeps a removed %s until both preview and a share copy finish",
    async (type) => {
      const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
      onTestFinished(() => outboxLoad.mockRestore());
      const name = type === "image" ? "photo.png" : "recording.mp4";
      const fileName = `33333333-3333-4333-8333-333333333333-${name}`;
      const metadata = {
        id: "file-preview",
        name,
        mimeType: type === "image" ? "image/png" : "video/mp4",
        sizeBytes: 42,
        fileUri: `file:///private/var/mobile/Containers/Data/Application/11111111-1111-4111-8111-111111111111/Documents/t3-composer-attachments/${fileName}`,
      };
      const file =
        type === "image"
          ? { ...metadata, type, previewUri: metadata.fileUri }
          : { ...metadata, type };
      const currentFile = {
        ...file,
        fileUri: `file:///var/mobile/Containers/Data/Application/22222222-2222-4222-8222-222222222222/Documents/t3-composer-attachments/${fileName}`,
      };
      const releasePlayback = retainComposerAttachmentFileForPreview(file);
      const releaseShareCopy = retainComposerAttachmentFileForPreview(currentFile);
      onTestFinished(releasePlayback);
      onTestFinished(releaseShareCopy);

      await releaseUnusedComposerAttachmentFiles([currentFile]);
      expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

      releasePlayback();
      releasePlayback();
      await releaseUnusedComposerAttachmentFiles([file]);
      expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

      const deleted = Promise.withResolvers<void>();
      composerAttachmentCleanupMocks.remove.mockImplementationOnce(async () => {
        deleted.resolve();
        return undefined;
      });
      releaseShareCopy();
      await deleted.promise;

      expect(composerAttachmentCleanupMocks.remove.mock.calls).toEqual([[currentFile.fileUri]]);
    },
  );

  it("preserves a preview opened while cleanup is checking the incoming inbox", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const file = {
      id: "file-opening-preview",
      type: "file" as const,
      name: "recording.mp4",
      mimeType: "video/mp4",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/recording.mp4",
    };
    const ownershipReadStarted = Promise.withResolvers<void>();
    const ownershipRead = Promise.withResolvers<[]>();
    incomingShareStorageMocks.load.mockImplementationOnce(() => {
      ownershipReadStarted.resolve();
      return ownershipRead.promise;
    });

    const cleanup = releaseUnusedComposerAttachmentFiles([file]);
    await ownershipReadStarted.promise;
    const release = retainComposerAttachmentFileForPreview(file);
    onTestFinished(release);
    ownershipRead.resolve([]);
    await cleanup;
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    const deleted = Promise.withResolvers<void>();
    composerAttachmentCleanupMocks.remove.mockImplementationOnce(async () => {
      deleted.resolve();
      return undefined;
    });
    release();
    await deleted.promise;
    expect(composerAttachmentCleanupMocks.remove.mock.calls).toEqual([[file.fileUri]]);
  });

  it("removes an unreferenced local file and its pending upload", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const environmentId = EnvironmentId.make("environment-1");
    const file = {
      id: "file-discarded",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/discarded.pdf",
      uploadedAttachmentId: "pending-discarded",
      uploadEnvironmentId: environmentId,
    };

    await releaseUnusedComposerAttachmentFiles([file]);

    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(file.fileUri);
    expect(composerAttachmentCleanupMocks.releaseUploads).toHaveBeenCalledWith(environmentId, [
      "pending-discarded",
    ]);
  });

  it("loads persisted outbox messages before deciding an attachment file is unused", async () => {
    const file = {
      id: "file-persisted",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/report.pdf",
    };
    const load = vi.spyOn(threadOutboxManager, "load").mockImplementation(async () => {
      appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {
        "environment-1:thread-1": [
          {
            environmentId: EnvironmentId.make("environment-1"),
            threadId: ThreadId.make("thread-1"),
            messageId: MessageId.make("message-persisted"),
            commandId: CommandId.make("command-persisted"),
            text: "Review the report",
            attachments: [file],
            createdAt: "2026-08-24T12:00:00.000Z",
          },
        ],
      });
      return true;
    });

    try {
      await releaseUnusedComposerAttachmentFiles([file]);

      expect(load).toHaveBeenCalledOnce();
      expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
    }
  });

  it("keeps a file until its incoming share is consumed", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const file = {
      id: "file-incoming",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/incoming.pdf",
    };
    incomingShareStorageMocks.load
      .mockResolvedValueOnce([
        {
          schemaVersion: 1,
          id: "share-1",
          createdAt: "2026-08-28T12:00:00.000Z",
          text: "Review this file",
          attachments: [file],
          warnings: [],
        },
      ])
      .mockResolvedValueOnce([]);

    await releaseUnusedComposerAttachmentFiles([file]);

    expect(incomingShareStorageMocks.load).toHaveBeenLastCalledWith({ strict: true });
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    await releaseUnusedComposerAttachmentFiles([file]);

    expect(incomingShareStorageMocks.load).toHaveBeenCalledTimes(2);
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(file.fileUri);
  });

  it("preserves relocated files still referenced by a persisted draft", async () => {
    const fileName = "33333333-3333-4333-8333-333333333333-report.pdf";
    const oldFile = {
      id: "file-relocated",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: `file:///private/var/mobile/Containers/Data/Application/11111111-1111-4111-8111-111111111111/Documents/t3-composer-attachments/${fileName}`,
    };
    const currentFile = {
      ...oldFile,
      fileUri: `file:///var/mobile/Containers/Data/Application/22222222-2222-4222-8222-222222222222/Documents/t3-composer-attachments/${fileName}`,
    };
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    composerDraftFileMocks.setDocument({
      schemaVersion: 1,
      drafts: { "environment-1:thread-1": { text: "Saved draft", attachments: [oldFile] } },
    });
    resetComposerDraftsLoadState();

    await releaseUnusedComposerAttachmentFiles([currentFile]);

    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    appAtomRegistry.set(composerDraftsAtom, {});
    appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
    outboxLoad.mockResolvedValue(true);
    incomingShareStorageMocks.load.mockResolvedValue([]);
    await releaseUnusedComposerAttachmentFiles([currentFile]);

    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(currentFile.fileUri);
  });

  it("migrates project-keyed new-task drafts to id keys with the project stamped in", () => {
    const now = "2026-09-05T12:00:00.000Z";
    const [key, draft] = migrateLegacyNewTaskDraft(
      "new-task:environment-1:project-1",
      { text: "keep me", attachments: [] },
      now,
    );

    expect(key).toMatch(/^new-task:[0-9a-z-]+$/);
    expect(draft).toEqual({
      text: "keep me",
      attachments: [],
      project: {
        environmentId: EnvironmentId.make("environment-1"),
        projectId: ProjectId.make("project-1"),
        createdAt: now,
      },
    });

    const stamped: ComposerDraft = {
      text: "x",
      attachments: [],
      project: {
        environmentId: EnvironmentId.make("environment-1"),
        projectId: ProjectId.make("project-1"),
        createdAt: now,
      },
    };
    expect(migrateLegacyNewTaskDraft("new-task:some-id", stamped, now)).toEqual([
      "new-task:some-id",
      stamped,
    ]);
    expect(migrateLegacyNewTaskDraft("environment-1:thread-1", DRAFT, now)).toEqual([
      "environment-1:thread-1",
      DRAFT,
    ]);
    expect(migrateLegacyNewTaskDraft("pending-task:message-1", DRAFT, now)).toEqual([
      "pending-task:message-1",
      DRAFT,
    ]);
  });

  it("keeps a freshly minted new-task draft bound until content arrives, then lists it per project", () => {
    const project = {
      environmentId: EnvironmentId.make("environment-1"),
      projectId: ProjectId.make("project-1"),
    };
    const first = createNewTaskDraft(project);
    const second = createNewTaskDraft(project);
    expect(first).not.toBe(second);

    expect(appAtomRegistry.get(composerDraftsAtom)[first]?.project).toMatchObject(project);

    setComposerDraftText(first, "first idea");
    setComposerDraftText(second, "second idea");
    expect(findNewTaskDraftKeys(appAtomRegistry.get(composerDraftsAtom), project)).toEqual(
      expect.arrayContaining([first, second]),
    );

    clearComposerDraftContent(first, { clearModelSelection: true, clearWorkspaceSelection: true });
    expect(appAtomRegistry.get(composerDraftsAtom)[first]).toBeUndefined();
    expect(getComposerDraftSnapshot(second).text).toBe("second idea");
  });

  it("retargets a new-task draft to another project, keeping only a pull request workspace", () => {
    const from = {
      environmentId: EnvironmentId.make("environment-1"),
      projectId: ProjectId.make("project-1"),
    };
    const to = {
      environmentId: EnvironmentId.make("environment-2"),
      projectId: ProjectId.make("project-2"),
    };
    const key = createNewTaskDraft(from);
    setComposerDraftText(key, "moving house");
    appAtomRegistry.set(composerDraftsAtom, {
      ...appAtomRegistry.get(composerDraftsAtom),
      [key]: {
        ...getComposerDraftSnapshot(key),
        runtimeMode: "approval-required",
        workspaceSelection: { mode: "worktree", branch: "feature/a", worktreePath: null },
      },
    });
    const createdAt = getComposerDraftSnapshot(key).project?.createdAt;

    retargetNewTaskDraft(key, to, { keepPullRequestWorkspace: true });

    const moved = getComposerDraftSnapshot(key);
    expect(moved.text).toBe("moving house");
    expect(moved.runtimeMode).toBe("approval-required");

    expect(moved.workspaceSelection).toBeUndefined();
    expect(moved.project).toEqual({ ...to, createdAt });
    expect(findNewTaskDraftKeys(appAtomRegistry.get(composerDraftsAtom), from)).toEqual([]);
    expect(findNewTaskDraftKeys(appAtomRegistry.get(composerDraftsAtom), to)).toEqual([key]);

    const pullRequestSelection = {
      mode: "worktree" as const,
      branch: "feature/pr-head",
      worktreePath: "/old-machine/worktrees/pr-42",
      startFromOrigin: false,
      pullRequestReference: "https://github.com/acme/repo/pull/42",
    };
    updateComposerDraftSettings(key, { workspaceSelection: pullRequestSelection });
    retargetNewTaskDraft(key, from, { keepPullRequestWorkspace: true });
    expect(getComposerDraftSnapshot(key).workspaceSelection).toEqual({
      ...pullRequestSelection,
      worktreePath: null,
    });
    retargetNewTaskDraft(key, to);
    expect(getComposerDraftSnapshot(key).workspaceSelection).toBeUndefined();

    // Only the machine that saved a secret has its file, also while the save is still running.
    setComposerContextImporting(key, true);
    expect(retargetNewTaskDraft(key, from)).toBe(false);
    setComposerContextImporting(key, false);
    const secret = pastedSecretReference("API_KEY", `/state/secrets/files/${"a".repeat(32)}`);
    setComposerDraftText(key, `use ${secret}`);
    expect(retargetNewTaskDraft(key, from)).toBe(false);
    expect(getComposerDraftSnapshot(key).project).toEqual({ ...to, createdAt });
  });

  it("keeps a new worktree's base when a new-task draft switches machine", () => {
    const from = {
      environmentId: EnvironmentId.make("environment-1"),
      projectId: ProjectId.make("project-1"),
    };
    const to = {
      environmentId: EnvironmentId.make("environment-2"),
      projectId: ProjectId.make("project-1"),
    };
    const key = createNewTaskDraft(from);
    updateComposerDraftSettings(key, {
      workspaceSelection: {
        mode: "worktree",
        branch: "origin/release/next",
        worktreePath: null,
        startFromOrigin: true,
        repositories: ["/old-machine/repo"],
      },
    });

    retargetNewTaskDraft(key, to, { keepWorktreeBase: true });

    expect(getComposerDraftSnapshot(key).workspaceSelection).toEqual({
      mode: "worktree",
      branch: "origin/release/next",
      worktreePath: null,
      startFromOrigin: true,
    });
  });

  it("flush waits for pending hydration instead of clobbering disk", async () => {
    vi.useFakeTimers();
    composerDraftFileMocks.setDocument({
      schemaVersion: 1,
      drafts: {
        "environment-1:thread-1": DRAFT,
      },
      stickyModelSelection: {
        instanceId: "codex",
        model: "gpt-5.6-sol",
      },
    });
    composerDraftFileMocks.blockRead();
    composerDraftFileMocks.resetWrites();

    ensureComposerDraftsLoaded();
    await Promise.resolve();

    setComposerDraftText("new-task:environment-1:project-1", "New prompt");

    const flush = flushComposerDrafts();
    await vi.advanceTimersByTimeAsync(200);

    expect(composerDraftFileMocks.getWrites()).toHaveLength(0);

    composerDraftFileMocks.releaseRead();
    await flush;

    const written = JSON.parse(composerDraftFileMocks.getDocument());
    expect(written.drafts["environment-1:thread-1"]).toEqual(DRAFT);
    expect(written.drafts["new-task:environment-1:project-1"]).toEqual({
      text: "New prompt",
      attachments: [],
    });
    expect(written.stickyModelSelection).toEqual({
      instanceId: "codex",
      model: "gpt-5.6-sol",
    });
  });

  it.each(["read", "decode"] as const)(
    "preserves saved drafts and attachment files when the draft %s fails",
    async (failure) => {
      vi.useFakeTimers();
      const file = {
        id: "saved-file",
        type: "file" as const,
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 42,
        fileUri: "file:///documents/t3-composer-attachments/report.pdf",
      };
      composerDraftFileMocks.setDocument({
        schemaVersion: failure === "decode" ? 999 : 1,
        drafts: { "environment-1:saved": { text: "Saved draft", attachments: [file] } },
      });
      const original = composerDraftFileMocks.getDocument();
      if (failure === "read") {
        composerDraftFileMocks.setReadError(new Error("storage unavailable"));
      }

      await expect(releaseUnusedComposerAttachmentFiles([file])).rejects.toMatchObject({
        operation: failure,
      });
      setComposerDraftText("environment-1:new", "Keep my new edits too");
      await expect(flushComposerDrafts()).rejects.toMatchObject({ operation: failure });

      expect(composerDraftFileMocks.getDocument()).toBe(original);
      expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();
    },
  );

  it("reads the saved cloud account when one saved draft cannot be decoded", async () => {
    composerDraftFileMocks.setDocument({
      schemaVersion: 1,
      drafts: {
        "environment-1:readable": DRAFT,
        "environment-1:unreadable": {
          text: "Saved by another build",
          attachments: [],
          workspaceSelection: { mode: "unknown-mode", branch: null, worktreePath: null },
        },
      },
      cloudAccountId: "account-1",
    });
    const original = composerDraftFileMocks.getDocument();

    await expect(getComposerCloudAccountId()).resolves.toBe("account-1");
    expect(composerDraftFileMocks.getDocument()).toBe(original);
  });

  it("keeps an unreadable draft and its file through edits and sign-out, for its own account only", async () => {
    const load = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => load.mockRestore());
    const environmentId = EnvironmentId.make("cloud-environment");
    const key = `${environmentId}:thread-1`;
    const file = {
      id: "newer-file",
      type: "file" as const,
      name: "plan.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/plan.pdf",
    };
    const unreadable = {
      text: "Saved by another build",
      attachments: [file, { id: "malformed", fileUri: null }],
      workspaceSelection: { mode: "unknown-mode", branch: null, worktreePath: null },
    };
    const unreadableMessage = { schemaVersion: 999, text: "Queued by another build" };
    composerDraftFileMocks.setDocument({
      schemaVersion: 1,
      drafts: { [key]: unreadable },
      cloudAccountId: "account-a",
      signedOutDrafts: { "account-a": { drafts: {}, queuedMessages: [unreadableMessage] } },
    });
    const savedDocument = () => JSON.parse(composerDraftFileMocks.getDocument());

    await waitForComposerDraftsLoaded();
    setComposerDraftText(key, "Typed over it");
    await flushComposerDrafts();
    expect(savedDocument()).toMatchObject({
      drafts: { [key]: { text: "Typed over it" } },
      unreadableDrafts: [{ key, draft: unreadable }],
    });

    await archiveCloudComposerDrafts("account-a", new Set([environmentId]), [environmentId]);
    await clearComposerDraftsEnvironment(environmentId);
    await releaseUnusedComposerAttachmentFiles([file]);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    resetComposerDraftsLoadState();
    await restoreCloudComposerDrafts("account-b");
    expect(savedDocument().unreadableDrafts).toBeUndefined();
    expect(savedDocument().signedOutDrafts["account-a"]).toMatchObject({
      unreadableDrafts: [{ key, draft: unreadable }],
      queuedMessages: [unreadableMessage],
    });

    await restoreCloudComposerDrafts("account-a");
    expect(savedDocument()).toMatchObject({
      drafts: { [key]: { text: "Typed over it" } },
      unreadableDrafts: [{ key, draft: unreadable }],
      signedOutDrafts: { "account-a": { queuedMessages: [unreadableMessage] } },
    });

    // A build that can read it merges it into the draft typed since.
    const { workspaceSelection: _, ...readable } = { ...unreadable, attachments: [file] };
    composerDraftFileMocks.setDocument({
      ...savedDocument(),
      unreadableDrafts: [{ key, draft: readable }],
    });
    appAtomRegistry.set(composerDraftsAtom, {});
    resetComposerDraftsLoadState();
    await waitForComposerDraftsLoaded();
    expect(getComposerDraftSnapshot(key)).toMatchObject({
      text: expect.stringMatching(/^Typed over it\n\nSaved by another build/),
      attachments: [file],
    });

    await clearComposerDraftsEnvironment(environmentId);
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(file.fileUri);
  });

  it("clears sent content without clearing the selected model or workspace", () => {
    const draftKey = "environment-1:thread-1";
    const draft: ComposerDraft = {
      text: "send this",
      attachments: [],
      importedShareIds: ["share-1"],
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "xhigh" }],
      },
      workspaceSelection: {
        mode: "worktree",
        branch: "main",
        worktreePath: null,
      },
    };

    expect(clearComposerDraftContentState({ [draftKey]: draft }, draftKey)).toEqual({
      [draftKey]: {
        modelSelection: draft.modelSelection,
        workspaceSelection: draft.workspaceSelection,
        text: "",
        attachments: [],
      },
    });
  });

  it("drops another environment's upload stamp when a draft moves across machines", () => {
    const uploadedElsewhere: DraftComposerAttachment = {
      id: "image-1",
      type: "image",
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 1,
      previewUri: "file:///drafts/screen.png",
      fileUri: "file:///drafts/screen.png",
      uploadedAttachmentId: "upload-1",
      uploadEnvironmentId: EnvironmentId.make("environment-1"),
    };
    const uploadedOnTarget: DraftComposerAttachment = {
      ...uploadedElsewhere,
      id: "image-2",
      uploadedAttachmentId: "upload-2",
      uploadEnvironmentId: EnvironmentId.make("environment-2"),
    };
    const key = createNewTaskDraft({
      environmentId: EnvironmentId.make("environment-1"),
      projectId: ProjectId.make("project-1"),
    });
    appAtomRegistry.set(composerDraftsAtom, {
      ...appAtomRegistry.get(composerDraftsAtom),
      [key]: {
        ...getComposerDraftSnapshot(key),
        text: "Ship it",
        attachments: [uploadedElsewhere, uploadedOnTarget],
      },
    });

    retargetNewTaskDraft(key, {
      environmentId: EnvironmentId.make("environment-2"),
      projectId: ProjectId.make("project-2"),
    });

    expect(getComposerDraftSnapshot(key).attachments).toMatchObject([
      {
        id: "image-1",
        type: "image",
        name: "screen.png",
        mimeType: "image/png",
        sizeBytes: 1,
        previewUri: "file:///drafts/screen.png",
        fileUri: "file:///drafts/screen.png",
      },
      uploadedOnTarget,
    ]);
  });

  it("merges shared content into a project draft without duplicating retries", () => {
    const draftKey = "new-task:environment-1:project-1";
    const sharedAttachment = {
      id: "share-1-image-0",
      type: "image" as const,
      name: "Screenshot.png",
      mimeType: "image/png",
      sizeBytes: 3,
      dataUrl: "data:image/png;base64,YWJj",
      previewUri: "data:image/png;base64,YWJj",
    };
    const existing: Record<string, ComposerDraft> = {
      [draftKey]: { text: "Existing context", attachments: [] },
    };
    const content = {
      text: "Shared note",
      attachments: [sharedAttachment],
      sourceShareId: "share-1",
    };

    const merged = mergeComposerDraftContentState(existing, draftKey, content);
    expect(merged[draftKey]).toMatchObject({
      text: "Existing context\n\nShared note",
      attachments: [sharedAttachment],
      importedShareIds: ["share-1"],
    });
    expect(mergeComposerDraftContentState(merged, draftKey, content)).toBe(merged);

    const edited = {
      ...merged,
      [draftKey]: { ...merged[draftKey]!, text: "User edited the imported context" },
    };
    expect(mergeComposerDraftContentState(edited, draftKey, content)).toBe(edited);
  });

  it("lets a shared file through the send check", async () => {
    const { attachments } = await buildIncomingShareDraft({
      id: "share-1",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [
        {
          shareType: "file",
          value: "file:///shared/report.xlsx",
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          originalName: "report.xlsx",
        },
      ],
      resolvedPayloads: [],
      fileReader: {
        readBase64: async () => "",
        readSize: async () => 42,
        removeOwnedFile: async () => {},
      },
    });
    const draftKey = "new-task:environment-1:project-1";

    const merged = mergeComposerDraftContentState({}, draftKey, {
      text: "",
      attachments,
      sourceShareId: "share-1",
    })[draftKey]!;

    expect(merged.context?.records).toHaveLength(1);
    expect(composerContextSendBlockReason(merged.context)).toBeNull();
  });

  it("removes only drafts owned by the selected environment", () => {
    const environmentId = EnvironmentId.make("environment-cloud");
    const retainedEnvironmentId = EnvironmentId.make("environment-local");

    const cloudDraft: ComposerDraft = {
      ...DRAFT,
      project: {
        environmentId,
        projectId: ProjectId.make("project-cloud"),
        createdAt: "2026-09-05T00:00:00.000Z",
      },
    };
    const localDraft: ComposerDraft = {
      ...DRAFT,
      project: {
        environmentId: retainedEnvironmentId,
        projectId: ProjectId.make("project-local"),
        createdAt: "2026-09-05T00:00:00.000Z",
      },
    };

    expect(
      removeComposerDraftsForEnvironment(
        {
          [`${environmentId}:thread-cloud`]: DRAFT,
          "new-task:cloud-draft": cloudDraft,
          [`${retainedEnvironmentId}:thread-local`]: DRAFT,
          "new-task:local-draft": localDraft,
        },
        environmentId,
      ),
    ).toEqual({
      [`${retainedEnvironmentId}:thread-local`]: DRAFT,
      "new-task:local-draft": localDraft,
    });
  });

  it("lands a still-debounced draft write when flushed", async () => {
    const draftKey = "environment-1:thread-1";
    setComposerDraftText(draftKey, "typed right before the restart");

    await flushComposerDrafts();

    expect(JSON.parse(composerDraftFileMocks.getDocument())).toMatchObject({
      drafts: { [draftKey]: { text: "typed right before the restart" } },
    });
  });

  // regression: #69749 text typed while storage was full was lost without a word
  it("warns once while drafts cannot be saved", async () => {
    composerDraftFileMocks.setWriteError(new Error("disk full"));
    try {
      setComposerDraftText("environment-1:thread-1", "typed while full");
      await expect(flushComposerDrafts()).rejects.toThrow();
      await expect(flushComposerDrafts()).rejects.toThrow();
      await vi.waitFor(() => expect(showDialog).toHaveBeenCalledOnce());
    } finally {
      composerDraftFileMocks.setWriteError(null);
    }
    await flushComposerDrafts();
    expect(composerDraftFileMocks.getDocument()).toContain("typed while full");
    expect(showDialog).toHaveBeenCalledOnce();
  });

  it("restores the pre-merge snapshot when the draft is untouched since the merge", () => {
    const draftKey = "environment-1:thread-1";
    const snapshot: ComposerDraft = { text: "typed before", attachments: [] };
    const merged: ComposerDraft = {
      text: "typed before\n\nqueued text",
      attachments: [],
      runtimeMode: "approval-required",
    };

    expect(undoComposerDraftMergeState({ [draftKey]: merged }, draftKey, snapshot, merged)).toEqual(
      { [draftKey]: snapshot },
    );
    expect(
      undoComposerDraftMergeState(
        { [draftKey]: merged },
        draftKey,
        { text: "", attachments: [] },
        merged,
      ),
    ).toEqual({});
  });

  it("takes out only what the merge inserted when the user edited during it", () => {
    const draftKey = "environment-1:thread-1";
    const keptAttachment = {
      id: "kept",
      type: "file" as const,
      name: "kept.pdf",
      mimeType: "application/pdf",
      sizeBytes: 1,
      fileUri: "file:///documents/t3-composer-attachments/kept.pdf",
    };
    const insertedAttachment = {
      id: "inserted",
      type: "file" as const,
      name: "inserted.pdf",
      mimeType: "application/pdf",
      sizeBytes: 1,
      fileUri: "file:///documents/t3-composer-attachments/inserted.pdf",
    };
    const userAttachment = { ...keptAttachment, id: "user-added" };
    const snapshot: ComposerDraft = { text: "typed before", attachments: [keptAttachment] };
    const merged: ComposerDraft = {
      text: "typed before\n\nqueued text",
      attachments: [keptAttachment, insertedAttachment],
    };

    const edited: ComposerDraft = {
      text: "typed EDITED before\n\nqueued text",
      attachments: [keptAttachment, insertedAttachment, userAttachment],
    };

    expect(undoComposerDraftMergeState({ [draftKey]: edited }, draftKey, snapshot, merged)).toEqual(
      {
        [draftKey]: {
          text: "typed EDITED before",
          attachments: [keptAttachment, userAttachment],
        },
      },
    );

    const rewritten: ComposerDraft = {
      text: "totally rewritten",
      attachments: [insertedAttachment],
    };
    expect(
      undoComposerDraftMergeState({ [draftKey]: rewritten }, draftKey, snapshot, merged),
    ).toEqual({
      [draftKey]: { text: "totally rewritten", attachments: [] },
    });
  });

  it("hydrates persisted drafts before a cold-start sweep deletes their files", async () => {
    const file = {
      id: "file-cold-start",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/report.pdf",
    };
    composerDraftFileMocks.setDocument({
      schemaVersion: 1,
      drafts: {
        "environment-1:thread-1": { text: "Persisted draft", attachments: [file] },
      },
    });
    vi.resetModules();
    const fresh = await import("./use-composer-drafts");
    const freshRegistry = (await import("./atom-registry")).appAtomRegistry;

    await fresh.releaseUnusedComposerAttachmentFiles([file]);

    expect(freshRegistry.get(fresh.composerDraftsAtom)).toEqual({
      "environment-1:thread-1": {
        text: "Persisted draft [report.pdf](t3-context://v1/file/file-cold-start) ",
        attachments: [file],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              contextId: file.id,
              kind: "file",
              label: file.name,
              attachmentId: file.id,
              name: file.name,
              mimeType: file.mimeType,
              sizeBytes: file.sizeBytes,
            },
          ],
        },
      },
    });
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();
  });
});
