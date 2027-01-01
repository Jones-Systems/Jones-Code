/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { it as effectIt } from "@effect/vitest";
import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { decodePreparedThreadTurn } from "@t3tools/client-runtime/jones/preparedThreadTurn";
import {
  dispatchPreparedThreadTurn,
  type PreparedThreadTurn,
} from "@t3tools/client-runtime/operations";
import type { RpcSession, WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { initialMessageCommandId } from "@t3tools/contracts/jones/deliveryEvidence";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Cause from "effect/Cause";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { createThreadOutboxManager } from "../../state/thread-outbox-manager";
import {
  decodeQueuedThreadMessage,
  encodeQueuedThreadMessage,
  QueuedThreadMessageSchema,
  type QueuedThreadMessage,
} from "../../state/thread-outbox-model";
import {
  expoThreadOutboxStorage,
  type ThreadOutboxStorage,
} from "../../state/thread-outbox-storage";
// Transforms the app before the first test, whose launch would otherwise pay for it.
import "../../state/threadOutboxDelivery";
import { makePromisePorts } from "../settlementRestore/promisePorts.testkit";
import {
  acceptedQueuedThreadDelivery,
  canRestoreQueuedThreadMessage,
  deliverQueuedThreadTurn,
  observeQueuedThreadDelivery,
  queuedThreadContentChanged,
  queuedThreadDeliveryEvidence,
  queuedThreadDeliveryStatus,
  queuedThreadProvenTarget,
  withIssuedQueuedThreadTurn,
} from "./outboxDelivery";

/** The phone's disk. It outlives each app process; `hold` stalls writes to matching files. */
const phone = vi.hoisted(() => {
  const files = new Map<string, string>();
  const holds: Array<{
    matches: (path: string) => boolean;
    reached: () => void;
    gate: Promise<void>;
  }> = [];
  return {
    files,
    holds,
    onDelete: (_path: string): void => {},
    failWrites: null as string | null,
    hold(matches: (path: string) => boolean) {
      const reached = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      holds.push({ matches, reached: reached.resolve, gate: gate.promise });
      return { reached: reached.promise, release: gate.resolve };
    },
    /** What the connected computer reports about the queued thread. */
    shellStatus: "live",
    metadata: null as unknown as () => unknown,
  };
});

vi.mock("expo-file-system", () => {
  class Directory {
    readonly path: string;
    constructor(...parts: ReadonlyArray<string | Directory>) {
      this.path = parts.map((part) => (typeof part === "string" ? part : part.path)).join("/");
    }
    create() {}
    list() {
      return [...phone.files.keys()]
        .filter((path) => path.startsWith(`${this.path}/`))
        .map((path) => new File(this, path.slice(this.path.length + 1)));
    }
  }
  class File {
    readonly path: string;
    constructor(
      readonly parentDirectory: Directory,
      readonly name: string,
    ) {
      this.path = `${parentDirectory.path}/${name}`;
    }
    get exists() {
      return phone.files.has(this.path);
    }
    create() {}
    async write(contents: string) {
      if (phone.failWrites !== null && this.path.includes(phone.failWrites))
        throw new Error("The disk is full.");
      const hold = phone.holds.find(({ matches }) => matches(this.path));
      if (hold) {
        hold.reached();
        await hold.gate;
      }
      phone.files.set(this.path, contents);
    }
    async text() {
      return phone.files.get(this.path)!;
    }
    moveSync(target: File) {
      phone.files.set(target.path, phone.files.get(this.path)!);
      phone.files.delete(this.path);
    }
    delete() {
      phone.onDelete(this.path);
      phone.files.delete(this.path);
    }
  }
  return { Directory, File, Paths: { document: "/phone" } };
});
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../mobileOrchestrator/dispatcherRecoveryStore", () => ({
  retainAcceptedDispatcherRequest: vi.fn(async () => {}),
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "uuid", randomHex: () => "abcd" }));
vi.mock("../../lib/composerImages", () => ({ removePersistedComposerAttachmentFile: vi.fn() }));
vi.mock("../../lib/attachmentUpload", () => ({
  prepareTurnAttachments: vi.fn(),
  releasePendingAttachmentUploads: vi.fn(async () => {}),
}));
vi.mock("../../features/sharing/incoming-share-storage", () => ({
  loadIncomingShareDrafts: async () => [],
}));
vi.mock("../../state/composer-attachment-uploads", () => ({
  uploadComposerAttachmentShared: vi.fn(),
}));
vi.mock("../../state/git", () => ({ gitEnvironment: {} }));
vi.mock("../../state/session", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    readEnvironmentScope: () => true,
    sessionHasScope: () => true,
    environmentSession: { sessionStateAtom: () => Atom.make(true) },
  };
});
vi.mock("../../state/projects", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentProjects: { projectsAtom: Atom.make([]) } };
});
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    serverEnvironment: { configValueAtom: Atom.family(() => Atom.make(null)) },
    environmentServerConfigsAtom: Atom.make(new Map()),
  };
});
vi.mock("../../state/workspace", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    workspaceConnections: {
      environmentsAtom: Atom.make([{ environmentId: "laptop", connectionState: "connected" }]),
    },
  };
});
vi.mock("../../state/shell", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentShell: { stateValueAtom: () => Atom.make(() => ({ status: phone.shellStatus })) },
  };
});
vi.mock("../../state/orchestration", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    orchestrationEnvironment: { threadLinkMetadata: () => Atom.make(() => phone.metadata()) },
  };
});
vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    threadEnvironment: {},
    environmentThreadDetails: { stateAtom: () => Atom.make(null) },
    // Archived and deleted threads both leave the list.
    environmentThreadShells: {
      threadShellsAtom: Atom.make([]),
      threadShellAtom: () => Atom.make(null),
    },
    threadFamilies: {},
  };
});

