import * as NetAddress from "effect/net/NetAddress";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  ServerSettingsError,
  type ThreadToolOverrides,
  type McpServerProjectOverrides,
  missingWorkspaceMessage,
  type ServerSettings as ServerSettingsType,
  NodeId,
  RunAttemptId,
  type OrchestrationV2Run,
  EventId,
  type OrchestrationV2PromptSuggestion,
  ProviderThreadId,
  RunId,
  ProviderTurnId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import type * as AcpSchema from "effect-acp/compat";
import { TestClock } from "effect/testing";
import { HttpServer } from "effect/http";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  CodexProviderCapabilitiesV2,
  normalizeCodexThreadLoadModelSelection,
} from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { layerRealGit } from "./ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(layerTestDatabase),
);
const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);
const layerFailingReleaseEventSink = Layer.effect(
  EventSink.EventSinkV2,
  Effect.gen(function* () {
    const delegate = yield* EventSink.EventSinkV2;
    return EventSink.EventSinkV2.of({
      ...delegate,
      write: (input) =>
        input.events.some(
          (event) =>
            event.type === "provider-session.updated" &&
            (event.payload.status === "stopped" || event.payload.status === "error"),
        )
          ? Effect.fail(new EventSink.EventSinkWriteError({ eventCount: input.events.length }))
          : delegate.write(input),
    });
  }),
).pipe(Layer.provide(layerTestEventSink));

interface FlakyReleaseWrites {
  readonly failing: Ref.Ref<"none" | "session" | "session-and-requests">;
  readonly failures: Queue.Queue<void>;
  readonly pauseRequestWrites?: {
    readonly onReleaseOnly?: true;
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
}

const layerFlakyReleaseEventSink = (flaky: FlakyReleaseWrites) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const failing = yield* Ref.get(flaky.failing);
            const fails = input.events.some(
              (event) =>
                (failing !== "none" &&
                  event.type === "provider-session.updated" &&
                  (event.payload.status === "stopped" || event.payload.status === "error")) ||
                (failing === "session-and-requests" && event.type === "runtime-request.updated"),
            );
            const pause = flaky.pauseRequestWrites;
            if (
              pause !== undefined &&
              input.events.some(
                (event) =>
                  event.type === "runtime-request.updated" &&
                  (pause.onReleaseOnly !== true ||
                    event.payload.responseCapability.type === "not_resumable"),
              )
            ) {
              yield* Deferred.succeed(pause.paused, undefined);
              yield* Deferred.await(pause.resume);
            }
            if (!fails) return yield* delegate.write(input);
            yield* Queue.offer(flaky.failures, undefined);
            return yield* Effect.die(new Error("simulated commit failure"));
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerPausingAttachEventSink = (pause: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const attach = input.events.some((event) => event.type === "provider-session.attached");
            if (attach && (yield* Ref.getAndSet(pause.armed, false))) {
              yield* Deferred.succeed(pause.paused, undefined);
              return yield* Effect.never;
            }
            return yield* delegate.write(input);
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerReleaseRecordedEventSink = (recorded: Deferred.Deferred<void>) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          delegate
            .write(input)
            .pipe(
              Effect.tap(() =>
                input.events.some(
                  (event) =>
                    event.type === "provider-session.updated" &&
                    (event.payload.status === "stopped" || event.payload.status === "error"),
                )
                  ? Deferred.succeed(recorded, undefined)
                  : Effect.void,
              ),
            ),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

// Holds the first stopped/error session write before it persists.
const layerPausingReleaseStatusEventSink = (pause: {
  readonly paused: Deferred.Deferred<void>;
  readonly resume: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const releaseStatus = input.events.some(
              (event) =>
                event.type === "provider-session.updated" &&
                (event.payload.status === "stopped" || event.payload.status === "error"),
            );
            if (releaseStatus && (yield* Deferred.succeed(pause.paused, undefined))) {
              yield* Deferred.await(pause.resume);
            }
            return yield* delegate.write(input);
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerBeforeUnchangedWriteEventSink = (
  before: Ref.Ref<Effect.Effect<void>>,
  // One effect runs before each turn-item write, in order.
  beforeTurnItems: Ref.Ref<ReadonlyArray<Effect.Effect<void>>> | undefined,
) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        writeIfProviderThreadUnchanged: (input) =>
          Ref.getAndSet(before, Effect.void).pipe(
            Effect.flatten,
            Effect.andThen(delegate.writeIfProviderThreadUnchanged(input)),
          ),
        writeIfTurnItemUnchanged: (input) =>
          (beforeTurnItems === undefined
            ? Effect.void
            : Ref.modify(beforeTurnItems, ([next, ...rest]) => [next ?? Effect.void, rest]).pipe(
                Effect.flatten,
              )
          ).pipe(Effect.andThen(delegate.writeIfTurnItemUnchanged(input))),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

type PublicationFault =
  | "before-boundary"
  | "after-boundary"
  | "during-observation"
  | "after-observation";
const layerPublicationFaultSink = (fault: Ref.Ref<PublicationFault | undefined>) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const stage = yield* Ref.get(fault);
            const boundary = input.runtimeIdentityBoundary !== undefined;
            const observation = input.runtimeIdentityObservation !== undefined;
            const matches =
              stage !== undefined && (stage.includes("boundary") ? boundary : observation);
            if (!matches) return yield* delegate.write(input);
            yield* Ref.set(fault, undefined);
            if (stage === "after-boundary" || stage === "after-observation")
              yield* delegate.write(input);
            return yield* new EventSink.EventSinkWriteError({
              eventCount: input.events.length,
              cause: `publication fault: ${stage}`,
            });
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const CodexCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilitiesV2;
const ExclusiveCapabilities: OrchestrationV2ProviderCapabilities = {
  ...CodexCapabilities,
  sessions: {
    ...CodexCapabilities.sessions,
    supportsMultipleProviderThreadsPerSession: false,
  },
};

interface TestProviderRuntimeState {
  readonly openCount: number;
  readonly closeCount: number;
  readonly interruptCount: number;
  readonly resumeCount: number;
  readonly unloadedNativeThreadIds: ReadonlyArray<string>;
  readonly eventQueues: ReadonlyMap<
    string,
    Queue.Queue<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>
  >;
}

const emptyState: TestProviderRuntimeState = {
  openCount: 0,
  closeCount: 0,
  interruptCount: 0,
  resumeCount: 0,
  unloadedNativeThreadIds: [],
  eventQueues: new Map(),
};

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
} satisfies ProviderAdapter.ProviderAdapterV2RuntimePolicy;

function makeProviderSession(input: {
  readonly providerSessionId: ProviderSessionId;
  readonly now: DateTime.Utc;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
}): OrchestrationV2ProviderSession {
  return {
    id: input.providerSessionId,
    driver: CODEX_DRIVER,
    providerInstanceId: modelSelection.instanceId,
    status: "ready",
    cwd: process.cwd(),
    model: "gpt-5.4",
    capabilities: input.capabilities ?? CodexCapabilities,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

function makeThreadCreatedEvent(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly now: DateTime.Utc;
  readonly projectId?: ProjectId;
  readonly delegatedBy?: ThreadId;
  readonly toolOverrides?: ThreadToolOverrides;
}) {
  return Effect.gen(function* () {
    const projectId =
      input.projectId ??
      (yield* input.idAllocator.allocate.project({
        fixtureName: "provider-session-manager",
      }));
    const providerThreadId = input.idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "native-thread",
    });
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: input.threadId,
      projectId,
      title: "Provider session manager",
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage:
        input.delegatedBy === undefined
          ? { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId }
          : {
              parentThreadId: input.delegatedBy,
              relationshipToParent: "subagent",
              rootThreadId: input.delegatedBy,
            },
      forkedFrom: null,
      createdAt: input.now,
      updatedAt: input.now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
    };
    return {
      id: yield* input.idAllocator.allocate.event({ threadId: input.threadId }),
      type: "thread.created" as const,
      threadId: input.threadId,
      occurredAt: input.now,
      payload: thread,
    };
  });
}

function makeProviderThread(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly now: DateTime.Utc;
  readonly nativeThreadId?: string;
}): OrchestrationV2ProviderThread {
  const nativeThreadId = input.nativeThreadId ?? "native-thread";
  return {
    id: input.idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId,
    }),
    driver: CODEX_DRIVER,
    providerInstanceId: modelSelection.instanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.threadId,
    ownerNodeId: null,
    nativeThreadRef: {
      driver: CODEX_DRIVER,
      nativeId: nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

function unimplemented(detail: string) {
  return Effect.fail(
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CODEX_DRIVER,
      detail,
    }),
  );
}

type BeforeProviderOpen = (
  input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
) => Effect.Effect<void, never, Scope.Scope>;

const makeProviderAdapter = Effect.fnUntraced(function* (
  state: Ref.Ref<TestProviderRuntimeState>,
  options: {
    readonly publishNativeLoads?: boolean;
    readonly beforePublication?: Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error>;
    readonly ensureThread?: ProviderAdapter.ProviderAdapterV2SessionRuntime["ensureThread"];
    readonly retireThreadForTransfer?: NonNullable<
      ProviderAdapter.ProviderAdapterV2SessionRuntime["retireThreadForTransfer"]
    >;
    readonly captureRuntimeStop?: ProviderAdapter.ProviderAdapterV2SessionRuntime["captureRuntimeStop"];
    readonly failEventStream?: boolean;
    readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
    readonly capabilities?: OrchestrationV2ProviderCapabilities;
    readonly extensionStatuses?: OrchestrationV2ProviderSession["extensionStatuses"];
    readonly startupPhase?: string;
    readonly mcpConfigs?: Ref.Ref<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >;
    readonly beforeOpen?: BeforeProviderOpen;
    readonly beforeEventDelivery?: (event: ProviderAdapterV2Event) => Effect.Effect<void>;
    readonly compactForContextHandoff?: ProviderAdapterV2SessionRuntime["compactForContextHandoff"];
    readonly readThreadActivity?: ProviderAdapterV2SessionRuntime["readThreadActivity"];
    readonly eventOriginMode?: "captured";
    readonly reconcileBindingPublication?: ProviderAdapterV2SessionRuntime["reconcileBindingPublication"];
    readonly resumeThread?: ProviderAdapterV2SessionRuntime["resumeThread"];
    readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
    readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
    readonly backgroundTasksEndWithProcess?: boolean;
    readonly canResumeAfterRestart?: boolean;
    readonly runtimeIdleTimeoutMs?: number;
    readonly hangSessionScopeClose?: boolean;
    readonly startTurn?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
    readonly interruptTurn?: Effect.Effect<void>;
    readonly beforeUnload?: Effect.Effect<void>;
    readonly unloads?: Queue.Queue<string>;
    readonly archive?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
    readonly spawnBeforeOpen?: boolean;
    readonly scopeCloseReached?: Deferred.Deferred<void>;
    readonly scopeCloseGate?: Deferred.Deferred<void>;
    readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
  } = {},
) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const countClose = Effect.addFinalizer(() =>
    Ref.update(state, (current) => ({
      ...current,
      closeCount: current.closeCount + 1,
    })).pipe(
      Effect.andThen(
        options.unloads === undefined ? Effect.void : Queue.offer(options.unloads, "close"),
      ),
    ),
  );
  // Register after countClose to wedge teardown before its finalizer, matching a provider stream that never yields.
  // A gate holds only the first scope close; later sessions close normally.
  const hangClose = Effect.addFinalizer(() =>
    (options.scopeCloseReached === undefined
      ? Effect.succeed(true)
      : Deferred.succeed(options.scopeCloseReached, undefined)
    ).pipe(
      Effect.flatMap((first) =>
        options.scopeCloseGate === undefined
          ? Effect.never
          : first
            ? Deferred.await(options.scopeCloseGate)
            : Effect.void,
      ),
    ),
  );
  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: ProviderInstanceId.make("codex"),
    driver: CODEX_DRIVER,
    getCapabilities: () => Effect.succeed(options.capabilities ?? CodexCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        if (options.spawnBeforeOpen === true) {
          yield* countClose;
          if (options.hangSessionScopeClose === true) yield* hangClose;
        }
        if (options.mcpConfigs !== undefined && options.spawnBeforeOpen === true) {
          const mcpConfig = yield* mcpSessions.read(input.threadId);
          yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
        }
        if (options.beforeOpen !== undefined) {
          yield* options.beforeOpen(input);
        }
        if (options.mcpConfigs !== undefined && options.spawnBeforeOpen !== true) {
          const mcpConfig = yield* mcpSessions.read(input.threadId);
          yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
        }
        const generation =
          options.publishNativeLoads === true && input.runtimeLifecycle !== undefined
            ? yield* input.runtimeLifecycle.reserve(input.threadId)
            : undefined;
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>();
        let session: OrchestrationV2ProviderSession = {
          ...makeProviderSession({
            providerSessionId: input.providerSessionId,
            now,
            ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
          }),
          ...(options.extensionStatuses === undefined
            ? {}
            : { extensionStatuses: options.extensionStatuses }),
          ...(options.startupPhase === undefined ? {} : { startupPhase: options.startupPhase }),
        };
        yield* Ref.update(state, (current) => {
          const eventQueues = new Map(current.eventQueues);
          eventQueues.set(String(input.providerSessionId), events);
          return {
            ...current,
            openCount: current.openCount + 1,
            eventQueues,
          };
        });
        if (options.spawnBeforeOpen !== true) {
          yield* countClose;
          if (options.hangSessionScopeClose === true) yield* hangClose;
        }

        return {
          instanceId: ProviderInstanceId.make("codex"),
          driver: CODEX_DRIVER,
          providerSessionId: input.providerSessionId,
          ...(options.normalizeThreadLoadModelSelection === undefined
            ? {}
            : { normalizeThreadLoadModelSelection: options.normalizeThreadLoadModelSelection }),
          get providerSession() {
            return session;
          },
          ...(options.eventOriginMode === undefined
            ? {}
            : { eventOriginMode: options.eventOriginMode }),
          ...(options.readThreadActivity === undefined
            ? {}
            : { readThreadActivity: options.readThreadActivity }),
          ...(options.compactForContextHandoff === undefined
            ? {}
            : { compactForContextHandoff: options.compactForContextHandoff }),
          events: options.failEventStream
            ? Stream.fail(
                new ProviderAdapter.ProviderAdapterEventStreamError({
                  driver: CODEX_DRIVER,
                  providerSessionId: input.providerSessionId,
                  cause: "process exited",
                }),
              )
            : Stream.fromQueue(events).pipe(
                Stream.tap(options.beforeEventDelivery ?? (() => Effect.void)),
                Stream.tap((event) =>
                  Effect.sync(() => {
                    if (event.type === "provider_session.updated") session = event.providerSession;
                  }),
                ),
                Stream.ensuring(
                  options.eventStreamsEnded === undefined
                    ? Effect.void
                    : Queue.offer(options.eventStreamsEnded, input.providerSessionId),
                ),
              ),
          ...(options.backgroundTasksEndWithProcess === false
            ? {}
            : { backgroundTasksEndWithProcess: true as const }),
          ...(options.canResumeAfterRestart === undefined
            ? {}
            : { canResumeAfterRestart: options.canResumeAfterRestart }),
          ...(options.runtimeIdleTimeoutMs === undefined
            ? {}
            : { idleTimeoutMs: options.runtimeIdleTimeoutMs }),
          ...(options.hasPendingBackgroundWork === undefined
            ? {}
            : { hasPendingBackgroundWork: options.hasPendingBackgroundWork }),
          ...(options.hasPendingBackgroundWorkForThread === undefined
            ? {}
            : {
                hasPendingBackgroundWorkForThread: () => options.hasPendingBackgroundWorkForThread!,
              }),
          ensureThread:
            options.ensureThread ?? (() => unimplemented("ensureThread unused in test")),
          ...(options.retireThreadForTransfer === undefined
            ? {}
            : {
                retireThreadForTransfer: options.retireThreadForTransfer,
              }),
          ...(options.captureRuntimeStop === undefined
            ? {}
            : { captureRuntimeStop: options.captureRuntimeStop }),
          ...(options.reconcileBindingPublication === undefined
            ? {}
            : { reconcileBindingPublication: options.reconcileBindingPublication }),
          resumeThread: (threadInput) =>
            Effect.gen(function* () {
              yield* Ref.update(state, (current) => ({
                ...current,
                resumeCount: current.resumeCount + 1,
              }));
              if (options.resumeThread !== undefined)
                return yield* options.resumeThread(threadInput);
              if (generation === undefined || input.runtimeLifecycle === undefined)
                return threadInput.providerThread;
              const threadId = threadInput.threadId ?? threadInput.providerThread.appThreadId;
              if (threadId === null || threadId === undefined)
                return yield* unimplemented("Missing load owner");
              yield* input.runtimeLifecycle.admit({ runtimeGeneration: generation, threadId });
              const value = {
                providerThread: threadInput.providerThread,
                runtimeGeneration: generation,
                requested: ProviderAdapter.requestedRuntimeIdentity(
                  threadInput.modelSelection ?? modelSelection,
                  CODEX_DRIVER,
                ),
                observed: ProviderAdapter.unobservedRuntimeIdentity(),
              };
              const publication = yield* input.runtimeLifecycle.prepareBindingPublication!(value);
              yield* options.beforePublication ?? Effect.void;
              return yield* publication.complete;
            }),
          startTurn: () => options.startTurn ?? Effect.void,
          resumeTurn: () => options.startTurn ?? Effect.void,
          compactThread: () => options.startTurn ?? Effect.void,
          steerTurn: () => Effect.void,
          interruptTurn: () =>
            Ref.update(state, (current) => ({
              ...current,
              interruptCount: current.interruptCount + 1,
            })).pipe(Effect.andThen(options.interruptTurn ?? Effect.void)),
          unloadThread: ({ providerThread, archive }) =>
            (options.beforeUnload ?? Effect.void).pipe(
              Effect.andThen(
                Ref.update(state, (current) => ({
                  ...current,
                  unloadedNativeThreadIds: [
                    ...current.unloadedNativeThreadIds,
                    providerThread.nativeThreadRef?.nativeId ?? "",
                  ],
                })),
              ),
              Effect.andThen(
                options.unloads === undefined
                  ? Effect.void
                  : Queue.offer(
                      options.unloads,
                      `${archive === true ? "archive" : "unload"}:${providerThread.nativeThreadRef?.nativeId}`,
                    ),
              ),
              Effect.andThen(archive === true ? (options.archive ?? Effect.void) : Effect.void),
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => unimplemented("readThreadSnapshot unused in test"),
          rollbackThread: () => unimplemented("rollbackThread unused in test"),
          forkThread: () => unimplemented("forkThread unused in test"),
        } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }),
  });
});

