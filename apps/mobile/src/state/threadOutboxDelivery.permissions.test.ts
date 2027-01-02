import { decodePreparedThreadTurn } from "@t3tools/client-runtime/jones/preparedThreadTurn";
import type { PreparedThreadTurn, StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  DISPATCHER_SLOT_VERSION,
  type DispatcherFailoverOrder,
  type DispatcherSlotState,
} from "@t3tools/contracts/jones/dispatcher";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import { attachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  automaticLaunchNeedsReconciliation,
  queuedThreadDeliveryStatus,
  withIssuedQueuedThreadTurn,
} from "../jones/threadConfiguration/outboxDelivery";
import {
  decodeQueuedThreadMessage,
  threadOutboxRetryDelayMs,
  type QueuedThreadMessage,
} from "./thread-outbox-model";
import type { Preferences } from "../persistence/mobile-preferences";
import { mobilePreferencesAtom } from "./preferences";
import type {
  ComposerDraft,
  ComposerDraftContent,
  ComposerDraftSettingsUpdate,
} from "./use-composer-drafts";

const state = vi.hoisted(() => ({
  draftText: "Keep this draft separate",
  finishOrchestratorSubmission: vi.fn(),
  recoverOrchestratorSubmission: vi.fn(),
  cleanups: [] as Array<() => void>,
  delivery: null as {
    readonly drain: () => void;
    readonly dispose: () => void;
  } | null,
  start: vi.fn(),
  observeAuto: vi.fn(),
  prepareTurn: vi.fn(),
  metadata: vi.fn(),
  runtime: vi.fn(),
  interaction: vi.fn(),
  prepare: vi.fn(),
  checkout: vi.fn(),
  records: new Map<MessageId, string>(),
  beforeWrite: vi.fn<(_message: QueuedThreadMessage) => void>(),
  beforeRemove: vi.fn<(_message: QueuedThreadMessage) => void>(),
  restartManager: null as unknown as () => void,
  removeStoredMessage: vi.fn(async (_message: QueuedThreadMessage) => {}),
  pendingTaskConfirm: vi.fn<(request: { onConfirm: () => void }) => void>(),
  // Delivery runs commands as Effects; tests steer them with the settled results the mocks return.
  command: (Effect: typeof import("effect/Effect"), settle: (input: unknown) => unknown) => ({
    label: "command",
    run: (_registry: unknown, input: unknown) =>
      Effect.promise(
        async () =>
          (await settle(input)) as
            | import("effect/reactivity").AsyncResult.Success<unknown>
            | import("effect/reactivity").AsyncResult.Failure<unknown, Error>,
      ).pipe(
        Effect.flatMap((result) =>
          result._tag === "Failure" ? Effect.failCause(result.cause) : Effect.succeed(result.value),
        ),
      ),
  }),
  modelUnavailable: vi.fn(() => false),
  familyMount: vi.fn(() => () => {}),
  threadShells: null as unknown as Atom.Writable<ReadonlyArray<unknown>>,
  manager: null as unknown as ReturnType<
    typeof import("./thread-outbox-manager").createThreadOutboxManager
  >,
  thread: {
    environmentId: "secondary",
    id: "thread",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    session: null,
    archivedAt: null,
    deletedAt: null,
    delegatedFrom: null,
    workflowRun: null,
    lineage: {},
    source: {},
  },
  config: {
    scratchWorkspaceRoot: undefined as string | undefined,
    shellThreadFamilies: false,
    providers: [{ instanceId: "codex", driver: "codex", models: [] }],
    environment: {
      capabilities: {} as { accountAutoRouting?: boolean; accountAutoRoutingWorktree?: boolean },
    },
  },
}));
vi.mock("../jones/mobileOrchestrator/dispatcherRecoveryStore", () => ({
  retainAcceptedDispatcherRequest: vi.fn(async () => {}),
}));
vi.mock("../jones/mobileOrchestrator/dispatcherSync", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    observedDispatcherSlotAtom: Atom.family((_: EnvironmentId) =>
      Atom.make<DispatcherSlotState | undefined>(undefined).pipe(Atom.keepAlive),
    ),
  };
});
vi.mock("./preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.success({})) };
});
vi.mock("./shell", () => ({ environmentShell: {} }));

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: state.pendingTaskConfirm }));
vi.mock("../features/voice-input/VoiceInputProvider", () => ({ voiceInputAtom: {} }));
vi.mock("./shell", () => ({ environmentShell: {} }));
vi.mock("./session", async () => {
  const { Atom } = await import("effect/reactivity");
  const { appAtomRegistry } = await import("./atom-registry");
  // A session's state is reduced to its grant: read and operate, read only, or neither.
  const sessionStateAtom = Atom.family((_id: string) =>
    Atom.make<boolean | "read">(false).pipe(Atom.keepAlive),
  );
  const sessionHasScope = (granted: boolean | "read", scope: string) =>
    granted === "read"
      ? scope === AuthOrchestrationReadScope
      : granted &&
        (scope === AuthOrchestrationOperateScope || scope === AuthOrchestrationReadScope);
  return {
    environmentSession: { sessionStateAtom },
    sessionHasScope,
    readEnvironmentScope: (environmentId: string, scope: string) =>
      sessionHasScope(appAtomRegistry.get(sessionStateAtom(environmentId)), scope),
  };
});
vi.mock("./projects", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentProjects: { projectsAtom: Atom.make([]) } };
});
vi.mock("./workspace", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    workspaceConnections: {
      environmentsAtom: Atom.make([{ environmentId: "secondary", connectionState: "connected" }]),
    },
  };
});
vi.mock("./server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    serverEnvironment: { configValueAtom: Atom.family((_id: string) => Atom.make(state.config)) },
    environmentServerConfigsAtom: Atom.make(new Map([["secondary", state.config]])),
  };
});
vi.mock("./threads", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  state.threadShells = Atom.make<ReadonlyArray<unknown>>([state.thread]).pipe(Atom.keepAlive);
  return {
    threadEnvironment: {
      // Messages dispatch prepared turns; the preceding /compact still uses startTurn.
      // Both reach the server, so one mock records their relative order.
      startTurn: state.command(Effect, state.start),
      dispatchPreparedTurn: state.command(Effect, state.start),
      prepareTurn: state.command(Effect, state.prepareTurn),
      updateMetadata: state.command(Effect, state.metadata),
      setRuntimeMode: state.command(Effect, state.runtime),
      setInteractionMode: state.command(Effect, state.interaction),
    },
    observeMobileAutomaticLaunch: state.command(Effect, state.observeAuto),
    environmentThreadShells: {
      threadShellsAtom: state.threadShells,
      threadShellAtom: () => Atom.make(null),
    },
    threadFamilies: {
      mount: state.familyMount,
      familyAtom: () => Atom.make(AsyncResult.success({})),
      refresh: vi.fn(),
    },
    environmentThreadDetails: { stateAtom: () => Atom.make(EMPTY_ENVIRONMENT_THREAD_STATE) },
  };
});
vi.mock("./git", async () => ({
  gitEnvironment: {
    preparePullRequestThread: state.command(await import("effect/Effect"), state.checkout),
  },
}));
vi.mock("./orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("../lib/modelOptions", () => ({ isModelSelectionUnavailable: state.modelUnavailable }));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid", randomHex: () => "abcd" }));
vi.mock("../lib/attachmentUpload", () => ({ prepareTurnAttachments: state.prepare }));
vi.mock("./composer-attachment-uploads", () => ({ uploadComposerAttachmentShared: vi.fn() }));
vi.mock("./thread-outbox", async () => {
  const { Atom } = await import("effect/reactivity");
  const { createThreadOutboxManager } = await import("./thread-outbox-manager");
  const { decodeQueuedThreadMessage, encodeQueuedThreadMessage } =
    await import("./thread-outbox-model");
  const { appAtomRegistry } = await import("./atom-registry");
  const newManager = () =>
    createThreadOutboxManager({
      registry: appAtomRegistry,
      storage: {
        load: async () => ({
          messages: Array.from(state.records.values(), (record) =>
            decodeQueuedThreadMessage(JSON.parse(record)),
          ),
          errors: [],
        }),
        write: async (message) => {
          state.beforeWrite(message);
          state.records.set(message.messageId, JSON.stringify(encodeQueuedThreadMessage(message)));
        },
        remove: async (message) => {
          state.beforeRemove(message);
          await state.removeStoredMessage(message);
          state.records.delete(message.messageId);
        },
      },
    });
  state.manager = newManager();
  const managerAtom = Atom.make(state.manager).pipe(Atom.keepAlive);
  state.restartManager = () => {
    state.manager = newManager();
    appAtomRegistry.set(managerAtom, state.manager);
  };
  return {
    threadOutboxManager: {
      queuedMessagesByThreadKeyAtom: Atom.make((get) =>
        get(get(managerAtom).queuedMessagesByThreadKeyAtom),
      ),
      load: () => state.manager.load(),
    },
    threadOutboxRevision: (id: MessageId) => state.manager.revisionOf(id),
    confirmThreadOutboxMessageQueued: (message: QueuedThreadMessage) =>
      state.manager.confirmQueued(message),
    updateThreadOutboxMessage: (message: QueuedThreadMessage, revision?: number) =>
      state.manager.update(message, revision),
    modifyThreadOutboxMessage: (...args: Parameters<typeof state.manager.modify>) =>
      state.manager.modify(...args),
  };
});
vi.mock("./thread-outbox-removal", () => ({
  removeThreadOutboxMessage: async (...args: Parameters<typeof state.manager.remove>) =>
    (await state.manager.remove(...args)) !== null,
}));
vi.mock("./use-thread-outbox", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await importOriginal<typeof import("./use-thread-outbox")>()),
    threadOutboxShellStatusesAtom: Atom.make(new Map([["secondary", "live"]])),
  };
});
vi.mock("./use-composer-drafts", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    cloudOutboxArchiveFencesAtom: Atom.make<ReadonlyMap<EnvironmentId, ReadonlyArray<never>>>(
      new Map(),
    ).pipe(Atom.keepAlive),
    composerDraftsAtom: Atom.make({}),
    removeDeliveredCloudQueuedMessage: async () => {},
    appendComposerDraftAttachments: vi.fn(),
    raiseLastPictureNumber: vi.fn(),
    finishOrchestratorSubmission: state.finishOrchestratorSubmission,
    clearComposerDraft: vi.fn(),
    clearComposerDraftContent: vi.fn(),
    flushComposerDrafts: vi.fn(async () => {}),
    recoverOrchestratorSubmission: state.recoverOrchestratorSubmission,
    getComposerDraftSnapshot: vi.fn(() => ({ text: state.draftText, attachments: [] })),
    mergeComposerDraftContent: vi.fn(
      async (
        _key: string,
        content: ComposerDraftContent,
        options?: { readonly onMerged?: (draft: ComposerDraft) => void },
      ) => {
        state.draftText += `\n${content.text}`;
        options?.onMerged?.({ text: state.draftText, attachments: content.attachments });
        return { skippedAttachmentCount: 0 };
      },
    ),
    replaceComposerDraftAttachments: vi.fn(),
    scheduleUnusedComposerAttachmentCleanup: vi.fn(),
    setFreshSessionPending: vi.fn(),
    undoComposerDraftMerge: vi.fn(),
    updateComposerDraftSettings: vi.fn(
      (_key: string, settings: Partial<ComposerDraftSettingsUpdate>) => ({
        text: state.draftText,
        attachments: [],
        ...settings,
      }),
    ),
    waitForComposerDraftsLoaded: vi.fn(async () => {}),
  };
});