afterEach(() => {
  phone.files.clear();
  phone.failWrites = null;
});

function message(launch = true): QueuedThreadMessage {
  const environmentId = EnvironmentId.make("c3-environment");
  return {
    environmentId,
    threadId: ThreadId.make("c3-thread"),
    commandId: CommandId.make("c3-command"),
    messageId: MessageId.make("c3-message"),
    text: "Captured task",
    attachments: [
      {
        type: "file",
        id: "draft-input",
        name: "input.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
        fileUri: "file:///synthetic-c3/input.txt",
        uploadedAttachmentId: "upload-input",
        uploadEnvironmentId: environmentId,
      },
    ],
    context: {
      version: 1,
      records: [
        {
          version: 1,
          kind: "file",
          contextId: ComposerContextId.make("input-context"),
          label: "Input",
          attachmentId: "draft-input",
          name: "input.txt",
          mimeType: "text/plain",
          sizeBytes: 4,
        },
      ],
    },
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.1-sol",
      options: [{ id: "reasoningEffort", value: "max" }],
    },
    modelSelectionExplicit: true,
    runtimeMode: "full-access",
    interactionMode: "default",
    dispatchMode: "queue",
    ...(launch
      ? {
          creation: {
            projectId: ProjectId.make("c3-project"),
            projectCwd: "/synthetic-c3/repo",
            workspaceMode: "worktree" as const,
            branch: null,
            worktreePath: null,
          },
        }
      : {}),
    issuance: { state: "unissued" },
    createdAt: "2026-11-02T12:00:00.000Z",
  };
}

function preparedFor(queued: QueuedThreadMessage): PreparedThreadTurn {
  const attachments = [
    {
      type: "file",
      id: ChatAttachmentId.make("upload-input"),
      name: "input.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
    },
  ];
  const context = {
    ...queued.context,
    records: queued.context!.records.map((record) => ({ ...record, attachmentId: "upload-input" })),
  };
  return decodePreparedThreadTurn(
    queued.creation
      ? {
          method: ORCHESTRATION_V2_WS_METHODS.launchThread,
          payload: {
            commandId: queued.commandId,
            threadId: queued.threadId,
            projectId: queued.creation.projectId,
            creationSource: "mobile",
            title: "Captured title",
            generateTitle: true,
            modelSelection: queued.modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: {
              type: "worktree",
              baseRef: "main",
              branch: "captured-random-branch",
              startFromOrigin: true,
            },
            initialMessage: {
              messageId: queued.messageId,
              text: queued.text,
              context,
              attachments,
            },
          },
        }
      : {
          method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
          payload: {
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "mobile",
            commandId: queued.commandId,
            threadId: queued.threadId,
            messageId: queued.messageId,
            text: queued.text,
            context,
            attachments,
            modelSelection: queued.modelSelection,
            modelSelectionExplicit: true,
            dispatchMode: { type: "queue_after_active" },
            queuedToolBoundaryEligible: true,
          },
        },
  );
}

function queue(storage: ThreadOutboxStorage = expoThreadOutboxStorage) {
  const registry = AtomRegistry.make();
  onTestFinished(() => registry.dispose());
  const manager = createThreadOutboxManager({ registry, storage, warn: () => {} });
  const current = () => Object.values(registry.get(manager.queuedMessagesByThreadKeyAtom)).flat();
  return { ...manager, current };
}