function layerTest(input: {
  readonly state: Ref.Ref<TestProviderRuntimeState>;
  readonly conversationLayer?: Layer.Layer<ConversationPolicy.ConversationPolicy>;
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
  readonly publishNativeLoads?: boolean;
  readonly beforePublication?: Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error>;
  readonly ensureThread?: ProviderAdapter.ProviderAdapterV2SessionRuntime["ensureThread"];
  readonly retireThreadForTransfer?: NonNullable<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["retireThreadForTransfer"]
  >;
  readonly captureRuntimeStop?: ProviderAdapter.ProviderAdapterV2SessionRuntime["captureRuntimeStop"];
  readonly failEventStream?: boolean;
  readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
  readonly extensionStatuses?: OrchestrationV2ProviderSession["extensionStatuses"];
  readonly startupPhase?: string;
  readonly mcpConfigs?: Ref.Ref<
    ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
  >;
  readonly beforeOpen?: BeforeProviderOpen;
  readonly beforeEventDelivery?: (event: ProviderAdapterV2Event) => Effect.Effect<void>;
  readonly onIngest?: (event: ProviderAdapterV2Event) => Effect.Effect<void>;
  readonly publicationFault?: Ref.Ref<PublicationFault | undefined>;
  readonly compactForContextHandoff?: ProviderAdapterV2SessionRuntime["compactForContextHandoff"];
  readonly readThreadActivity?: ProviderAdapterV2SessionRuntime["readThreadActivity"];
  readonly eventOriginMode?: "captured";
  readonly reconcileBindingPublication?: ProviderAdapterV2SessionRuntime["reconcileBindingPublication"];
  readonly resumeThread?: ProviderAdapterV2SessionRuntime["resumeThread"];
  readonly failReleaseEventWrites?: boolean;
  readonly flakyReleaseWrites?: FlakyReleaseWrites;
  readonly pauseAttachWrite?: Parameters<typeof layerPausingAttachEventSink>[0];
  readonly beforeUnchangedWrite?: Ref.Ref<Effect.Effect<void>>;
  readonly beforeTurnItemsWrite?: Ref.Ref<ReadonlyArray<Effect.Effect<void>>>;
  readonly mcpRegistryLayer?: Layer.Layer<McpSessionRegistry.McpSessionRegistry>;
  readonly pauseResolve?: {
    readonly armed: Ref.Ref<boolean>;
    readonly paused: Deferred.Deferred<void>;
  };
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
  readonly backgroundTasksEndWithProcess?: boolean;
  readonly canResumeAfterRestart?: boolean;
  readonly runtimeIdleTimeoutMs?: number;
  readonly hangSessionScopeClose?: boolean;
  readonly startTurn?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly interruptTurn?: Effect.Effect<void>;
  readonly beforeUnload?: Effect.Effect<void>;
  readonly unloads?: Queue.Queue<string>;
  readonly archive?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly spawnBeforeOpen?: boolean;
  readonly scopeCloseReached?: Deferred.Deferred<void>;
  readonly scopeCloseGate?: Deferred.Deferred<void>;
  readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
  readonly retired?: Deferred.Deferred<void>;
  readonly releaseRecorded?: Deferred.Deferred<void>;
  readonly beforeReleaseRosterRead?: Effect.Effect<void>;
  readonly instanceRegistryLayer?: (
    adapter: ProviderAdapter.ProviderAdapterV2["Service"],
  ) => Layer.Layer<ProviderInstanceRegistry.ProviderInstanceRegistry>;
  readonly pauseReleaseStatusWrite?: {
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
  readonly serverSettingsLayer?: ReturnType<typeof ServerSettings.layerTest>;
  readonly installationGateLayer?: Layer.Layer<ProviderInstallationGate.ProviderInstallationGate>;
  readonly portDiscoveryLayer?: Layer.Layer<PortScanner.PortDiscovery>;
}) {
  const beforeReleaseRosterRead = input.beforeReleaseRosterRead;
  const layerSessionProjections =
    beforeReleaseRosterRead === undefined
      ? layerTestStores
      : Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.map(ProjectionStore.ProjectionStoreV2, (store) =>
            ProjectionStore.ProjectionStoreV2.of({
              ...store,
              getThreadRecords: (threadId, keys, filter) =>
                (keys.length === 1 && keys[0] === "providerThreads"
                  ? beforeReleaseRosterRead
                  : Effect.void
                ).pipe(Effect.andThen(store.getThreadRecords(threadId, keys, filter))),
            }),
          ),
        ).pipe(Layer.provideMerge(layerTestStores));
  const layerConfiguredEventSink =
    input.publicationFault !== undefined
      ? layerPublicationFaultSink(input.publicationFault)
      : input.flakyReleaseWrites !== undefined
        ? layerFlakyReleaseEventSink(input.flakyReleaseWrites)
        : input.pauseAttachWrite !== undefined
          ? layerPausingAttachEventSink(input.pauseAttachWrite)
          : input.beforeUnchangedWrite !== undefined
            ? layerBeforeUnchangedWriteEventSink(
                input.beforeUnchangedWrite,
                input.beforeTurnItemsWrite,
              )
            : input.failReleaseEventWrites
              ? layerFailingReleaseEventSink
              : input.releaseRecorded !== undefined
                ? layerReleaseRecordedEventSink(input.releaseRecorded)
                : input.pauseReleaseStatusWrite !== undefined
                  ? layerPausingReleaseStatusEventSink(input.pauseReleaseStatusWrite)
                  : layerTestEventSink;
  const layerRegistry = Layer.unwrap(
    makeProviderAdapter(input.state, {
      failEventStream: input.failEventStream ?? false,
      ...(input.publishNativeLoads === undefined
        ? {}
        : { publishNativeLoads: input.publishNativeLoads }),
      ...(input.beforePublication === undefined
        ? {}
        : { beforePublication: input.beforePublication }),
      ...(input.ensureThread === undefined ? {} : { ensureThread: input.ensureThread }),
      ...(input.retireThreadForTransfer === undefined
        ? {}
        : { retireThreadForTransfer: input.retireThreadForTransfer }),
      ...(input.captureRuntimeStop === undefined
        ? {}
        : { captureRuntimeStop: input.captureRuntimeStop }),
      ...(input.normalizeThreadLoadModelSelection === undefined
        ? {}
        : { normalizeThreadLoadModelSelection: input.normalizeThreadLoadModelSelection }),
      ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      ...(input.extensionStatuses === undefined
        ? {}
        : { extensionStatuses: input.extensionStatuses }),
      ...(input.startupPhase === undefined ? {} : { startupPhase: input.startupPhase }),
      ...(input.mcpConfigs === undefined ? {} : { mcpConfigs: input.mcpConfigs }),
      ...(input.beforeOpen === undefined ? {} : { beforeOpen: input.beforeOpen }),
      ...(input.beforeEventDelivery === undefined
        ? {}
        : { beforeEventDelivery: input.beforeEventDelivery }),
      ...(input.compactForContextHandoff === undefined
        ? {}
        : { compactForContextHandoff: input.compactForContextHandoff }),
      ...(input.readThreadActivity === undefined
        ? {}
        : { readThreadActivity: input.readThreadActivity }),
      ...(input.eventOriginMode === undefined ? {} : { eventOriginMode: input.eventOriginMode }),
      ...(input.reconcileBindingPublication === undefined
        ? {}
        : { reconcileBindingPublication: input.reconcileBindingPublication }),
      ...(input.resumeThread === undefined ? {} : { resumeThread: input.resumeThread }),
      ...(input.hasPendingBackgroundWork === undefined
        ? {}
        : { hasPendingBackgroundWork: input.hasPendingBackgroundWork }),
      ...(input.hasPendingBackgroundWorkForThread === undefined
        ? {}
        : { hasPendingBackgroundWorkForThread: input.hasPendingBackgroundWorkForThread }),
      ...(input.backgroundTasksEndWithProcess === undefined
        ? {}
        : { backgroundTasksEndWithProcess: input.backgroundTasksEndWithProcess }),
      ...(input.canResumeAfterRestart === undefined
        ? {}
        : { canResumeAfterRestart: input.canResumeAfterRestart }),
      ...(input.runtimeIdleTimeoutMs === undefined
        ? {}
        : { runtimeIdleTimeoutMs: input.runtimeIdleTimeoutMs }),
      ...(input.hangSessionScopeClose === undefined
        ? {}
        : { hangSessionScopeClose: input.hangSessionScopeClose }),
      ...(input.startTurn === undefined ? {} : { startTurn: input.startTurn }),
      ...(input.interruptTurn === undefined ? {} : { interruptTurn: input.interruptTurn }),
      ...(input.beforeUnload === undefined ? {} : { beforeUnload: input.beforeUnload }),
      ...(input.unloads === undefined ? {} : { unloads: input.unloads }),
      ...(input.archive === undefined ? {} : { archive: input.archive }),
      ...(input.spawnBeforeOpen === undefined ? {} : { spawnBeforeOpen: input.spawnBeforeOpen }),
      ...(input.scopeCloseReached === undefined
        ? {}
        : { scopeCloseReached: input.scopeCloseReached }),
      ...(input.scopeCloseGate === undefined ? {} : { scopeCloseGate: input.scopeCloseGate }),
      ...(input.eventStreamsEnded === undefined
        ? {}
        : { eventStreamsEnded: input.eventStreamsEnded }),
    }).pipe(
      Effect.map((openedAdapter) => {
        const adapter =
          input.retired === undefined
            ? openedAdapter
            : { ...openedAdapter, retired: Deferred.await(input.retired) };
        if (input.instanceRegistryLayer !== undefined) {
          return ProviderAdapterRegistry.layerFromProviderInstanceRegistry.pipe(
            Layer.provide(
              Layer.mergeAll(input.instanceRegistryLayer(adapter), ModelManifest.layerTest),
            ),
          );
        }
        const single = ProviderAdapterRegistry.layerSingle(adapter);
        const getMetadata = input.getMetadata;
        if (getMetadata === undefined) return single;
        return Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.map(ProviderAdapterRegistry.ProviderAdapterRegistryV2, (registry) =>
            ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
              ...registry,
              getMetadata,
              get: (instanceId) =>
                getMetadata(instanceId).pipe(
                  Effect.map((metadata) => ({
                    ...adapter,
                    instanceId,
                    driver: metadata.driver,
                    openSession: (input) =>
                      adapter.openSession(input).pipe(
                        Effect.map((runtime) => ({
                          ...runtime,
                          instanceId,
                          driver: metadata.driver,
                          providerSession: {
                            ...runtime.providerSession,
                            providerInstanceId: instanceId,
                            driver: metadata.driver,
                          },
                        })),
                      ),
                  })),
                ),
            }),
          ),
        ).pipe(Layer.provide(single));
      }),
    ),
  );
  const layerConfiguredMcpRegistry =
    input.mcpRegistryLayer ??
    (input.pauseResolve === undefined
      ? layerTestMcpRegistry
      : layerPausingMcpRegistry(input.pauseResolve);
  const layerProjectMetadata = ProjectEnrichmentService.layer.pipe(
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer))),
    Layer.provideMerge(WorkspacePaths.layer),
  );
  const layerTestProjectService = RuntimeLayer.layerProjectService.pipe(
    Layer.provide(layerProjectMetadata),
    Layer.provide(layerRealGit),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(ProjectStore.layer),
    Layer.provide(layerTestDatabase),
  );
  const layerProviderEventIngestorTest = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProviderInstanceRegistry.layerEmpty,
        layerConfiguredEventSink,
        IdAllocator.layer,
        layerTestStores,
        ThreadCommandExecutor.layer,
      ).pipe(Layer.provideMerge(layerRealGit)),
    ),
  );
  const providerEventIngestorTestLayer =
    input.onIngest === undefined
      ? baseIngestorLayer
      : Layer.effect(
          ProviderEventIngestor.ProviderEventIngestorV2,
          Effect.gen(function* () {
            const delegate = yield* ProviderEventIngestor.ProviderEventIngestorV2;
            return ProviderEventIngestor.ProviderEventIngestorV2.of({
              ...delegate,
              ingestNormalized: (request) =>
                (input.onIngest?.(request.event) ?? Effect.void).pipe(
                  Effect.andThen(delegate.ingestNormalized(request)),
                ),
            });
          }),
        ).pipe(Layer.provide(baseIngestorLayer));
  return Layer.mergeAll(
    Layer.succeed(StartAdmission.CurrentRevalidation, makeTestAdmission().check),
    layerTestStores,
    layerConfiguredEventSink,
    layerTestProjectService,
    EffectOutbox.layer.pipe(Layer.provide(layerTestDatabase)),
    IdAllocator.layer,
    layerConfiguredMcpRegistry,
    McpProviderSessions.layer,
    providerEventIngestorTestLayer,
    ThreadCommandExecutor.layer,
    ...(input.serverSettingsLayer === undefined ? [] : [input.serverSettingsLayer]),
    ProviderSessionManager.layerWithOptions({
      ...(input.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: input.idleTimeoutMs }),
      ...(input.maxIdlePinMs === undefined ? {} : { maxIdlePinMs: input.maxIdlePinMs }),
    }).pipe(
      Layer.provide(input.conversationLayer ?? Layer.empty),
      Layer.provide(
        Layer.mergeAll(
          layerRegistry.pipe(Layer.provideMerge(McpProviderSessions.layer)),
          CommandOutputHub.layer.pipe(
            Layer.provide(Layer.merge(layerConfiguredEventSink, layerTestStores)),
          ),
          layerConfiguredEventSink,
          IdAllocator.layer,
          providerEventIngestorTestLayer,
          layerTestDatabase,
          layerConfiguredMcpRegistry,
          layerSessionProjections,
          input.installationGateLayer ?? ProviderInstallationGate.layer,
          ThreadCommandExecutor.layer,
          ...(input.serverSettingsLayer === undefined ? [] : [input.serverSettingsLayer]),
          layerTestProjectService,
          ...(input.portDiscoveryLayer === undefined ? [] : [input.portDiscoveryLayer]),
        ),
      ),
    ),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
}

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-provider-session-manager")),
  getDescriptor: Effect.die("unused"),
});

const layerTestMcpRegistry = Layer.effect(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.__testing.make(),
).pipe(
  Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
  Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerPausingMcpRegistry = (pause: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    Effect.gen(function* () {
      const delegate = yield* McpSessionRegistry.McpSessionRegistry;
      return McpSessionRegistry.McpSessionRegistry.of({
        ...delegate,
        resolve: (rawToken) =>
          Ref.getAndSet(pause.armed, false).pipe(
            Effect.flatMap((armed) =>
              armed
                ? Deferred.succeed(pause.paused, undefined).pipe(Effect.andThen(Effect.never))
                : delegate.resolve(rawToken),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(layerTestMcpRegistry));

const seedBrowserAccessProject = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const at = "2026-01-01T00:00:00.000Z";
    yield* projects.apply({
      aggregateKind: "project",
      aggregateId: projectId,
      sequence: 1,
      occurredAt: at,
      eventId: EventId.make(`project:${projectId}`),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Browser access project",
        workspaceRoot: process.cwd(),
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    });
  });

// Settings reads fail after the first `readsBeforeFailure`, as when the secret store can't be read.
const unreadableSettings =
  (readsBeforeFailure: number) => (layer: ReturnType<typeof ServerSettings.layerTest>) =>
    Layer.effect(
      ServerSettings.ServerSettingsService,
      Effect.gen(function* () {
        const service = yield* ServerSettings.ServerSettingsService;
        let reads = 0;
        return ServerSettings.ServerSettingsService.of({
          ...service,
          getSettings: Effect.suspend(() =>
            reads++ < readsBeforeFailure
              ? service.getSettings
              : Effect.fail(
                  new ServerSettingsError({
                    settingsPath: "settings.json",
                    operation: "read-secret",
                  }),
                ),
          ),
        });
      }),
    ).pipe(Layer.provide(layer));

function runBrowserAccessScenario(input: {
  readonly enableAgentBrowserAccess: boolean;
  readonly projectOverride: boolean;
  readonly deviceOverride?: boolean;
  readonly enableAgentDeviceAccess?: boolean;
  readonly enableDeviceSupport?: boolean;
  readonly createThread?: boolean;
  readonly projectExists?: boolean;
  readonly delegatedBy?: ThreadId;
  readonly toolOverrides?: ThreadToolOverrides;
  readonly settingsUnreadable?: boolean;
  readonly settingsReadsBeforeFailure?: number;
  readonly mcpServers?: ServerSettingsType["mcpServers"];
  readonly projectMcpServers?: McpServerProjectOverrides;
  readonly disabledAgentMcpServers?: ReadonlyArray<string>;
}) {
  return Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const projectId = ProjectId.make("project-provider-session-manager-browser-access");
    const threadId = ThreadId.make("thread-provider-session-manager-browser-access");

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      if (input.projectExists !== false) {
        yield* seedBrowserAccessProject(projectId);
      }
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      if (input.createThread !== false) {
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now,
              projectId,
              ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
              ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
            }),
          ],
        });
      }
      yield* manager
        .open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.ignore);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          mcpConfigs,
          serverSettingsLayer: (input.settingsUnreadable === true ||
            input.settingsReadsBeforeFailure !== undefined
            ? unreadableSettings(input.settingsReadsBeforeFailure ?? 0)
            : (layer: ReturnType<typeof ServerSettings.layerTest>) => layer)(
            ServerSettings.layerTest({
              enableAgentBrowserAccess: input.enableAgentBrowserAccess,
              ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
              ...(input.disabledAgentMcpServers === undefined
                ? {}
                : { disabledAgentMcpServers: input.disabledAgentMcpServers }),
              ...(input.enableAgentDeviceAccess === undefined
                ? {}
                : { enableAgentDeviceAccess: input.enableAgentDeviceAccess }),
              ...(input.enableDeviceSupport === undefined
                ? {}
                : { enableDeviceSupport: input.enableDeviceSupport }),
              projectSettingsOverrides: {
                [projectId]: {
                  enableAgentBrowserAccess: input.projectOverride,
                  ...(input.deviceOverride === undefined
                    ? {}
                    : { enableAgentDeviceAccess: input.deviceOverride }),
                  ...(input.projectMcpServers === undefined
                    ? {}
                    : { mcpServers: input.projectMcpServers }),
                },
              },
            }),
          ),
        }),
      ),
    );

    return (yield* Ref.get(mcpConfigs))[0];
  });
}

it.effect("ProviderSessionManagerV2 opens independent sessions concurrently", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const openStartedCount = yield* Ref.make(0);
    const firstOpenStarted = yield* Deferred.make<void>();
    const secondOpenStarted = yield* Deferred.make<void>();
    const releaseOpens = yield* Deferred.make<void>();
    const beforeOpen = () =>
      Effect.gen(function* () {
        const openNumber = yield* Ref.modify(openStartedCount, (count) => [count + 1, count + 1]);
        yield* Deferred.succeed(openNumber === 1 ? firstOpenStarted : secondOpenStarted, undefined);
        yield* Deferred.await(releaseOpens);
      });

    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread-provider-session-manager-concurrent-a");
      const secondThreadId = ThreadId.make("thread-provider-session-manager-concurrent-b");
      const firstProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: firstThreadId,
      });
      const secondProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: secondThreadId,
      });

      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
        ],
      });
      const firstFiber = yield* manager
        .open({
          ...makeTestAdmission().input,
          threadId: firstThreadId,
          providerSessionId: firstProviderSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(firstOpenStarted);
      const secondFiber = yield* manager
        .open({
          ...makeTestAdmission().input,
          threadId: secondThreadId,
          providerSessionId: secondProviderSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);

      yield* Deferred.await(secondOpenStarted);
      assert.equal(yield* Ref.get(openStartedCount), 2);
      yield* Deferred.succeed(releaseOpens, undefined);
      const [firstRuntime, secondRuntime] = yield* Effect.all([
        Fiber.join(firstFiber),
        Fiber.join(secondFiber),
      ]);
      assert.notStrictEqual(firstRuntime, secondRuntime);
      assert.equal((yield* Ref.get(state)).openCount, 2);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen,
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 closes every live session for a provider instance", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread-provider-session-manager-logout-a");
      const secondThreadId = ThreadId.make("thread-provider-session-manager-logout-b");
      const firstProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: firstThreadId,
      });
      const secondProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: secondThreadId,
      });

      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
        ],
      });
      yield* manager.open({
        ...makeTestAdmission().input,
        threadId: firstThreadId,
        providerSessionId: firstProviderSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.open({
        ...makeTestAdmission().input,
        threadId: secondThreadId,
        providerSessionId: secondProviderSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* manager.closeInstance(modelSelection.instanceId);

      assert.isTrue(Option.isNone(yield* manager.get(firstProviderSessionId)));
      assert.isTrue(Option.isNone(yield* manager.get(secondProviderSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 2);
      // Like Codex and Claude, the fake adapter never ends its event queue; release must still stop the pump.
      const ended = [yield* Queue.take(eventStreamsEnded), yield* Queue.take(eventStreamsEnded)];
      assert.sameMembers(ended, [firstProviderSessionId, secondProviderSessionId]);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          eventStreamsEnded,
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 opens provider sessions inside the installation gate", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const log: Array<string> = [];
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const threadId = ThreadId.make("thread-provider-session-manager-installation-gate");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
        ],
      });

      yield* manager.open({
        ...makeTestAdmission().input,
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });

      assert.deepStrictEqual(log, [`enter ${modelSelection.instanceId}`, "openSession", "exit"]);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen: () => Effect.sync(() => log.push("openSession")),
          installationGateLayer: Layer.succeed(
            ProviderInstallationGate.ProviderInstallationGate,
            ProviderInstallationGate.ProviderInstallationGate.of({
              execute: (instanceId, gated) =>
                Effect.sync(() => log.push(`enter ${instanceId}`)).pipe(
                  Effect.andThen(gated),
                  Effect.ensuring(Effect.sync(() => log.push("exit"))),
                ),
              update: () => Effect.die("unused"),
            }),
          ),
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 releases sessions when their provider instance retires", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
    const retired = yield* Deferred.make<void>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-retired");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
        ...makeTestAdmission().input,
      });
      assert.isTrue(yield* manager.isLive(providerSessionId));

      yield* Deferred.succeed(retired, undefined);

      assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
      assert.isFalse(yield* manager.isLive(providerSessionId));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    });

    yield* effect.pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, eventStreamsEnded, retired })),
    );
  }),
);

it.effect("ProviderSessionManagerV2 opens a duplicate session only once", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const openStartedCount = yield* Ref.make(0);
    const firstOpenStarted = yield* Deferred.make<void>();
    const releaseOpen = yield* Deferred.make<void>();
    const beforeOpen = () =>
      Ref.updateAndGet(openStartedCount, (count) => count + 1).pipe(
        Effect.tap(() => Deferred.succeed(firstOpenStarted, undefined)),
        Effect.andThen(Deferred.await(releaseOpen)),
      );

    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-single-flight");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const open = manager.open({
        ...makeTestAdmission().input,
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const firstFiber = yield* open.pipe(Effect.forkScoped);
      yield* Deferred.await(firstOpenStarted);
      const secondFiber = yield* open.pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(openStartedCount), 1);

      yield* Deferred.succeed(releaseOpen, undefined);
      const [firstRuntime, secondRuntime] = yield* Effect.all([
        Fiber.join(firstFiber),
        Fiber.join(secondFiber),
      ]);
      assert.strictEqual(firstRuntime, secondRuntime);
      assert.equal((yield* Ref.get(state)).openCount, 1);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen,
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 starts a thread's session without its last agent's OOM kill",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const owner = ThreadId.make("thread-provider-session-manager-oom-owner");
      const joiner = ThreadId.make("thread-provider-session-manager-oom-joiner");
      const oomKilledThreads = new Set<string>([owner, joiner]);
      const agentScope = {
        ...AgentScope.defaultValue(),
        oomKilled: (id: string) => Effect.sync(() => oomKilledThreads.has(id)),
        clear: (id: string) => Effect.sync(() => void oomKilledThreads.delete(id)),
      };

      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: owner,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: owner, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: joiner, now }),
          ],
        });
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId: owner,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.isFalse(yield* agentScope.oomKilled(owner));

        yield* manager.open({
          ...makeTestAdmission().input,
          threadId: joiner,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.isFalse(yield* agentScope.oomKilled(joiner));

        oomKilledThreads.add(owner);
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId: owner,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.isTrue(yield* agentScope.oomKilled(owner));
        assert.equal((yield* Ref.get(state)).openCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })),
        Effect.provideService(AgentScope, agentScope),
      );
    }),
);