import { usePendingTaskListActions } from "../features/home/usePendingTaskListActions";
import { appAtomRegistry } from "./atom-registry";
import { environmentServerConfigsAtom } from "./server";
import { buildPendingNewTasks } from "./pending-new-tasks-model";
import { environmentSession } from "./session";
import {
  dispatchingQueuedMessageIdsAtom,
  editingQueuedMessageIdsAtom,
  threadOutboxShellStatusesAtom,
  retryingQueuedMessageIdsAtom,
} from "./use-thread-outbox";

const sendingMessageIds = () => Object.keys(appAtomRegistry.get(dispatchingQueuedMessageIdsAtom));
import { threadComposerErrorsAtom } from "./thread-composer-error";
import { createThreadOutboxDelivery } from "./threadOutboxDelivery";
import { pendingThreadCreationOutcomesAtom } from "./pending-thread-creation";
import { cloudOutboxArchiveFencesAtom } from "./use-composer-drafts";
import { editPendingThreadMessage } from "./edit-pending-thread-message";
import { workspaceConnections } from "./workspace";
import { orchestratorRequest } from "../jones/mobileOrchestrator/draft";
import { dispatcherOutboxFallbacksAtom } from "../jones/mobileOrchestrator/dispatcherOutboxFallbacks";
import { observedDispatcherSlotAtom } from "../jones/mobileOrchestrator/dispatcherSync";
import {
  dispatcherHostOrder,
  resolveDispatcherHost,
} from "../jones/mobileOrchestrator/dispatcherFailover";
import { syncDispatcherFailoverOrder } from "@t3tools/shared/dispatcherFailoverOrder";

const message = (overrides: Partial<QueuedThreadMessage> = {}): QueuedThreadMessage => ({
  environmentId: EnvironmentId.make("secondary"),
  threadId: ThreadId.make("thread"),
  commandId: CommandId.make("command"),
  messageId: MessageId.make("message"),
  text: "Keep this queued",
  issuance: { state: "unissued" },
  attachments: [],
  createdAt: "2026-09-05T00:00:00.000Z",
  ...overrides,
});
const remaining = () =>
  Object.values(appAtomRegistry.get(state.manager.queuedMessagesByThreadKeyAtom)).flat();
const environments = workspaceConnections.environmentsAtom as unknown as Atom.Writable<
  ReadonlyArray<{ environmentId: string; connectionState: string }>
>;

/** Opens a queued task's Delete confirmation from the pending task list and returns its Delete action. */
function openDeleteConfirmation(queued: QueuedThreadMessage): () => void {
  const [task] = buildPendingNewTasks({
    queuedMessages: [queued],
    drafts: {},
    sendGate: {
      connectedEnvironmentIds: new Set(),
      operableEnvironmentIds: new Set(),
      automaticAccountEnvironmentIds: new Set(),
      shellStatuses: new Map(),
      retryingMessageIds: {},
      heldMessageIds: {},
    },
  });
  if (!task) throw new Error("Missing pending task");
  function PendingTaskActions() {
    usePendingTaskListActions(() => {}).confirmDeletePendingTask(task!);
    return null;
  }
  renderToStaticMarkup(createElement(PendingTaskActions));
  const confirmDeletion = state.pendingTaskConfirm.mock.lastCall?.[0].onConfirm;
  if (!confirmDeletion) throw new Error("Missing confirmation action");
  return confirmDeletion;
}

function savedMessage(messageId: MessageId): QueuedThreadMessage {
  const record = state.records.get(messageId);
  if (record === undefined) throw new Error(`No saved message: ${messageId}`);
  return decodeQueuedThreadMessage(JSON.parse(record));
}

function setOperateGrant(environmentId: string, granted: boolean | "read"): void {
  // The mocked session atom holds the grant itself (see the ./session mock).
  const sessionAtom = environmentSession.sessionStateAtom(EnvironmentId.make(environmentId));
  appAtomRegistry.set(sessionAtom as unknown as Atom.Writable<boolean | "read">, granted);
}

function runDrain() {
  const settled = Promise.withResolvers<void>();
  const release = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
    if (Object.keys(ids).length === 0) settled.resolve();
  });
  startDelivery();
  return settled.promise.finally(release);
}

/** Starts the service once per test; later calls run another drain pass. */
function startDelivery(): void {
  if (state.delivery !== null) {
    state.delivery.drain();
    return;
  }
  const delivery = createThreadOutboxDelivery(dispatcherOutboxFallbacksAtom);
  state.delivery = delivery;
  state.cleanups.push(() => {
    delivery.dispose();
    state.delivery = null;
  });
}

function dispatcherOutage() {
  const laptop = EnvironmentId.make("primary");
  const mini = EnvironmentId.make("secondary");
  const vps = EnvironmentId.make("tertiary");
  const threadId = ThreadId.make("thread");
  const at = "2026-12-07T00:00:00Z";
  const slot: DispatcherSlotState = {
    slot: "primary",
    status: "ready",
    revision: 1,
    previousThreadId: null,
    modelSummary: null,
    binding: { threadId, projectId: ProjectId.make("project"), threadCreatedAt: at, updatedAt: at },
  };
  const set = <A>(atom: Atom.Atom<A>, value: A) => {
    const writable = atom as Atom.Writable<A>;
    const previous = appAtomRegistry.get(atom);
    appAtomRegistry.set(writable, value);
    state.cleanups.push(() => appAtomRegistry.set(writable, previous));
  };
  const connections = workspaceConnections.environmentsAtom;
  const connection = (
    environmentId: EnvironmentId,
    connectionState: "offline" | "connected",
  ): Atom.Type<typeof connections>[number] => ({
    environmentId,
    environmentLabel: environmentId,
    displayUrl: "",
    isRelayManaged: false,
    isEnabled: true,
    isPinned: false,
    connectionState,
    connectionError: null,
    connectionErrorTraceId: null,
  });
  const routes = (miniConnected: boolean) => [
    connection(laptop, "offline"),
    connection(mini, miniConnected ? "connected" : "offline"),
    connection(vps, "connected"),
  ];
  const config = {
    ...state.config,
    environment: { capabilities: { dispatcherSlotVersion: DISPATCHER_SLOT_VERSION } },
  } as unknown as ServerConfig;
  set(connections, routes(true));
  set(
    environmentServerConfigsAtom,
    new Map([
      [mini, config],
      [vps, config],
    ]),
  );
  set(
    threadOutboxShellStatusesAtom,
    new Map([
      [mini, "live"],
      [vps, "live"],
    ]),
  );
  set(observedDispatcherSlotAtom(mini), slot);
  set(observedDispatcherSlotAtom(vps), slot);
  appAtomRegistry.set(state.threadShells, [state.thread, { ...state.thread, environmentId: vps }]);
  setOperateGrant(mini, true);
  setOperateGrant(vps, true);
  return {
    laptop,
    mini,
    takeMiniOffline: () =>
      appAtomRegistry.set(
        connections as Atom.Writable<Atom.Type<typeof connections>>,
        routes(false),
      ),
    request: message({
      environmentId: laptop,
      threadId: ThreadId.make("laptop-dispatcher"),
      fromOrchestrator: true,
      dispatcherSlotRequest: true,
      text: orchestratorRequest("Route this", "command"),
    }),
  };
}