function dispatcher(send: (method: string, payload: unknown) => Promise<unknown>) {
  return Effect.gen(function* () {
    const client = {
      [ORCHESTRATION_V2_WS_METHODS.launchThread]: (payload: unknown) =>
        // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context, effecttsgo/unknown-in-effect-catch -- Test client forwards the transport's raw failure unchanged.
        Effect.tryPromise({
          try: () => send(ORCHESTRATION_V2_WS_METHODS.launchThread, payload),
          catch: (error) => error,
        }),
      [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (payload: unknown) =>
        // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context, effecttsgo/unknown-in-effect-catch -- Test client forwards the transport's raw failure unchanged.
        Effect.tryPromise({
          try: () => send(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, payload),
          catch: (error) => error,
        }),
    } as unknown as WsRpcProtocolClient;
    const session: RpcSession = {
      client,
      initialConfig: Effect.die("Replay must not read capabilities or catalog"),
      subscribeServerConfig: (input) => client.subscribeServerConfig(input ?? {}),
      inboundFrames: Effect.succeed(0),
      awaitingReply: Effect.succeed(false),
      socketOpened: Effect.void,
      ready: Effect.void,
      probe: Effect.void,
      closed: Effect.never,
    };
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: new PrimaryConnectionTarget({
        environmentId: EnvironmentId.make("c3-environment"),
        label: "Synthetic C3",
        httpBaseUrl: "https://c3.example.test",
        wsBaseUrl: "wss://c3.example.test",
      }),
      state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
      session: yield* SubscriptionRef.make(Option.some(session)),
      prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    });
    const run = yield* makePromisePorts();
    return (prepared: PreparedThreadTurn) =>
      run(
        dispatchPreparedThreadTurn(prepared).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        ),
      );
  });
}