it.effect("ProviderSessionManagerV2 cleans up an open interrupted mid-handshake", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const handshakeStarted = yield* Deferred.make<void>();
    const holdHandshake = yield* Ref.make(true);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-interrupted-open");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });

      const opening = yield* manager
        .open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(handshakeStarted);
      const issued = (yield* Ref.get(mcpConfigs)).at(-1);
      const token = issued?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(token);
      assert.isDefined(yield* registry.resolve(token!));

      yield* Fiber.interrupt(opening);

      assert.equal((yield* Ref.get(state)).closeCount, 1);
      assert.isUndefined(yield* registry.resolve(token!));
      assert.isUndefined(yield* mcpSessions.read(threadId));
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));

      yield* Ref.set(holdHandshake, false);
      yield* manager.open({
        ...makeTestAdmission().input,
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const replacement = (yield* Ref.get(mcpConfigs)).at(-1);
      const replacementToken = replacement?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(replacementToken);
      assert.notEqual(replacementToken, token);
      const projection = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(projection.providerSessions.at(-1)?.status, "ready");

      yield* manager.close(providerSessionId);
      assert.isUndefined(yield* registry.resolve(replacementToken!));
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          mcpConfigs,
          beforeOpen: () =>
            Ref.get(holdHandshake).pipe(
              Effect.flatMap((hold) =>
                hold
                  ? Deferred.succeed(handshakeStarted, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
              ),
            ),
          spawnBeforeOpen: true,
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 keeps a shared session busy when another thread's start is stopped early",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const projectId = ProjectId.make("project-provider-session-manager-shared-stopped-start");
      const holdProjectRead = yield* Ref.make(false);
      const projectReadHeld = yield* Deferred.make<void>();
      const projectServiceLayer = Layer.mock(ProjectService.ProjectService)({
        getById: (requestedProjectId) =>
          Ref.get(holdProjectRead).pipe(
            Effect.flatMap((hold) =>
              hold
                ? Deferred.succeed(projectReadHeld, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.succeedSome(makeBrowserAccessProject(requestedProjectId)),
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadA = ThreadId.make("thread-provider-session-manager-shared-stopped-a");
        const threadB = ThreadId.make("thread-provider-session-manager-shared-stopped-b");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadA, now, projectId }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadB, now, projectId }),
          ],
        });
        const runtime = yield* manager.open({
          ...makeTestAdmission().input,
          threadId: threadA,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId: threadB,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const startTurn = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
            return yield* startTestTurn(runtime, {
              ...makeTestAdmission().input,
              appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
              threadId,
              runId,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
              rootNodeId: idAllocator.derive.rootNode({ runId }),
              providerThread: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
                text: "turn",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            });
          });

        yield* startTurn(threadB);

        yield* manager.detach({ providerSessionId, threadId: threadA });
        yield* Ref.set(holdProjectRead, true);
        const startingA = yield* startTurn(threadA).pipe(Effect.forkChild);
        yield* Deferred.await(projectReadHeld);
        yield* Fiber.interrupt(startingA);

        yield* TestClock.adjust("2 seconds");
        yield* Effect.yieldNow;
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            projectServiceLayer,
            serverSettingsLayer: ServerSettings.layerTest({
              projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: true } },
            }),
          }),
        ),
      );
    }),
);

// regression: #15571 an interrupted session start did not clean up
it.effect(
  "ProviderSessionManagerV2 keeps a shared session a sibling is busy on when releasing",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const stopping = ThreadId.make("thread-provider-session-manager-release-stopping");
        const sibling = ThreadId.make("thread-provider-session-manager-release-sibling");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: stopping, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: sibling, now }),
          ],
        });
        const runtime = yield* manager.open({
          ...makeTestAdmission().input,
          threadId: stopping,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId: sibling,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const providerThreadOf = (threadId: ThreadId) =>
          makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: `native-${threadId}`,
          });
        const runId = idAllocator.derive.run({ threadId: sibling, ordinal: 1 });
        yield* startTestTurn(runtime, {
          ...makeTestAdmission().input,
          appThread: (yield* projectionStore.getThreadProjection(sibling)).thread,
          threadId: sibling,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread: providerThreadOf(sibling),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* idAllocator.allocate.message({ threadId: sibling, ordinal: 1 }),
            text: "turn",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });
        const release = (own: ThreadId) =>
          manager.releaseUnlessBusy({
            providerSessionId,
            ownProviderThreadIds: [providerThreadOf(own).id],
            throughRunOrdinal: 1,
            reason: "manual_shutdown",
          });

        assert.isFalse(yield* release(stopping));
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.isTrue(yield* release(sibling));
        assert.isFalse(yield* manager.isLive(providerSessionId));

        // A turn that starts on a runtime released meanwhile fails instead of running on it.
        const startOnReleasedRuntime = Effect.gen(function* () {
          const lateRunId = idAllocator.derive.run({ threadId: stopping, ordinal: 1 });
          return yield* Effect.flip(
            startTestTurn(runtime, {
              ...makeTestAdmission().input,
              appThread: (yield* projectionStore.getThreadProjection(stopping)).thread,
              threadId: stopping,
              runId: lateRunId,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: idAllocator.derive.runAttempt({ runId: lateRunId, attemptOrdinal: 1 }),
              rootNodeId: idAllocator.derive.rootNode({ runId: lateRunId }),
              providerThread: providerThreadOf(stopping),
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: yield* idAllocator.allocate.message({ threadId: stopping, ordinal: 1 }),
                text: "turn",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            }),
          );
        });
        const releasedBinding = {
          _tag: "ProviderRuntimeBindingError" as const,
          detail: "The captured native runtime attachment is no longer live.",
        };
        assert.include(yield* startOnReleasedRuntime, releasedBinding);

        // Nor may it leave its turn busy on a replacement opened under the same id.
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId: sibling,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.include(yield* startOnReleasedRuntime, releasedBinding);
        assert.isTrue(yield* release(sibling));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60 * 60_000 })));
    }),
);

it.effect("ProviderSessionManagerV2 stops a session still opening when its layer shuts down", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const handshakeStarted = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-shutdown-during-open");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager
        .open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkDetach);
      yield* Deferred.await(handshakeStarted);
      assert.equal((yield* Ref.get(state)).closeCount, 0);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen: () =>
            Deferred.succeed(handshakeStarted, undefined).pipe(Effect.andThen(Effect.never)),
          spawnBeforeOpen: true,
        }),
      ),
    );

    assert.equal((yield* Ref.get(state)).closeCount, 1);
  }),
);

it.effect(
  "ProviderSessionManagerV2 projects idle extension statuses and rejects a retired runtime's updates",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread-extension-status");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        const runtime = yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const firstClient = yield* runtime.subscribeEvents!;
        const secondClient = yield* runtime.subscribeEvents!;
        const oldQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(oldQueue);
        const statuses = [{ key: "watch", text: "Watching 4 files" }];
        yield* Queue.offer(oldQueue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: { ...runtime.providerSession, extensionStatuses: statuses },
        });
        yield* Effect.all([
          firstClient.events.pipe(Stream.runHead),
          secondClient.events.pipe(Stream.runHead),
        ]);
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)
            ?.extensionStatuses,
          statuses,
        );
        const reused = yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.deepEqual(reused.providerSession.extensionStatuses, statuses);
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "provider-session.updated",
              threadId,
              driver: CODEX_DRIVER,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: yield* DateTime.now,
              payload: reused.providerSession,
            },
          ],
        });
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)
            ?.extensionStatuses,
          statuses,
        );
        yield* manager.close(providerSessionId);
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)
            ?.extensionStatuses,
          [],
        );
        const replacement = yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const replacementClient = yield* replacement.subscribeEvents!;
        const newQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(newQueue);
        yield* Queue.offer(oldQueue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: {
            ...runtime.providerSession,
            extensionStatuses: [{ key: "stale", text: "Old session" }],
          },
        });
        yield* Queue.offer(newQueue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: {
            ...replacement.providerSession,
            extensionStatuses: [{ key: "new", text: "New session" }],
          },
        });
        yield* replacementClient.events.pipe(Stream.runHead);
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)
            ?.extensionStatuses,
          [{ key: "new", text: "New session" }],
        );
        assert.lengthOf((yield* projectionStore.getThreadProjection(threadId)).messages, 0);
        assert.lengthOf((yield* projectionStore.getThreadProjection(threadId)).turnItems, 0);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            extensionStatuses: [{ key: "initial", text: "Watching" }],
          }),
        ),
      );
    }),
);

it.effect.each([
  { resume: "native resume", supportsNativeResume: true, minutes: 2 },
  { resume: "no native resume", supportsNativeResume: false, minutes: 30 },
  {
    resume: "turn resume but no restart resume",
    supportsNativeResume: true,
    canResumeAfterRestart: false,
    minutes: 30,
  },
  {
    resume: "restart resume and its own idle timeout",
    supportsNativeResume: true,
    canResumeAfterRestart: true,
    runtimeIdleTimeoutMs: 30 * 60_000,
    minutes: 30,
  },
])(
  "ProviderSessionManagerV2 releases an idle session with $resume after $minutes minutes",
  ({ supportsNativeResume, canResumeAfterRestart, runtimeIdleTimeoutMs, minutes }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const capabilities = {
        ...CodexCapabilities,
        turns: { ...CodexCapabilities.turns, supportsNativeResume },
      };
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-default-idle-timeout");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* TestClock.adjust(minutes * 60_000 - 1_000);
        assert.isTrue(yield* manager.isLive(providerSessionId));
        yield* TestClock.adjust("1 second");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities,
            ...(canResumeAfterRestart === undefined ? {} : { canResumeAfterRestart }),
            ...(runtimeIdleTimeoutMs === undefined ? {} : { runtimeIdleTimeoutMs }),
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 interrupts event subscriptions on server shutdown", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-shutdown-subscription");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        ...makeTestAdmission().input,
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const bufferedSubscription = yield* runtime.subscribeEvents!;
      const activeSubscription = yield* runtime.subscribeEvents!;
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterQueue);
      yield* Queue.offer(adapterQueue!, {
        type: "provider_session.updated",
        driver: CODEX_DRIVER,
        providerSession: runtime.providerSession,
      });
      assert.isTrue(Option.isSome(yield* activeSubscription.events.pipe(Stream.runHead)));

      yield* manager.shutdown;

      const exit = yield* bufferedSubscription.events.pipe(Stream.runCollect, Effect.exit);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }),
);

it.effect("ProviderSessionManagerV2 drains subscribers when the provider stops", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const closes = yield* Queue.unbounded<string>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-provider-stop");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        ...makeTestAdmission().input,
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const subscription = yield* runtime.subscribeEvents!;
      const ingesting = yield* Deferred.make<void>();
      const allowCommit = yield* Deferred.make<void>();
      let committed = false;
      const collected = yield* subscription.events.pipe(
        Stream.tap((event) =>
          event.type !== "turn.terminal"
            ? Effect.void
            : Deferred.succeed(ingesting, undefined).pipe(
                Effect.andThen(Deferred.await(allowCommit)),
                Effect.andThen(
                  Effect.sync(() => {
                    committed = true;
                  }),
                ),
              ),
        ),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterQueue);
      const providerThreadId = idAllocator.derive.providerThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "provider-stop-thread",
      });
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: CODEX_DRIVER,
        nativeTurnId: "provider-stop-turn",
      });
      yield* Queue.offer(adapterQueue!, {
        type: "turn.terminal",
        driver: CODEX_DRIVER,
        providerThreadId,
        providerTurnId,
        runOrdinal: 1,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Queue.offer(adapterQueue!, {
        type: "provider_session.updated",
        driver: CODEX_DRIVER,
        providerSession: {
          ...runtime.providerSession,
          status: "stopped",
          updatedAt: now,
        },
      });
      yield* Queue.end(adapterQueue!);

      yield* Deferred.await(ingesting);
      assert.isFalse(committed);
      assert.equal((yield* Ref.get(state)).closeCount, 0);
      const siblingThread = ThreadId.make("provider-stop-independent-sibling");
      const siblingSession = yield* idAllocator.allocate.providerSession({
        threadId: siblingThread,
        providerInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({
            idAllocator,
            threadId: siblingThread,
            now,
          }),
        ],
      });
      const sibling = yield* manager.open({
        ...makeTestAdmission().input,
        threadId: siblingThread,
        providerSessionId: siblingSession,
        modelSelection,
        runtimePolicy,
      });
      assert.equal((yield* Ref.get(state)).closeCount, 0);
      yield* Deferred.succeed(allowCommit, undefined);
      const events = Array.from(yield* Fiber.join(collected));
      assert.isTrue(committed);
      assert.strictEqual(Option.getOrUndefined(yield* manager.get(siblingSession)), sibling);
      assert.deepEqual(
        events.map((event) => event.type),
        ["turn.terminal", "provider_session.updated"],
      );
      assert.equal(yield* Queue.take(closes), "close");
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    });

    yield* effect.pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, unloads: closes })),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 issues MCP credentials before opening and revokes them on close",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-mcp");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        const captured = (yield* Ref.get(mcpConfigs))[0];
        assert.isDefined(captured);
        assert.equal(captured?.threadId, threadId);
        assert.equal(captured?.providerInstanceId, modelSelection.instanceId);
        assert.equal(captured?.endpoint, "http://127.0.0.1:43123/mcp");
        const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(token);
        const resolved = yield* registry.resolve(token!);
        assert.equal(resolved?.thread.threadId, threadId);
        assert.deepEqual(
          resolved?.capabilities,
          new Set(["preview", "orchestration", "worktree", "pull-requests", "issues"]),
        );

        assert.isFalse(yield* captured!.hasPendingWake!);

        const thread = yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(threadId);
        const at = DateTime.formatIso(now);
        for (const checksPending of [undefined, true, false]) {
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "thread.pull-request-synced",
                threadId,
                occurredAt: now,
                payload: {
                  ...thread,
                  pullRequests: [
                    {
                      host: "github.com",
                      repository: "example/app",
                      number: 12,
                      url: "https://github.com/example/app/pull/12",
                      source: "agent",
                      linkedAt: at,
                      snapshot: null,
                      stack: null,
                      watch: {
                        startedAt: at,
                        headSha: null,
                        failedChecks: [],
                        passed: false,
                        passedChecks: [],
                        remarksThrough: at,
                        remarkIds: [],
                        conflicting: false,
                        wakes: 0,
                        ...(checksPending === undefined ? {} : { checksPending }),
                      },
                    },
                  ],
                },
              },
            ],
          });
          assert.equal(yield* captured!.hasPendingWake!, checksPending !== false);
        }

        yield* manager.close(providerSessionId);
        assert.isUndefined(yield* mcpSessions.read(threadId));
        assert.isUndefined(yield* registry.resolve(token!));
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 withholds the preview capability when agent browser access is off",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-no-browser");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        const captured = (yield* Ref.get(mcpConfigs))[0];
        assert.isDefined(captured);
        assert.equal(captured?.browserToolsAvailable, false);
        const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
        const resolved = yield* registry.resolve(token!);
        assert.deepEqual(
          resolved?.capabilities,
          new Set(["orchestration", "worktree", "pull-requests", "issues"]),
        );

        yield* manager.close(providerSessionId);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
            serverSettingsLayer: ServerSettings.layerTest({
              enableAgentBrowserAccess: false,
            }).pipe(Layer.orDie),
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 honors a project browser-access opt-out", () =>
  Effect.gen(function* () {
    const captured = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      projectOverride: false,
    });
    assert.isDefined(captured);
    assert.equal(captured?.browserToolsAvailable, false);
  }),
);

it.effect("ProviderSessionManagerV2 terminal detach revokes the thread's MCP credential", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-terminal-detach");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({
        ...makeTestAdmission().input,
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const issued = (yield* Ref.get(mcpConfigs)).at(-1);
      const token = issued?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(yield* registry.resolve(token!));

      yield* manager.detach({
        providerSessionId,
        threadId,
        detail: "Thread deleted.",
        revokeMcpCredential: true,
      });
      assert.isUndefined(yield* registry.resolve(token!));
      assert.isUndefined(yield* mcpSessions.read(threadId));
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs })));
  }),
);

it.effect.each([
  { name: "default load key", normalizeThreadLoadModelSelection: undefined },
  {
    name: "Codex load key",
    normalizeThreadLoadModelSelection: normalizeCodexThreadLoadModelSelection,
  },
  {
    name: "disable Linked environments",
    normalizeThreadLoadModelSelection: normalizeCodexThreadLoadModelSelection,
    linkedInitially: true,
  },
])(
  "ProviderSessionManagerV2 opens one shared runtime, broadcasts events, and detaches threads independently ($name)",
  ({ normalizeThreadLoadModelSelection, linkedInitially = false }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-shared-runtime",
        });
        const firstThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-shared-runtime-a",
          projectId,
        });
        const secondThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-shared-runtime-b",
          projectId,
        });
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });

        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
          ],
        });
        const firstProviderThread = makeProviderThread({
          idAllocator,
          threadId: firstThreadId,
          providerSessionId,
          nativeThreadId: "native-thread:first",
          now,
        });
        const secondNativeThreadId = "native-thread-second";
        const secondProviderThread = makeProviderThread({
          idAllocator,
          threadId: secondThreadId,
          providerSessionId,
          nativeThreadId: secondNativeThreadId,
          now,
        });
        const firstRunId = idAllocator.derive.run({ threadId: firstThreadId, ordinal: 1 });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "provider-thread.updated",
              threadId: firstThreadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: firstProviderThread,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "provider-turn.updated",
              threadId: firstThreadId,
              runId: firstRunId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                id: idAllocator.derive.providerTurn({
                  driver: CODEX_DRIVER,
                  nativeTurnId: "native-turn-shared-runtime-a",
                }),
                providerThreadId: firstProviderThread.id,
                nodeId: idAllocator.derive.rootNode({ runId: firstRunId }),
                runAttemptId: null,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        const firstRuntime = yield* manager.open({
          ...makeTestAdmission().input,
          threadId: firstThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const secondRuntime = yield* manager.open({
          ...makeTestAdmission().input,
          threadId: secondThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        assert.strictEqual(firstRuntime, secondRuntime);
        assert.equal((yield* Ref.get(state)).openCount, 1);
        const resumeSecondThread = secondRuntime.resumeThread({
          providerThread: secondProviderThread,
          threadId: secondThreadId,
          modelSelection: {
            ...modelSelection,
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
          runtimePolicy,
        });
        yield* resumeSecondThread;
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        let resumeCount = 1;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const appThread = (yield* projectionStore.getThreadProjection(secondThreadId)).thread;
        const turnEvents = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(turnEvents);
        for (const [index, effort] of ["medium", "high", "medium"].entries()) {
          const selection = {
            ...modelSelection,
            options: [{ id: "reasoningEffort", value: effort }],
          } satisfies ModelSelection;
          yield* secondRuntime.resumeThread({
            providerThread: secondProviderThread,
            threadId: secondThreadId,
            modelSelection: selection,
            runtimePolicy,
          });
          const ordinal = index + 1;
          const runId = idAllocator.derive.run({ threadId: secondThreadId, ordinal });
          yield* startTestTurn(secondRuntime, {
            ...makeTestAdmission().input,
            appThread,
            threadId: secondThreadId,
            runId,
            runOrdinal: ordinal,
            providerTurnOrdinal: ordinal,
            attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId }),
            providerThread: secondProviderThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: yield* idAllocator.allocate.message({
                threadId: secondThreadId,
                ordinal,
              }),
              text: "turn",
              attachments: [],
            },
            modelSelection: selection,
            runtimePolicy,
          });
          const subscription = yield* secondRuntime.subscribeEvents!;
          const terminal = yield* subscription.events.pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* Queue.offer(turnEvents!, {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: secondProviderThread.id,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: CODEX_DRIVER,
              nativeTurnId: `native-effort-turn-${ordinal}`,
            }),
            runOrdinal: ordinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(terminal);
          if (normalizeThreadLoadModelSelection === undefined && index > 0) resumeCount++;
          assert.equal((yield* Ref.get(state)).resumeCount, resumeCount, `${effort} effort reload`);
        }
        yield* secondRuntime.resumeThread({
          providerThread: secondProviderThread,
          threadId: secondThreadId,
          modelSelection: { ...modelSelection, model: "gpt-5.4-mini" },
          runtimePolicy,
        });
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);
        const subscribe = firstRuntime.subscribeEvents;
        assert.isDefined(subscribe);
        if (subscribe === undefined) return;
        const firstSubscription = yield* subscribe;
        const secondSubscription = yield* subscribe;
        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(queue);
        yield* Queue.offer(queue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: firstRuntime.providerSession,
        });
        const received = yield* Effect.all([
          firstSubscription.events.pipe(Stream.runHead),
          secondSubscription.events.pipe(Stream.runHead),
        ]);
        assert.isTrue(received.every(Option.isSome));
        assert.isTrue(
          received.every(
            (event) => Option.isSome(event) && event.value.type === "provider_session.updated",
          ),
        );

        yield* manager.detach({ providerSessionId, threadId: secondThreadId });
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId: secondThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);

        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);

        const loadCases = [
          {
            name: "service tier",
            providerThread: secondProviderThread,
            selection: {
              ...modelSelection,
              options: [{ id: "serviceTier", value: "priority" }],
            },
            policy: runtimePolicy,
            reload: normalizeThreadLoadModelSelection === undefined,
          },
          {
            name: "runtime policy",
            providerThread: secondProviderThread,
            selection: modelSelection,
            policy: { ...runtimePolicy, interactionMode: "plan" },
            reload: true,
          },
        ] satisfies ReadonlyArray<{
          name: string;
          providerThread: OrchestrationV2ProviderThread;
          selection: ModelSelection;
          policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
          reload: boolean;
        }>;
        for (const { name, providerThread, selection, policy, reload } of loadCases) {
          const before = (yield* Ref.get(state)).resumeCount;
          yield* secondRuntime.resumeThread({
            providerThread,
            threadId: secondThreadId,
            modelSelection: selection,
            runtimePolicy: policy,
          });
          assert.equal((yield* Ref.get(state)).resumeCount, before + Number(reload), name);
        }

        yield* manager.detach({ providerSessionId, threadId: firstThreadId });
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        assert.equal((yield* Ref.get(state)).interruptCount, 1);
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["native-thread"]);

        yield* manager.detach({ providerSessionId, threadId: secondThreadId });
        yield* TestClock.adjust("1 second");
        yield* Effect.yieldNow;
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            ...(normalizeThreadLoadModelSelection === undefined
              ? {}
              : { normalizeThreadLoadModelSelection }),
            serverSettingsLayer: ServerSettings.layerTest(),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 rejects a second thread when the provider runtime is exclusive",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-exclusive-runtime",
        });
        const firstThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-exclusive-runtime-a",
          projectId,
        });
        const secondThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-exclusive-runtime-b",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: firstThreadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
          ],
        });

        yield* manager.open({
          ...makeTestAdmission().input,
          threadId: firstThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const error = yield* manager
          .open({
            ...makeTestAdmission().input,
            threadId: secondThreadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.flip);

        assert.equal(error._tag, "ProviderSessionOpenError");
        assert.equal((yield* Ref.get(state)).openCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            capabilities: ExclusiveCapabilities,
            serverSettingsLayer: ServerSettings.layerTest(),
          }),
        ),
      );
    }),
);