beforeEach(() => {
  setOperateGrant("primary", true);
  setOperateGrant("secondary", false);
  state.draftText = "Keep this draft separate";
  state.finishOrchestratorSubmission.mockClear();
  state.recoverOrchestratorSubmission.mockClear();
  state.config.shellThreadFamilies = false;
  delete state.config.environment.capabilities.accountAutoRouting;
  delete state.config.environment.capabilities.accountAutoRoutingWorktree;
  state.config.scratchWorkspaceRoot = undefined;
  appAtomRegistry.set(threadComposerErrorsAtom, {});
  appAtomRegistry.set(pendingThreadCreationOutcomesAtom, {});
  state.modelUnavailable.mockReset().mockReturnValue(false);
  state.familyMount.mockReset().mockReturnValue(() => {});
  appAtomRegistry.set(state.threadShells, [state.thread]);
  state.records.clear();
  state.beforeWrite.mockReset();
  state.beforeRemove.mockReset();
  state.restartManager();
  appAtomRegistry.set(cloudOutboxArchiveFencesAtom, new Map());
  appAtomRegistry.set(dispatchingQueuedMessageIdsAtom, {});
  appAtomRegistry.set(editingQueuedMessageIdsAtom, {});
  appAtomRegistry.set(pendingThreadCreationOutcomesAtom, {});
  for (const command of [
    state.start,
    state.observeAuto,
    state.metadata,
    state.runtime,
    state.interaction,
    state.checkout,
  ]) {
    command.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  }
  state.start.mockResolvedValue(AsyncResult.success({}));
  state.prepareTurn
    .mockReset()
    .mockImplementation(async ({ input }: { input: StartThreadTurnInput }) => {
      const creation = input.bootstrap?.createThread;
      const worktree = input.bootstrap?.prepareWorktree;
      const prepared = decodePreparedThreadTurn(
        creation
          ? {
              method: ORCHESTRATION_V2_WS_METHODS.launchThread,
              payload: {
                commandId: input.commandId,
                threadId: input.threadId,
                projectId: creation.projectId,
                title: input.titleSeed ?? creation.title,
                generateTitle: true,
                modelSelection: input.modelSelection ?? creation.modelSelection,
                ...(input.accountRouting === undefined
                  ? {}
                  : { accountRouting: input.accountRouting }),
                runtimeMode: input.runtimeMode,
                interactionMode: input.interactionMode,
                creationSource: "mobile",
                workspaceStrategy:
                  worktree !== undefined
                    ? {
                        type: "worktree",
                        ...(worktree.baseBranch === undefined
                          ? {}
                          : { baseRef: worktree.baseBranch }),
                        ...(worktree.branch === undefined ? {} : { branch: worktree.branch }),
                        ...(worktree.baseFreshness === undefined
                          ? {}
                          : { baseFreshness: worktree.baseFreshness }),
                        ...(worktree.startFromOrigin === undefined
                          ? {}
                          : { startFromOrigin: worktree.startFromOrigin }),
                        ...(worktree.repositories === undefined
                          ? {}
                          : { repositories: worktree.repositories }),
                      }
                    : creation.worktreePath
                      ? {
                          type: "existing_worktree",
                          worktreePath: creation.worktreePath,
                          ...(creation.branch === null ? {} : { branch: creation.branch }),
                        }
                      : { type: "root" },
                initialMessage: {
                  messageId: input.message.messageId,
                  text: input.message.text,
                  ...(input.message.context === undefined
                    ? {}
                    : { context: input.message.context }),
                  attachments: input.message.attachments,
                },
              },
            }
          : {
              method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
              payload: {
                type: "message.dispatch",
                commandId: input.commandId,
                threadId: input.threadId,
                messageId: input.message.messageId,
                text: input.message.text,
                ...(input.message.context === undefined ? {} : { context: input.message.context }),
                attachments: input.message.attachments,
                createdBy: "user",
                creationSource: "mobile",
                modelSelection: input.modelSelection,
                ...(input.modelSelectionExplicit === undefined
                  ? {}
                  : { modelSelectionExplicit: input.modelSelectionExplicit }),
                dispatchMode: {
                  type: input.dispatchMode === "queue" ? "queue_after_active" : "start_immediately",
                },
              },
            },
      );
      return AsyncResult.success(prepared);
    });
  state.prepare.mockReset().mockImplementation(({ attachments }) =>
    Effect.succeed({
      status: "ready",
      attachments: [],
      draftAttachments: attachments,
      pendingAttachmentIds: [],
    }),
  );
});