describe("mobile durable request delivery", () => {
  effectIt.effect.each([true, false])(
    "restarts after a lost response and dispatches the exact persisted envelope (launch: %s)",
    (launch) =>
      Effect.gen(function* () {
        const original = message(launch);
        const prepared = preparedFor(original);
        const first = queue();
        yield* Effect.promise(() => first.enqueue(original));
        const observed: unknown[] = [];
        const send = yield* dispatcher(async (method, payload) => {
          observed.push({ method, payload: structuredClone(payload) });
          const saved = (await expoThreadOutboxStorage.load()).messages[0]!;
          expect(saved.issuance?.state).toBe("issued");
          if (observed.length === 1)
            throw new Error("Response lost after synthetic receipt commit");
          return { sequence: 1, threadId: original.threadId };
        });
        yield* Effect.promise(async () => {
          expect(
            (
              await deliverQueuedThreadTurn({
                message: original,
                prepared,
                revision: first.revisionOf(original.messageId),
                queue: first,
                canDispatch: () => true,
                dispatch: send,
              })
            )?.status,
          ).toBe("unknown");
          const restarted = queue();
          expect(await restarted.load()).toBe(true);
          const loaded = restarted.current()[0]!;
          expect(queuedThreadContentChanged(loaded)).toBe(false);
          if (loaded.issuance?.state !== "issued") throw new Error("Lost issued envelope");
          expect(Object.isFrozen(loaded.issuance.prepared.payload)).toBe(true);
          expect(
            (
              await deliverQueuedThreadTurn({
                message: loaded,
                revision: restarted.revisionOf(loaded.messageId),
                queue: restarted,
                canDispatch: () => true,
                dispatch: send,
              })
            )?.status,
          ).toBe("accepted");
          expect(observed).toEqual([
            { method: prepared.method, payload: prepared.payload },
            { method: prepared.method, payload: prepared.payload },
          ]);
        });
      }),
  );

  it("does not issue an RPC when issuance persistence fails and retains the original durable queue", async () => {
    const original = message();
    const manager = queue();
    await manager.enqueue(original);
    const before = new Map(phone.files);
    phone.failWrites = "/";
    const dispatch = vi.fn();
    await expect(
      deliverQueuedThreadTurn({
        message: original,
        prepared: preparedFor(original),
        revision: manager.revisionOf(original.messageId),
        queue: manager,
        canDispatch: () => true,
        dispatch,
      }),
    ).rejects.toMatchObject({ operation: "update" });
    expect(dispatch).not.toHaveBeenCalled();
    expect(phone.files).toEqual(before);
    expect(manager.current()).toEqual([original]);
  });

  it("restarts between the durable issuance write and RPC without preparing or allocating again", async () => {
    const original = message();
    const prepared = preparedFor(original);
    const manager = queue();
    await manager.enqueue(original);
    const dispatch = vi.fn();
    let admitted = true;
    expect(
      await deliverQueuedThreadTurn({
        message: original,
        prepared,
        revision: manager.revisionOf(original.messageId),
        queue: {
          ...manager,
          update: async (queued, revision) => {
            const updated = await manager.update(queued, revision);
            admitted = false;
            return updated;
          },
        },
        canDispatch: () => admitted,
        dispatch,
      }),
    ).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
    const restarted = queue();
    expect(await restarted.load()).toBe(true);
    const recovered = restarted.current()[0]!;
    expect(recovered.issuance?.state).toBe("issued");
    expect(
      (
        await deliverQueuedThreadTurn({
          message: recovered,
          revision: restarted.revisionOf(recovered.messageId),
          queue: restarted,
          canDispatch: () => true,
          dispatch,
        })
      )?.status,
    ).toBe("accepted");
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith(prepared);
  });

  it.each([1, 2, 3, 4])(
    "reads legacy version %s as unknown and preserves the old-reader version gate",
    async (schemaVersion) => {
      const { issuance: _, ...original } = message();
      const loaded = decodeQueuedThreadMessage({
        ...(encodeQueuedThreadMessage(original) as object),
        schemaVersion,
      });
      const manager = queue();
      await manager.enqueue(loaded);
      const dispatch = vi.fn();
      expect(canRestoreQueuedThreadMessage(loaded)).toBe(false);
      expect(
        await deliverQueuedThreadTurn({
          message: loaded,
          prepared: preparedFor(loaded),
          revision: manager.revisionOf(loaded.messageId),
          queue: manager,
          canDispatch: () => true,
          dispatch,
        }),
      ).toBeNull();
      expect(dispatch).not.toHaveBeenCalled();
      const encoded = encodeQueuedThreadMessage(
        withIssuedQueuedThreadTurn(message(), preparedFor(message())),
      );
      expect(encoded).toMatchObject({ schemaVersion: 3 });
      const oldReader = QueuedThreadMessageSchema.mapFields(
        ({ issuance: _issuance, ...fields }) => ({
          ...fields,
          schemaVersion: Schema.Literals([1, 2, 3]),
        }),
      );
      expect(Schema.decodeUnknownSync(oldReader)(encoded)).toMatchObject({
        schemaVersion: 3,
        commandId: original.commandId,
      });
    },
  );

  it("preserves newer editor content but never uses it to replace an issued payload", async () => {
    const original = message();
    const prepared = preparedFor(original);
    const manager = queue();
    await manager.enqueue(withIssuedQueuedThreadTurn(original, prepared));
    const edited = {
      ...original,
      text: "A deliberate later task",
      modelSelection: { ...original.modelSelection!, model: "other" },
    };
    expect(await manager.update(edited)).toBe(true);
    const saved = manager.current()[0]!;
    expect(queuedThreadContentChanged(saved)).toBe(true);
    const sent: PreparedThreadTurn[] = [];
    const result = await deliverQueuedThreadTurn({
      message: saved,
      revision: manager.revisionOf(saved.messageId),
      queue: manager,
      canDispatch: () => true,
      dispatch: async (request) => {
        sent.push(request);
      },
    });
    expect(sent).toEqual([prepared]);
    expect(result?.message.text).toBe(edited.text);
    expect(result && queuedThreadContentChanged(result.message)).toBe(true);
    const restart = queue();
    expect(await restart.load()).toBe(true);
    expect(restart.current()[0]?.text).toBe(edited.text);
    expect(queuedThreadContentChanged(restart.current()[0]!)).toBe(true);
  });

  it("retains the prior uncertain envelope after a failed editor enqueue and preserves missing legacy metadata", async () => {
    const original = message();
    const issued = withIssuedQueuedThreadTurn(original, preparedFor(original));
    const manager = queue();
    await manager.enqueue(issued);
    const before = new Map(phone.files);
    phone.failWrites = "/";
    await expect(
      manager.enqueue({ ...original, text: "Unsaved editor change" }),
    ).rejects.toMatchObject({ operation: "enqueue" });
    expect(manager.current()).toEqual([issued]);
    expect(phone.files).toEqual(before);
    phone.failWrites = null;
    const { issuance: _, ...legacy } = {
      ...original,
      messageId: MessageId.make("legacy-edit"),
      commandId: CommandId.make("legacy-edit"),
    };
    await manager.enqueue(legacy);
    expect(
      await manager.update({ ...legacy, text: "Edited legacy", issuance: { state: "unissued" } }),
    ).toBe(true);
    expect(
      manager.current().find((candidate) => candidate.messageId === legacy.messageId)?.issuance,
    ).toBeUndefined();
  });

  it("keeps acceptance across a failed observation write and a stale rejected editor save without reissuing", async () => {
    const original = message();
    let fail = false;
    const manager = queue({
      ...expoThreadOutboxStorage,
      write: async (queued) => {
        if (fail) throw new Error("Observation disk unavailable");
        return expoThreadOutboxStorage.write(queued);
      },
    });
    const issued = withIssuedQueuedThreadTurn(original, preparedFor(original));
    await manager.enqueue(issued);
    const dispatch = vi.fn(async () => {
      fail = true;
    });
    await expect(
      deliverQueuedThreadTurn({
        message: issued,
        revision: manager.revisionOf(issued.messageId),
        queue: manager,
        canDispatch: () => true,
        dispatch,
      }),
    ).rejects.toMatchObject({ operation: "update" });
    expect(canRestoreQueuedThreadMessage(issued)).toBe(false);
    fail = false;
    const accepted = acceptedQueuedThreadDelivery(issued);
    if (accepted.kind !== "launch") throw new Error("Expected launch");
    const stale = observeQueuedThreadDelivery(issued, {
      ...accepted,
      creation: { status: "rejected" },
      initialMessage: {
        status: "unknown",
        commandId: initialMessageCommandId(original.commandId),
        messageId: original.messageId,
      },
    });
    await manager.update({ ...stale, text: "newer editor" });
    const current = manager.current()[0]!;
    expect(queuedThreadDeliveryStatus(current)).toBe("accepted");
    expect(
      (
        await deliverQueuedThreadTurn({
          message: current,
          revision: manager.revisionOf(current.messageId),
          queue: manager,
          canDispatch: () => true,
          dispatch,
        })
      )?.status,
    ).toBe("accepted");
    expect(dispatch).toHaveBeenCalledOnce();
    expect(manager.current()[0]?.text).toBe("newer editor");
  });

  it("retains creation acceptance separately from rejected or unknown first-message evidence", async () => {
    const original = message();
    for (const status of ["rejected", "unknown"] as const) {
      const issued = withIssuedQueuedThreadTurn(original, preparedFor(original));
      const updated = observeQueuedThreadDelivery(issued, {
        kind: "launch",
        commandId: original.commandId,
        projectId: original.creation!.projectId,
        creation: { status: "accepted", threadId: original.threadId },
        initialMessage: {
          status,
          commandId: initialMessageCommandId(original.commandId),
          messageId: original.messageId,
        },
      });
      const restored = decodeQueuedThreadMessage(
        JSON.parse(JSON.stringify(encodeQueuedThreadMessage(updated))),
      );
      expect(queuedThreadProvenTarget(restored)).toBe(original.threadId);
      expect(queuedThreadDeliveryEvidence(restored)).toMatchObject({
        creation: { status: "accepted" },
        initialMessage: { status },
      });
      expect(canRestoreQueuedThreadMessage(restored)).toBe(status === "rejected");
    }
    const issued = withIssuedQueuedThreadTurn(original, preparedFor(original));
    const invalid = {
      ...(encodeQueuedThreadMessage(issued) as object),
      commandId: "different-command",
    };
    expect(() => decodeQueuedThreadMessage(invalid)).toThrow("does not match");
  });
});