it.effect.each(["missing", "file"] as const)(
  "rejects a %s workspace before opening a provider session",
  (workspaceState) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const cwd = `${root}/workspace`;
      if (workspaceState === "file") yield* fileSystem.writeFileString(cwd, "not a directory");
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const threadId = ThreadId.make(`thread-${workspaceState}-workspace`);
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now: yield* DateTime.now,
            }),
          ],
        });
        const error = yield* manager
          .open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy: { ...runtimePolicy, cwd },
          })
          .pipe(Effect.flip);
        assert.instanceOf(error, ProviderWorkspaceMissingError);
        assert.equal(error.message, missingWorkspaceMessage(cwd));
        assert.equal((yield* Ref.get(state)).openCount, 0);
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions,
          [],
        );
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("ProviderSessionManagerV2 withholds device tools while device support is off", () =>
  Effect.gen(function* () {
    const global = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      enableAgentDeviceAccess: true,
      enableDeviceSupport: false,
    });
    assert.isFalse(
      global?.capabilities?.has("device"),
      "global agent device access granted device tools with device support off",
    );
    const project = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      deviceOverride: true,
      enableDeviceSupport: false,
    });
    assert.isFalse(
      project?.capabilities?.has("device"),
      "project agent device access granted device tools with device support off",
    );
    const missingProject = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      enableAgentDeviceAccess: true,
      enableDeviceSupport: false,
      projectExists: false,
    });
    assert.isFalse(
      missingProject?.capabilities?.has("device"),
      "agent device access granted device tools with device support off for a missing project",
    );
  }),
);

it.effect.each(["enqueue-to-pump", "publication-to-take"] as const)(
  "rejects captured producer replacement across %s",
  (boundary) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const paused = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const markerAtPump = yield* Deferred.make<void>();
      let pausedFirst = false;
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sink = yield* EventSink.EventSinkV2;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`thread:origin-${boundary}`);
        const providerSessionId = yield* ids.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
        });
        const runtime = yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const subscription = yield* runtime.subscribeEvents!;
        const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
        const identity = {
          driver: CODEX_DRIVER,
          instanceId: modelSelection.instanceId,
          providerSessionId,
          runtimeGeneration: "same-generation",
        };
        const original = ProviderEventOrigin.makeProviderEventProducer(identity);
        const stale = ProviderEventOrigin.stampProviderEvent(
          {
            type: "provider_session.updated",
            driver: CODEX_DRIVER,
            providerSession: { ...runtime.providerSession, lastError: "stale producer" },
          } satisfies ProviderAdapterV2Event,
          { producer: original.origin },
        );
        const replacement = ProviderEventOrigin.makeProviderEventProducer(
          identity,
          Deferred.succeed(markerAtPump, undefined).pipe(Effect.as(true)),
        );
        const marker = ProviderEventOrigin.stampProviderEvent(
          {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: ids.derive.providerThread({
              driver: CODEX_DRIVER,
              nativeThreadId: "origin-thread",
            }),
            providerTurnId: ids.derive.providerTurn({
              driver: CODEX_DRIVER,
              nativeTurnId: "origin-marker",
            }),
            runOrdinal: 1,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          } satisfies ProviderAdapterV2Event,
          { producer: replacement.origin },
        );
        yield* Queue.offer(adapterQueue, stale);
        if (boundary === "enqueue-to-pump") {
          yield* Deferred.await(paused);
          original.retire();
          yield* Deferred.succeed(resume, undefined);
          yield* Queue.offer(adapterQueue, marker);
        } else {
          yield* Queue.offer(adapterQueue, marker);
          yield* Deferred.await(markerAtPump);
          original.retire();
        }
        const received = Array.from(
          yield* subscription.events.pipe(Stream.take(1), Stream.runCollect),
        );
        assert.deepEqual(received, [marker]);
        assert.strictEqual(received[0], marker);
        assert.strictEqual(
          ProviderEventOrigin.readProviderEventOrigin(received[0]!)?.producer.token,
          replacement.origin.token,
        );
        if (boundary === "enqueue-to-pump") {
          assert.notEqual(
            (yield* store.getThreadProjection(threadId)).providerSessions[0]?.lastError,
            "stale producer",
          );
        }
        yield* subscription.close;
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            eventOriginMode: "captured",
            beforeEventDelivery: () =>
              Effect.gen(function* () {
                if (boundary !== "enqueue-to-pump" || pausedFirst) return;
                pausedFirst = true;
                yield* Deferred.succeed(paused, undefined);
                yield* Deferred.await(resume);
              }),
          }),
        ),
      );
    }),
);

it.effect(
  "keeps the caller's captured descriptor on direct bind observations and rejects its retirement",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const controller = yield* Ref.make<ProviderRuntimeLifecycle | undefined>(undefined);
      const observedOrigins = yield* Ref.make<
        ReadonlyArray<ProviderEventOrigin.ProviderEventOrigin | undefined>
      >([]);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sink = yield* EventSink.EventSinkV2;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:direct-origin");
        const providerSessionId = yield* ids.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
        });
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const lifecycle = (yield* Ref.get(controller))!;
        const runtimeGeneration = yield* lifecycle.reserve(threadId);
        const producer = ProviderEventOrigin.makeProviderEventProducer({
          driver: CODEX_DRIVER,
          instanceId: modelSelection.instanceId,
          providerSessionId,
          runtimeGeneration,
        });
        const request = {
          providerThread: makeProviderThread({
            idAllocator: ids,
            threadId,
            providerSessionId,
            now,
          }),
          runtimeGeneration,
          producerOrigin: producer.origin,
          requested: requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
          observed: unobservedRuntimeIdentity(),
        };
        const bound = yield* lifecycle.bind(request);
        const captured = (yield* Ref.get(observedOrigins)).filter((origin) => origin !== undefined);
        assert.lengthOf(captured, 1);
        assert.strictEqual(captured[0]!.producer.token, producer.origin.token);
        assert.strictEqual(
          captured[0]!.producer.revalidateCurrent,
          producer.origin.revalidateCurrent,
        );
        const before = yield* store.getThreadProjection(threadId);
        producer.retire();
        const failure = yield* lifecycle
          .bind({ ...request, providerThread: bound })
          .pipe(Effect.flip);
        assert.equal(failure._tag, "ProviderRuntimeBindingError");
        assert.deepEqual(yield* store.getThreadProjection(threadId), before);
        assert.lengthOf(
          (yield* Ref.get(observedOrigins)).filter((origin) => origin !== undefined),
          1,
        );
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            beforeOpen: (input) => Ref.set(controller, input.runtimeLifecycle),
            onIngest: (event) =>
              event.type === "runtime_identity.observed"
                ? Ref.update(observedOrigins, (origins) => [
                    ...origins,
                    ProviderEventOrigin.readProviderEventOrigin(event),
                  ])
                : Effect.void,
          }),
        ),
      );
    }),
);

it.effect.each(["success", "failure", "interruption"] as const)(
  "publishes a new generation before buffered observations on %s",
  (outcome) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const controller = yield* Ref.make<ProviderRuntimeLifecycle | undefined>(undefined);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sink = yield* EventSink.EventSinkV2;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const events = yield* EventStore.EventStoreV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`thread-runtime-${outcome}`);
        const providerSessionId = yield* ids.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
        });
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const lifecycle = yield* Ref.get(controller);
        assert.isDefined(lifecycle);
        if (lifecycle === undefined)
          return yield* Effect.die(new Error("missing launch lifecycle"));
        const row = makeProviderThread({ idAllocator: ids, threadId, providerSessionId, now });
        const requested = requestedRuntimeIdentity(modelSelection, CODEX_DRIVER);
        const original = yield* lifecycle.reserve(threadId);
        const originalObserved = {
          ...unobservedRuntimeIdentity(),
          model: {
            status: "observed" as const,
            value: "original-native",
            sourceEvent: "thread/start",
          },
        };
        const originalRow = yield* lifecycle.bind({
          providerThread: row,
          runtimeGeneration: original,
          requested,
          observed: originalObserved,
        });
        const candidate = yield* lifecycle.reserve(threadId);
        assert.notEqual(candidate, original);
        assert.equal(
          (yield* store.getThreadProjection(threadId)).providerThreads[0]?.runtimeIdentity
            ?.runtimeGeneration,
          original,
          "reserving before launch must not publish an unconfirmed generation",
        );
        const candidateObserved = {
          ...unobservedRuntimeIdentity(),
          model: {
            status: "observed" as const,
            value: "replacement-native",
            sourceEvent: "thread/resume",
          },
        };
        if (outcome === "success") {
          yield* lifecycle.bind({
            providerThread: originalRow,
            runtimeGeneration: candidate,
            requested,
            observed: candidateObserved,
          });
          const replay = yield* events.read({ threadId }).pipe(Stream.runCollect);
          const writes = replay.flatMap((item) =>
            item.event.type === "provider-thread.updated" ? [item.event.payload] : [],
          );
          const boundaryIndex = writes.findIndex(
            (item) => item.runtimeIdentity?.runtimeGeneration === candidate,
          );
          assert.isAtLeast(boundaryIndex, 0);
          assert.deepEqual(
            writes[boundaryIndex]?.runtimeIdentity?.observed,
            unobservedRuntimeIdentity(),
          );
          assert.deepEqual(writes[boundaryIndex + 1]?.runtimeIdentity?.observed, candidateObserved);
          const stale = yield* ingestor.ingestNormalized({
            providerSessionId,
            providerInstanceId: modelSelection.instanceId,
            threadId,
            event: {
              type: "runtime_identity.observed",
              driver: CODEX_DRIVER,
              binding: {
                threadId,
                providerThreadId: row.id,
                providerSessionId,
                providerInstanceId: modelSelection.instanceId,
                driver: CODEX_DRIVER,
                nativeThreadId: "native-thread",
                runtimeGeneration: original,
              },
              requested,
              observed: originalObserved,
            },
          });
          assert.deepEqual(stale, []);
          yield* lifecycle.abandon(original);
          assert.equal(
            (yield* store.getThreadProjection(threadId)).providerThreads[0]?.runtimeIdentity
              ?.runtimeGeneration,
            candidate,
            "closing the old issuer cannot invalidate the replacement",
          );
        } else {
          if (outcome === "interruption") {
            const started = yield* Deferred.make<void>();
            const fiber = yield* Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              return yield* Effect.never;
            }).pipe(
              Effect.ensuring(lifecycle.abandon(candidate).pipe(Effect.orDie)),
              Effect.forkScoped,
            );
            yield* Deferred.await(started);
            yield* Fiber.interrupt(fiber);
          } else yield* lifecycle.abandon(candidate);
          assert.equal(
            (yield* store.getThreadProjection(threadId)).providerThreads[0]?.runtimeIdentity
              ?.runtimeGeneration,
            original,
          );
          assert.deepEqual(
            (yield* store.getThreadProjection(threadId)).providerThreads[0]?.runtimeIdentity
              ?.observed,
            originalObserved,
          );
          const failed = yield* lifecycle
            .bind({
              providerThread: originalRow,
              runtimeGeneration: candidate,
              requested,
              observed: candidateObserved,
            })
            .pipe(Effect.result);
          assert.equal(
            failed._tag,
            "Failure",
            "an abandoned candidate cannot later become current",
          );
        }
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            beforeOpen: (input) => Ref.set(controller, input.runtimeLifecycle),
          }),
        ),
      );
    }),
);

it.effect.each(
  (["abandon", "invalidate"] as const).flatMap((operation) =>
    [true, false].map((superseded) => ({ operation, superseded })),
  ),
)(
  "$operation preserves the selected conversation when superseded=$superseded",
  ({ operation, superseded }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const controller = yield* Ref.make<ProviderRuntimeLifecycle | undefined>(undefined);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sink = yield* EventSink.EventSinkV2;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("superseded-runtime-conversation");
        const sessionId = yield* ids.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
        });
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId: sessionId,
          modelSelection,
          runtimePolicy,
        });
        const lifecycle = yield* Ref.get(controller);
        if (lifecycle === undefined) return yield* Effect.die(new Error("missing lifecycle"));
        const generation = yield* lifecycle.reserve(threadId);
        const oldThread = yield* lifecycle.bind({
          providerThread: makeProviderThread({
            idAllocator: ids,
            threadId,
            providerSessionId: sessionId,
            now,
          }),
          runtimeGeneration: generation,
          requested: requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
          observed: {
            ...unobservedRuntimeIdentity(),
            model: { status: "observed", value: "original-model", sourceEvent: "thread/start" },
          },
        });
        const replacement = {
          ...makeProviderThread({
            idAllocator: ids,
            threadId,
            providerSessionId: sessionId,
            nativeThreadId: "replacement-native-thread",
            now,
          }),
          status: "active" as const,
        };
        if (superseded)
          yield* sink.write({
            events: [
              {
                id: yield* ids.allocate.event({ threadId, providerSessionId: sessionId }),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: replacement,
              },
            ],
          });
        const before = yield* store.getThreadProjection(threadId);
        const selectedId = superseded ? replacement.id : oldThread.id;
        assert.equal(before.thread.activeProviderThreadId, selectedId);
        const storedReplacement = before.providerThreads.find(
          (value) => value.id === replacement.id,
        );
        if (operation === "abandon") yield* lifecycle.abandon(generation);
        else {
          const binding = runtimeBinding(oldThread, generation);
          if (binding === undefined) return yield* Effect.die(new Error("missing binding"));
          yield* lifecycle.invalidate(binding);
        }
        const after = yield* store.getThreadProjection(threadId);
        assert.equal(after.thread.activeProviderThreadId, selectedId);
        if (superseded)
          assert.deepEqual(
            after.providerThreads.find((value) => value.id === replacement.id),
            storedReplacement,
          );
        else {
          const retired = after.providerThreads.find((value) => value.id === oldThread.id)!;
          assert.isUndefined(retired.runtimeIdentity?.runtimeGeneration);
          assert.deepEqual(retired.runtimeIdentity?.observed, unobservedRuntimeIdentity());
        }
        const rebound = yield* lifecycle
          .bind({
            providerThread: oldThread,
            runtimeGeneration: generation,
            requested: requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
            observed: unobservedRuntimeIdentity(),
          })
          .pipe(Effect.result);
        assert.equal(
          rebound._tag,
          "Failure",
          "retired bindings must remain unusable even when no retirement event was written",
        );
        assert.equal(
          (yield* store.getThreadProjection(threadId)).thread.activeProviderThreadId,
          selectedId,
        );
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            beforeOpen: (input) => Ref.set(controller, input.runtimeLifecycle),
          }),
        ),
      );
    }),
);

it.effect("keeps two native threads' requested and observed models separate in one process", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const controller = yield* Ref.make<ProviderRuntimeLifecycle | undefined>(undefined);
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const now = yield* DateTime.now;
      const firstId = ThreadId.make("runtime-shared-first");
      const secondId = ThreadId.make("runtime-shared-second");
      const sessionId = yield* ids.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: firstId,
      });
      yield* sink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator: ids, threadId: firstId, now }),
          yield* makeThreadCreatedEvent({ idAllocator: ids, threadId: secondId, now }),
        ],
      });
      yield* manager.open({
        ...makeTestAdmission().input,
        threadId: firstId,
        providerSessionId: sessionId,
        modelSelection,
        runtimePolicy,
      });
      for (const threadId of [secondId]) {
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId: sessionId,
          modelSelection,
          runtimePolicy,
        });
      }
      const lifecycle = yield* Ref.get(controller);
      if (lifecycle === undefined) return yield* Effect.die(new Error("missing launch lifecycle"));
      const generation = yield* lifecycle.reserve(firstId);
      const first = makeProviderThread({
        idAllocator: ids,
        threadId: firstId,
        providerSessionId: sessionId,
        now,
      });
      const second = {
        ...makeProviderThread({
          idAllocator: ids,
          threadId: secondId,
          providerSessionId: sessionId,
          now,
        }),
        id: ids.derive.providerThread({ driver: CODEX_DRIVER, nativeThreadId: "native-second" }),
        nativeThreadRef: {
          driver: CODEX_DRIVER,
          nativeId: "native-second",
          strength: "strong" as const,
        },
      };
      const secondSelection = { ...modelSelection, model: "requested-second" };
      const firstBound = yield* lifecycle.bind({
        providerThread: first,
        runtimeGeneration: generation,
        requested: requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
        observed: {
          ...unobservedRuntimeIdentity(),
          model: { status: "observed", value: "native-first", sourceEvent: "thread/start" },
        },
      });
      yield* lifecycle.admit({ runtimeGeneration: generation, threadId: secondId });
      yield* lifecycle.bind({
        providerThread: second,
        runtimeGeneration: generation,
        requested: requestedRuntimeIdentity(secondSelection, CODEX_DRIVER),
        observed: {
          ...unobservedRuntimeIdentity(),
          model: { status: "observed", value: "native-second", sourceEvent: "thread/start" },
        },
      });
      assert.equal(
        (yield* store.getThreadProjection(firstId)).providerThreads[0]?.runtimeIdentity?.requested
          .model,
        modelSelection.model,
      );
      assert.deepEqual(
        (yield* store.getThreadProjection(secondId)).providerThreads[0]?.runtimeIdentity?.observed
          .model,
        { status: "observed", value: "native-second", sourceEvent: "thread/start" },
      );
      const changed = yield* lifecycle.bind({
        providerThread: firstBound,
        runtimeGeneration: generation,
        requested: requestedRuntimeIdentity(
          {
            ...modelSelection,
            model: "changed",
            options: [{ id: "serviceTier", value: "priority" }],
          },
          CODEX_DRIVER,
        ),
        observed: unobservedRuntimeIdentity(),
      });
      assert.equal(changed.runtimeIdentity?.runtimeGeneration, generation);
      assert.equal(changed.runtimeIdentity?.requested.model, "changed");
      assert.deepEqual(changed.runtimeIdentity?.observed, unobservedRuntimeIdentity());
      assert.deepEqual(
        (yield* store.getThreadProjection(secondId)).providerThreads[0]?.runtimeIdentity?.observed
          .model,
        { status: "observed", value: "native-second", sourceEvent: "thread/start" },
      );
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen: (input) => Ref.set(controller, input.runtimeLifecycle),
        }),
      ),
    );
  }),
);