describe("automatic account launches", () => {
  const automaticTask = () =>
    message({
      threadId: ThreadId.make("auto-thread"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      accountRouting: { mode: "auto" },
      creation: {
        projectId: ProjectId.make("project"),
        projectCwd: "/repo",
        workspaceMode: "local",
        branch: null,
        worktreePath: null,
      },
    });

  it("sends a connected new task with Auto and its exact representative model and options", async () => {
    setOperateGrant("secondary", true);
    state.config.environment.capabilities.accountAutoRouting = true;
    const queued = automaticTask();
    await state.manager.enqueue(queued);
    await runDrain();
    expect(state.start).toHaveBeenCalledExactlyOnceWith({
      environmentId: queued.environmentId,
      input: {
        method: ORCHESTRATION_V2_WS_METHODS.launchThread,
        payload: expect.objectContaining({
          accountRouting: { mode: "auto" },
          modelSelection: queued.modelSelection,
          commandId: queued.commandId,
        }),
      },
    });
    expect(state.observeAuto).not.toHaveBeenCalled();
    expect(remaining()).toEqual([]);
  });

  it("leaves a new task unissued with an actionable reason on an older server", async () => {
    setOperateGrant("secondary", true);
    const queued = automaticTask();
    await state.manager.enqueue(queued);
    const visible = Promise.withResolvers<string>();
    const unsubscribe = appAtomRegistry.subscribe(threadComposerErrorsAtom, (errors) => {
      const error = errors["secondary:auto-thread"];
      if (error) visible.resolve(error.message);
    });
    startDelivery();
    await expect(visible.promise.finally(unsubscribe)).resolves.toContain(
      "Update the destination server",
    );
    expect(state.prepare).not.toHaveBeenCalled();
    expect(state.prepareTurn).not.toHaveBeenCalled();
    expect(state.start).not.toHaveBeenCalled();
    expect(savedMessage(queued.messageId)).toEqual(queued);
    expect(automaticLaunchNeedsReconciliation(savedMessage(queued.messageId))).toBe(false);
  });

  it("sends one ordinary worktree with Auto on a capable destination", async () => {
    setOperateGrant("secondary", true);
    state.config.environment.capabilities.accountAutoRouting = true;
    state.config.environment.capabilities.accountAutoRoutingWorktree = true;
    const task = automaticTask();
    await state.manager.enqueue({
      ...task,
      creation: { ...task.creation!, workspaceMode: "worktree", branch: "feature" },
    });
    await runDrain();
    expect(state.checkout).not.toHaveBeenCalled();
    expect(state.start).toHaveBeenCalledExactlyOnceWith({
      environmentId: task.environmentId,
      input: {
        method: ORCHESTRATION_V2_WS_METHODS.launchThread,
        payload: expect.objectContaining({
          accountRouting: { mode: "auto" },
          commandId: task.commandId,
          workspaceStrategy: expect.objectContaining({ type: "worktree", baseRef: "feature" }),
        }),
      },
    });
    expect(remaining()).toEqual([]);
  });

  it.each(["older server", "pull request", "Scratch"])(
    "returns an unissued Auto workspace request before attachments or checkout (%s)",
    async (scenario) => {
      const pullRequestReference =
        scenario === "pull request" ? "https://github.com/example/project/pull/7" : undefined;
      if (scenario !== "older server")
        state.config.environment.capabilities.accountAutoRoutingWorktree = true;
      if (scenario === "Scratch") state.config.scratchWorkspaceRoot = "/repo";
      setOperateGrant("secondary", true);
      state.config.environment.capabilities.accountAutoRouting = true;
      const task = automaticTask();
      const queued = {
        ...task,
        creation: {
          ...task.creation!,
          workspaceMode: "worktree",
          branch: "feature",
          ...(pullRequestReference === undefined ? {} : { pullRequestReference }),
        },
      } satisfies QueuedThreadMessage;
      await state.manager.enqueue(queued);
      await runDrain();
      expect(state.prepare).not.toHaveBeenCalled();
      expect(state.checkout).not.toHaveBeenCalled();
      expect(state.prepareTurn).not.toHaveBeenCalled();
      expect(state.start).not.toHaveBeenCalled();
      expect(remaining()).toEqual([]);
      expect(
        appAtomRegistry.get(pendingThreadCreationOutcomesAtom)["secondary:auto-thread"],
      ).toMatchObject({
        kind: "failed",
        reason: expect.stringContaining("Automatic account selection"),
      });
    },
  );

  it("fences Auto issuance when cloud sign-out starts during launch preparation", async () => {
    setOperateGrant("secondary", true);
    state.config.environment.capabilities.accountAutoRouting = true;
    const queued = automaticTask();
    await state.manager.enqueue(queued);
    const preparing = Promise.withResolvers<void>();
    const resumePreparation = Promise.withResolvers<void>();
    const prepare = state.prepareTurn.getMockImplementation()!;
    state.prepareTurn.mockImplementationOnce(async (input) => {
      preparing.resolve();
      await resumePreparation.promise;
      return prepare(input);
    });

    const drained = runDrain();
    await preparing.promise;
    appAtomRegistry.set(cloudOutboxArchiveFencesAtom, new Map([[queued.environmentId, []]]));
    resumePreparation.resolve();
    await drained;

    expect(state.start).not.toHaveBeenCalled();
    expect(state.beforeWrite).toHaveBeenCalledExactlyOnceWith(queued);
    expect(savedMessage(queued.messageId)).toEqual(queued);
  });

  it.each([undefined, 27])(
    "observes the original launch without resending after capability loss (sequence %s)",
    async (sequence) => {
      setOperateGrant("secondary", true);
      state.config.environment.capabilities.accountAutoRouting = true;
      const queued = automaticTask();
      await state.manager.enqueue(queued);
      state.beforeWrite.mockImplementation((next) => {
        if (next.issuance?.state === "issued") {
          delete state.config.environment.capabilities.accountAutoRouting;
        }
      });
      state.observeAuto.mockResolvedValue(AsyncResult.success(sequence));
      await runDrain();

      expect(state.prepareTurn).toHaveBeenCalledWith({
        environmentId: queued.environmentId,
        input: expect.objectContaining({
          accountRouting: { mode: "auto" },
          serverSupportsAccountAutoRouting: true,
          modelSelection: queued.modelSelection,
        }),
      });
      expect(state.observeAuto).toHaveBeenCalledExactlyOnceWith({
        environmentId: queued.environmentId,
        input: {
          method: ORCHESTRATION_V2_WS_METHODS.launchThread,
          payload: expect.objectContaining({
            commandId: queued.commandId,
            threadId: queued.threadId,
            accountRouting: { mode: "auto" },
            modelSelection: queued.modelSelection,
            initialMessage: expect.objectContaining({ messageId: queued.messageId }),
          }),
        },
      });
      expect(state.start).not.toHaveBeenCalled();
      if (sequence === undefined) {
        expect(automaticLaunchNeedsReconciliation(savedMessage(queued.messageId))).toBe(true);
        expect(savedMessage(queued.messageId)).toMatchObject({
          accountRouting: { mode: "auto" },
          issuance: { state: "issued" },
        });
        expect(
          appAtomRegistry.get(threadComposerErrorsAtom)["secondary:auto-thread"]?.message,
        ).toContain("verify this task's original launch");
      } else {
        expect(remaining()).toEqual([]);
        expect(state.records.has(queued.messageId)).toBe(false);
      }
    },
  );
});

describe("queued PR checkout", () => {
  const queuedPullRequest = () =>
    message({
      threadId: ThreadId.make("new-pr-thread"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      creation: {
        projectId: ProjectId.make("project"),
        projectCwd: "/repo",
        workspaceMode: "worktree",
        branch: "fork/feature",
        worktreePath: null,
        pullRequestReference: "https://github.com/acme/repo/pull/123",
      },
    });
  const preparedCheckout = {
    branch: "pr-123",
    worktreePath: "/repo/.t3/worktrees/pr-123",
    isOnPullRequestHead: true,
  };

  it("waits for the provider's PR checkout and launches in that worktree", async () => {
    setOperateGrant("secondary", true);
    await state.manager.enqueue(queuedPullRequest());
    const started = Promise.withResolvers<void>();
    const checkout =
      Promise.withResolvers<AsyncResult.AsyncResult<typeof preparedCheckout, Error>>();
    state.checkout.mockImplementationOnce(() => {
      started.resolve();
      return checkout.promise;
    });
    const drained = runDrain();
    await started.promise;
    expect(state.start).not.toHaveBeenCalled();
    expect(state.checkout).toHaveBeenCalledWith({
      environmentId: "secondary",
      input: { cwd: "/repo", reference: "https://github.com/acme/repo/pull/123", mode: "worktree" },
    });
    checkout.resolve(AsyncResult.success(preparedCheckout));
    await drained;
    expect(state.start).toHaveBeenCalledOnce();
    const bootstrap = state.prepareTurn.mock.calls[0]?.[0].input.bootstrap;
    expect(bootstrap.createThread).toMatchObject({
      branch: "pr-123",
      worktreePath: preparedCheckout.worktreePath,
    });
    expect(bootstrap.prepareWorktree).toBeUndefined();
    expect(remaining()).toEqual([]);
  });

  it("keeps the PR source queued on a transport failure without starting the agent", async () => {
    setOperateGrant("secondary", true);
    const queued = queuedPullRequest();
    await state.manager.enqueue(queued);
    state.checkout.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Socket is not connected"))),
    );
    await runDrain();
    expect(state.start).not.toHaveBeenCalled();
    expect(remaining()).toEqual([queued]);
  });

  it("does not deliver a pending PR task deleted while checkout is running", async () => {
    const queued = queuedPullRequest();
    const connected = [{ environmentId: "secondary", connectionState: "connected" }];
    appAtomRegistry.set(environments, [
      { environmentId: "secondary", connectionState: "disconnected" },
    ]);
    state.cleanups.push(() => appAtomRegistry.set(environments, connected));
    setOperateGrant("secondary", true);
    await state.manager.enqueue(queued);
    const checkoutStarted = Promise.withResolvers<void>();
    const checkout =
      Promise.withResolvers<AsyncResult.AsyncResult<typeof preparedCheckout, Error>>();
    state.checkout.mockImplementationOnce(() => {
      checkoutStarted.resolve();
      return checkout.promise;
    });
    const removalStarted = Promise.withResolvers<void>();
    const removal = Promise.withResolvers<void>();
    state.removeStoredMessage.mockImplementationOnce(() => {
      removalStarted.resolve();
      return removal.promise;
    });
    const drained = runDrain();
    appAtomRegistry.set(environments, connected);
    await checkoutStarted.promise;
    openDeleteConfirmation(queued)();
    const removed = Promise.withResolvers<void>();
    const unsubscribe = appAtomRegistry.subscribe(editingQueuedMessageIdsAtom, (ids) => {
      if (!ids[queued.messageId]) removed.resolve();
    });
    await removalStarted.promise;
    checkout.resolve(AsyncResult.success(preparedCheckout));
    await drained;
    removal.resolve();
    await removed.promise.finally(unsubscribe);

    expect(remaining()).toEqual([]);
    const outcomes = appAtomRegistry.get(pendingThreadCreationOutcomesAtom);
    expect(
      Object.values(outcomes).find(({ message }) => message.messageId === queued.messageId)?.kind,
    ).toBeUndefined();
  });
});
afterEach(() => {
  state.cleanups.splice(0).forEach((cleanup) => cleanup());
});

describe("queued task operation access", () => {
  it("parks a connected read-only target, then delivers its unchanged queue after a grant", async () => {
    const queued = message();
    await state.manager.enqueue(queued);
    startDelivery();
    expect(state.start).not.toHaveBeenCalled();
    expect(state.prepare).not.toHaveBeenCalled();
    expect(remaining()).toEqual([queued]);
    setOperateGrant("secondary", true);
    await runDrain();
    expect(state.start).toHaveBeenCalledOnce();
    expect(remaining()).toEqual([]);
  });

  it("backs off instead of redelivering at once when a delivery hits a defect", async () => {
    setOperateGrant("secondary", true);
    const queued = message();
    await state.manager.enqueue(queued);
    // Awaited steps catch their own failures, so a defect in the delivery's own code is what
    // rejects a delivery.
    state.modelUnavailable.mockImplementationOnce(() => {
      throw new TypeError("Cannot read properties of undefined");
    });
    await runDrain();
    expect(state.modelUnavailable).toHaveBeenCalledOnce();
    expect(state.prepare).not.toHaveBeenCalled();
    expect(state.start).not.toHaveBeenCalled();
    expect(sendingMessageIds()).toEqual([]);
    expect(remaining()).toEqual([queued]);
  });

  it.each([false, true])(
    "holds the original dispatcher row while its shell is missing (families: %s)",
    async (hasFamilies) => {
      setOperateGrant("secondary", true);
      state.config.shellThreadFamilies = hasFamilies;
      appAtomRegistry.set(state.threadShells, []);
      const queued = message({
        fromOrchestrator: true,
        text: orchestratorRequest("Find the thread handling the iOS build", "command"),
      });
      await state.manager.enqueue(queued);
      startDelivery();

      expect(state.familyMount).toHaveBeenCalledTimes(hasFamilies ? 1 : 0);
      expect(state.recoverOrchestratorSubmission).not.toHaveBeenCalled();
      expect(state.start).not.toHaveBeenCalled();
      expect(remaining()).toEqual([expect.objectContaining(queued)]);
    },
  );

  it("dispatches exactly once to Mini while Laptop is offline and reconciles Mini's order", async () => {
    const laptop = EnvironmentId.make("primary");
    const mini = EnvironmentId.make("secondary");
    const miniThread = ThreadId.make("thread");
    const updatedAt = "2026-12-07T00:00:00Z";
    const miniSlot: DispatcherSlotState = {
      slot: "primary",
      revision: 1,
      status: "ready",
      previousThreadId: null,
      modelSummary: null,
      binding: {
        threadId: miniThread,
        projectId: ProjectId.make("mini-project"),
        updatedAt,
        threadCreatedAt: updatedAt,
      },
    };
    let cache: DispatcherFailoverOrder | null = {
      environmentIds: [laptop, mini],
      revision: 2,
      updatedAt,
    };
    const miniOrder = { environmentIds: [mini, laptop], revision: 2, updatedAt };
    const observation = Promise.withResolvers<DispatcherFailoverOrder>();
    const readMini = vi.fn(() => observation.promise);
    const sync = syncDispatcherFailoverOrder(
      [{ read: readMini }],
      async (merge) => (cache = merge(cache)),
      new AbortController().signal,
    );
    setOperateGrant(mini, true);
    const target = resolveDispatcherHost(
      [
        { environmentId: laptop, reachable: false, supported: true },
        { environmentId: mini, reachable: true, supported: true, slot: miniSlot },
      ],
      dispatcherHostOrder(cache.environmentIds, undefined, [mini]),
      undefined,
    ).target;
    expect(target).toEqual({ environmentId: mini, threadId: miniThread });
    const request = message({
      ...target!,
      fromOrchestrator: true,
      text: orchestratorRequest("Route this", "command"),
    });
    await state.manager.enqueue(request);
    await runDrain();
    expect(remaining()).toEqual([]);
    expect(state.start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        environmentId: mini,
        input: expect.objectContaining({
          payload: expect.objectContaining({
            threadId: miniThread,
            messageId: request.messageId,
            commandId: request.commandId,
          }),
        }),
      }),
    );
    observation.resolve(miniOrder);
    await sync;
    expect(cache).toEqual(miniOrder);
    expect(readMini).toHaveBeenCalledOnce();
  });

  it("keeps the original Laptop command and message after sleep interrupts a send, even with Mini reachable", async () => {
    const laptop = EnvironmentId.make("secondary");
    const mini = EnvironmentId.make("primary");
    const connected = [
      { environmentId: laptop, connectionState: "connected" },
      { environmentId: mini, connectionState: "connected" },
    ];
    state.cleanups.push(() => appAtomRegistry.set(environments, connected.slice(0, 1)));
    appAtomRegistry.set(environments, connected);
    setOperateGrant(laptop, true);
    const request = message({
      fromOrchestrator: true,
      dispatcherSlotRequest: true,
      text: orchestratorRequest("Route this", "command"),
    });
    await state.manager.enqueue(request);
    state.start.mockImplementationOnce(async () => {
      appAtomRegistry.set(environments, connected.slice(1));
      return AsyncResult.failure(Cause.fail(new Error("Reply lost as Laptop went to sleep")));
    });
    await runDrain();
    const pinned = savedMessage(request.messageId);
    expect(queuedThreadDeliveryStatus(pinned)).toBe("unknown");
    expect(pinned).toMatchObject({
      environmentId: laptop,
      commandId: request.commandId,
      messageId: request.messageId,
      issuance: { state: "issued", prepared: state.start.mock.calls[0]![0].input },
    });
    state.delivery!.drain();
    expect(state.start).toHaveBeenCalledTimes(1);
    expect(remaining()).toEqual([pinned]);
  });

  it("durably retargets the unissued slot request before dispatching once to Mini", async () => {
    const { request, laptop, mini } = dispatcherOutage();
    await state.manager.enqueue(request);
    const removed = Promise.withResolvers<void>();
    const unsubscribe = appAtomRegistry.subscribe(
      state.manager.queuedMessagesByThreadKeyAtom,
      () => {
        if (remaining().length === 0) removed.resolve();
      },
    );
    let recordedAtDispatch: QueuedThreadMessage | undefined;
    state.start.mockImplementationOnce(async () => {
      recordedAtDispatch = savedMessage(request.messageId);
      return AsyncResult.success({});
    });
    startDelivery();
    await removed.promise.finally(unsubscribe);
    expect(recordedAtDispatch).toMatchObject({
      environmentId: mini,
      threadId: state.thread.id,
      commandId: request.commandId,
      issuance: { state: "issued" },
      reroutedFrom: { environmentId: laptop, threadId: request.threadId, at: expect.any(String) },
    });
    expect(remaining()).toEqual([]);
    expect(state.start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        environmentId: mini,
        input: expect.objectContaining({
          payload: expect.objectContaining({
            threadId: state.thread.id,
            commandId: request.commandId,
            messageId: request.messageId,
          }),
        }),
      }),
    );
    expect(
      state.beforeWrite.mock.calls.filter(
        ([row]) => row.reroutedFrom && row.issuance?.state === "unissued",
      ),
    ).toHaveLength(1);
  });

  it.each([false, true])(
    "retries removal of an accepted reroute without resending or blocking the next message (restart: %s)",
    async (restart) => {
      const { request, mini } = dispatcherOutage();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      state.cleanups.push(() => vi.useRealTimers());
      await state.manager.enqueue(request);
      state.removeStoredMessage.mockRejectedValueOnce(new Error("Disk unavailable"));
      const backingOff = Promise.withResolvers<void>();
      const release = appAtomRegistry.subscribe(retryingQueuedMessageIdsAtom, (ids) => {
        if (ids[request.messageId]) backingOff.resolve();
      });
      const beforeDelivery = state.cleanups.length;
      startDelivery();
      await backingOff.promise.finally(release);

      const accepted = savedMessage(request.messageId);
      expect(accepted.environmentId).toBe(mini);
      expect(queuedThreadDeliveryStatus(accepted)).toBe("accepted");
      expect(sendingMessageIds()).toEqual([request.messageId]);
      expect(await editPendingThreadMessage(accepted)).toBe(false);
      const next = message({
        commandId: CommandId.make("next"),
        messageId: MessageId.make("next"),
        createdAt: "2026-12-08T00:00:00.000Z",
      });
      await state.manager.enqueue(next);
      expect(state.start).toHaveBeenCalledOnce();

      if (restart) {
        state.cleanups.splice(beforeDelivery).forEach((dispose) => dispose());
        appAtomRegistry.set(dispatchingQueuedMessageIdsAtom, {});
        state.restartManager();
        expect(await state.manager.load()).toBe(true);
      }
      const drained = Promise.withResolvers<void>();
      const stop = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
        if (!ids[next.messageId] && remaining().length === 0) drained.resolve();
      });
      if (restart) startDelivery();
      else vi.advanceTimersByTime(threadOutboxRetryDelayMs(1));
      await drained.promise.finally(stop);
      expect(state.start.mock.calls.map(([call]) => call.input.payload.commandId)).toEqual([
        request.commandId,
        next.commandId,
      ]);
      expect(remaining()).toEqual([]);
      expect(state.records.size).toBe(0);
      expect(sendingMessageIds()).toEqual([]);
    },
  );

  it("keeps older slot requests pinned during an override and resumes fallback after clearing it", async () => {
    const { request, mini } = dispatcherOutage();
    const preferences = mobilePreferencesAtom as Atom.Writable<
      AsyncResult.AsyncResult<Preferences>
    >;
    const previous = appAtomRegistry.get(preferences);
    state.cleanups.push(() => appAtomRegistry.set(preferences, previous));
    appAtomRegistry.set(
      preferences,
      AsyncResult.success({
        manualThreadOverride: {
          environmentId: mini,
          threadId: state.thread.id,
          enabledAt: request.createdAt,
        },
      }),
    );
    expect(appAtomRegistry.get(dispatcherOutboxFallbacksAtom)).toBeNull();
    await state.manager.enqueue(request);
    startDelivery();
    expect(savedMessage(request.messageId)).toMatchObject({ environmentId: request.environmentId });
    expect(state.start).not.toHaveBeenCalled();

    const removed = Promise.withResolvers<void>();
    const unsubscribe = appAtomRegistry.subscribe(
      state.manager.queuedMessagesByThreadKeyAtom,
      () => {
        if (remaining().length === 0) removed.resolve();
      },
    );
    appAtomRegistry.set(preferences, AsyncResult.success({}));
    await removed.promise.finally(unsubscribe);
    expect(state.start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ environmentId: mini }),
    );
  });

  it("skips a read-only fallback and reroutes to the next host that can send", async () => {
    const { request, laptop } = dispatcherOutage();
    const vps = EnvironmentId.make("tertiary");
    setOperateGrant("secondary", "read");
    // The fallback list itself offers only hosts that can accept the send.
    expect([...appAtomRegistry.get(dispatcherOutboxFallbacksAtom)!.readyHosts.keys()]).toEqual([
      vps,
    ]);
    await state.manager.enqueue(request);
    const removed = Promise.withResolvers<void>();
    const unsubscribe = appAtomRegistry.subscribe(
      state.manager.queuedMessagesByThreadKeyAtom,
      () => {
        if (remaining().length === 0) removed.resolve();
      },
    );
    state.start.mockImplementationOnce(async () => AsyncResult.success({}));
    startDelivery();
    await removed.promise.finally(unsubscribe);
    expect(state.start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ environmentId: vps }),
    );
    expect(
      state.beforeWrite.mock.calls.some(
        ([row]) => row.reroutedFrom?.environmentId === laptop && row.environmentId !== vps,
      ),
    ).toBe(false);
  });

  it("keeps the moved row on Mini after a second outage and a cold start", async () => {
    const { request, mini, takeMiniOffline } = dispatcherOutage();
    await state.manager.enqueue(request);
    state.beforeWrite.mockImplementationOnce(() => takeMiniOffline());
    await runDrain();
    const rerouted = savedMessage(request.messageId);
    expect(rerouted).toMatchObject({
      environmentId: mini,
      issuance: { state: "unissued" },
      reroutedFrom: { environmentId: request.environmentId, threadId: request.threadId },
    });
    state.restartManager();
    await state.manager.load();
    state.delivery!.drain();
    expect(remaining()).toEqual([rerouted]);
    expect(state.start).not.toHaveBeenCalled();
  });

  it.each([
    "staged attachment",
    "pinned thread",
    "answer reply",
    "legacy ambiguity",
    "issued with unknown delivery",
  ] as const)("keeps a slot candidate with %s pinned to the offline Laptop", async (kind) => {
    const { request } = dispatcherOutage();
    let pinned = { ...request };
    if (kind === "pinned thread") delete pinned.dispatcherSlotRequest;
    if (kind === "legacy ambiguity") delete pinned.issuance;
    if (kind === "issued with unknown delivery") {
      pinned = withIssuedQueuedThreadTurn(
        request,
        decodePreparedThreadTurn({
          method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
          payload: {
            type: "message.dispatch",
            threadId: request.threadId,
            messageId: request.messageId,
            commandId: request.commandId,
            text: request.text,
            attachments: [],
            createdBy: "user",
            creationSource: "mobile",
            dispatchMode: { type: "queue_after_active" },
          },
        }),
      );
      expect(queuedThreadDeliveryStatus(pinned)).toBe("unknown");
    }
    if (kind === "staged attachment")
      pinned.attachments = [
        {
          id: "local-image",
          type: "image",
          name: "local.png",
          mimeType: "image/png",
          sizeBytes: 1,
          previewUri: "file:///draft/local.png",
          fileUri: "file:///draft/local.png",
        },
      ];
    if (kind === "answer reply")
      pinned.text = orchestratorRequest("Reply", request.commandId, {
        environmentId: request.environmentId,
        threadId: request.threadId,
        requestId: "origin-request",
        originTitle: "Pinned answer",
        excerpt: "",
      });
    await state.manager.enqueue(pinned);
    state.beforeWrite.mockClear();
    startDelivery();
    expect(remaining()).toEqual([expect.objectContaining(pinned)]);
    expect(savedMessage(pinned.messageId)).toMatchObject({
      environmentId: request.environmentId,
      threadId: request.threadId,
      commandId: request.commandId,
      messageId: request.messageId,
    });
    expect(state.beforeWrite).not.toHaveBeenCalled();
    expect(state.start).not.toHaveBeenCalled();
  });

  it("drains cold-start dispatcher requests in saved order and replays the original issued payload after a lost acknowledgment", async () => {
    const connected = [{ environmentId: "secondary", connectionState: "connected" }];
    const offline = [{ environmentId: "secondary", connectionState: "disconnected" }];
    state.cleanups.push(() => appAtomRegistry.set(environments, connected));
    appAtomRegistry.set(environments, offline);
    const image = {
      id: "local-image",
      type: "image",
      name: "local.png",
      mimeType: "image/png",
      sizeBytes: 1,
      previewUri: "file:///draft/local.png",
      fileUri: "file:///draft/local.png",
    } as const;
    const uploadedAttachmentId = ChatAttachmentId.make("local-image");
    const first = message({
      fromOrchestrator: true,
      attachments: [image],
      text: orchestratorRequest("first", "command"),
    });
    const second = message({
      fromOrchestrator: true,
      messageId: MessageId.make("second"),
      commandId: CommandId.make("second-command"),
      text: orchestratorRequest("second", "second-command"),
    });
    const third = message({
      fromOrchestrator: true,
      createdAt: "2026-09-04T00:00:00.000Z",
      messageId: MessageId.make("third"),
      commandId: CommandId.make("third-command"),
      text: orchestratorRequest("third", "third-command"),
    });
    const chat = message({
      messageId: MessageId.make("ordinary-chat"),
      commandId: CommandId.make("ordinary-chat-command"),
      createdAt: "2026-09-03T00:00:00.000Z",
    });
    const other = message({
      ...second,
      environmentId: EnvironmentId.make("other-environment"),
      messageId: MessageId.make("other-message"),
      commandId: CommandId.make("other-command"),
    });
    for (const queued of [first, second, third, chat, other]) await state.manager.enqueue(queued);
    expect(state.prepare).not.toHaveBeenCalled();
    state.restartManager();
    await state.manager.load();
    expect(remaining().map(({ enqueueOrder }) => enqueueOrder)).toEqual([1, 2, 3, 4, 5]);

    state.prepare.mockImplementationOnce(({ attachments, persistUploadedReferences }) =>
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Test double mirrors the mocked prepare port's untyped channels.
      Effect.gen(function* () {
        const persisted = [
          { ...attachments[0], uploadedAttachmentId, uploadEnvironmentId: first.environmentId },
        ];
        yield* persistUploadedReferences(persisted);
        return {
          status: "ready",
          attachments: [
            {
              type: "image",
              id: uploadedAttachmentId,
              name: image.name,
              mimeType: image.mimeType,
              sizeBytes: image.sizeBytes,
            },
          ],
          draftAttachments: persisted,
          pendingAttachmentIds: [],
        };
      }),
    );
    state.start.mockImplementationOnce(async ({ input }) => {
      expect(savedMessage(first.messageId)).toMatchObject({
        issuance: { state: "issued", prepared: input },
        attachments: [{ uploadedAttachmentId, uploadEnvironmentId: first.environmentId }],
      });
      appAtomRegistry.set(environments, offline);
      return AsyncResult.failure(Cause.fail(new Error("Socket is not connected")));
    });
    startDelivery();
    appAtomRegistry.set(environments, connected);
    // A connected socket alone does not authorize a queued send.
    expect(state.start).not.toHaveBeenCalled();
    const firstDone = Promise.withResolvers<void>();
    const stopFirst = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
      if (Object.keys(ids).length === 0) firstDone.resolve();
    });
    setOperateGrant("secondary", true);
    await firstDone.promise.finally(stopFirst);
    expect(state.start).toHaveBeenCalledOnce();
    const lostAck = state.start.mock.calls[0]?.[0].input;
    expect(lostAck.payload).toMatchObject({
      commandId: first.commandId,
      messageId: first.messageId,
    });

    state.cleanups.splice(1).forEach((dispose) => dispose());
    state.restartManager();
    await state.manager.load();
    startDelivery();
    const drained = Promise.withResolvers<void>();
    const stopDrained = appAtomRegistry.subscribe(
      state.manager.queuedMessagesByThreadKeyAtom,
      () => {
        if (remaining().every(({ environmentId }) => environmentId !== first.environmentId))
          drained.resolve();
      },
    );
    appAtomRegistry.set(environments, connected);
    await drained.promise.finally(stopDrained);
    expect(state.start.mock.calls.map(([call]) => call.input.payload.commandId)).toEqual([
      first.commandId,
      first.commandId,
      second.commandId,
      third.commandId,
      chat.commandId,
    ]);
    expect(state.start.mock.calls[1]?.[0].input).toEqual(lostAck);
    expect(state.prepare).toHaveBeenCalledTimes(4);
    expect(remaining()).toEqual([expect.objectContaining(other)]);
  });

  it("starts one delivery when mounting a thread family changes the rows mid-pass", async () => {
    setOperateGrant("secondary", true);
    state.config.shellThreadFamilies = true;
    const subAgentThread = { ...state.thread, id: "sub-agent" };
    // A cached family merges its rows into the shell list as soon as it is mounted.
    state.familyMount.mockImplementationOnce(() => {
      appAtomRegistry.set(state.threadShells, [state.thread, subAgentThread]);
      return () => {};
    });
    const queued = message({ threadId: ThreadId.make("sub-agent") });
    startDelivery();
    appAtomRegistry.set(editingQueuedMessageIdsAtom, { [queued.messageId]: true });
    await state.manager.enqueue(queued);
    const delivered = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
      if (Object.keys(ids).length === 0) delivered.resolve();
    });
    // Ending the edit wakes the thread through a registry notification, the path on which the
    // mount's synchronous row change wakes it again while it is deciding.
    appAtomRegistry.set(editingQueuedMessageIdsAtom, {});
    await delivered.promise.finally(release);
    expect(state.familyMount).toHaveBeenCalledOnce();
    // One fiber took the message: a second would have prepared it again.
    expect(state.prepare).toHaveBeenCalledOnce();
    expect(state.start).toHaveBeenCalledOnce();
    expect(remaining()).toEqual([]);
  });

  it("stops the remaining settings and turn commands when an earlier update loses access", async () => {
    setOperateGrant("secondary", true);
    const queued = message({
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "different-model" },
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    await state.manager.enqueue(queued);
    state.runtime.mockImplementationOnce(async () => {
      setOperateGrant("secondary", false);
      return AsyncResult.success(undefined);
    });
    await runDrain();
    expect(state.runtime).toHaveBeenCalledOnce();
    expect(state.interaction).not.toHaveBeenCalled();
    expect(state.prepare).not.toHaveBeenCalled();
    expect(state.start).not.toHaveBeenCalled();
    expect(remaining()).toEqual([queued]);
  });

  it.each([
    { isCreation: false, accepted: false },
    { isCreation: true, accepted: true },
  ])(
    "preserves a rejected queue but removes an accepted turn after access loss (new task: $isCreation, accepted: $accepted)",
    async ({ isCreation, accepted }) => {
      setOperateGrant("secondary", true);
      const queued = message(
        isCreation
          ? {
              threadId: ThreadId.make("new-thread"),
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
              creation: {
                projectId: ProjectId.make("project"),
                projectCwd: "/repo",
                workspaceMode: "local",
                branch: null,
                worktreePath: null,
              },
            }
          : {},
      );
      await state.manager.enqueue(queued);
      const started = Promise.withResolvers<void>();
      const delivery =
        Promise.withResolvers<AsyncResult.AsyncResult<{ readonly sequence?: number }, Error>>();
      state.start.mockImplementationOnce(() => {
        started.resolve();
        return delivery.promise;
      });
      const drained = runDrain();
      await started.promise;
      setOperateGrant("secondary", false);
      delivery.resolve(
        accepted
          ? AsyncResult.success({})
          : AsyncResult.failure(Cause.fail(new Error("This connection cannot control this task."))),
      );
      await drained;

      if (accepted) expect(remaining()).toEqual([]);
      else {
        expect(remaining()).toHaveLength(1);
        expect(remaining()[0]).toMatchObject({ ...queued, issuance: { state: "issued" } });
        expect(remaining()[0]?.issuance?.state).toBe("issued");
        const retained = remaining()[0];
        if (retained?.issuance?.state !== "issued") throw new Error("Expected retained issued row");
        expect(retained.issuance.prepared).toBe(state.start.mock.calls[0]?.[0].input);
        expect(state.start.mock.calls[0]?.[0].input.payload.commandId).toBe(queued.commandId);
      }
      expect(state.draftText).toBe("Keep this draft separate");
      if (!accepted) {
        setOperateGrant("secondary", true);
        await runDrain();
        expect(state.start).toHaveBeenCalledTimes(2);
        expect(state.start.mock.calls[1]?.[0].input).toBe(state.start.mock.calls[0]?.[0].input);
        expect(state.prepareTurn).toHaveBeenCalledOnce();
        expect(remaining()).toEqual([]);
        expect(state.draftText).toBe("Keep this draft separate");
      }
    },
  );

  it.each([
    { isCreation: false, uploadFails: false },
    { isCreation: true, uploadFails: false },
    { isCreation: false, uploadFails: true },
    { isCreation: true, uploadFails: true },
  ])(
    "keeps the message queued after upload revocation (new task: $isCreation, upload fails: $uploadFails)",
    async ({ isCreation, uploadFails }) => {
      setOperateGrant("secondary", true);
      const queued = message(
        isCreation
          ? {
              threadId: ThreadId.make("new-thread"),
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
              creation: {
                projectId: ProjectId.make("project"),
                projectCwd: "/repo",
                workspaceMode: "local",
                branch: null,
                worktreePath: null,
              },
            }
          : {},
      );
      await state.manager.enqueue(queued);
      state.prepare.mockImplementationOnce(({ attachments }) =>
        Effect.suspend(() => {
          setOperateGrant("secondary", false);
          return uploadFails
            ? Effect.fail(
                attachmentUploadError(new Error("This connection cannot upload attachments.")),
              )
            : Effect.succeed({
                status: "ready",
                attachments: [],
                draftAttachments: attachments,
                pendingAttachmentIds: [],
              });
        }),
      );
      await runDrain();
      expect(state.prepare).toHaveBeenCalledOnce();
      expect(state.start).not.toHaveBeenCalled();
      expect(remaining()).toEqual([queued]);
    },
  );
});