const DRAFTS = "/phone/composer-drafts/drafts.json";
const rowFile = (messageId: string) => `/phone/thread-outbox/${messageId}.json`;
const LAPTOP = EnvironmentId.make("laptop");
const THREAD_KEY = "laptop:thread";
const attachment = {
  id: "report",
  type: "file",
  name: "report.pdf",
  mimeType: "application/pdf",
  sizeBytes: 42,
  fileUri: "file:///phone/t3-composer-attachments/report.pdf",
} as const;

function sentMessage(
  messageId: string,
  text: string,
  overrides: Partial<QueuedThreadMessage> = {},
): QueuedThreadMessage {
  return {
    environmentId: LAPTOP,
    threadId: ThreadId.make("thread"),
    messageId: MessageId.make(messageId),
    commandId: CommandId.make(`command-${messageId}`),
    text,
    attachments: [],
    createdAt: "2027-01-01T12:00:00.000Z",
    ...overrides,
  };
}

const quits: Array<() => Promise<void>> = [];

/** Starts the app on the current disk, as a cold launch does. */
async function launch() {
  vi.resetModules();
  const { appAtomRegistry } = await import("../../state/atom-registry");
  const drafts = await import("../../state/use-composer-drafts");
  const outbox = await import("../../state/thread-outbox");
  const handoff = await import("../outboxDurability/draftHandoff");
  const delivery = await import("../../state/threadOutboxDelivery");
  const { dispatchingQueuedMessageIdsAtom } = await import("../../state/use-thread-outbox");
  const { buildPendingNewTasks } = await import("../../state/pending-new-tasks-model");
  await drafts.waitForComposerDraftsLoaded();
  let stop = () => {};
  const queue = () =>
    Object.values(
      appAtomRegistry.get(outbox.threadOutboxManager.queuedMessagesByThreadKeyAtom),
    ).flat();
  const settle = async () => {
    await outbox.flushThreadOutbox();
    await drafts.flushComposerDrafts();
  };
  const app = {
    send: (id: string, text: string, overrides?: Partial<QueuedThreadMessage>) =>
      handoff.queueThreadDraft(THREAD_KEY, sentMessage(id, text, overrides)),
    drafts,
    outbox,
    handoff,
    queue,
    settle,
    texts: () => queue().map(({ text }) => text),
    draft: () => drafts.getComposerDraftSnapshot(THREAD_KEY),
    /** The rows the chat list shows for drafts that have no thread. */
    listedDrafts: () =>
      buildPendingNewTasks({
        queuedMessages: [],
        drafts: appAtomRegistry.get(drafts.composerDraftsAtom),
        sendGate: {
          connectedEnvironmentIds: new Set(),
          operableEnvironmentIds: new Set(),
          automaticAccountEnvironmentIds: new Set(),
          shellStatuses: new Map(),
          retryingMessageIds: {},
          heldMessageIds: {},
        },
      }).flatMap((task) => (task.kind === "draft" ? [task] : [])),
    draftTexts: () => app.listedDrafts().map(({ draft }) => draft.text),
    /** Runs the outbox worker until it has nothing in flight. */
    async deliver() {
      const idle = Promise.withResolvers<void>();
      let started = false;
      const release = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
        if (Object.keys(ids).length > 0) started = true;
        else if (started) idle.resolve();
      });
      stop = delivery.installThreadOutboxDelivery(Atom.make(null));
      await idle.promise;
      release();
      await settle();
    },
    /** Opens the saved messages without delivering them, as an offline launch does. */
    async open() {
      await outbox.threadOutboxManager.load();
      await handoff.recoverThreadDrafts();
      await settle();
    },
    /** The system ends the process: nothing it had not written yet reaches the disk. */
    async kill() {
      const disk = new Map(phone.files);
      stop();
      for (const hold of phone.holds.splice(0)) hold.matches = () => false;
      for (const release of releases.splice(0)) release();
      await settle().catch(() => {});
      phone.files.clear();
      for (const [path, contents] of disk)
        if (!path.endsWith(".tmp")) phone.files.set(path, contents);
    },
  };
  quits.push(async () => {
    stop();
    for (const release of releases.splice(0)) release();
    await settle().catch(() => {});
  });
  return app;
}