it.effect.each([
  "resumes another app thread",
  "rejects a competing producer",
  "rejects an abandoned reservation",
  "abandons only bound threads",
] as const)("admits shared runtime targets: %s", (scenario) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const controller = yield* Ref.make<ProviderRuntimeLifecycle | undefined>(undefined);
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventStore.EventStoreV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const now = yield* DateTime.now;
      const firstId = ThreadId.make(`runtime-admission-first-${scenario}`);
      const secondId = ThreadId.make(`runtime-admission-second-${scenario}`);
      const thirdId = ThreadId.make(`runtime-admission-third-${scenario}`);
      const sessionId = yield* ids.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: firstId,
      });
      yield* sink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator: ids, threadId: firstId, now }),
          yield* makeThreadCreatedEvent({ idAllocator: ids, threadId: secondId, now }),
          yield* makeThreadCreatedEvent({ idAllocator: ids, threadId: thirdId, now }),
        ],
      });
      yield* manager.open({
        ...makeTestAdmission().input,
        threadId: firstId,
        providerSessionId: sessionId,
        modelSelection,
        runtimePolicy,
      });
      for (const threadId of [secondId, thirdId]) {
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId: sessionId,
          modelSelection,
          runtimePolicy,
        });
      }
      const lifecycle = yield* Ref.get(controller);
      if (lifecycle === undefined) return yield* Effect.die(new Error("missing launch lifecycle"));
      const requested = requestedRuntimeIdentity(modelSelection, CODEX_DRIVER);
      const observed = {
        ...unobservedRuntimeIdentity(),
        model: {
          status: "observed" as const,
          value: "resumed-native",
          sourceEvent: "thread/resume",
        },
      };
      const seedThread = (threadId: ThreadId, nativeThreadId: string) =>
        Effect.gen(function* () {
          const oldGeneration = yield* lifecycle.reserve(threadId);
          return yield* lifecycle.bind({
            providerThread: makeProviderThread({
              idAllocator: ids,
              threadId,
              providerSessionId: sessionId,
              now,
              nativeThreadId,
            }),
            runtimeGeneration: oldGeneration,
            requested,
            observed: unobservedRuntimeIdentity(),
          });
        });
      const second = yield* seedThread(secondId, "native-admission-second");
      const third = yield* seedThread(thirdId, "native-admission-third");
      const generation = yield* lifecycle.reserve(firstId);
      yield* lifecycle.bind({
        providerThread: makeProviderThread({
          idAllocator: ids,
          threadId: firstId,
          providerSessionId: sessionId,
          now,
          nativeThreadId: "native-admission-first",
        }),
        runtimeGeneration: generation,
        requested,
        observed: unobservedRuntimeIdentity(),
      });
      const request = {
        providerThread: second,
        runtimeGeneration: generation,
        requested,
        observed,
      };
      const beforeAdmission = yield* events.read({ threadId: secondId }).pipe(Stream.runCollect);
      const missingAdmission = yield* lifecycle.bind(request).pipe(Effect.flip);
      assert.equal(missingAdmission._tag, "ProviderRuntimeBindingError");
      assert.deepEqual((yield* store.getThreadProjection(secondId)).providerThreads, [second]);
      assert.deepEqual(
        yield* events.read({ threadId: secondId }).pipe(Stream.runCollect),
        beforeAdmission,
      );

      if (scenario === "rejects an abandoned reservation") {
        yield* lifecycle.abandon(generation);
        const failure = yield* lifecycle
          .admit({ runtimeGeneration: generation, threadId: secondId })
          .pipe(Effect.flip);
        assert.equal(failure._tag, "ProviderRuntimeBindingError");
        assert.deepEqual((yield* store.getThreadProjection(secondId)).providerThreads, [second]);
        assert.deepEqual(
          yield* events.read({ threadId: secondId }).pipe(Stream.runCollect),
          beforeAdmission,
        );
        return;
      }

      yield* lifecycle.admit({ runtimeGeneration: generation, threadId: secondId });
      assert.deepEqual(
        yield* events.read({ threadId: secondId }).pipe(Stream.runCollect),
        beforeAdmission,
        "admission captures ownership without publishing a native effect",
      );
      if (scenario === "rejects a competing producer") {
        const competingGeneration = yield* lifecycle.reserve(secondId);
        const competitor = yield* lifecycle.bind({
          ...request,
          runtimeGeneration: competingGeneration,
        });
        const beforeFailure = yield* events.read({ threadId: secondId }).pipe(Stream.runCollect);
        const failure = yield* lifecycle.bind(request).pipe(Effect.flip);
        assert.equal(failure._tag, "ProviderRuntimeBindingError");
        assert.deepEqual((yield* store.getThreadProjection(secondId)).providerThreads, [
          competitor,
        ]);
        assert.deepEqual(
          yield* events.read({ threadId: secondId }).pipe(Stream.runCollect),
          beforeFailure,
        );
        return;
      }

      const bound = yield* lifecycle.bind(request);
      assert.equal(bound.runtimeIdentity?.runtimeGeneration, generation);
      assert.deepEqual(bound.runtimeIdentity?.observed, observed);
      assert.deepEqual((yield* store.getThreadProjection(secondId)).providerThreads, [bound]);
      if (scenario === "abandons only bound threads") {
        const thirdEvents = yield* events.read({ threadId: thirdId }).pipe(Stream.runCollect);
        yield* lifecycle.admit({ runtimeGeneration: generation, threadId: thirdId });
        yield* lifecycle.abandon(generation);
        const abandoned = (yield* store.getThreadProjection(secondId)).providerThreads[0]!;
        assert.isUndefined(abandoned.runtimeIdentity?.runtimeGeneration);
        assert.deepEqual(abandoned.runtimeIdentity?.observed, unobservedRuntimeIdentity());
        assert.deepEqual((yield* store.getThreadProjection(thirdId)).providerThreads, [third]);
        assert.deepEqual(
          yield* events.read({ threadId: thirdId }).pipe(Stream.runCollect),
          thirdEvents,
        );
      }
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen: (input) => Ref.set(controller, input.runtimeLifecycle),
        }),
      ),
    );
  }),
);

it.effect("refuses a missing native ID before committing a runtime boundary", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const controller = yield* Ref.make<ProviderRuntimeLifecycle | undefined>(undefined);
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventStore.EventStoreV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("runtime-missing-native-id");
      const providerSessionId = yield* ids.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* sink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
      });
      yield* manager.open({
        ...makeTestAdmission().input,
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const lifecycle = yield* Ref.get(controller);
      if (lifecycle === undefined) return yield* Effect.die(new Error("missing launch lifecycle"));
      const row = makeProviderThread({ idAllocator: ids, threadId, providerSessionId, now });
      const requested = requestedRuntimeIdentity(modelSelection, CODEX_DRIVER);
      const originalGeneration = yield* lifecycle.reserve(threadId);
      const current = yield* lifecycle.bind({
        providerThread: row,
        runtimeGeneration: originalGeneration,
        requested,
        observed: unobservedRuntimeIdentity(),
      });
      assert.equal(runtimeBinding(current, originalGeneration)?.nativeThreadId, "native-thread");
      const candidate = yield* lifecycle.reserve(threadId);
      const missingNativeId = {
        ...current,
        nativeThreadRef: { driver: CODEX_DRIVER, nativeId: null, strength: "strong" as const },
      };
      assert.isUndefined(runtimeBinding(missingNativeId, candidate));
      const before = yield* events.read({ threadId }).pipe(Stream.runCollect);
      const failure = yield* lifecycle
        .bind({
          providerThread: missingNativeId,
          runtimeGeneration: candidate,
          requested,
          observed: unobservedRuntimeIdentity(),
        })
        .pipe(Effect.flip);
      assert.equal(failure._tag, "ProviderRuntimeBindingError");
      assert.deepEqual((yield* store.getThreadProjection(threadId)).providerThreads, [current]);
      assert.deepEqual(yield* events.read({ threadId }).pipe(Stream.runCollect), before);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen: (input) => Ref.set(controller, input.runtimeLifecycle),
        }),
      ),
    );
  }),
);

it.effect.each([
  "monitoring",
  "unsupported",
  "replacement",
  "selected-account",
  "physical",
  "physical-change",
] as const)(
  "observes actual resident background activity without refreshing retention: %s",
  (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const controller = yield* Ref.make<ProviderRuntimeLifecycle | undefined>(undefined);
        const sampleStarted = yield* Deferred.make<void>();
        const sampleContinue = yield* Deferred.make<void>();
        const readThreadActivity = (provider: OrchestrationV2ProviderThread) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(sampleStarted, undefined);
            if (scenario === "replacement") yield* Deferred.await(sampleContinue);
            const binding = runtimeBinding(
              provider,
              provider.runtimeIdentity?.runtimeGeneration ?? "",
            );
            if (binding === undefined)
              return { status: "unknown", reason: "native_binding_unavailable" } as const;
            return {
              status: "monitoring",
              binding,
              observedAt: DateTime.formatIso(yield* DateTime.now),
            } satisfies RuntimeObservation.ProviderRuntimeObservation;
          });
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const ids = yield* IdAllocator.IdAllocatorV2;
          const sink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("background-observation");
          const sessionId = yield* ids.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          yield* sink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
          });
          const runtime = yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId: sessionId,
            modelSelection,
            runtimePolicy,
          });
          const lifecycle = yield* Ref.get(controller);
          if (lifecycle === undefined || manager.observeThreadActivity === undefined)
            return yield* Effect.die("Missing activity owner");
          const generation = yield* lifecycle.reserve(threadId);
          let physicalCurrent = true;
          const physicalProcess = {
            runtimeGeneration: generation,
            capture: Effect.sync(() =>
              physicalCurrent
                ? {
                    status: "observed" as const,
                    runtimeGeneration: generation,
                    launcherPid: 42,
                    source: "codex.server/diagnostics+local-os" as const,
                    responder: {
                      platform: "linux" as const,
                      bootId: "boot",
                      pidNamespace: "pid:[1]",
                      pid: 42,
                      startTime: "1",
                      startTimeUnit: "linux-clock-ticks-since-boot" as const,
                      executableIdentity: "1:2:3:4",
                      build: "unknown" as const,
                    },
                  }
                : {
                    status: "unknown" as const,
                    runtimeGeneration: generation,
                    reason: "retired" as const,
                  },
            ),
          };
          const provider = yield* lifecycle.bind({
            providerThread: makeProviderThread({
              idAllocator: ids,
              threadId,
              providerSessionId: sessionId,
              now,
            }),
            runtimeGeneration: generation,
            ...(scenario === "physical" || scenario === "physical-change"
              ? { physicalProcess }
              : {}),
            requested: requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
            observed: unobservedRuntimeIdentity(),
          });
          yield* runtime.resumeThread({
            providerThread: provider,
            threadId,
            modelSelection,
            runtimePolicy,
          });
          if (manager.readCurrentThreadRuntimeAttachment === undefined)
            return yield* Effect.die("Missing attachment reader");
          assert.isFalse(yield* Deferred.isDone(sampleStarted));
          const attachment = yield* manager.readCurrentThreadRuntimeAttachment(threadId);
          assert.equal(attachment.status, "attached");
          if (attachment.status !== "attached")
            return yield* Effect.die("Missing attachment capture");
          assert.deepEqual(attachment.binding, runtimeBinding(provider, generation));
          assert.equal(
            attachment.physicalIncarnation.status,
            scenario === "physical" || scenario === "physical-change" ? "observed" : "unknown",
          );
          if (scenario === "physical" || scenario === "physical-change") {
            assert.isTrue(yield* attachment.physicalIsCurrent!);
            if (scenario === "physical-change") {
              physicalCurrent = false;
              assert.isFalse(yield* attachment.physicalIsCurrent!);
              assert.isTrue(
                yield* attachment.isCurrent,
                "physical identity does not redefine the logical session lease",
              );
            }
          }
          assert.isTrue(yield* attachment.isCurrent);
          assert.isFalse(
            yield* Deferred.isDone(sampleStarted),
            "attachment reads must not invoke a native probe",
          );
          if (scenario === "selected-account") {
            const projections = yield* ProjectionStore.ProjectionStoreV2;
            const selected = ProviderInstanceId.make("next-account");
            yield* projections.apply({
              id: EventId.make("observation:account-selected"),
              type: "thread.model-selection-updated",
              threadId,
              occurredAt: now,
              payload: {
                ...(yield* projections.getThread(threadId)),
                providerInstanceId: selected,
                modelSelection: { ...modelSelection, instanceId: selected },
              },
            });
          }
          yield* TestClock.adjust("500 millis");
          if (scenario === "replacement") {
            const observing = yield* manager
              .observeThreadActivity(threadId)
              .pipe(Effect.forkScoped);
            yield* Deferred.await(sampleStarted);
            yield* manager.close(sessionId);
            yield* manager.open({
              ...makeTestAdmission().input,
              threadId,
              providerSessionId: sessionId,
              modelSelection,
              runtimePolicy,
            });
            yield* Deferred.succeed(sampleContinue, undefined);
            const result = yield* Fiber.join(observing);
            assert.isFalse(
              yield* attachment.isCurrent,
              "the original capture must reject a replacement session runtime",
            );
            assert.equal(result.status, "unknown");
            if (result.status === "unknown") assert.equal(result.reason, "runtime_binding_changed");
          } else {
            const result = yield* manager.observeThreadActivity(threadId);
            assert.equal(result.status, scenario === "unsupported" ? "unknown" : "monitoring");
            if (result.status === "unknown")
              assert.equal(result.reason, "native_activity_unsupported");
            yield* TestClock.adjust("600 millis");
            assert.equal(
              (yield* Ref.get(state)).closeCount,
              1,
              "sampling must not postpone idle release",
            );
            assert.isFalse(yield* attachment.isCurrent);
            assert.equal(
              (yield* manager.readCurrentThreadRuntimeAttachment(threadId)).status,
              "stopped",
            );
          }
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 1_000,
              beforeOpen: (input) => Ref.set(controller, input.runtimeLifecycle),
              ...(scenario === "unsupported" ? {} : { readThreadActivity }),
            }),
          ),
        );
      }),
    ),
);

it.effect("managed open refuses missing original admission before any native launch", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadId = ThreadId.make("missing-original-admission");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        threadId,
        providerInstanceId: modelSelection.instanceId,
      });
      const result = yield* manager
        .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(result));
      assert.equal((yield* Ref.get(state)).openCount, 0);
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }),
);

it.effect("managed open revalidates Stop after the installation gate wait", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    let admitted = true;
    let revalidations = 0;
    const admittedAtCheck: Array<boolean> = [];
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("stop-during-installation-gate");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        threadId,
        providerInstanceId: modelSelection.instanceId,
      });
      yield* sink.write({
        events: [
          yield* makeThreadCreatedEvent({
            idAllocator,
            threadId,
            now: yield* DateTime.now,
          }),
        ],
      });
      const revalidateStartAdmission = Effect.suspend(() => {
        revalidations++;
        admittedAtCheck.push(admitted);
        return admitted
          ? Effect.void
          : Effect.fail(
              new ProviderAdapter.ProviderRuntimeBindingError({
                driver: CODEX_DRIVER,
                detail: "Original Stop receipt withdrew admission.",
              }),
            );
      });
      const result = yield* manager
        .open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          revalidateStartAdmission,
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(result));
      assert.equal(revalidations, 3);
      assert.deepEqual(admittedAtCheck, [true, true, false]);
      assert.equal((yield* Ref.get(state)).openCount, 0);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          installationGateLayer: Layer.succeed(ProviderInstallationGate.ProviderInstallationGate, {
            execute: (_instanceId, gated) =>
              Effect.sync(() => {
                admitted = false;
              }).pipe(Effect.andThen(gated)),
            update: () => Effect.die("unused"),
          }),
        }),
      ),
    );
  }),
);

it.effect("MCP caller proof requires the original credential on the actual live attachment", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const sink = yield* EventSink.EventSinkV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const threadId = ThreadId.make("mcp-original-attachment");
      const providerSessionId = yield* ids.allocate.providerSession({
        threadId,
        providerInstanceId: modelSelection.instanceId,
      });
      yield* sink.write({
        events: [
          yield* makeThreadCreatedEvent({
            idAllocator: ids,
            threadId,
            now: yield* DateTime.now,
          }),
        ],
      });
      let admissionValid = true;
      const revalidateStartAdmission = Effect.suspend(() =>
        admissionValid
          ? Effect.void
          : Effect.fail(
              new ProviderAdapter.ProviderRuntimeBindingError({
                driver: CODEX_DRIVER,
                detail: "Synthetic original admission was withdrawn.",
              }),
            ),
      );
      yield* manager.open({
        ...makeTestAdmission().input,
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
        revalidateStartAdmission,
      });
      const credential = (yield* Ref.get(mcpConfigs)).at(-1)!;
      assert.isDefined(credential);
      const caller = {
        threadId,
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        mcpCredentialId: credential.providerSessionId,
      };
      assert.isTrue(yield* manager.isMcpCallerAttached(caller));
      assert.isFalse(
        yield* manager.isMcpCallerAttached({ ...caller, threadId: ThreadId.make("other-thread") }),
      );
      assert.isFalse(
        yield* manager.isMcpCallerAttached({
          ...caller,
          providerInstanceId: ProviderInstanceId.make("other-account"),
        }),
      );
      // A valid separately issued credential is not evidence of attachment to this process.
      const unrelated = yield* registry.issue({
        threadId,
        providerInstanceId: modelSelection.instanceId,
      });
      assert.isFalse(
        yield* manager.isMcpCallerAttached({
          ...caller,
          mcpCredentialId: unrelated.config.providerSessionId,
        }),
      );
      admissionValid = false;
      yield* manager.close(providerSessionId);
      assert.isFalse(yield* manager.isMcpCallerAttached(caller));
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, mcpConfigs })));
  }),
);

it.effect.each(["saved binding", "changed predecessor"] as const)(
  "admitting a saved thread to a shared runtime preserves its original predecessor: %s",
  (scenario) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const lifecycleRef = yield* Ref.make<ProviderAdapter.ProviderRuntimeLifecycle | undefined>(
        undefined,
      );
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const sink = yield* EventSink.EventSinkV2;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const firstId = ThreadId.make("shared-runtime-first");
        const savedId = ThreadId.make("shared-runtime-saved");
        const providerSessionId = ids.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const saved = {
          ...makeProviderThread({ idAllocator: ids, threadId: savedId, providerSessionId, now }),
          runtimeIdentity: {
            runtimeGeneration: "previous-producer",
            requested: ProviderAdapter.requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
            observed: ProviderAdapter.unobservedRuntimeIdentity(),
          },
        };
        const writeBinding = (payload: OrchestrationV2ProviderThread) =>
          Effect.gen(function* () {
            yield* sink.write({
              events: [
                {
                  id: yield* ids.allocate.event({ threadId: savedId }),
                  type: "provider-thread.updated",
                  threadId: savedId,
                  occurredAt: now,
                  payload,
                },
              ],
            });
          });
        yield* sink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator: ids, threadId: firstId, now }),
            yield* makeThreadCreatedEvent({ idAllocator: ids, threadId: savedId, now }),
          ],
        });
        yield* writeBinding(saved);
        const open = (threadId: ThreadId) =>
          manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
        yield* open(firstId);
        const runtime = yield* open(savedId);
        assert.equal((yield* Ref.get(state)).openCount, 1);

        if (scenario === "changed predecessor") {
          const lifecycle = yield* Ref.get(lifecycleRef);
          assert.isDefined(lifecycle);
          const runtimeGeneration = yield* lifecycle!.reserve(firstId);
          const admission = { runtimeGeneration, threadId: savedId };
          yield* lifecycle!.admit(admission);
          const competitor = {
            ...saved,
            runtimeIdentity: { ...saved.runtimeIdentity, runtimeGeneration: "other-producer" },
          };
          yield* writeBinding(competitor);
          const error = yield* lifecycle!.admit(admission).pipe(Effect.flip);
          assert.equal(error._tag, "ProviderRuntimeBindingError");
          assert.equal(
            error.message,
            "Provider runtime binding failed [previous_generation_mismatch].",
          );
          assert.equal(
            (yield* store.getThreadProjection(savedId)).providerThreads[0]?.runtimeIdentity
              ?.runtimeGeneration,
            "other-producer",
          );
          return;
        }

        const resumed = yield* runtime.resumeThread({
          threadId: savedId,
          providerThread: saved,
          modelSelection,
          runtimePolicy,
        });
        assert.equal(resumed.id, saved.id);
        assert.deepEqual(resumed.nativeThreadRef, saved.nativeThreadRef);
        assert.isDefined(resumed.runtimeIdentity?.runtimeGeneration);
        assert.notEqual(
          resumed.runtimeIdentity?.runtimeGeneration,
          saved.runtimeIdentity.runtimeGeneration,
        );
        assert.equal(
          (yield* store.getThreadProjection(savedId)).providerThreads[0]?.runtimeIdentity
            ?.runtimeGeneration,
          resumed.runtimeIdentity?.runtimeGeneration,
        );
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            publishNativeLoads: true,
            beforeOpen: (input) => Ref.set(lifecycleRef, input.runtimeLifecycle),
          }),
        ),
      );
    }),
);

it.effect.each([false, true])(
  "original publication retries do not replay native work or target a replacement: %s",
  (replaceRuntime) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      let failPublication = true;
      const beforePublication = Effect.suspend(() => {
        if (!failPublication) return Effect.void;
        failPublication = false;
        return Effect.fail(
          new ProviderAdapter.ProviderRuntimeBindingError({
            driver: CODEX_DRIVER,
            detail: "Synthetic local publication failure after the native resume.",
          }),
        );
      });
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const sink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("retained-publication-real-manager");
        const providerSessionId = yield* ids.allocate.providerSession({
          threadId,
          providerInstanceId: modelSelection.instanceId,
        });
        const now = yield* DateTime.now;
        const providerThread = makeProviderThread({
          idAllocator: ids,
          threadId,
          providerSessionId,
          now,
        });
        yield* sink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now }),
            {
              id: yield* ids.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              occurredAt: now,
              payload: providerThread,
            },
          ],
        });
        const runtime = yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const input = { threadId, providerThread, modelSelection, runtimePolicy };
        assert.isTrue(Exit.isFailure(yield* runtime.resumeThread(input).pipe(Effect.exit)));
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        if (replaceRuntime) {
          yield* manager.close(providerSessionId);
          const replacement = yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          assert.notStrictEqual(replacement, runtime);
          assert.isTrue(Exit.isFailure(yield* runtime.resumeThread(input).pipe(Effect.exit)));
          assert.equal((yield* Ref.get(state)).resumeCount, 1);
          assert.equal((yield* Ref.get(state)).openCount, 2);
          assert.strictEqual(
            Option.getOrUndefined(yield* manager.get(providerSessionId)),
            replacement,
          );
          return;
        }
        const recovered = yield* runtime.resumeThread(input);
        assert.equal(recovered.id, providerThread.id);
        assert.equal(recovered.nativeThreadRef?.nativeId, providerThread.nativeThreadRef?.nativeId);
        assert.isDefined(recovered.runtimeIdentity?.runtimeGeneration);
        assert.equal(recovered.runtimeIdentity?.observed.model.status, "unknown");
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, publishNativeLoads: true, beforePublication }),
        ),
      );
    }),
);