describe("queued task launches", () => {
  const queuedTask = (creation: Partial<NonNullable<QueuedThreadMessage["creation"]>> = {}) =>
    message({
      threadId: ThreadId.make("new-thread"),
      text: "My dictated idea",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      creation: {
        projectId: ProjectId.make("project"),
        projectCwd: "/repo",
        workspaceMode: "local",
        branch: null,
        worktreePath: null,
        ...creation,
      },
    });

  it("deletes an unsent task when the host reconnects while confirmation is open", async () => {
    const queued = queuedTask();
    const environment = {
      environmentId: queued.environmentId,
      connectionState: "connected",
    } as const;
    appAtomRegistry.set(environments, [{ ...environment, connectionState: "reconnecting" }]);
    state.cleanups.push(() => appAtomRegistry.set(environments, [environment]));
    setOperateGrant("secondary", true);
    await state.manager.enqueue(queued);
    const confirm = openDeleteConfirmation(queued);

    // A second queued message lets us wait for the real delivery drain even if the task is held.
    await state.manager.enqueue(
      message({
        messageId: MessageId.make("control"),
        commandId: CommandId.make("control"),
      }),
    );
    startDelivery();
    const drained = runDrain();
    appAtomRegistry.set(environments, [environment]);
    await drained;

    const deleted = Promise.withResolvers<void>();
    const unsubscribe = appAtomRegistry.subscribe(
      state.manager.queuedMessagesByThreadKeyAtom,
      () => {
        if (!remaining().includes(queued)) deleted.resolve();
      },
      { immediate: true },
    );
    confirm();
    await deleted.promise.finally(unsubscribe);

    expect(
      appAtomRegistry.get(pendingThreadCreationOutcomesAtom)["secondary:new-thread"]?.kind,
    ).toBeUndefined();
  });

  /** The server creates the thread, but the launch reply is lost; the thread then shows up. */
  async function loseLaunchReply(queued: QueuedThreadMessage, edit?: string): Promise<void> {
    setOperateGrant("secondary", true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.cleanups.push(() => vi.useRealTimers());
    await state.manager.enqueue(queued);
    state.start.mockImplementationOnce(async () => {
      if (edit !== undefined) await state.manager.update({ ...queued, text: edit });
      return AsyncResult.failure(Cause.fail(new Error("Socket is not connected")));
    });
    await runDrain();
    expect(remaining()).toHaveLength(1);
    appAtomRegistry.set(state.threadShells, [state.thread, { ...state.thread, id: "new-thread" }]);
  }

  async function fireRetry(): Promise<void> {
    const settled = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
      if (Object.keys(ids).length === 0) settled.resolve();
    });
    vi.advanceTimersByTime(threadOutboxRetryDelayMs(1));
    await settled.promise.finally(release);
  }

  it("resends an unedited launch from its Unsent row instead of handing its text back", async () => {
    const queued = queuedTask();
    await loseLaunchReply(queued);
    const retrying = () => appAtomRegistry.get(retryingQueuedMessageIdsAtom);
    let retryingDuringResend = {};
    state.start.mockImplementationOnce(async () => {
      retryingDuringResend = retrying();
      return AsyncResult.success({});
    });
    await fireRetry();

    expect(retryingDuringResend).toEqual({ [queued.messageId]: true });
    expect(retrying()).toEqual({});

    expect(state.draftText).toBe("Keep this draft separate");
    // The resend reuses the launch's command and message ids, so the server replays it.
    const [first, resent] = state.start.mock.calls.map(([call]) => call.input);
    expect(state.start).toHaveBeenCalledTimes(2);
    expect(resent).toBe(first);
    expect(resent.payload.commandId).toBe(first.payload.commandId);
    expect(resent.payload.initialMessage.messageId).toBe(first.payload.initialMessage.messageId);
    expect(remaining()).toEqual([]);
  });

  it("hands back a task edited while its launch was in flight", async () => {
    await loseLaunchReply(queuedTask(), "Edited idea");
    await fireRetry();

    expect(state.draftText).toBe("Keep this draft separate\nEdited idea");
    expect(state.prepareTurn).toHaveBeenCalledOnce();
    const [first, replay] = state.start.mock.calls.map(([call]) => call.input);
    expect(state.start).toHaveBeenCalledTimes(2);
    expect(replay).toBe(first);
    expect(replay.payload.initialMessage.text).toBe("My dictated idea");
    expect(remaining()).toEqual([]);
  });

  it("holds the resend while operation access is missing", async () => {
    await loseLaunchReply(queuedTask());
    setOperateGrant("secondary", false);
    vi.advanceTimersByTime(threadOutboxRetryDelayMs(1));
    expect(sendingMessageIds()).toEqual([]);
    expect(state.start).toHaveBeenCalledOnce();
    expect(remaining()).toHaveLength(1);

    setOperateGrant("secondary", true);
    await runDrain();
    expect(state.start).toHaveBeenCalledTimes(2);
    expect(state.draftText).toBe("Keep this draft separate");
    expect(remaining()).toEqual([]);
  });

  it("resends a pull request task in its launched worktree without checking out again", async () => {
    state.checkout.mockResolvedValueOnce(
      AsyncResult.success({
        branch: "pr-123",
        worktreePath: "/repo/.t3/worktrees/pr-123",
        isOnPullRequestHead: true,
      }),
    );
    await loseLaunchReply(
      queuedTask({
        workspaceMode: "worktree",
        branch: "fork/feature",
        pullRequestReference: "https://github.com/acme/repo/pull/123",
      }),
    );
    await fireRetry();

    expect(state.checkout).toHaveBeenCalledOnce();
    const [first, resent] = state.start.mock.calls.map(([call]) => call.input);
    expect(resent.payload.workspaceStrategy.worktreePath).toBe("/repo/.t3/worktrees/pr-123");
    expect(resent.payload.workspaceStrategy).toEqual(first.payload.workspaceStrategy);
    expect(resent).toBe(first);
    expect(remaining()).toEqual([]);
  });
});