const releases: Array<() => void> = [];
function hold(matches: (path: string) => boolean) {
  const held = phone.hold(matches);
  releases.push(held.release);
  return held;
}

/** Ends the app and starts it again offline. */
async function relaunch(app: Awaited<ReturnType<typeof launch>>) {
  await app.kill();
  const reopened = await launch();
  await reopened.open();
  return reopened;
}

/** Types a message and lets it reach the disk, as a pause before tapping Send does. */
async function type(app: Awaited<ReturnType<typeof launch>>, text: string, withFile = false) {
  app.drafts.setComposerDraftText(THREAD_KEY, text);
  if (withFile) app.drafts.appendComposerDraftAttachments(THREAD_KEY, [attachment]);
  await app.drafts.flushComposerDrafts();
}

function saveRow(row: QueuedThreadMessage) {
  phone.files.set(
    rowFile(row.messageId),
    JSON.stringify({ schemaVersion: 3, issuance: { state: "unissued" }, ...row }),
  );
}

const at = (time: string) => ({ createdAt: `2027-01-01T${time}:00.000Z` });

describe("outbox messages on a phone", () => {
  beforeEach(() => {
    phone.files.clear();
    phone.holds.length = 0;
    phone.failWrites = null;
    phone.onDelete = () => {};
    phone.shellStatus = "live";
    phone.metadata = () => AsyncResult.success({});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(async () => {
    for (const quit of quits.splice(0)) await quit();
    vi.restoreAllMocks();
  });

  describe("a message sent while the app is killed", () => {
    it("returns to the composer when the kill comes before the outbox write", async () => {
      const app = await launch();
      await type(app, "Check the build", true);
      const outboxWrite = hold((path) => path.includes("/thread-outbox/"));
      const sent = app.send("a", "Check the build", { attachments: app.draft().attachments });
      void sent.catch(() => {});
      expect(app.draft().text).toBe("");
      await outboxWrite.reached;
      // The composer saves its cleared text on its own timer.
      await app.drafts.flushComposerDrafts();
      const reopened = await relaunch(app);
      expect(reopened.queue()).toEqual([]);
      expect(reopened.draft().text).toContain("Check the build");
      expect(reopened.draft().attachments).toEqual([attachment]);
    });

    it("stays queued once when the kill comes before the draft is cleared", async () => {
      const app = await launch();
      await type(app, "Check the build", true);
      const draftClear = hold((path) => path.startsWith(DRAFTS) && phone.files.has(rowFile("a")));
      await app.send("a", "Check the build", { attachments: app.draft().attachments });
      void app.drafts.flushComposerDrafts();
      await draftClear.reached;
      const reopened = await relaunch(app);
      expect(reopened.texts()).toEqual(["Check the build"]);
      expect(reopened.queue()[0]?.attachments).toEqual([attachment]);
      expect(reopened.draft().text).toBe("");
      expect(reopened.draft().attachments).toEqual([]);

      // The cleanup is saved too: another launch finds the same single copy.
      const again = await relaunch(reopened);
      expect(again.queue()).toHaveLength(1);
      expect(again.draft().text).toBe("");
    });

    it("keeps a new draft that repeats a message still waiting to be sent", async () => {
      const app = await launch();
      await type(app, "continue");
      await app.send("a", "continue");
      await app.settle();
      await type(app, "continue");
      const reopened = await relaunch(app);
      expect(reopened.queue()).toHaveLength(1);
      expect(reopened.draft().text).toBe("continue");
    });

    it("keeps the saved draft until a send that outlives its launch has settled", async () => {
      const app = await launch();
      await type(app, "First");
      const outboxWrite = hold((path) => path.includes("/thread-outbox/"));
      const sent = app.send("a", "First");
      await outboxWrite.reached;
      // Startup recovery must not take a send of this process for one a kill interrupted.
      await app.handoff.recoverThreadDrafts();
      expect(app.draft().text).toBe("");
      outboxWrite.release();
      await sent;
      await app.settle();
      expect(app.queue()).toHaveLength(1);
      expect(app.draft().text).toBe("");
      expect(phone.files.get(DRAFTS)).not.toContain("First");
    });

    it("leaves one copy in the composer when the outbox write fails", async () => {
      const app = await launch();
      await type(app, "Check the build");
      phone.failWrites = "/thread-outbox/";
      await expect(app.send("a", "Check the build")).rejects.toThrow();
      await app.drafts.mergeComposerDraftContent(THREAD_KEY, {
        text: "Check the build",
        attachments: [],
      });
      await app.kill();

      phone.failWrites = null;
      const reopened = await launch();
      await reopened.open();
      expect(reopened.queue()).toEqual([]);
      expect(reopened.draft().text).toBe("Check the build");
    });
  });

  describe("the order of messages queued offline", () => {
    it("is the order they were sent in, also when the clock moves back between them", async () => {
      const app = await launch();
      await app.send("a", "First", { ...at("12:00"), attachments: [attachment] });
      await app.send("b", "Second", at("09:00"));
      expect(app.texts()).toEqual(["First", "Second"]);
      const reopened = await relaunch(app);
      expect(reopened.texts()).toEqual(["First", "Second"]);
      expect(reopened.queue()[0]?.attachments).toEqual([attachment]);
      await reopened.send("c", "Third", at("08:00"));
      expect(reopened.texts()).toEqual(["First", "Second", "Third"]);
    });

    it("survives signing out and back in", async () => {
      const app = await launch();
      await app.send("a", "First", at("12:00"));
      await app.send("b", "Second", at("09:00"));
      await app.send("c", "Third", at("08:00"));
      await app.settle();
      const { archiveAndClearCloudOutbox } = await import("../../state/thread-outbox-removal");
      await archiveAndClearCloudOutbox("account", new Set([LAPTOP]), [LAPTOP]);
      expect(app.queue()).toEqual([]);
      const reopened = await relaunch(app);
      await reopened.drafts.restoreCloudComposerDrafts("account");
      expect(reopened.texts()).toEqual(["First", "Second", "Third"]);
      const again = await relaunch(reopened);
      expect(again.texts()).toEqual(["First", "Second", "Third"]);
    });

    it("keeps messages an older version saved in their order, ahead of new ones", async () => {
      saveRow(sentMessage("z", "Old second", at("12:05")));
      saveRow(sentMessage("y", "Old first", at("12:00")));
      const app = await launch();
      await app.open();
      await app.send("b", "New", at("09:00"));
      const order = ["Old first", "Old second", "New"];
      expect(app.texts()).toEqual(order);

      // Saving an old message again must not move it behind the ones after it.
      await app.outbox.enqueueThreadOutboxMessage({
        ...app.queue()[0]!,
        text: "Old first, edited",
      });
      expect(app.texts()).toEqual(["Old first, edited", ...order.slice(1)]);
      const reopened = await relaunch(app);
      expect(reopened.texts()).toEqual(["Old first, edited", ...order.slice(1)]);
    });
  });

  describe("a queued message whose thread another device deleted", () => {
    const projectId = ProjectId.make("project");

    it("becomes a listed draft that keeps its text, files and project", async () => {
      saveRow(
        sentMessage("a", "Do not lose this", {
          attachments: [attachment],
          threadProjectId: projectId,
        }),
      );
      const app = await launch();
      await app.deliver();

      expect(app.queue()).toEqual([]);
      const listed = app.listedDrafts();
      expect(listed).toHaveLength(1);
      expect(listed[0]?.draft.text).toContain("Do not lose this");
      expect(listed[0]?.draft.attachments).toEqual([attachment]);
      expect(listed[0]).toMatchObject({ environmentId: LAPTOP, projectId });

      const reopened = await relaunch(app);
      expect(reopened.listedDrafts()).toHaveLength(1);
      expect(reopened.listedDrafts()[0]?.draft.text).toContain("Do not lose this");
    });

    it("is listed without a project when an older version saved it", async () => {
      saveRow(sentMessage("a", "Saved before the update"));
      const app = await launch();
      await app.deliver();
      expect(app.queue()).toEqual([]);
      expect(app.draftTexts()).toEqual(["Saved before the update"]);
    });

    it("is kept once when the app is killed between saving the draft and dropping the message", async () => {
      saveRow(sentMessage("a", "Do not lose this", { threadProjectId: projectId }));
      const app = await launch();
      let diskAtRemoval: Map<string, string> | undefined;
      phone.onDelete = (path) => {
        if (path === rowFile("a")) diskAtRemoval ??= new Map(phone.files);
      };
      await app.deliver();
      await app.kill();
      phone.files.clear();
      for (const [path, contents] of diskAtRemoval!) phone.files.set(path, contents);

      const reopened = await launch();
      await reopened.deliver();
      expect(reopened.queue()).toEqual([]);
      expect(reopened.draftTexts()).toEqual(["Do not lose this"]);
    });

    it("leaves no second copy in the composer after a kill during the send", async () => {
      const app = await launch();
      await type(app, "Do not lose this");
      const draftClear = hold((path) => path.startsWith(DRAFTS) && phone.files.has(rowFile("a")));
      await app.send("a", "Do not lose this", { threadProjectId: projectId });
      void app.drafts.flushComposerDrafts();
      await draftClear.reached;
      await app.kill();

      const reopened = await launch();
      let threadDraftAtRemoval: unknown = "message was not removed";
      phone.onDelete = (path) => {
        if (path === rowFile("a"))
          threadDraftAtRemoval = JSON.parse(phone.files.get(DRAFTS)!).drafts[THREAD_KEY];
      };
      await reopened.deliver();
      expect(threadDraftAtRemoval).toBeUndefined();
      expect(reopened.draftTexts()).toEqual(["Do not lose this"]);
      expect(reopened.draft().text).toBe("");
    });

    it("returns to its composer instead when the thread is only archived", async () => {
      phone.metadata = () => AsyncResult.success({ thread: { title: "Thread", projectId: null } });
      saveRow(sentMessage("a", "Send after unarchive", { threadProjectId: projectId }));
      const app = await launch();
      await app.deliver();
      expect(app.queue()).toEqual([]);
      expect(app.draft().text).toBe("Send after unarchive");
      expect(app.listedDrafts()).toEqual([]);
    });

    it.each(["the computer cannot say", "the thread list has not synchronized"])(
      "stays queued while %s whether the thread exists",
      async (reason) => {
        if (reason === "the computer cannot say")
          phone.metadata = () => AsyncResult.failure(Cause.fail(new Error("Connection lost")));
        else phone.shellStatus = "synchronizing";
        saveRow(sentMessage("a", "Still queued", { threadProjectId: projectId }));
        const app = await launch();
        void app.deliver();
        await app.outbox.threadOutboxManager.load();
        await app.settle();
        expect(app.texts()).toEqual(["Still queued"]);
        expect(app.listedDrafts()).toEqual([]);
      },
    );

    it("drops a standalone command such as /goal clear, which was never draft text", async () => {
      saveRow(sentMessage("a", "/goal clear", { restoreToDraft: false }));
      const app = await launch();
      await app.deliver();
      expect(app.queue()).toEqual([]);
      expect(app.listedDrafts()).toEqual([]);
    });
  });
});