it.effect(
  "retiring a parent writer leaves its attached native child and shared process healthy",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      // A native reference may record no native ID; the fixture records what it saw.
      const retired: Array<string | null> = [];
      const allowProducer: boolean[] = [];
      yield* Effect.gen(function* () {
        const fixture = yield* makeNativeChildFixture();
        const ids = yield* IdAllocator.IdAllocatorV2;
        const sink = yield* EventSink.EventSinkV2;
        const provider = makeProviderThread({
          idAllocator: ids,
          ...fixture.parent,
          now: yield* DateTime.now,
          nativeThreadId: "parent-retired-only",
        });
        const parentProvider = {
          ...provider,
          runtimeIdentity: {
            runtimeGeneration: "original-parent-generation",
            evidenceRevision: 1,
            requested: ProviderAdapter.requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
            observed: ProviderAdapter.unobservedRuntimeIdentity(),
          },
        };
        yield* sink.write({
          events: [
            {
              id: yield* ids.allocate.event({ threadId: fixture.parent.threadId }),
              type: "provider-thread.updated",
              threadId: fixture.parent.threadId,
              occurredAt: yield* DateTime.now,
              payload: parentProvider,
            },
          ],
        });
        yield* fixture.resumeChild;
        const live = yield* fixture.manager.get(fixture.parent.providerSessionId);
        assert.isTrue(Option.isSome(live));
        if (Option.isNone(live)) return;
        yield* live.value.resumeThread({
          threadId: fixture.parent.threadId,
          providerThread: parentProvider,
          modelSelection,
          runtimePolicy,
        });
        yield* fixture.manager.detach({
          ...fixture.parent,
          providerThreadId: parentProvider.id,
          requireWriterRetirement: true,
        });
        assert.deepEqual(retired, ["parent-retired-only"]);
        assert.deepEqual(allowProducer, [false]);
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        assert.isTrue(yield* fixture.manager.isLive(fixture.parent.providerSessionId));
        yield* fixture.resumeChild;
        assert.deepEqual(retired, ["parent-retired-only"]);
        assert.equal((yield* Ref.get(state)).resumeCount, 2);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            retireThreadForTransfer: (input) =>
              Effect.gen(function* () {
                retired.push(input.providerThread.nativeThreadRef!.nativeId);
                allowProducer.push(input.allowProducerRetirement);
                const generation = input.providerThread.runtimeIdentity?.runtimeGeneration;
                if (generation === undefined)
                  return yield* unimplemented("Missing original parent generation");
                const binding = ProviderAdapter.runtimeBinding(input.providerThread, generation);
                if (binding === undefined)
                  return yield* unimplemented("Missing original parent binding");
                return { binding, evidence: "thread_closed" as const };
              }),
          }),
        ),
      );
    }),
);

it.effect.each(["before dispatch", "with unknown outcome"] as const)(
  "handles a failed retained ensure %s",
  (stage) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      let ensureCount = 0;
      const threadId = ThreadId.make("retry-exact-native-ensure");
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const providerSessionId = yield* ids.allocate.providerSession({
          threadId,
          providerInstanceId: modelSelection.instanceId,
        });
        const providerThread = makeProviderThread({
          idAllocator: ids,
          threadId,
          providerSessionId,
          now,
        });
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
        });
        const runtime = yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const input = {
          threadId,
          modelSelection,
          runtimePolicy,
          existingProviderThread: providerThread,
        };
        assert.isTrue(Exit.isFailure(yield* runtime.ensureThread(input).pipe(Effect.exit)));
        const retried = yield* runtime.ensureThread(input).pipe(Effect.exit);
        if (stage === "before dispatch") {
          assert.isTrue(Exit.isSuccess(retried));
          assert.equal(ensureCount, 2);
        } else {
          assert.isTrue(Exit.isFailure(retried));
          assert.equal(ensureCount, 1);
        }
        assert.equal((yield* Ref.get(state)).openCount, 1);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            ensureThread: (input) =>
              Effect.suspend(() => {
                if (++ensureCount !== 1) return Effect.succeed(input.existingProviderThread!);
                const refused = new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CODEX_DRIVER,
                  detail: "Synthetic native load admission refusal.",
                });
                return Effect.fail(
                  new ProviderAdapter.ProviderAdapterEnsureThreadError({
                    driver: CODEX_DRIVER,
                    threadId: input.threadId,
                    cause:
                      stage === "before dispatch"
                        ? new StartAdmission.UnappliedEnsureThread(input.threadId, refused)
                        : refused,
                  }),
                );
              }),
          }),
        ),
      );
    }),
);

it.effect(
  "changed requested settings first finish original publication without repeating its native load",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      let failed = false;
      const beforePublication = Effect.suspend(() => {
        if (failed) return Effect.void;
        failed = true;
        return Effect.fail(
          new ProviderAdapter.ProviderRuntimeBindingError({
            driver: CODEX_DRIVER,
            detail: "Synthetic publication interruption after native load.",
          }),
        );
      });
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("retained-settings");
        const providerSessionId = yield* ids.allocate.providerSession({
          threadId,
          providerInstanceId: modelSelection.instanceId,
        });
        const now = yield* DateTime.now;
        const providerThread = makeProviderThread({
          idAllocator: ids,
          threadId,
          providerSessionId,
          now,
        });
        yield* sink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now }),
            {
              id: yield* ids.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              occurredAt: now,
              payload: providerThread,
            },
          ],
        });
        const runtime = yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const original = { threadId, providerThread, modelSelection, runtimePolicy };
        assert.isTrue(Exit.isFailure(yield* runtime.resumeThread(original).pipe(Effect.exit)));
        const changed = {
          ...original,
          modelSelection: { ...modelSelection, model: "separately-requested" },
        };
        assert.isTrue(Exit.isFailure(yield* runtime.resumeThread(changed).pipe(Effect.exit)));
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        const published = (yield* projections.getThreadRecords(threadId, [
          "providerThreads",
        ])).providerThreads.find((row) => row.id === providerThread.id);
        assert.equal(
          published?.nativeThreadRef?.nativeId,
          providerThread.nativeThreadRef?.nativeId,
        );
        assert.deepEqual(
          published?.runtimeIdentity?.requested,
          ProviderAdapter.requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
        );
        assert.deepEqual(
          published?.runtimeIdentity?.observed,
          ProviderAdapter.unobservedRuntimeIdentity(),
        );
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, publishNativeLoads: true, beforePublication }),
        ),
      );
    }),
);

it.effect(
  "retained publication recovers unconfigured MCP settings without repeating the native load",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      let publicationAttempts = 0;
      const beforePublication = Effect.suspend(() => {
        publicationAttempts++;
        return publicationAttempts === 1
          ? Effect.fail(
              new ProviderAdapter.ProviderRuntimeBindingError({
                driver: CODEX_DRIVER,
                detail: "Synthetic local publication failure with unconfigured MCP settings.",
              }),
            )
          : Effect.void;
      });
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const sink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("retained-unconfigured-mcp-settings");
        const providerSessionId = yield* ids.allocate.providerSession({
          threadId,
          providerInstanceId: modelSelection.instanceId,
        });
        const now = yield* DateTime.now;
        const providerThread = makeProviderThread({
          idAllocator: ids,
          threadId,
          providerSessionId,
          now,
        });
        yield* sink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now }),
            {
              id: yield* ids.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              occurredAt: now,
              payload: providerThread,
            },
          ],
        });
        const runtime = yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const input = { threadId, providerThread, modelSelection, runtimePolicy };
        assert.isTrue(Exit.isFailure(yield* runtime.resumeThread(input).pipe(Effect.exit)));
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        const recovered = yield* runtime.resumeThread(input);
        assert.equal(recovered.id, providerThread.id);
        assert.equal(recovered.nativeThreadRef?.nativeId, providerThread.nativeThreadRef?.nativeId);
        assert.isDefined(recovered.runtimeIdentity?.runtimeGeneration);
        assert.equal(recovered.runtimeIdentity?.observed.model.status, "unknown");
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        assert.equal(publicationAttempts, 1);
        yield* runtime.resumeThread({ ...input, providerThread: recovered });
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        assert.equal(publicationAttempts, 1);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            publishNativeLoads: true,
            beforePublication,
            // Deliberately omit ServerSettings: the captured setting is undefined.
          }),
        ),
      );
    }),
);

it.effect("a stale runtime preserves its attachment lookup failure before a native fork", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("stale-runtime-fork-attachment");
      const providerSessionId = yield* ids.allocate.providerSession({
        threadId,
        providerInstanceId: modelSelection.instanceId,
      });
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
      });
      const runtime = yield* manager.open({
        ...makeTestAdmission().input,
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const providerThread = makeProviderThread({
        idAllocator: ids,
        threadId,
        providerSessionId,
        now,
      });
      yield* manager.close(providerSessionId);
      const error = yield* runtime
        .forkThread({
          sourceProviderThread: providerThread,
          targetThreadId: threadId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderRuntimeBindingError");
      assert.isTrue(
        error._tag === "ProviderRuntimeBindingError" && isProviderSessionLookupError(error.cause),
      );
      assert.equal((yield* Ref.get(state)).openCount, 1);
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }),
);

it.effect.each([
  "conversation",
  "absent",
  "mismatched",
  "unrelated",
  "attached",
  "disposed",
  "conversation_dir_nonempty",
  "attachment-drift",
] as const)("rechecks the exact %s conversation assignment before provider open", (kind) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const state = yield* Ref.make(emptyState);
    const threadId = ThreadId.make(`thread-c9-${kind}`);
    const binding = {
      threadId: kind === "unrelated" ? "unrelated-thread" : threadId,
      projectId: "test",
      ownerThreadId: threadId,
      path: kind === "mismatched" ? `${cwd}/other` : cwd,
      device: "fixture",
      inode: "fixture",
      commonDirectory: "/objects",
      commit: "a".repeat(40),
      baseRef: "main",
      state:
        kind === "attached" || kind === "disposed" || kind === "conversation_dir_nonempty"
          ? kind
          : "conversation",
    } as const;
    let reads = 0;
    let assignmentChecks = 0;
    const conversationLayer = Layer.mock(ConversationPolicy.ConversationPolicy)({
      ownsPath: () => true,
      lookup: () =>
        Effect.sync(() => {
          reads++;
          return kind === "absent" ? null : binding;
        }),
      acceptsCwd: (id, requested) =>
        Effect.sync(() => {
          reads++;
          assignmentChecks++;
          return (
            kind !== "absent" &&
            id === binding.threadId &&
            binding.state === "conversation" &&
            requested === binding.path &&
            (kind !== "attachment-drift" || assignmentChecks === 1)
          );
        }),
    });
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const sink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      yield* sink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now: yield* DateTime.now }),
        ],
      });
      const session = yield* ids.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const result = yield* manager
        .open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId: session,
          modelSelection,
          runtimePolicy: { ...runtimePolicy, cwd },
        })
        .pipe(Effect.result);
      if (kind === "conversation") assert.equal(result._tag, "Success");
      else {
        assert.equal(result._tag, "Failure");
        assert.equal((yield* Ref.get(state)).openCount, 0);
      }
      assert.isAbove(reads, 0);
      if (kind === "attachment-drift") assert.equal(assignmentChecks, 2);
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, conversationLayer })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a shared detach timeout retains exact proof without a process Stop capture and preserves its sibling",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const reached = yield* Deferred.make<void>();
      const retirements = makeCodexThreadRetirements<object>();
      const producer = {};
      let unsubscribes = 0;
      const proof: NonNullable<
        ProviderAdapter.ProviderAdapterV2SessionRuntime["retireThreadForTransfer"]
      > = ({ providerThread, allowProducerRetirement }) =>
        Effect.gen(function* () {
          assert.isFalse(allowProducerRetirement);
          const request = yield* retirements.begin({
            producer,
            binding: ProviderAdapter.runtimeBinding(
              providerThread,
              providerThread.runtimeIdentity!.runtimeGeneration!,
            )!,
            processExit: undefined,
            dispatch: Effect.sync(() => {
              unsubscribes++;
            }).pipe(
              Effect.andThen(Deferred.succeed(reached, undefined)),
              Effect.as("thread" as const),
            ),
          });
          if (request === undefined) return yield* Effect.die("Missing exact retirement");
          return yield* request.wait;
        });
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("shared-transfer");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const providerThread = {
          ...makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
          runtimeIdentity: {
            runtimeGeneration: "shared-transfer-generation",
            requested: ProviderAdapter.requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
            observed: ProviderAdapter.unobservedRuntimeIdentity(),
          },
        };
        yield* sink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              occurredAt: now,
              payload: providerThread,
            },
          ],
        });
        const input = {
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        };
        const runtime = yield* manager.open(input);
        yield* runtime.resumeThread({ threadId, providerThread, modelSelection, runtimePolicy });
        const sibling = ThreadId.make("shared-transfer-sibling");
        yield* sink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator: idAllocator,
              threadId: sibling,
              now: now,
            }),
          ],
        });
        yield* manager.open({ ...input, threadId: sibling });
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const siblingRun = idAllocator.derive.run({ threadId: sibling, ordinal: 1 });
        yield* startTestTurn(runtime, {
          ...makeTestAdmission().input,
          appThread: (yield* projections.getThreadProjection(sibling)).thread,
          threadId: sibling,
          runId: siblingRun,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({
            runId: siblingRun,
            attemptOrdinal: 1,
          }),
          rootNodeId: idAllocator.derive.rootNode({ runId: siblingRun }),
          providerThread: makeProviderThread({
            idAllocator: idAllocator,
            threadId: sibling,
            providerSessionId: providerSessionId,
            now: now,
            nativeThreadId: "busy-sibling-native",
          }),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* idAllocator.allocate.message({
              threadId: sibling,
              ordinal: 1,
            }),
            text: "Keep working",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });
        const deadline = (yield* Clock.currentTimeMillis) + RETIREMENT_ADMISSION_BUDGET_MS;
        const detach = yield* manager
          .detach({
            providerSessionId: providerSessionId,
            threadId: threadId,
            requireWriterRetirement: true,
          })
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(reached);
        const binding = ProviderAdapter.runtimeBinding(
          providerThread,
          providerThread.runtimeIdentity!.runtimeGeneration!,
        )!;
        assert.isUndefined(runtime.captureRuntimeStop);
        const observer = yield* manager.captureThreadRetirement!(binding);
        assert.isNotNull(observer);
        if (observer === null) return yield* Effect.die("Missing captured retirement observer");
        assert.isNull(
          yield* manager.captureThreadRetirement!({
            ...binding,
            runtimeGeneration: "foreign",
          }),
        );
        const receipt = yield* observer.awaitRetired.pipe(Effect.forkChild);
        yield* TestClock.adjust("11 seconds");
        const pending = yield* Fiber.join(detach);
        assert.propertyVal(pending, "_tag", "WriterRetirementPendingError");
        let replacementStarts = 0;
        let revalidations = 0;
        const admission = yield* awaitRetirementForAdmission(
          Effect.fail(pending),
          deadline,
          Effect.sync(() => {
            revalidations++;
          }),
        ).pipe(
          Effect.andThen(
            Effect.sync(() => {
              replacementStarts++;
            }),
          ),
          Effect.forkChild,
        );
        yield* retirements.observeClosed(producer, "wrong-native-thread");
        yield* retirements.observeClosed({}, binding.nativeThreadId);
        yield* TestClock.adjust("1 minute");
        assert.isUndefined(admission.pollUnsafe());
        assert.equal(replacementStarts, 0);
        assert.equal(unsubscribes, 1);
        assert.isAbove(revalidations, 0);
        assert.isUndefined(receipt.pollUnsafe());
        const sameRuntime = yield* manager.open({ ...input, threadId: sibling });
        assert.strictEqual(sameRuntime, runtime);
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        assert.isTrue(Exit.isFailure(yield* Effect.exit(manager.open(input))));
        yield* retirements.observeClosed(producer, binding.nativeThreadId);
        yield* Fiber.join(admission);
        assert.equal(replacementStarts, 1);
        assert.equal(unsubscribes, 1);
        assert.equal((yield* Ref.get(state)).interruptCount, 0);
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);
        const retired = yield* Fiber.join(receipt);
        assert.deepEqual(retired, { binding, evidence: "thread_closed" });
        assert.strictEqual(yield* manager.captureThreadRetirement!(binding), observer);
        assert.isTrue(Exit.isFailure(yield* Effect.exit(manager.open(input))));
        assert.strictEqual(yield* manager.open({ ...input, threadId: sibling }), runtime);
        assert.equal((yield* Ref.get(state)).openCount, 1);
      }).pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, retireThreadForTransfer: proof })),
      );
    }),
);

const openTransferFixture = (name: string) =>
  Effect.gen(function* () {
    const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const sink = yield* EventSink.EventSinkV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(name);
    const providerSessionId = idAllocator.derive.providerSession({
      providerInstanceId: modelSelection.instanceId,
    });
    const providerThread = {
      ...makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
      runtimeIdentity: {
        runtimeGeneration: `${name}-generation`,
        requested: requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
        observed: unobservedRuntimeIdentity(),
      },
    };
    yield* sink.write({
      events: [
        yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
        {
          id: yield* idAllocator.allocate.event({ threadId }),
          type: "provider-thread.updated",
          threadId,
          occurredAt: now,
          payload: providerThread,
        },
      ],
    });
    const input = {
      ...makeTestAdmission().input,
      threadId,
      providerSessionId,
      modelSelection,
      runtimePolicy,
    };
    const runtime = yield* manager.open(input);
    return {
      manager,
      sink,
      idAllocator,
      now,
      threadId,
      providerSessionId,
      providerThread,
      input,
      runtime,
    };
  });

it.effect.each([
  "exact",
  "changed-replacement",
  "wrong-source",
  "changed-generation",
  "changed-native",
  "changed-instance",
] as const)("committed replacement transfer validates its %s source binding", (mode) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    let source: OrchestrationV2ProviderThread | undefined;
    let retirementCount = 0;
    const proof: NonNullable<ProviderAdapterV2SessionRuntime["retireThreadForTransfer"]> = ({
      providerThread,
      allowProducerRetirement,
    }) =>
      Effect.gen(function* () {
        retirementCount += 1;
        assert.isTrue(allowProducerRetirement);
        assert.isDefined(source);
        if (mode === "exact") {
          assert.deepEqual(providerThread, source);
          const queue = (yield* Ref.get(state)).eventQueues.get(String(source!.providerSessionId))!;
          yield* Queue.end(queue);
        }
        return {
          binding: runtimeBinding(source!, source!.runtimeIdentity!.runtimeGeneration!)!,
          evidence: "producer_exited" as const,
        };
      });
    yield* Effect.gen(function* () {
      const fixture = yield* openTransferFixture(`committed-transfer-${mode}`);
      const store = yield* ProjectionStore.ProjectionStoreV2;
      source = (yield* store.getThreadRecords(fixture.threadId, [
        "providerThreads",
      ])).providerThreads.find((thread) => thread.id === fixture.providerThread.id);
      assert.isDefined(source);
      const replacementProviderSessionId = ProviderSessionId.make("committed-transfer:replacement");
      const replacement = {
        ...fixture.providerThread,
        providerSessionId:
          mode === "changed-replacement"
            ? ProviderSessionId.make("committed-transfer:other-replacement")
            : replacementProviderSessionId,
        providerInstanceId:
          mode === "changed-instance"
            ? ProviderInstanceId.make("committed-transfer-other-instance")
            : fixture.providerThread.providerInstanceId,
        nativeThreadRef: {
          ...fixture.providerThread.nativeThreadRef!,
          nativeId:
            mode === "changed-native"
              ? "committed-transfer:other-native"
              : fixture.providerThread.nativeThreadRef!.nativeId,
        },
        runtimeIdentity: {
          ...fixture.providerThread.runtimeIdentity,
          runtimeGeneration:
            mode === "changed-generation"
              ? "committed-transfer:other-generation"
              : fixture.providerThread.runtimeIdentity.runtimeGeneration,
        },
      };
      yield* fixture.sink.write({
        events: [
          {
            id: yield* fixture.idAllocator.allocate.event({ threadId: fixture.threadId }),
            type: "provider-thread.updated",
            threadId: fixture.threadId,
            occurredAt: fixture.now,
            payload: replacement,
          },
        ],
      });
      const detach = yield* fixture.manager
        .detach({
          providerSessionId: fixture.providerSessionId,
          threadId: fixture.threadId,
          requireWriterRetirement: true,
          providerThreadId:
            mode === "wrong-source"
              ? fixture.idAllocator.derive.providerThread({
                  driver: CODEX_DRIVER,
                  nativeThreadId: "committed-transfer:other-source",
                })
              : fixture.providerThread.id,
          replacementProviderSessionId,
        })
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("11 seconds");
      const detached = yield* Fiber.join(detach);
      if (mode === "exact") {
        assert.isTrue(Exit.isSuccess(detached));
        assert.equal(retirementCount, 1);
        assert.equal((yield* Ref.get(state)).closeCount, 1);
        yield* fixture.manager.open({
          ...fixture.input,
          providerSessionId: replacementProviderSessionId,
        });
        assert.equal((yield* Ref.get(state)).openCount, 2);
      } else {
        assert.isTrue(Exit.isFailure(detached));
        assert.equal(
          retirementCount,
          mode === "changed-generation" || mode === "changed-native" ? 1 : 0,
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              fixture.manager.open({
                ...fixture.input,
                providerSessionId: replacementProviderSessionId,
              }),
            ),
          ),
        );
        assert.equal((yield* Ref.get(state)).openCount, 1);
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        yield* fixture.manager.close(fixture.providerSessionId);
      }
    }).pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, retireThreadForTransfer: proof })),
    );
  }),
);