describe("issued request persistence", () => {
  it("keeps the first send off the wire when the issued record cannot be saved", async () => {
    setOperateGrant("secondary", true);
    const queued = message();
    await state.manager.enqueue(queued);
    state.beforeWrite.mockImplementation((entry) => {
      if (entry.issuance?.state === "issued") throw new Error("Disk unavailable");
    });

    await runDrain();

    expect(state.prepareTurn).toHaveBeenCalledOnce();
    expect(state.start).not.toHaveBeenCalled();
    expect(savedMessage(queued.messageId)).toEqual(queued);
    expect(remaining()).toEqual([queued]);
  });

  it.each(["follow-up", "launch"] as const)(
    "replays the persisted %s after the server accepts it, the socket drops, and the outbox reloads",
    async (kind) => {
      setOperateGrant("secondary", true);
      const queued = message(
        kind === "launch"
          ? {
              threadId: ThreadId.make("new-thread"),
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
              creation: {
                projectId: ProjectId.make("project"),
                projectCwd: "/repo",
                workspaceMode: "worktree",
                branch: "main",
                worktreePath: null,
              },
            }
          : {
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "older" },
              modelSelectionExplicit: false,
            },
      );
      await state.manager.enqueue(queued);
      const receipts = new Map<CommandId, PreparedThreadTurn>();
      state.start.mockImplementation(async ({ input }: { input: PreparedThreadTurn }) => {
        const commandId = input.payload.commandId;
        const receipt = receipts.get(commandId);
        if (receipt !== undefined) {
          expect(input).toEqual(receipt);
          return AsyncResult.success({ sequence: 12 });
        }
        expect(savedMessage(queued.messageId).issuance).toMatchObject({
          state: "issued",
          prepared: input,
        });
        receipts.set(commandId, input);
        return AsyncResult.failure(Cause.fail(new Error("Socket is not connected")));
      });
      await runDrain();
      const accepted = state.start.mock.calls[0]?.[0].input;
      expect(accepted).toBeDefined();
      if (kind === "follow-up") {
        expect(accepted.payload).toMatchObject({
          modelSelection: state.thread.modelSelection,
          modelSelectionExplicit: false,
        });
      }

      state.cleanups.splice(0).forEach((cleanup) => cleanup());
      state.restartManager();
      expect(await state.manager.load()).toBe(true);
      // Replay must work without the rows or catalog that would authorize a new preparation.
      appAtomRegistry.set(state.threadShells, []);
      const configs = environmentServerConfigsAtom as unknown as Atom.Writable<
        ReadonlyMap<string, typeof state.config>
      >;
      const loadedConfigs = appAtomRegistry.get(configs);
      appAtomRegistry.set(configs, new Map());
      state.cleanups.push(() => appAtomRegistry.set(configs, loadedConfigs));
      await runDrain();

      const replay = state.start.mock.calls[1]?.[0].input;
      expect(replay).toEqual(accepted);
      expect(replay).not.toBe(accepted);
      expect(state.start).toHaveBeenCalledTimes(2);
      expect(state.prepareTurn).toHaveBeenCalledOnce();
      expect(state.prepare).toHaveBeenCalledOnce();
      expect(state.familyMount).not.toHaveBeenCalled();
      expect(receipts.size).toBe(1);
      expect(remaining()).toEqual([]);
      expect(state.records.has(queued.messageId)).toBe(false);
    },
  );

  it("restarts with receipt-only cleanup after a confirmed send could not be removed", async () => {
    setOperateGrant("secondary", true);
    const queued = message();
    await state.manager.enqueue(queued);
    state.beforeRemove.mockImplementationOnce(() => {
      throw new Error("Disk unavailable");
    });

    const backingOff = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(retryingQueuedMessageIdsAtom, (ids) => {
      if (ids[queued.messageId]) backingOff.resolve();
    });
    startDelivery();
    await backingOff.promise.finally(release);
    expect(savedMessage(queued.messageId).issuance).toMatchObject({
      state: "issued",
      evidence: { kind: "dispatch", status: "accepted" },
    });

    state.cleanups.splice(0).forEach((cleanup) => cleanup());
    state.restartManager();
    expect(await state.manager.load()).toBe(true);
    await runDrain();

    expect(state.start).toHaveBeenCalledOnce();
    expect(state.prepareTurn).toHaveBeenCalledOnce();
    expect(remaining()).toEqual([]);
  });
});