it.effect("completed pooled transfer survives a replacement open failure before reservation", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const replacementProviderSessionId = ProviderSessionId.make("pooled-transfer:replacement");
    let failedReplacement = false;
    let retirementCount = 0;
    let replacementLifecycle: ProviderRuntimeLifecycle | undefined;
    const proof: NonNullable<ProviderAdapterV2SessionRuntime["retireThreadForTransfer"]> = ({
      providerThread,
      allowProducerRetirement,
    }) =>
      Effect.sync(() => {
        assert.isFalse(allowProducerRetirement);
        retirementCount += 1;
        return {
          binding: runtimeBinding(
            providerThread,
            providerThread.runtimeIdentity!.runtimeGeneration!,
          )!,
          evidence: "thread_closed" as const,
        };
      });
    yield* Effect.gen(function* () {
      const fixture = yield* openTransferFixture("pooled-transfer-retry");
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const source = (yield* store.getThreadRecords(fixture.threadId, ["providerThreads"]))
        .providerThreads[0]!;
      const sibling = ThreadId.make("pooled-transfer-retry-sibling");
      yield* fixture.sink.write({
        events: [
          yield* makeThreadCreatedEvent({
            idAllocator: fixture.idAllocator,
            threadId: sibling,
            now: fixture.now,
          }),
        ],
      });
      yield* fixture.manager.open({ ...fixture.input, threadId: sibling });
      const detach = {
        providerSessionId: fixture.providerSessionId,
        threadId: fixture.threadId,
        providerThreadId: source.id,
        requireWriterRetirement: true,
      };
      yield* fixture.manager.detach(detach);
      const replacement = { ...fixture.input, providerSessionId: replacementProviderSessionId };
      assert.isTrue(Exit.isFailure(yield* Effect.exit(fixture.manager.open(replacement))));
      assert.isTrue(failedReplacement);
      yield* fixture.manager.detach(detach);
      yield* fixture.manager.detach({
        providerSessionId: fixture.providerSessionId,
        threadId: fixture.threadId,
        requireWriterRetirement: true,
      });
      assert.equal(retirementCount, 1);
      assert.equal((yield* Ref.get(state)).closeCount, 0);
      assert.strictEqual(
        yield* fixture.manager.open({ ...fixture.input, threadId: sibling }),
        fixture.runtime,
      );
      yield* fixture.manager.open(replacement);
      assert.equal((yield* Ref.get(state)).openCount, 2);
      const generation = yield* replacementLifecycle!.reserve(fixture.threadId);
      yield* replacementLifecycle!.admit({
        runtimeGeneration: generation,
        threadId: fixture.threadId,
      });
      yield* replacementLifecycle!.bind({
        providerThread: { ...source, providerSessionId: replacementProviderSessionId },
        runtimeGeneration: generation,
        requested: requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
        observed: unobservedRuntimeIdentity(),
      });
      yield* fixture.sink.write({
        events: [
          {
            id: yield* fixture.idAllocator.allocate.event({ threadId: fixture.threadId }),
            type: "provider-thread.updated",
            threadId: fixture.threadId,
            occurredAt: fixture.now,
            payload: source,
          },
        ],
      });
      assert.isTrue(Exit.isFailure(yield* Effect.exit(fixture.manager.detach(detach))));
      assert.equal(retirementCount, 1, "a successor binding clears the old completed proof");
      assert.equal((yield* Ref.get(state)).closeCount, 0);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          retireThreadForTransfer: proof,
          beforeOpen: (input) =>
            Effect.gen(function* () {
              if (input.providerSessionId !== replacementProviderSessionId) return;
              if (!failedReplacement) {
                failedReplacement = true;
                return yield* Effect.die("Synthetic replacement open failure before reserve.");
              }
              replacementLifecycle = input.runtimeLifecycle;
            }),
        }),
      ),
    );
  }),
);

it.effect.each([
  "changed-generation",
  "changed-native",
  "changed-instance",
  "changed-provider-thread-selector",
  "matching-replacement-selectors",
  "changed-replacement-selector",
  "missing-replacement-selector",
  "extra-row",
  "sibling",
  "reattached",
] as const)("completed pooled transfer validates %s proof reuse", (mode) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    let retirementCount = 0;
    const proof: NonNullable<ProviderAdapterV2SessionRuntime["retireThreadForTransfer"]> = ({
      providerThread,
    }) =>
      Effect.gen(function* () {
        retirementCount += 1;
        if (retirementCount > 1)
          return yield* unimplemented(
            "A reattached writer needs new physical retirement evidence.",
          );
        return {
          binding: runtimeBinding(
            providerThread,
            providerThread.runtimeIdentity!.runtimeGeneration!,
          )!,
          evidence: "thread_closed" as const,
        };
      });
    yield* Effect.gen(function* () {
      const fixture = yield* openTransferFixture(`pooled-proof-${mode}`);
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const source = (yield* store.getThreadRecords(fixture.threadId, ["providerThreads"]))
        .providerThreads[0]!;
      const sibling = ThreadId.make(`pooled-proof-${mode}-sibling`);
      yield* fixture.sink.write({
        events: [
          yield* makeThreadCreatedEvent({
            idAllocator: fixture.idAllocator,
            threadId: sibling,
            now: fixture.now,
          }),
        ],
      });
      yield* fixture.manager.open({ ...fixture.input, threadId: sibling });
      const committedReplacement =
        mode === "matching-replacement-selectors" ||
        mode === "changed-replacement-selector" ||
        mode === "missing-replacement-selector";
      const replacementProviderSessionId = ProviderSessionId.make("pooled-proof:replacement");
      const writeThread = (providerThread: OrchestrationV2ProviderThread) =>
        Effect.gen(function* () {
          yield* fixture.sink.write({
            events: [
              {
                id: yield* fixture.idAllocator.allocate.event({ threadId: fixture.threadId }),
                type: "provider-thread.updated",
                threadId: fixture.threadId,
                occurredAt: fixture.now,
                payload: providerThread,
              },
            ],
          });
        });
      if (committedReplacement)
        yield* writeThread({ ...source, providerSessionId: replacementProviderSessionId });
      const detach = {
        providerSessionId: fixture.providerSessionId,
        threadId: fixture.threadId,
        providerThreadId: source.id,
        requireWriterRetirement: true,
        ...(committedReplacement ? { replacementProviderSessionId } : {}),
      };
      yield* fixture.manager.detach(detach);
      if (mode === "changed-generation")
        yield* writeThread({
          ...source,
          runtimeIdentity: { ...source.runtimeIdentity!, runtimeGeneration: "changed-generation" },
        });
      if (mode === "changed-native")
        yield* writeThread({
          ...source,
          nativeThreadRef: { ...source.nativeThreadRef!, nativeId: "changed-native" },
        });
      if (mode === "changed-instance")
        yield* writeThread({
          ...source,
          providerInstanceId: ProviderInstanceId.make("changed-instance"),
        });
      if (mode === "extra-row")
        yield* writeThread({
          ...source,
          id: fixture.idAllocator.derive.providerThread({
            driver: CODEX_DRIVER,
            nativeThreadId: "extra-native",
          }),
          nativeThreadRef: { ...source.nativeThreadRef!, nativeId: "extra-native" },
        });
      if (mode === "reattached") {
        const reopened = yield* fixture.manager.open(fixture.input).pipe(Effect.flip);
        assert.equal(reopened.cause, "The transferred writer cannot be reused.");
      }
      const result = yield* Effect.exit(
        fixture.manager.detach({
          providerSessionId: detach.providerSessionId,
          threadId: mode === "sibling" ? sibling : detach.threadId,
          requireWriterRetirement: true,
          ...(mode === "extra-row"
            ? {}
            : {
                providerThreadId:
                  mode === "changed-provider-thread-selector"
                    ? fixture.idAllocator.derive.providerThread({
                        driver: CODEX_DRIVER,
                        nativeThreadId: "different-source",
                      })
                    : source.id,
              }),
          ...(mode === "matching-replacement-selectors"
            ? { replacementProviderSessionId }
            : mode === "changed-replacement-selector"
              ? {
                  replacementProviderSessionId: ProviderSessionId.make(
                    "pooled-proof:other-replacement",
                  ),
                }
              : {}),
        }),
      );
      if (mode === "matching-replacement-selectors" || mode === "reattached")
        assert.isTrue(Exit.isSuccess(result));
      else assert.isTrue(Exit.isFailure(result));
      assert.equal(retirementCount, 1);
      assert.equal((yield* Ref.get(state)).openCount, 1);
      assert.equal((yield* Ref.get(state)).closeCount, 0);
      assert.isTrue(yield* fixture.manager.isLive(fixture.providerSessionId));
      yield* fixture.manager.close(fixture.providerSessionId);
    }).pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, retireThreadForTransfer: proof })),
    );
  }),
);

it.effect(
  "transfer timeout and cancellation retain one writer operation across changed session IDs",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const completed = yield* Deferred.make<void>();
      let retirementCount = 0;
      const proof: NonNullable<ProviderAdapterV2SessionRuntime["retireThreadForTransfer"]> = ({
        providerThread,
        allowProducerRetirement,
      }) =>
        Effect.gen(function* () {
          retirementCount += 1;
          assert.isTrue(allowProducerRetirement);
          yield* Deferred.succeed(reached, undefined);
          yield* Deferred.await(release);
          yield* Deferred.succeed(completed, undefined);
          return {
            binding: runtimeBinding(
              providerThread,
              providerThread.runtimeIdentity!.runtimeGeneration!,
            )!,
            evidence: "thread_closed" as const,
          };
        });
      yield* Effect.gen(function* () {
        const fixture = yield* openTransferFixture("transfer-caller-retirement");
        const input = {
          providerSessionId: fixture.providerSessionId,
          threadId: fixture.threadId,
          requireWriterRetirement: true,
        };
        const pending = yield* fixture.manager.detach(input).pipe(Effect.forkChild);
        yield* Deferred.await(reached);
        yield* TestClock.adjust("11 seconds");
        assert.isTrue(Exit.isFailure(yield* Fiber.await(pending)));
        const second = yield* fixture.manager.detach(input).pipe(Effect.forkChild);
        yield* Fiber.interrupt(second);
        for (const providerSessionId of [
          fixture.providerSessionId,
          ProviderSessionId.make("replacement-session"),
        ]) {
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(fixture.manager.open({ ...fixture.input, providerSessionId })),
            ),
          );
        }
        const sibling = ThreadId.make("exclusive-transfer-new-sibling");
        yield* fixture.sink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator: fixture.idAllocator,
              threadId: sibling,
              now: fixture.now,
            }),
          ],
        });
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(fixture.manager.open({ ...fixture.input, threadId: sibling })),
          ),
        );
        assert.equal((yield* Ref.get(state)).openCount, 1);
        assert.equal(retirementCount, 1);
        yield* Deferred.succeed(release, undefined);
        yield* Deferred.await(completed);
        yield* fixture.manager.detach(input);
        const retired = yield* fixture.manager.open(fixture.input).pipe(Effect.flip);
        assert.equal(retired.cause, "The transferred writer cannot be reused.");
        yield* fixture.manager.open({
          ...fixture.input,
          providerSessionId: ProviderSessionId.make("replacement-session"),
        });
        assert.equal((yield* Ref.get(state)).openCount, 2);
        assert.equal(retirementCount, 1);
      }).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined)),
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, retireThreadForTransfer: proof })),
      );
    }),
);

it.effect.each(["unsupported", "wrong-generation"] as const)(
  "a %s transfer cannot authorize replacement",
  (mode) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const proof: NonNullable<ProviderAdapterV2SessionRuntime["retireThreadForTransfer"]> = ({
        providerThread,
      }) =>
        Effect.succeed({
          binding: {
            ...runtimeBinding(providerThread, providerThread.runtimeIdentity!.runtimeGeneration!)!,
            runtimeGeneration: "foreign-generation",
          },
          evidence: "thread_closed",
        });
      yield* Effect.gen(function* () {
        const fixture = yield* openTransferFixture(`transfer-${mode}`);
        const detached = yield* Effect.exit(
          fixture.manager.detach({
            providerSessionId: fixture.providerSessionId,
            threadId: fixture.threadId,
            requireWriterRetirement: true,
          }),
        );
        assert.isTrue(Exit.isFailure(detached));
        assert.isTrue(Exit.isFailure(yield* Effect.exit(fixture.manager.open(fixture.input))));
        assert.equal((yield* Ref.get(state)).openCount, 1);
        yield* fixture.manager.close(fixture.providerSessionId);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            ...(mode === "unsupported" ? {} : { retireThreadForTransfer: proof }),
          }),
        ),
      );
    }),
);

it.effect(
  "cancelled and duplicate closes cannot release a changed-session admission fence before late teardown",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const fixture = yield* openTransferFixture("close-generation-fence");
        const closing = yield* fixture.manager
          .close(fixture.providerSessionId)
          .pipe(Effect.forkChild);
        yield* Deferred.await(reached);
        yield* Fiber.interrupt(closing);
        const duplicate = yield* fixture.manager
          .close(fixture.providerSessionId)
          .pipe(Effect.forkChild);
        yield* TestClock.adjust(PROVIDER_SCOPE_CLOSE_TIMEOUT_MS + 1_000);
        yield* Fiber.join(duplicate);
        const replacement = {
          ...fixture.input,
          providerSessionId: ProviderSessionId.make("close-replacement-session"),
        };
        assert.isTrue(Exit.isFailure(yield* Effect.exit(fixture.manager.open(replacement))));
        assert.equal((yield* Ref.get(state)).openCount, 1);
        yield* Deferred.succeed(release, undefined);
        yield* fixture.manager.close(fixture.providerSessionId);
        yield* fixture.manager.open(replacement);
        assert.equal((yield* Ref.get(state)).openCount, 2);
      }).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined)),
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            beforeOpen: () =>
              Effect.addFinalizer(() =>
                Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release))),
              ),
          }),
        ),
      );
    }),
);

it.effect("failed partial initialization retains its thread fence beyond scope-close timeout", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let spawned = 0;
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const sink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadId = ThreadId.make("partial-open-retirement");
      const now = yield* DateTime.now;
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* sink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const input = {
        ...makeTestAdmission().input,
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      };
      const opening = yield* manager.open(input).pipe(Effect.forkChild);
      yield* Deferred.await(reached);
      yield* TestClock.adjust(PROVIDER_SCOPE_CLOSE_TIMEOUT_MS + 1_000);
      assert.isTrue(Exit.isFailure(yield* Fiber.await(opening)));
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(
            manager.open({
              ...makeTestAdmission().input,
              ...input,
              providerSessionId: ProviderSessionId.make("partial-open-replacement"),
            }),
          ),
        ),
      );
      assert.equal(spawned, 1);
      yield* Deferred.succeed(release, undefined);
      yield* manager.close(providerSessionId);
      const afterTeardown = yield* Effect.exit(manager.open(input));
      assert.isTrue(Exit.isFailure(afterTeardown));
      assert.equal(spawned, 2);
    }).pipe(
      Effect.ensuring(Deferred.succeed(release, undefined)),
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          spawnBeforeOpen: true,
          beforeOpen: () =>
            Effect.gen(function* () {
              spawned += 1;
              yield* Effect.addFinalizer(() =>
                Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release))),
              );
              return yield* Effect.die("Synthetic initialization failure after spawn.");
            }),
        }),
      ),
    );
  }),
);

// Jones account-transfer cases use this harness to exercise the real attachment lock and credential owner.

it.effect(
  "account-transfer capture releases the caller before proof, scopes destination barriers and preserves archive revocation",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const target = ProviderInstanceId.make("account-B");
      const unrelated = ProviderInstanceId.make("other-driver");
      const differentHistory = ProviderInstanceId.make("other-codex-history");
      const unknown = ProviderInstanceId.make("unknown");
      const getMetadata: NonNullable<
        ProviderAdapterRegistry.ProviderAdapterRegistryV2Shape["getMetadata"]
      > = (id) =>
        id === unknown
          ? Effect.fail(
              new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId: id }),
            )
          : Effect.succeed({
              driver: id === unrelated ? ProviderDriverKind.make("claudeAgent") : CODEX_DRIVER,
              continuationKey: id === unrelated ? "" : id === differentHistory ? "other" : "K",
              enabled: true,
              capabilities: CodexCapabilities,
            });
      const proof: NonNullable<ProviderAdapterV2SessionRuntime["retireThreadForTransfer"]> = ({
        providerThread,
        allowProducerRetirement,
      }) =>
        Effect.gen(function* () {
          assert.isFalse(allowProducerRetirement);
          yield* Deferred.succeed(reached, undefined);
          yield* Deferred.await(release);
          return {
            binding: runtimeBinding(
              providerThread,
              providerThread.runtimeIdentity!.runtimeGeneration!,
            )!,
            evidence: "thread_closed" as const,
          };
        });
      yield* Effect.gen(function* () {
        const fixture = yield* openTransferFixture("account-transfer-barrier");
        const store = yield* ProjectionStore.ProjectionStoreV2;
        yield* fixture.runtime.resumeThread({
          providerThread: fixture.providerThread,
          threadId: fixture.threadId,
        });
        const sibling = ThreadId.make("account-transfer-sibling");
        yield* fixture.sink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator: fixture.idAllocator,
              threadId: sibling,
              now: fixture.now,
            }),
          ],
        });
        yield* fixture.manager.open({ ...fixture.input, threadId: sibling });
        yield* store.apply({
          id: EventId.make("account-transfer:select-B"),
          type: "thread.model-selection-updated",
          threadId: fixture.threadId,
          occurredAt: fixture.now,
          payload: {
            ...(yield* store.getThread(fixture.threadId)),
            modelSelection: { ...modelSelection, instanceId: target },
            providerInstanceId: target,
          },
        });
        yield* fixture.manager.detach({
          providerSessionId: fixture.providerSessionId,
          threadId: fixture.threadId,
          retireOnAccountTransfer: true,
        });
        yield* Deferred.await(reached);
        assert.isTrue(
          yield* fixture.manager.hasRetiredWriter!({
            providerSessionId: fixture.providerSessionId,
            threadId: fixture.threadId,
          }),
        );
        assert.strictEqual(
          yield* fixture.manager.open({ ...fixture.input, threadId: sibling }),
          fixture.runtime,
        );
        for (const instanceId of [unrelated, differentHistory]) {
          yield* fixture.manager.awaitThreadRetirement!({ threadId: fixture.threadId, instanceId });
          const input = {
            ...fixture.input,
            providerSessionId: ProviderSessionId.make(`unrelated:${instanceId}`),
            modelSelection: { ...modelSelection, instanceId },
          };
          const opened = yield* fixture.manager.open(input);
          assert.equal(opened.instanceId, instanceId);
          assert.strictEqual(yield* fixture.manager.open(input), opened);
        }
        const matchingInput = {
          ...fixture.input,
          providerSessionId: ProviderSessionId.make("matching:B"),
          modelSelection: { ...modelSelection, instanceId: target },
        };
        for (const instanceId of [target, unknown]) {
          const blocked = yield* Effect.exit(
            fixture.manager.open({
              ...matchingInput,
              modelSelection: { ...modelSelection, instanceId },
            }),
          );
          assert.isTrue(Exit.isFailure(blocked));
        }
        const firstWait = yield* fixture.manager.awaitThreadRetirement!({
          threadId: fixture.threadId,
          instanceId: target,
        }).pipe(Effect.exit, Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        assert.isTrue(Exit.isFailure(yield* Fiber.join(firstWait)));
        const waiting = yield* fixture.manager.awaitThreadRetirement!({
          threadId: fixture.threadId,
          instanceId: target,
        }).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        assert.isFalse(yield* Deferred.isDone(release));
        yield* Fiber.interrupt(waiting);
        const mcp = yield* McpProviderSessions.McpProviderSessions;
        assert.isDefined(yield* mcp.read(fixture.threadId));
        yield* fixture.manager.detach({
          providerSessionId: fixture.providerSessionId,
          threadId: fixture.threadId,
          revokeMcpCredential: true,
          retireOnAccountTransfer: true,
        });
        assert.isUndefined(yield* mcp.read(fixture.threadId));
        assert.isTrue(Exit.isFailure(yield* Effect.exit(fixture.manager.open(matchingInput))));
        yield* Deferred.succeed(release, undefined);
        yield* fixture.manager.awaitThreadRetirement!({
          threadId: fixture.threadId,
          instanceId: target,
        });
        yield* fixture.manager.open(matchingInput);
        assert.isTrue(
          yield* fixture.manager.hasRetiredWriter!({
            providerSessionId: fixture.providerSessionId,
            threadId: fixture.threadId,
          }),
        );
        assert.equal((yield* Ref.get(state)).closeCount, 0);
      }).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined)),
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, retireThreadForTransfer: proof, getMetadata }),
        ),
      );
    }),
);

it.effect(
  "switching back before account-transfer capture takes the ordinary detach path and reuses the source",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const fixture = yield* openTransferFixture("account-transfer-switch-back");
        yield* fixture.runtime.resumeThread({
          providerThread: fixture.providerThread,
          threadId: fixture.threadId,
        });
        yield* fixture.manager.detach({
          providerSessionId: fixture.providerSessionId,
          threadId: fixture.threadId,
          retireOnAccountTransfer: true,
        });
        assert.isFalse(
          yield* fixture.manager.hasRetiredWriter!({
            providerSessionId: fixture.providerSessionId,
            threadId: fixture.threadId,
          }),
        );
        assert.strictEqual(yield* fixture.manager.open(fixture.input), fixture.runtime);
        yield* fixture.runtime.resumeThread({
          providerThread: fixture.providerThread,
          threadId: fixture.threadId,
        });
        assert.equal((yield* Ref.get(state)).openCount, 1);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            getMetadata: () =>
              Effect.succeed({
                driver: CODEX_DRIVER,
                continuationKey: "K",
                enabled: true,
                capabilities: CodexCapabilities,
              }),
            retireThreadForTransfer: () => Effect.die("switch-back must remain ordinary"),
          }),
        ),
      );
    }),
);