describe("compaction before a queued send", () => {
  const compactTurn = {
    commandId: "command:compact",
    message: {
      messageId: "message:compact",
      role: "user",
      text: "/compact",
      attachments: [],
      idleCompaction: "onReturn",
    },
    dispatchMode: "queue",
  };

  // Jones: once /compact is accepted and the message is issued, a retry redelivers the
  // persisted prepared message rather than repeating the pre-send /compact.
  it("queues /compact ahead of the message and retries the issued message without another /compact", async () => {
    setOperateGrant("secondary", true);
    const queued = message({ compactBeforeSend: true, dispatchMode: "queue" });
    await state.manager.enqueue(queued);
    state.start
      .mockResolvedValueOnce(AsyncResult.success({}))
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Socket is not connected"))));
    await runDrain();
    expect(state.prepareTurn).toHaveBeenCalledOnce();
    expect(state.prepareTurn.mock.calls[0]?.[0].input).toMatchObject({
      commandId: "command",
      dispatchMode: "queue",
    });
    const retained = remaining()[0];
    expect(remaining()).toHaveLength(1);
    expect(retained).toMatchObject({ ...queued, issuance: { state: "issued" } });
    if (retained?.issuance?.state !== "issued") throw new Error("Expected retained issued row");
    expect(retained.issuance.prepared).toBe(state.start.mock.calls[1]?.[0].input);

    // A restarted app delivers the persisted message again.
    state.cleanups.splice(0).forEach((cleanup) => cleanup());
    await runDrain();
    const prepared = retained.issuance.prepared;
    expect(state.start.mock.calls.map(([call]) => call.input)).toEqual([
      expect.objectContaining(compactTurn),
      prepared,
      prepared,
    ]);
    expect(state.prepareTurn).toHaveBeenCalledOnce();
    expect(remaining()).toEqual([]);
  });
});