it.effect("a late retirement receipt leaves a newer load in the same session attached", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const closed = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("reloaded-after-stop-capture");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const recordGeneration = (runtimeGeneration: string, expectedGeneration: string | null) =>
        Effect.gen(function* () {
          const providerThread = {
            ...makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
            runtimeIdentity: {
              runtimeGeneration,
              requested: ProviderAdapter.requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
              observed: ProviderAdapter.unobservedRuntimeIdentity(),
            },
          };
          yield* sink.write({
            runtimeIdentityBoundary: { expectedGeneration },
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: providerThread,
              },
            ],
          });
          return providerThread;
        });
      const original = yield* recordGeneration("original-writer", null);
      const runtime = yield* manager.open({
        ...makeTestAdmission().input,
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.resumeThread({
        threadId,
        providerThread: original,
        modelSelection,
        runtimePolicy,
      });
      const captured = yield* manager.captureCurrentThreadRuntimeStop!(threadId);
      if (captured?.retirement === undefined)
        return yield* Effect.die("Missing retirement capture");
      yield* captured.stop;
      const replacement = yield* recordGeneration("replacement-writer", "original-writer");
      yield* runtime.resumeThread({
        threadId,
        providerThread: replacement,
        modelSelection,
        runtimePolicy,
      });
      yield* Deferred.succeed(closed, undefined);
      assert.deepEqual(yield* captured.retirement.awaitRetired, {
        binding: captured.binding,
        evidence: "thread_closed",
      });
      assert.isFalse(yield* manager.hasRetiredWriter!({ providerSessionId, threadId }));
      const attachment = yield* manager.readCurrentThreadRuntimeAttachment!(threadId);
      assert.equal(attachment.status, "attached");
      if (attachment.status === "attached")
        assert.equal(attachment.binding.runtimeGeneration, "replacement-writer");
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          captureRuntimeStop: (provider) => {
            const runtimeIdentity = provider.runtimeIdentity;
            const generation = runtimeIdentity?.runtimeGeneration;
            const evidenceRevision = runtimeIdentity?.evidenceRevision;
            const binding =
              generation === undefined
                ? undefined
                : ProviderAdapter.runtimeBinding(provider, generation);
            if (binding === undefined || evidenceRevision === undefined)
              return Effect.succeed(null);
            let started = false;
            return Effect.succeed({
              binding,
              evidenceRevision,
              isCurrent: Effect.succeed(true),
              stop: Effect.sync(() => {
                started = true;
              }),
              retirement: {
                binding,
                started: Effect.sync(() => started),
                awaitRetired: Deferred.await(closed).pipe(
                  Effect.as({ binding, evidence: "thread_closed" as const }),
                ),
              },
            });
          },
        }),
      ),
    );
  }),
);

it.effect.each([
  "before-boundary",
  "after-boundary",
  "during-observation",
  "after-observation",
] as const)(
  "retained publication recovers %s without another native request or duplicate boundary",
  (stage) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const controller = yield* Ref.make<ProviderRuntimeLifecycle | undefined>(undefined);
      const fault = yield* Ref.make<PublicationFault | undefined>(undefined);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sink = yield* EventSink.EventSinkV2;
        const events = yield* EventStore.EventStoreV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`publication-recovery:${stage}`);
        const providerSessionId = yield* ids.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
        });
        const runtime = yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const lifecycle = (yield* Ref.get(controller))!;
        const runtimeGeneration = yield* lifecycle.reserve(threadId);
        const native = yield* runtime.resumeThread({
          providerThread: makeProviderThread({
            idAllocator: ids,
            threadId,
            providerSessionId,
            now,
          }),
          modelSelection,
          runtimePolicy,
        });
        const input = {
          providerThread: native,
          runtimeGeneration,
          requested: requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
          observed: {
            ...unobservedRuntimeIdentity(),
            model: {
              status: "observed" as const,
              value: "native-model",
              sourceEvent: "thread/resume",
            },
          },
        };
        const publication = yield* lifecycle.prepareBindingPublication!(input);
        yield* Ref.set(fault, stage);
        assert.isTrue(Exit.isFailure(yield* Effect.exit(publication.complete)));
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              lifecycle.prepareBindingPublication!({
                ...input,
                requested: { ...input.requested, model: "changed-request" },
              }),
            ),
          ),
        );
        assert.strictEqual(yield* lifecycle.prepareBindingPublication!(input), publication);
        const bound = yield* publication.complete;
        assert.equal(bound.runtimeIdentity?.runtimeGeneration, runtimeGeneration);
        assert.deepEqual(bound.runtimeIdentity?.observed, input.observed);
        yield* publication.complete;
        const updates = yield* events
          .read({ threadId, eventType: "provider-thread.updated" })
          .pipe(Stream.runCollect);
        assert.lengthOf(updates, 2);
        assert.equal(new Set(updates.map((row) => row.event.id)).size, 2);
        for (const row of updates) {
          const lookup = yield* events
            .read({
              threadId,
              eventType: "provider-thread.updated",
              eventId: row.event.id,
              limit: 1,
            })
            .pipe(Stream.runCollect);
          assert.deepEqual(lookup, [row]);
        }
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        yield* lifecycle.abandon(runtimeGeneration);
        assert.isUndefined(
          (yield* projections.getThreadProjection(threadId)).providerThreads.find(
            (thread) => thread.id === native.id,
          )?.runtimeIdentity?.runtimeGeneration,
        );
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            publicationFault: fault,
            beforeOpen: (input) => Ref.set(controller, input.runtimeLifecycle),
          }),
        ),
      );
    }),
);

it.effect("a foreign committed generation refuses retained publication recovery", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const controller = yield* Ref.make<ProviderRuntimeLifecycle | undefined>(undefined);
    const fault = yield* Ref.make<PublicationFault | undefined>(undefined);
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const sink = yield* EventSink.EventSinkV2;
      const events = yield* EventStore.EventStoreV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("publication-recovery:foreign");
      const providerSessionId = yield* ids.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* sink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator: ids, threadId, now })],
      });
      yield* manager.open({
        ...makeTestAdmission().input,
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const lifecycle = (yield* Ref.get(controller))!;
      const generation = yield* lifecycle.reserve(threadId);
      const thread = makeProviderThread({ idAllocator: ids, threadId, providerSessionId, now });
      const requested = requestedRuntimeIdentity(modelSelection, CODEX_DRIVER);
      const publication = yield* lifecycle.prepareBindingPublication!({
        providerThread: thread,
        runtimeGeneration: generation,
        requested,
        observed: unobservedRuntimeIdentity(),
      });
      yield* Ref.set(fault, "after-boundary");
      yield* publication.complete.pipe(Effect.flip);
      yield* sink.write({
        runtimeIdentityBoundary: { expectedGeneration: generation },
        events: [
          {
            id: EventId.make("foreign-publication-boundary"),
            type: "provider-thread.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...thread,
              runtimeIdentity: {
                runtimeGeneration: "foreign-generation",
                requested,
                observed: unobservedRuntimeIdentity(),
              },
            },
          },
        ],
      });
      const before = yield* events.read({ threadId }).pipe(Stream.runCollect);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(publication.complete)));
      assert.deepEqual(yield* events.read({ threadId }).pipe(Stream.runCollect), before);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          publicationFault: fault,
          beforeOpen: (input) => Ref.set(controller, input.runtimeLifecycle),
        }),
      ),
    );
  }),
);

it.effect.each([
  "same-policy",
  "changed-policy",
  "changed-model",
  "mutated-original-policy",
  "incomplete-proof",
  "stale-proof",
] as const)("recovered publication retains only the original completed load: %s", (mode) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const controller = yield* Ref.make<ProviderRuntimeLifecycle | undefined>(undefined);
    const fault = yield* Ref.make<PublicationFault | undefined>(undefined);
    let publication: ProviderAdapter.CapturedRuntimeBindingPublication | undefined;
    let generation: string | undefined;
    const originalPolicy = {
      ...runtimePolicy,
      cwd: "/original-policy",
      approvalPolicy: { mode: "original-policy" },
    };
    yield* Effect.gen(function* () {
      const fixture = yield* openTransferFixture(`recovered-load:${mode}`);
      generation = yield* (yield* Ref.get(controller))!.reserve(fixture.threadId);
      yield* Ref.set(fault, "before-boundary");
      const originalLoad = yield* fixture.runtime
        .resumeThread({
          threadId: fixture.threadId,
          providerThread: fixture.providerThread,
          modelSelection,
          runtimePolicy: originalPolicy,
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(originalLoad));
      assert.isDefined(publication);
      assert.equal((yield* Ref.get(state)).resumeCount, 1);
      if (mode === "mutated-original-policy") originalPolicy.approvalPolicy.mode = "changed-policy";
      const nextPolicy =
        mode === "changed-policy" ? { ...originalPolicy, cwd: "/changed-policy" } : originalPolicy;
      const nextSelection =
        mode === "changed-model" ? { ...modelSelection, model: "gpt-5.5" } : modelSelection;
      const runId = RunId.make(`recovered-load-run:${mode}`);
      const attemptId = RunAttemptId.make(`recovered-load-attempt:${mode}`);
      const rootNodeId = NodeId.make(`recovered-load-node:${mode}`);
      const run: OrchestrationV2Run = {
        id: runId,
        threadId: fixture.threadId,
        ordinal: 2,
        providerInstanceId: nextSelection.instanceId,
        modelSelection: nextSelection,
        providerThreadId: fixture.providerThread.id,
        userMessageId: MessageId.make(`recovered-load-message:${mode}`),
        rootNodeId,
        activeAttemptId: attemptId,
        status: "starting",
        requestedAt: fixture.now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      yield* fixture.sink.write({
        events: [
          {
            id: EventId.make(`${mode}:recovered-load-run`),
            type: "run.updated",
            threadId: fixture.threadId,
            runId,
            occurredAt: fixture.now,
            payload: run,
          },
          {
            id: EventId.make(`${mode}:recovered-load-attempt`),
            type: "run-attempt.updated",
            threadId: fixture.threadId,
            runId,
            occurredAt: fixture.now,
            payload: {
              id: attemptId,
              runId,
              attemptOrdinal: 1,
              rootNodeId,
              providerInstanceId: nextSelection.instanceId,
              providerThreadId: fixture.providerThread.id,
              providerTurnId: null,
              providerSettlement: null,
              reason: "initial",
              status: "pending",
              startedAt: null,
              completedAt: null,
            },
          },
        ],
      });
      const recovered = yield* fixture.manager.reconcileThreadBindingPublication!({
        run,
        providerThread: fixture.providerThread,
      }).pipe(Effect.exit);
      if (mode === "incomplete-proof" || mode === "stale-proof") {
        assert.isTrue(Exit.isFailure(recovered));
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        return;
      }
      assert.isTrue(Exit.isSuccess(recovered));
      if (Exit.isFailure(recovered)) return yield* Effect.failCause(recovered.cause);
      assert.isNotNull(recovered.value);
      assert.equal(recovered.value!.runtimeIdentity?.runtimeGeneration, generation);
      const resumed = yield* fixture.runtime.resumeThread({
        threadId: fixture.threadId,
        providerThread: recovered.value!,
        modelSelection: nextSelection,
        runtimePolicy: nextPolicy,
      });
      assert.equal(resumed.id, fixture.providerThread.id);
      const expectedResumes = mode === "same-policy" ? 1 : 2;
      assert.equal((yield* Ref.get(state)).resumeCount, expectedResumes);
      yield* fixture.runtime.resumeThread({
        threadId: fixture.threadId,
        providerThread: resumed,
        modelSelection: nextSelection,
        runtimePolicy: nextPolicy,
      });
      assert.equal((yield* Ref.get(state)).resumeCount, expectedResumes);
      assert.equal((yield* Ref.get(state)).openCount, 1);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          publicationFault: fault,
          beforeOpen: (input) => Ref.set(controller, input.runtimeLifecycle),
          resumeThread: (input) =>
            Effect.gen(function* () {
              if (publication !== undefined) return input.providerThread;
              publication = yield* (yield* Ref.get(controller))!.prepareBindingPublication!({
                providerThread: input.providerThread,
                runtimeGeneration: generation!,
                requested: requestedRuntimeIdentity(input.modelSelection!, CODEX_DRIVER),
                observed: unobservedRuntimeIdentity(),
              });
              return yield* publication.complete;
            }),
          reconcileBindingPublication: (input) =>
            Effect.gen(function* () {
              yield* input.revalidate;
              if (mode === "incomplete-proof") return null;
              const bound = yield* publication!.complete;
              if (mode === "stale-proof")
                assert.isTrue(
                  Exit.isFailure(
                    yield* Effect.exit(
                      (yield* Ref.get(controller))!.prepareBindingPublication!({
                        providerThread: bound,
                        runtimeGeneration: generation!,
                        requested: requestedRuntimeIdentity(
                          { ...modelSelection, model: "successor" },
                          CODEX_DRIVER,
                        ),
                        observed: unobservedRuntimeIdentity(),
                      }),
                    ),
                  ),
                );
              yield* input.revalidate;
              return null;
            }),
        }),
      ),
    );
  }),
);

it.effect.each([
  "exact",
  "absent",
  "unknown-native",
  "missing-runtime",
  "missing-capability",
  "missing-attachment",
  "changed-attachment",
  "changed-run",
  "changed-attempt",
  "changed-attempt-status",
  "changed-attempt-running",
  "changed-target",
  "changed-model",
  "changed-session",
  "changed-native",
  "changed-runtime",
] as const)(
  "local publication lookup uses only an existing exact runtime and new starting attempt: %s",
  (mode) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      let mutate: Effect.Effect<
        void,
        ProviderSessionManager.ProviderSessionManagerV2Error | EventSink.EventSinkV2Error
      > = Effect.void;
      let published: OrchestrationV2ProviderThread | null = null;
      let calls = 0;
      yield* Effect.gen(function* () {
        const fixture = yield* openTransferFixture(`reconcile-new-start:${mode}`);
        const runId = RunId.make(`reconcile-run:${mode}`);
        const attemptId = RunAttemptId.make(`reconcile-attempt:${mode}`);
        const rootNodeId = NodeId.make(`reconcile-node:${mode}`);
        const run: OrchestrationV2Run = {
          id: runId,
          threadId: fixture.threadId,
          ordinal: 2,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          providerThreadId: fixture.providerThread.id,
          userMessageId: MessageId.make(`reconcile-message:${mode}`),
          rootNodeId,
          activeAttemptId: attemptId,
          status: "starting",
          requestedAt: fixture.now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        };
        yield* fixture.sink.write({
          events: [
            {
              id: EventId.make(`${mode}:reconcile-run`),
              type: "run.updated",
              threadId: fixture.threadId,
              runId,
              occurredAt: fixture.now,
              payload: run,
            },
            {
              id: EventId.make(`${mode}:reconcile-attempt`),
              type: "run-attempt.updated",
              threadId: fixture.threadId,
              runId,
              occurredAt: fixture.now,
              payload: {
                id: attemptId,
                runId,
                attemptOrdinal: 1,
                rootNodeId,
                providerInstanceId: modelSelection.instanceId,
                providerThreadId: fixture.providerThread.id,
                providerTurnId: null,
                providerSettlement: null,
                reason: "initial",
                status: "pending",
                startedAt: null,
                completedAt: null,
              },
            },
          ],
        });
        published = fixture.providerThread;
        if (mode === "unknown-native") {
          published = null;
          yield* fixture.sink.write({
            events: [
              {
                id: EventId.make(`${mode}:reconcile-native`),
                type: "provider-thread.updated",
                threadId: fixture.threadId,
                occurredAt: fixture.now,
                payload: { ...fixture.providerThread, nativeThreadRef: null },
              },
            ],
          });
        }
        if (
          mode === "changed-run" ||
          mode === "changed-attempt" ||
          mode === "changed-target" ||
          mode === "changed-model"
        )
          mutate = fixture.sink
            .write({
              events: [
                {
                  id: EventId.make(`${mode}:reconcile-change`),
                  type: "run.updated",
                  threadId: fixture.threadId,
                  runId,
                  occurredAt: fixture.now,
                  payload: {
                    ...run,
                    ...(mode === "changed-run"
                      ? { status: "running" as const }
                      : mode === "changed-attempt"
                        ? { activeAttemptId: RunAttemptId.make("replacement-attempt") }
                        : mode === "changed-target"
                          ? { providerThreadId: ProviderThreadId.make("replacement-target") }
                          : { modelSelection: { ...modelSelection, model: "replacement-model" } }),
                  },
                },
              ],
            })
            .pipe(Effect.asVoid);
        if (mode === "changed-session" || mode === "changed-native")
          mutate = fixture.sink
            .write({
              events: [
                {
                  id: EventId.make(`${mode}:reconcile-change`),
                  type: "provider-thread.updated",
                  threadId: fixture.threadId,
                  occurredAt: fixture.now,
                  payload: {
                    ...fixture.providerThread,
                    ...(mode === "changed-session"
                      ? { providerSessionId: ProviderSessionId.make("foreign-session") }
                      : {
                          nativeThreadRef: {
                            ...fixture.providerThread.nativeThreadRef!,
                            nativeId: "foreign-native",
                          },
                        }),
                  },
                },
              ],
            })
            .pipe(Effect.asVoid);
        if (mode === "changed-attempt-status" || mode === "changed-attempt-running")
          mutate = fixture.sink
            .write({
              events: [
                {
                  id: EventId.make(`${mode}:reconcile-change`),
                  type: "run-attempt.updated",
                  threadId: fixture.threadId,
                  runId,
                  occurredAt: fixture.now,
                  payload: {
                    id: attemptId,
                    runId,
                    attemptOrdinal: 1,
                    rootNodeId,
                    providerInstanceId: modelSelection.instanceId,
                    providerThreadId: fixture.providerThread.id,
                    providerTurnId: null,
                    providerSettlement: null,
                    reason: "initial",
                    status: mode === "changed-attempt-running" ? "running" : "failed",
                    startedAt: mode === "changed-attempt-running" ? fixture.now : null,
                    completedAt: mode === "changed-attempt-running" ? null : fixture.now,
                  },
                },
              ],
            })
            .pipe(Effect.asVoid);
        if (mode === "changed-runtime")
          mutate = fixture.manager
            .close(fixture.providerSessionId)
            .pipe(Effect.andThen(fixture.manager.open(fixture.input)), Effect.asVoid);
        if (mode === "changed-attachment")
          mutate = fixture.manager.detach({
            providerSessionId: fixture.providerSessionId,
            threadId: fixture.threadId,
          });
        if (mode === "missing-runtime") yield* fixture.manager.close(fixture.providerSessionId);
        if (mode === "missing-attachment")
          yield* fixture.manager.detach({
            providerSessionId: fixture.providerSessionId,
            threadId: fixture.threadId,
          });
        const result = yield* fixture.manager.reconcileThreadBindingPublication!({
          run,
          providerThread:
            mode === "unknown-native"
              ? { ...fixture.providerThread, nativeThreadRef: null }
              : fixture.providerThread,
        }).pipe(Effect.exit);
        if (mode.startsWith("changed-")) assert.isTrue(Exit.isFailure(result));
        else {
          assert.isTrue(Exit.isSuccess(result));
          if (Exit.isSuccess(result))
            assert.equal(
              result.value?.id ?? null,
              mode === "exact" ? fixture.providerThread.id : null,
            );
        }
        assert.equal(
          calls,
          mode === "missing-runtime" ||
            mode === "missing-capability" ||
            mode === "missing-attachment"
            ? 0
            : 1,
        );
        assert.equal((yield* Ref.get(state)).resumeCount, 0);
        assert.equal((yield* Ref.get(state)).openCount, mode === "changed-runtime" ? 2 : 1);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            ...(mode === "missing-capability"
              ? {}
              : {
                  reconcileBindingPublication: (
                    value: Parameters<
                      NonNullable<ProviderAdapterV2SessionRuntime["reconcileBindingPublication"]>
                    >[0],
                  ) =>
                    Effect.gen(function* () {
                      calls++;
                      yield* value.revalidate;
                      yield* mutate.pipe(
                        Effect.mapError(
                          (cause) =>
                            new ProviderAdapter.ProviderRuntimeBindingError({
                              driver: CODEX_DRIVER,
                              detail: "Synthetic target mutation failed",
                              cause,
                            }),
                        ),
                      );
                      yield* value.revalidate;
                      return mode === "absent" ? null : published;
                    }),
                }),
          }),
        ),
      );
    }),
);

// regression: #49432 the four-hour idle pin cap killed background work that dies with its process
it.effect(
  "ProviderSessionManagerV2 defers idle release while an attached thread has a listening agent server, and releases on stop or detach",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const listeningThreads = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
      const probes = yield* Queue.unbounded<boolean>();
      const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
      const portDiscoveryLayer = PortScanner.layerTestWith({
        hasAgentServerForThreads: (threadIds) =>
          Ref.get(listeningThreads).pipe(
            Effect.map((active) => [...threadIds].some((id) => active.has(id))),
            Effect.tap((found) => Queue.offer(probes, found)),
          ),
      });

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-dev-server-pin",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-dev-server-pin",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* Ref.set(listeningThreads, new Set([threadId]));
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

        const nextIdleCheck = TestClock.adjust("1 minute").pipe(
          Effect.andThen(
            Effect.raceFirst(
              Queue.take(probes).pipe(Effect.as("probed" as const)),
              Queue.take(eventStreamsEnded).pipe(Effect.as("released" as const)),
            ),
          ),
        );

        // Stays alive across idle checks even past maxIdlePinMs while the dev server listens.
        for (let minute = 0; minute < 5; minute += 1) {
          assert.equal(yield* nextIdleCheck, "probed");
        }
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 0);

        // Once the dev server stops, the next idle check releases the session.
        yield* Ref.set(listeningThreads, new Set());
        assert.equal(yield* nextIdleCheck, "probed");
        assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 1);

        // Explicit detach (settle/archive) still releases immediately even while a server listens.
        yield* Ref.set(listeningThreads, new Set([threadId]));
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        assert.isTrue(yield* manager.isLive(providerSessionId));
        yield* manager.detach({ providerSessionId, threadId, detail: "Thread settled." });
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 2);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            idleTimeoutMs: 60_000,
            maxIdlePinMs: 2 * 60_000,
            backgroundTasksEndWithProcess: false,
            eventStreamsEnded,
            portDiscoveryLayer,
          }),
        ),
        Effect.scoped,
      );
    }),
);