describe("queued delivery timing", () => {
  /** Runs `change`, then resolves once the delivery it starts has settled. */
  async function deliveryAfter(change: () => void): Promise<void> {
    const started = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
      if (Object.keys(ids).length > 0) started.resolve();
      else settled.resolve();
    });
    change();
    await started.promise;
    await settled.promise.finally(release);
  }

  it("starts a thread's next message only after its interrupted send has finished", async () => {
    setOperateGrant("secondary", true);
    const firstStarted = Promise.withResolvers<void>();
    const finishFirst = Promise.withResolvers<AsyncResult.AsyncResult<object, never>>();
    state.start.mockImplementationOnce(async () => {
      firstStarted.resolve();
      return finishFirst.promise;
    });
    const first = message();
    await state.manager.enqueue(first);
    startDelivery();
    await firstStarted.promise;
    // The queue empties under the running send, then the thread gets its next message.
    await state.manager.remove(first);
    const allDelivered = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(state.manager.queuedMessagesByThreadKeyAtom, () => {
      if (remaining().length === 0) allDelivered.resolve();
    });
    await state.manager.enqueue(
      message({ messageId: MessageId.make("next"), commandId: CommandId.make("next-command") }),
    );
    // The next message waits; only the interrupted send is still marked as sending.
    expect(sendingMessageIds()).toEqual(["message"]);
    expect(state.start).toHaveBeenCalledOnce();
    finishFirst.resolve(AsyncResult.success({}));
    await allDelivered.promise.finally(release);
    expect(state.start).toHaveBeenCalledTimes(2);
  });

  it("does not hand a sent message back for editing while its removal is retried", async () => {
    setOperateGrant("secondary", true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.cleanups.push(() => vi.useRealTimers());
    const backingOff = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(retryingQueuedMessageIdsAtom, (ids) => {
      if (Object.keys(ids).length > 0) backingOff.resolve();
    });
    state.removeStoredMessage.mockRejectedValueOnce(new Error("The file could not be deleted"));
    const sent = message();
    await state.manager.enqueue(sent);
    startDelivery();
    await backingOff.promise.finally(release);

    expect(await editPendingThreadMessage(sent)).toBe(false);
    const retained = savedMessage(sent.messageId);
    expect(retained).toMatchObject({
      ...sent,
      issuance: { state: "issued", evidence: { kind: "dispatch", status: "accepted" } },
    });
    expect(remaining()).toEqual([retained]);

    await deliveryAfter(() => void vi.advanceTimersByTimeAsync(1_000));
    expect(remaining()).toEqual([]);
    expect(state.start).toHaveBeenCalledOnce();
  });

  it("sends another thread's message while one thread's send is still running", async () => {
    setOperateGrant("secondary", true);
    const other = { ...state.thread, id: "other" };
    appAtomRegistry.set(state.threadShells, [state.thread, other]);
    const slowStarted = Promise.withResolvers<void>();
    const finishSlow = Promise.withResolvers<AsyncResult.AsyncResult<object, never>>();
    state.start.mockImplementation(async ({ input }: { input: PreparedThreadTurn }) => {
      if (input.payload.threadId !== "thread") return AsyncResult.success({});
      slowStarted.resolve();
      return finishSlow.promise;
    });
    /** Resolves once only these message ids are still queued. */
    const queuedBecomes = (ids: ReadonlyArray<string>) => {
      const reached = Promise.withResolvers<void>();
      const release = appAtomRegistry.subscribe(state.manager.queuedMessagesByThreadKeyAtom, () => {
        if (
          remaining()
            .map((queued) => queued.messageId)
            .join() === ids.join()
        ) {
          reached.resolve();
        }
      });
      return reached.promise.finally(release);
    };
    await state.manager.enqueue(message());
    startDelivery();
    await slowStarted.promise;
    const otherDelivered = queuedBecomes(["message"]);
    await state.manager.enqueue(
      message({
        threadId: ThreadId.make("other"),
        messageId: MessageId.make("other-message"),
        commandId: CommandId.make("other-command"),
      }),
    );
    await otherDelivered;
    const allDelivered = queuedBecomes([]);
    finishSlow.resolve(AsyncResult.success({}));
    await allDelivered;
    expect(state.start).toHaveBeenCalledTimes(2);
  });

  it("sends at once when its environment reconnects instead of waiting out the backoff", async () => {
    setOperateGrant("secondary", true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.cleanups.push(() => vi.useRealTimers());
    const connected = [{ environmentId: "secondary", connectionState: "connected" }];
    state.cleanups.push(() => appAtomRegistry.set(environments, connected));
    await state.manager.enqueue(message());
    state.start.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Socket is not connected"))),
    );
    await runDrain();
    expect(state.start).toHaveBeenCalledOnce();

    appAtomRegistry.set(environments, [
      { environmentId: "secondary", connectionState: "disconnected" },
    ]);
    await deliveryAfter(() => appAtomRegistry.set(environments, connected));
    expect(state.start).toHaveBeenCalledTimes(2);
    expect(remaining()).toEqual([]);
  });
});
