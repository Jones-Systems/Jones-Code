/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases in this upstream suite were written with service mocks before this rule */
import * as NetAddress from "effect/net/NetAddress";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { ThreadToolOverrides, McpServerProjectOverrides } from "@t3tools/contracts/agentTools";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  NodeId,
  RunAttemptId,
  EventId,
  ProviderThreadId,
  RunId,
  ProviderTurnId,
  ProviderSessionId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Subagent,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RestartCancelledBackgroundWork,
  type OrchestrationV2TurnItem,
  missingWorkspaceMessage,
  type OrchestrationV2Run,
  type OrchestrationV2PromptSuggestion,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ServerSettingsError,
  type ServerSettings as ServerSettingsType,
} from "@t3tools/contracts/settings";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import type * as AcpSchema from "effect-acp/compat";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServer from "effect/http/HttpServer";
import * as SqlClient from "effect/sql/SqlClient";

import { applyOrchestrationV2ProjectionEvent } from "../../../../packages/client-runtime/src/state/orchestrationV2Projection.ts";
import { isPublicStoredOrchestrationEvent } from "./WireProjection.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  codexViewedIdlePolicy,
  CodexProviderCapabilities,
} from "./Adapters/CodexAdapterSupport.ts";
import { normalizeCodexThreadLoadModelSelection } from "./Adapters/CodexAdapter.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import * as AgentPullRequestEnds from "./AgentPullRequestEnds.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import { makeAntigravityAuth, type AntigravityAuthRuntime } from "../provider/AntigravityAuth.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { makeRun } from "../../testkit/PersistenceFixtures.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import * as Clock from "effect/Clock";
import {
  awaitRetirementForAdmission,
  RETIREMENT_ADMISSION_BUDGET_MS,
} from "../jones/providerRetirement/admissionWait.ts";
import { makeCodexThreadRetirements } from "../jones/provider/codex/CodexRetirement.ts";
import * as ConversationPolicy from "../jones/conversationWorkspace/ConversationPolicy.ts";
import { makeAntigravityAdapter } from "./Adapters/AntigravityAdapter.ts";
import { makeAntigravityAcpRuntime } from "../provider/acp/AntigravityAcpSupport.ts";
import { makeSharedAcpProcesses } from "@t3tools/provider-acp/server/SharedAcpProcess";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Sink from "effect/Sink";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { findTransferRefusal } from "../jones/providerRetirement/transferPreflight.ts";
import { captureExclusiveSource } from "../jones/providerRetirement/exclusiveSource.ts";
import {
  CurrentTransferSource,
  readTransferSource,
} from "../jones/providerRetirement/transferSource.ts";
import { SELECTION_CHANGED } from "../jones/providerRetirement/accountTransferRetirement.ts";
import { EVENT_LOG_PRUNED_THROUGH_PROJECTION } from "../jones/persistence/EventLogPruneBoundary.ts";
import * as StartAdmission from "../jones/provider/StartAdmission.ts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type * as RuntimeObservation from "../jones/provider/observations/ProviderThreadRuntimeObservation.ts";
import * as ProviderEventOrigin from "@t3tools/provider-core/server/jones/ProviderEventOrigin";
import { PROVIDER_SCOPE_CLOSE_TIMEOUT_MS } from "@t3tools/shared/jones/shutdownBudget";
import { workModeFixture } from "../jones/workMode/Fixtures.testkit.ts";
import { ProviderControlOutcomeUnknown } from "@t3tools/provider-core/server/jones/providerControlOutcome";
import {
  ProviderAdapterEventStreamError,
  type ProviderAdapterEvent,
  type ProviderAdapterSessionRuntime,
  type ProviderAdapterOpenSessionInput,
  type ProviderRuntimeLifecycle,
  requestedRuntimeIdentity,
  runtimeBinding,
  unobservedRuntimeIdentity,
} from "@t3tools/provider-core/server/ProviderAdapter";

const sharedProcessProbeCache = vi.hoisted(() => ({
  psLstart: undefined as string | undefined,
  cwdGitRevParse: new Map<string, string | Buffer>(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFile = ((
    file: string,
    argsOrOptions?: unknown,
    optionsOrCallback?: unknown,
    maybeCallback?: unknown,
  ) => {
    const args = Array.isArray(argsOrOptions) ? (argsOrOptions as readonly string[]) : undefined;
    const callback =
      typeof maybeCallback === "function"
        ? maybeCallback
        : typeof optionsOrCallback === "function"
          ? optionsOrCallback
          : typeof argsOrOptions === "function"
            ? argsOrOptions
            : undefined;
    const options =
      typeof maybeCallback === "function" &&
      typeof optionsOrCallback === "object" &&
      optionsOrCallback !== null
        ? (optionsOrCallback as { readonly encoding?: unknown })
        : undefined;
    if (
      callback !== undefined &&
      file === "/bin/ps" &&
      args?.length === 4 &&
      args[0] === "-p" &&
      args[1] === String(process.pid) &&
      args[2] === "-o" &&
      args[3] === "lstart="
    ) {
      if (sharedProcessProbeCache.psLstart !== undefined) {
        queueMicrotask(() => callback(null, sharedProcessProbeCache.psLstart, ""));
        return undefined as never;
      }
      const wrapped = (error: unknown, stdout: unknown, stderr: unknown) => {
        if (!error && typeof stdout === "string" && stdout.trim()) {
          sharedProcessProbeCache.psLstart = stdout;
        }
        callback(error, stdout, stderr);
      };
      if (typeof maybeCallback === "function") {
        return actual.execFile(file, args, optionsOrCallback as never, wrapped as never);
      }
      return actual.execFile(file, args, wrapped as never);
    }
    if (callback !== undefined && file === "git" && args !== undefined) {
      const cIndex = args.indexOf("-C");
      const cwd = cIndex >= 0 ? args[cIndex + 1] : undefined;
      const revParseIndex = args.indexOf("rev-parse");
      if (cwd === process.cwd() && revParseIndex >= 0) {
        const encodingKey = options?.encoding === undefined ? "" : String(options.encoding);
        const key = `${cwd}\0${args.slice(revParseIndex).join("\0")}\0${encodingKey}`;
        const cached = sharedProcessProbeCache.cwdGitRevParse.get(key);
        if (cached !== undefined) {
          queueMicrotask(() =>
            callback(
              null,
              Buffer.isBuffer(cached) ? Buffer.from(cached) : cached,
              Buffer.isBuffer(cached) ? Buffer.alloc(0) : "",
            ),
          );
          return undefined as never;
        }
        const wrapped = (error: unknown, stdout: unknown, stderr: unknown) => {
          if (!error && (typeof stdout === "string" || Buffer.isBuffer(stdout))) {
            const text = typeof stdout === "string" ? stdout : stdout.toString("utf8");
            if (text.trim()) {
              sharedProcessProbeCache.cwdGitRevParse.set(
                key,
                Buffer.isBuffer(stdout) ? Buffer.from(stdout) : stdout,
              );
            }
          }
          callback(error, stdout, stderr);
        };
        if (typeof maybeCallback === "function") {
          return actual.execFile(file, args, optionsOrCallback as never, wrapped as never);
        }
        return actual.execFile(file, args, wrapped as never);
      }
    }
    return actual.execFile(
      file as never,
      argsOrOptions as never,
      optionsOrCallback as never,
      maybeCallback as never,
    );
  }) as typeof actual.execFile;
  return { ...actual, execFile };
});

beforeAll(() =>
  Effect.gen(function* () {
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        sharedProcessProbeCache.psLstart = undefined;
        sharedProcessProbeCache.cwdGitRevParse.clear();
      }),
    );
    // Warm up and verify the process SQLite migration template before concurrent tests start.
    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));
    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));
  }),
);

// Synthetic command custody for manager unit fixtures. Every open/load receives
// an actual captured identity check; race cases revoke the same capture.
function makeTestAdmission() {
  const original = Object.freeze({ identity: Symbol("original-test-start") });
  let current: typeof original | undefined = original;
  let checks = 0;
  const check = Effect.suspend(() => {
    checks++;
    return current === original
      ? Effect.void
      : Effect.fail(
          new ProviderAdapter.ProviderRuntimeBindingError({
            driver: CODEX_DRIVER,
            detail: "The synthetic original start authority was withdrawn.",
          }),
        );
  });
  return {
    check,
    input: { revalidateStartAdmission: check },
    withdraw: () => {
      current = undefined;
    },
    checks: () => checks,
  };
}

const isProviderSessionLookupError = Schema.is(ProviderSessionManager.ProviderSessionLookupError);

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
  readonly resume?: Deferred.Deferred<void>;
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
              if (pause.resume === undefined) return yield* Effect.never;
              yield* Deferred.await(pause.resume);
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

interface ToolCallSweepGate {
  readonly arrivals: Queue.Queue<ThreadId>;
  readonly gate: Deferred.Deferred<void>;
}

// Holds every released-tool-call sweep at its first read so a test can count concurrent sweeps.
const layerGatedToolCallSweepProjectionStore = (sweeps: ToolCallSweepGate) =>
  Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.gen(function* () {
      const delegate = yield* ProjectionStore.ProjectionStoreV2;
      return ProjectionStore.ProjectionStoreV2.of({
        ...delegate,
        getThreadRecords: (threadId, fields, filter) =>
          filter?.turnItemTypes?.includes("dynamic_tool") === true &&
          !filter.turnItemTypes.includes("subagent")
            ? Queue.offer(sweeps.arrivals, threadId).pipe(
                Effect.andThen(Deferred.await(sweeps.gate)),
                Effect.andThen(delegate.getThreadRecords(threadId, fields, filter)),
              )
            : delegate.getThreadRecords(threadId, fields, filter),
      });
    }),
  ).pipe(Layer.provide(layerTestStores));

const CodexCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilities;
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
    Queue.Queue<ProviderAdapter.ProviderAdapterEvent, Cause.Done>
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
} satisfies ProviderAdapter.ProviderAdapterRuntimePolicy;

function makeProviderSession(input: {
  readonly providerSessionId: ProviderSessionId;
  readonly cwd: string;
  readonly now: DateTime.Utc;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
}): OrchestrationV2ProviderSession {
  return {
    id: input.providerSessionId,
    driver: CODEX_DRIVER,
    providerInstanceId: modelSelection.instanceId,
    status: "ready",
    cwd: input.cwd,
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

// Persist the synthetic target that these manager unit tests dispatch. Managed
// runtimes still receive and execute the original admission callback.
const persistTestTurnTarget = (
  input: Pick<ProviderAdapter.ProviderAdapterTurnInput, "threadId" | "providerThread">,
) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    yield* sink.write({
      events: [
        {
          id: yield* ids.allocate.event({ threadId: input.threadId }),
          type: "provider-thread.updated",
          threadId: input.threadId,
          occurredAt: yield* DateTime.now,
          payload: input.providerThread,
        },
      ],
    });
  });

const startTestTurn = (
  runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
  input: ProviderAdapter.ProviderAdapterTurnInput,
) => persistTestTurnTarget(input).pipe(Effect.andThen(() => runtime.startTurn(input)));

// A Codex native subagent's provider thread is owned by its child app thread
// but reachable from the parent's projection through the subagent record.
const makeNativeChildFixture = Effect.fnUntraced(function* () {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const now = yield* DateTime.now;
  const parentThreadId = ThreadId.make("native-parent");
  const childThreadId = ThreadId.make("native-child");
  const providerSessionId = idAllocator.derive.providerSession({
    providerInstanceId: modelSelection.instanceId,
  });
  const childThreadEvent = yield* makeThreadCreatedEvent({
    idAllocator,
    threadId: childThreadId,
    now,
  });
  const childProviderThread = makeProviderThread({
    idAllocator,
    threadId: childThreadId,
    providerSessionId,
    nativeThreadId: "native-child-thread",
    now,
  });
  const parentRunId = idAllocator.derive.run({ threadId: parentThreadId, ordinal: 1 });
  yield* eventSink.write({
    events: [
      yield* makeThreadCreatedEvent({ idAllocator, threadId: parentThreadId, now }),
      {
        ...childThreadEvent,
        payload: {
          ...childThreadEvent.payload,
          createdBy: "agent",
          creationSource: "provider",
          activeProviderThreadId: null,
          lineage: {
            parentThreadId,
            relationshipToParent: "subagent",
            rootThreadId: parentThreadId,
          },
        },
      },
      {
        id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
        type: "provider-thread.updated",
        threadId: childThreadId,
        occurredAt: now,
        payload: childProviderThread,
      },
      {
        id: yield* idAllocator.allocate.event({ threadId: parentThreadId }),
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          id: idAllocator.derive.nodeFromProviderItem({
            driver: CODEX_DRIVER,
            nativeItemId: "native-child-task",
          }),
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId: idAllocator.derive.rootNode({ runId: parentRunId }),
          origin: "provider_native",
          createdBy: "agent",
          driver: CODEX_DRIVER,
          providerInstanceId: modelSelection.instanceId,
          providerThreadId: childProviderThread.id,
          childThreadId,
          nativeTaskRef: {
            driver: CODEX_DRIVER,
            nativeId: "native-child-task",
            strength: "strong",
          },
          prompt: "Reply READY",
          title: "Native child",
          model: null,
          status: "completed",
          result: "READY",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
    ],
  });
  const parent = { threadId: parentThreadId, providerSessionId };
  const runtime = yield* manager.open({
    ...makeTestAdmission().input,
    ...parent,
    modelSelection,
    runtimePolicy,
  });
  const resumeChild = runtime.resumeThread({
    providerThread: childProviderThread,
    threadId: childThreadId,
    modelSelection,
    runtimePolicy,
  });
  return { manager, parent, resumeChild, runtime, eventSink, idAllocator, now };
});

function unimplemented(detail: string) {
  return Effect.fail(
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CODEX_DRIVER,
      detail,
    }),
  );
}

type BeforeProviderOpen = (
  input: ProviderAdapter.ProviderAdapterOpenSessionInput,
) => Effect.Effect<void, never, Scope.Scope>;

const makeProviderAdapter = Effect.fnUntraced(function* (
  state: Ref.Ref<TestProviderRuntimeState>,
  options: {
    readonly publishNativeLoads?: boolean;
    readonly beforePublication?: Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
    readonly ensureThread?: ProviderAdapter.ProviderAdapterSessionRuntime["ensureThread"];
    readonly retireThreadForTransfer?: NonNullable<
      ProviderAdapter.ProviderAdapterSessionRuntime["retireThreadForTransfer"]
    >;
    readonly captureRuntimeStop?: ProviderAdapter.ProviderAdapterSessionRuntime["captureRuntimeStop"];
    readonly failEventStream?: boolean;
    readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
    readonly capabilities?: OrchestrationV2ProviderCapabilities;
    readonly extensionStatuses?: OrchestrationV2ProviderSession["extensionStatuses"];
    readonly startupPhase?: string;
    readonly mcpConfigs?: Ref.Ref<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >;
    readonly beforeOpen?: BeforeProviderOpen;
    readonly beforeEventDelivery?: (event: ProviderAdapterEvent) => Effect.Effect<void>;
    readonly compactForContextHandoff?: ProviderAdapterSessionRuntime["compactForContextHandoff"];
    readonly readThreadActivity?: ProviderAdapterSessionRuntime["readThreadActivity"];
    readonly eventOriginMode?: "captured";
    readonly reconcileBindingPublication?: ProviderAdapterSessionRuntime["reconcileBindingPublication"];
    readonly resumeThread?: ProviderAdapterSessionRuntime["resumeThread"];
    readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
    readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
    readonly backgroundTasksEndWithProcess?: boolean;
    readonly closedProcessesExited?: Effect.Effect<boolean>;
    readonly canResumeAfterRestart?: boolean;
    readonly runtimeIdleTimeoutMs?: number;
    readonly hangSessionScopeClose?: boolean;
    readonly startTurn?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
    readonly feedbackModes?: Array<string | undefined>;
    readonly prepareCompaction?: ProviderAdapter.ProviderAdapterSessionRuntime["prepareCompaction"];
    readonly interruptTurn?: Effect.Effect<void>;
    readonly beforeUnload?: Effect.Effect<void>;
    readonly unloads?: Queue.Queue<string>;
    readonly archive?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
    readonly spawnBeforeOpen?: boolean;
    readonly scopeCloseReached?: Deferred.Deferred<void>;
    readonly scopeCloseGate?: Deferred.Deferred<void>;
    readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
    readonly runtime?: Partial<ProviderAdapter.ProviderAdapterSessionRuntime>;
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
  return ProviderAdapter.ProviderAdapter.of({
    instanceId: ProviderInstanceId.make("codex"),
    driver: CODEX_DRIVER,
    viewedIdlePolicy: codexViewedIdlePolicy,
    requiresInstallationWhileRunning: true,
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
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>();
        let session: OrchestrationV2ProviderSession = {
          ...makeProviderSession({
            providerSessionId: input.providerSessionId,
            cwd: input.runtimePolicy.cwd ?? process.cwd(),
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

        const archivedNativeThreadIds = new Set<string | null | undefined>();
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
          ...(options.closedProcessesExited === undefined
            ? {}
            : { closedProcessesExited: options.closedProcessesExited }),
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
              yield* Effect.sync(() =>
                archivedNativeThreadIds.delete(
                  threadInput.providerThread.nativeThreadRef?.nativeId,
                ),
              );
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
          startTurn: (input) =>
            Effect.sync(() => options.feedbackModes?.push(input.agentFeedback)).pipe(
              Effect.andThen(options.startTurn ?? Effect.void),
            ),
          resumeTurn: (input) =>
            Effect.sync(() => options.feedbackModes?.push(input.agentFeedback)).pipe(
              Effect.andThen(options.startTurn ?? Effect.void),
            ),
          compactThread: (input) =>
            Effect.sync(() => options.feedbackModes?.push(input.agentFeedback)).pipe(
              Effect.andThen(options.startTurn ?? Effect.void),
            ),
          ...(options.prepareCompaction === undefined
            ? {}
            : {
                prepareCompaction: options.prepareCompaction,
                applyPreparedCompaction: () => Effect.succeed(null),
                discardPreparedCompaction: () => Effect.void,
              }),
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
              Effect.tap(() =>
                Effect.sync(() => {
                  if (archive === true) {
                    archivedNativeThreadIds.add(providerThread.nativeThreadRef?.nativeId);
                  }
                }),
              ),
            ),
          isThreadArchived: (providerThread) =>
            archivedNativeThreadIds.has(providerThread.nativeThreadRef?.nativeId),
          ...options.runtime,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => unimplemented("readThreadSnapshot unused in test"),
          rollbackThread: () => unimplemented("rollbackThread unused in test"),
          // Like Codex, forking an archived source unarchives it.
          forkThread:
            options.runtime?.forkThread ??
            (({ sourceProviderThread, targetThreadId }) =>
              Effect.sync(() => {
                archivedNativeThreadIds.delete(sourceProviderThread.nativeThreadRef?.nativeId);
                return {
                  ...sourceProviderThread,
                  appThreadId: targetThreadId,
                  nativeThreadRef: null,
                };
              })),
        } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
      }),
  });
});

function layerTest(input: {
  readonly state: Ref.Ref<TestProviderRuntimeState>;
  readonly conversationLayer?: Layer.Layer<ConversationPolicy.ConversationPolicy>;
  readonly commandOutputLayer?: Layer.Layer<CommandOutputHub.CommandOutputHub>;
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
  readonly publishNativeLoads?: boolean;
  readonly beforePublication?: Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
  readonly ensureThread?: ProviderAdapter.ProviderAdapterSessionRuntime["ensureThread"];
  readonly retireThreadForTransfer?: NonNullable<
    ProviderAdapter.ProviderAdapterSessionRuntime["retireThreadForTransfer"]
  >;
  readonly captureRuntimeStop?: ProviderAdapter.ProviderAdapterSessionRuntime["captureRuntimeStop"];
  readonly failEventStream?: boolean;
  readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
  readonly extensionStatuses?: OrchestrationV2ProviderSession["extensionStatuses"];
  readonly startupPhase?: string;
  readonly mcpConfigs?: Ref.Ref<
    ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
  >;
  readonly beforeOpen?: BeforeProviderOpen;
  readonly beforeEventDelivery?: (event: ProviderAdapterEvent) => Effect.Effect<void>;
  readonly onIngest?: (event: ProviderAdapterEvent) => Effect.Effect<void>;
  readonly publicationFault?: Ref.Ref<PublicationFault | undefined>;
  readonly compactForContextHandoff?: ProviderAdapterSessionRuntime["compactForContextHandoff"];
  readonly readThreadActivity?: ProviderAdapterSessionRuntime["readThreadActivity"];
  readonly eventOriginMode?: "captured";
  readonly reconcileBindingPublication?: ProviderAdapterSessionRuntime["reconcileBindingPublication"];
  readonly resumeThread?: ProviderAdapterSessionRuntime["resumeThread"];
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
  readonly closedProcessesExited?: Effect.Effect<boolean>;
  readonly canResumeAfterRestart?: boolean;
  readonly runtimeIdleTimeoutMs?: number;
  readonly hangSessionScopeClose?: boolean;
  readonly startTurn?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly feedbackModes?: Array<string | undefined>;
  readonly prepareCompaction?: ProviderAdapter.ProviderAdapterSessionRuntime["prepareCompaction"];
  readonly interruptTurn?: Effect.Effect<void>;
  readonly beforeUnload?: Effect.Effect<void>;
  readonly unloads?: Queue.Queue<string>;
  readonly archive?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly spawnBeforeOpen?: boolean;
  readonly scopeCloseReached?: Deferred.Deferred<void>;
  readonly scopeCloseGate?: Deferred.Deferred<void>;
  readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
  readonly runtime?: Partial<ProviderAdapter.ProviderAdapterSessionRuntime>;
  readonly retired?: Deferred.Deferred<void>;
  readonly superseded?: Deferred.Deferred<void>;
  readonly releaseRecorded?: Deferred.Deferred<void>;
  readonly beforeReleaseRosterRead?: Effect.Effect<void>;
  readonly instanceRegistryLayer?: (
    adapter: ProviderAdapter.ProviderAdapter["Service"],
  ) => Layer.Layer<ProviderInstanceRegistry.ProviderInstanceRegistry>;
  readonly pauseReleaseStatusWrite?: {
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
  readonly serverSettingsLayer?: ReturnType<typeof ServerSettings.layerTest>;
  readonly getMetadata?: NonNullable<
    ProviderAdapterRegistry.ProviderAdapterRegistryV2Shape["getMetadata"]
  >;
  readonly projectServiceLayer?: Layer.Layer<ProjectService.ProjectService>;
  readonly installationGateLayer?: Layer.Layer<ProviderInstallationGate.ProviderInstallationGate>;
  readonly toolCallSweepGate?: ToolCallSweepGate;
  readonly portDiscoveryLayer?: Layer.Layer<PortScanner.PortDiscovery>;
  readonly fileSystemLayer?: Layer.Layer<FileSystem.FileSystem>;
  readonly enableTracer?: boolean;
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
      ...(input.closedProcessesExited === undefined
        ? {}
        : { closedProcessesExited: input.closedProcessesExited }),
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
      ...(input.feedbackModes === undefined ? {} : { feedbackModes: input.feedbackModes }),
      ...(input.prepareCompaction === undefined
        ? {}
        : { prepareCompaction: input.prepareCompaction }),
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
      ...(input.runtime && { runtime: input.runtime }),
    }).pipe(
      Effect.map((openedAdapter) => {
        const adapter = {
          ...openedAdapter,
          ...(input.retired && { retired: Deferred.await(input.retired) }),
          ...(input.superseded && { superseded: Deferred.await(input.superseded) }),
        };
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
      : layerPausingMcpRegistry(input.pauseResolve));
  const baseIngestorLayer = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.undefined,
          getCatalogSource: () => undefined,
        }),
        layerConfiguredEventSink,
        IdAllocator.layer,
        layerTestStores,
        ThreadCommandExecutor.layer,
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveBranchName: () => Effect.succeed(null),
        }),
      ),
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
  const layerCommandOutputHub =
    input.commandOutputLayer ??
    CommandOutputHub.layer.pipe(
      Layer.provide(Layer.merge(layerConfiguredEventSink, layerTestStores)),
    );
  return Layer.mergeAll(
    Layer.succeed(StartAdmission.CurrentRevalidation, makeTestAdmission().check),
    layerTestStores,
    layerConfiguredEventSink,
    EffectOutbox.layer.pipe(Layer.provide(layerTestDatabase)),
    IdAllocator.layer,
    layerConfiguredMcpRegistry,
    McpProviderSessions.layer,
    providerEventIngestorTestLayer,
    ThreadCommandExecutor.layer,
    ...(input.serverSettingsLayer === undefined ? [] : [input.serverSettingsLayer]),
    AgentPullRequestEnds.layer,
    ProviderSessionManager.layerWithOptions({
      ...(input.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: input.idleTimeoutMs }),
      ...(input.maxIdlePinMs === undefined ? {} : { maxIdlePinMs: input.maxIdlePinMs }),
    }).pipe(
      Layer.provide(input.conversationLayer ?? Layer.empty),
      Layer.provide(
        Layer.mergeAll(
          AgentPullRequestEnds.layer,
          layerRegistry.pipe(Layer.provideMerge(McpProviderSessions.layer)),
          layerCommandOutputHub,
          layerConfiguredEventSink,
          IdAllocator.layer,
          providerEventIngestorTestLayer,
          layerTestDatabase,
          layerConfiguredMcpRegistry,
          layerSessionProjections,
          input.installationGateLayer ?? ProviderInstallationGate.layer,
          ThreadCommandExecutor.layer,
          ...(input.serverSettingsLayer === undefined ? [] : [input.serverSettingsLayer]),
          ...(input.projectServiceLayer === undefined ? [] : [input.projectServiceLayer]),
          ...(input.portDiscoveryLayer === undefined ? [] : [input.portDiscoveryLayer]),
          ...(input.toolCallSweepGate === undefined
            ? []
            : [layerGatedToolCallSweepProjectionStore(input.toolCallSweepGate)]),
          ...(input.fileSystemLayer === undefined ? [] : [input.fileSystemLayer]),
        ),
      ),
    ),
  ).pipe(
    Layer.provideMerge(ThreadViewers.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(Logger.CurrentLoggers, new Set()),
        Layer.succeed(References.MinimumLogLevel, "None"),
        ...(input.enableTracer === true ? [] : [Layer.succeed(References.TracerEnabled, false)]),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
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

function makeBrowserAccessProject(projectId: ProjectId): Project {
  return {
    id: projectId,
    title: "Browser access project",
    workspaceRoot: process.cwd(),
    repositoryIdentity: null,
    faviconPath: null,
    projectIcon: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  };
}

// Every settings read fails, as when the secret store can't be read.
const unreadableSettings = (layer: ReturnType<typeof ServerSettings.layerTest>) =>
  Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const service = yield* ServerSettings.ServerSettingsService;
      return ServerSettings.ServerSettingsService.of({
        ...service,
        getSettings: Effect.fail(
          new ServerSettingsError({ settingsPath: "settings.json", operation: "read-secret" }),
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
  readonly mcpServers?: ServerSettingsType["mcpServers"];
  readonly projectMcpServers?: McpServerProjectOverrides;
}) {
  return Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const projectId = ProjectId.make("project-provider-session-manager-browser-access");
    const threadId = ThreadId.make("thread-provider-session-manager-browser-access");
    const layerProjectService = Layer.mock(ProjectService.ProjectService)({
      getById: (requestedProjectId) =>
        Effect.succeed(
          input.projectExists === false
            ? Option.none()
            : Option.some(makeBrowserAccessProject(requestedProjectId)),
        ),
    });

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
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
          projectServiceLayer: layerProjectService,
          serverSettingsLayer: (input.settingsUnreadable === true
            ? unreadableSettings
            : (layer: ReturnType<typeof ServerSettings.layerTest>) => layer)(
            ServerSettings.layerTest({
              enableAgentBrowserAccess: input.enableAgentBrowserAccess,
              ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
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

function makePendingRuntimeRequestEvents(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
}) {
  return Effect.gen(function* () {
    const requestId = yield* input.idAllocator.allocate.runtimeRequest({
      driver: CODEX_DRIVER,
      nativeRequestId: "pending-approval",
    });
    const nodeId = input.idAllocator.derive.approvalNode({ requestId });
    const node = {
      id: nodeId,
      threadId: input.threadId,
      runId: null,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "approval_request" as const,
      status: "waiting" as const,
      countsForRun: false,
      providerThreadId: input.providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: input.now,
      completedAt: null,
    };
    const request = {
      id: requestId,
      nodeId,
      providerTurnId: null,
      nativeRequestRef: {
        driver: CODEX_DRIVER,
        nativeId: "pending-approval",
        strength: "strong" as const,
      },
      kind: "command" as const,
      status: "pending" as const,
      responseCapability: {
        type: "live" as const,
        providerSessionId: input.providerSessionId,
      },
      createdAt: input.now,
      resolvedAt: null,
    };
    const turnItem = {
      id: input.idAllocator.derive.approvalTurnItem({ requestId }),
      threadId: input.threadId,
      runId: null,
      nodeId,
      providerThreadId: input.providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting" as const,
      title: null,
      startedAt: input.now,
      completedAt: null,
      updatedAt: input.now,
      type: "approval_request" as const,
      requestId,
      requestKind: "command" as const,
    };
    const events = [
      {
        id: yield* input.idAllocator.allocate.event({
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
        }),
        type: "node.updated" as const,
        threadId: input.threadId,
        nodeId,
        driver: CODEX_DRIVER,
        occurredAt: input.now,
        payload: node,
      },
      {
        id: yield* input.idAllocator.allocate.event({
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
        }),
        type: "runtime-request.updated" as const,
        threadId: input.threadId,
        nodeId,
        driver: CODEX_DRIVER,
        occurredAt: input.now,
        payload: request,
      },
      {
        id: yield* input.idAllocator.allocate.event({
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
        }),
        type: "turn-item.updated" as const,
        threadId: input.threadId,
        nodeId,
        driver: CODEX_DRIVER,
        occurredAt: input.now,
        payload: turnItem,
      },
    ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
    const providerEvents = [
      {
        type: "runtime_request.updated" as const,
        driver: CODEX_DRIVER,
        threadId: input.threadId,
        runtimeRequest: request,
      },
      {
        type: "node.updated" as const,
        driver: CODEX_DRIVER,
        node,
      },
      {
        type: "turn_item.updated" as const,
        driver: CODEX_DRIVER,
        turnItem,
      },
    ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>;
    return { events, providerEvents, requestId, nodeId };
  });
}

describe.concurrent("ProviderSessionManagerV2", () => {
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
          yield* Deferred.succeed(
            openNumber === 1 ? firstOpenStarted : secondOpenStarted,
            undefined,
          );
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

  it.effect(
    "otherWorkingThreads reads only the unfinished runs of threads sharing the process",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const sql = yield* SqlClient.SqlClient;
          const now = yield* DateTime.now;
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          const [stopped, finished, working] = ["stopped", "finished", "working"].map((name) =>
            ThreadId.make(`thread-shared-process-${name}`),
          ) as [ThreadId, ThreadId, ThreadId];
          for (const threadId of [stopped, finished, working]) {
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
          }
          const runId = idAllocator.derive.run({ threadId: working, ordinal: 1 });
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: working }),
                type: "run.created",
                threadId: working,
                runId,
                driver: CODEX_DRIVER,
                occurredAt: now,
                payload: makeRun(working, runId, now, { status: "running" }),
              },
            ],
          });
          // Reading this finished run fails, and an unreadable thread counts as working.
          yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('obsolete-run', ${finished}, 1, 'codex', 'completed',
          '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
          assert.deepEqual(
            yield* manager.otherWorkingThreads({ providerSessionId, threadId: stopped }),
            [working],
          );
        }).pipe(Effect.provide(Layer.merge(layerTest({ state }), layerTestDatabase)));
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

  it.effect.each([
    { name: "right after it leaves the live map", pauseWrite: false },
    { name: "while its records are written", pauseWrite: true },
  ])("a release completes when its caller is interrupted $name", ({ pauseWrite }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const paused = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-interrupted-release");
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

        const releasing = yield* manager
          .release({
            providerSessionId,
            reason: "manual_shutdown",
            ...(pauseWrite
              ? {}
              : {
                  // Evaluated as the entry is removed, so the interrupt is pending once it is gone.
                  keepIf: Deferred.succeed(paused, undefined).pipe(
                    Effect.andThen(Deferred.await(resume)),
                    Effect.as(false),
                  ),
                }),
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(paused);
        // The RPC server interrupts an open request when its client disconnects.
        const interrupting = yield* Fiber.interrupt(releasing).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(interrupting);

        const { providerSessions } = yield* projectionStore.getThreadRecords(threadId, [
          "providerSessions",
        ]);
        assert.deepEqual(
          {
            live: yield* manager.isLive(providerSessionId),
            closeCount: (yield* Ref.get(state)).closeCount,
            statuses: providerSessions.map((session) => session.status),
          },
          { live: false, closeCount: 1, statuses: ["stopped"] },
        );
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            ...(pauseWrite ? { pauseReleaseStatusWrite: { paused, resume } } : {}),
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
                setInstallationResolver: () => Effect.void,
              }),
            ),
          }),
        ),
      );
    }),
  );

  it.effect("an update waits for a busy shared runtime to close before replacing its tools", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const backgroundWork = yield* Ref.make(false);
      const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-update");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const input = {
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        };
        const runtime = yield* manager.open(input);
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        yield* runtime.resumeThread({ providerThread });
        const updated = yield* Deferred.make<number>();
        const update = yield* manager.holdForTurnStart(
          {
            providerSessionId,
            providerThreadId: providerThread.id,
            runOrdinal: 1,
          },
          Effect.gen(function* () {
            const fiber = yield* gate
              .update(
                [modelSelection.instanceId],
                Effect.gen(function* () {
                  yield* Deferred.succeed(updated, (yield* Ref.get(state)).closeCount);
                }),
              )
              .pipe(Effect.forkScoped({ startImmediately: true }));
            assert.isFalse(yield* Deferred.isDone(updated));
            assert.isTrue(yield* manager.isLive(providerSessionId));
            return fiber;
          }),
        );
        yield* Fiber.join(update);
        assert.equal(yield* Deferred.await(updated), 1);
        const replacement = yield* manager.open(input);
        assert.notStrictEqual(replacement, runtime);
        yield* replacement.resumeThread({ providerThread });
        assert.equal((yield* Ref.get(state)).resumeCount, 2);
        assert.equal((yield* Ref.get(state)).openCount, 2);

        // A timer that found background work must still wake for a later update.
        yield* Ref.set(backgroundWork, true);
        yield* TestClock.adjust("1 minute");
        assert.isTrue(yield* manager.isLive(providerSessionId));
        yield* Ref.set(backgroundWork, false);
        yield* gate.update([modelSelection.instanceId], Effect.void);
        assert.equal((yield* Ref.get(state)).closeCount, 2);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            hasPendingBackgroundWork: Ref.get(backgroundWork),
            installationGateLayer: Layer.succeed(
              ProviderInstallationGate.ProviderInstallationGate,
              gate,
            ),
          }),
        ),
      );
    }).pipe(Effect.provide(ProviderInstallationGate.layer)),
  );

  it.effect(
    "an update waiting on background work closes a viewed runtime at the next idle check",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const backgroundWork = yield* Ref.make(true);
        const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-update-after-background-work");
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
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
          yield* (yield* ThreadViewers.ThreadViewers).view(threadId);
          yield* runtime.resumeThread({
            providerThread: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
          });
          const updated = yield* Deferred.make<void>();
          yield* gate
            .update([modelSelection.instanceId], Deferred.succeed(updated, undefined))
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* TestClock.adjust("1 second");
          assert.isTrue(yield* manager.isLive(providerSessionId));

          // Work that ends without a provider event leaves the next idle check to notice.
          yield* Ref.set(backgroundWork, false);
          yield* TestClock.adjust("2 minutes");
          assert.isFalse(yield* manager.isLive(providerSessionId));
          assert.isTrue(yield* Deferred.isDone(updated));
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              hasPendingBackgroundWork: Ref.get(backgroundWork),
              installationGateLayer: Layer.succeed(
                ProviderInstallationGate.ProviderInstallationGate,
                gate,
              ),
            }),
          ),
        );
      }).pipe(Effect.provide(ProviderInstallationGate.layer)),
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

  it.effect.each([false, true])(
    "a superseded adapter's session finishes its turn, then the next turn reopens (dev server listening: %s)",
    (listening) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const superseded = yield* Deferred.make<void>();
        const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-provider-session-manager-superseded");
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          const input = {
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          };
          const runtime = yield* manager.open(input);
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
          });
          yield* runtime.resumeThread({ providerThread });
          yield* manager.holdForTurnStart(
            { providerSessionId, providerThreadId: providerThread.id, runOrdinal: 1 },
            Effect.gen(function* () {
              yield* Deferred.succeed(superseded, undefined);
              assert.isTrue(yield* manager.isLive(providerSessionId));
            }),
          );
          if (!listening) {
            assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
            assert.isFalse(yield* manager.isLive(providerSessionId));
          }
          // A listening dev server pins the session, but the next turn still opens on the new catalog.
          assert.notStrictEqual(yield* manager.open(input), runtime);
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              eventStreamsEnded,
              superseded,
              ...(listening && {
                portDiscoveryLayer: PortScanner.layerTestWith({
                  hasAgentServerForThreads: () => Effect.succeed(true),
                }),
              }),
            }),
          ),
        );
      }),
  );

  const NO_MAC = "00:00:00:00:00:00";
  it.effect.each<{
    readonly outcome: string;
    readonly address: string | undefined;
    /** Hardware address by IP address of the interfaces that are up after the change. */
    readonly up?: Readonly<Record<string, string>>;
    readonly reopens?: boolean;
    readonly shared?: boolean;
    readonly listening?: boolean;
    readonly unmarked?: boolean;
    readonly wakingUp?: boolean;
    readonly working?: boolean;
    readonly hidden?: boolean;
  }>([
    { outcome: "reopens an idle session", address: "192.168.7.5", reopens: true },
    {
      outcome: "reopens an idle session behind a new VPN",
      address: "10.9.0.2",
      up: { "10.0.1.2": "aa:00:00:00:00:01", "10.9.0.2": NO_MAC },
      reopens: true,
    },
    {
      outcome: "keeps a session whose network is still up",
      address: "10.0.1.3",
      up: { "10.0.1.2": "aa:00:00:00:00:01", "10.0.1.3": "aa:00:00:00:00:02" },
    },
    { outcome: "keeps a session with a dev server", address: "192.168.7.5", listening: true },
    { outcome: "keeps a session not marked for this", address: "192.168.7.5", unmarked: true },
    { outcome: "keeps a session while offline", address: undefined },
    { outcome: "keeps a session in a sandbox", address: "192.168.7.5", hidden: true },
    { outcome: "keeps a session that just woke up", address: "192.168.7.5", wakingUp: true },
    {
      outcome: "keeps a shared thread that still works",
      address: "192.168.7.5",
      shared: true,
      working: true,
    },
    { outcome: "unloads its own thread from a shared one", address: "192.168.7.5", shared: true },
  ])("after a network change the next turn $outcome", (row) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const address = yield* Ref.make<string | undefined>("10.0.1.2");
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const start = Effect.fnUntraced(function* (nativeThreadId: string) {
          const threadId = ThreadId.make(`thread-provider-session-manager-${nativeThreadId}`);
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          const open = manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const runtime = yield* open;
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId,
          });
          yield* runtime.resumeThread({ providerThread });
          return { open, runtime, providerThread };
        });
        const idle = yield* start("idle");
        const nextTurns = Effect.gen(function* () {
          if (!row.reopens) assert.strictEqual(yield* idle.open, idle.runtime);
          yield* Ref.set(address, row.address);
          assert.equal((yield* idle.open) !== idle.runtime, row.reopens === true);
        });
        if (row.shared) {
          const busy = yield* start("busy");
          yield* manager.holdForTurnStart(
            { providerSessionId, providerThreadId: busy.providerThread.id, runOrdinal: 1 },
            nextTurns,
          );
        } else {
          yield* nextTurns;
        }
        const { unloadedNativeThreadIds } = yield* Ref.get(state);
        assert.deepEqual(unloadedNativeThreadIds, row.shared && !row.working ? ["idle"] : []);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            ...(!row.shared && { capabilities: ExclusiveCapabilities }),
            runtime: {
              ...(!row.unmarked && { releaseOnNetworkChange: Effect.succeed(!row.wakingUp) }),
              ...(row.working && { hasPendingBackgroundWorkForThread: () => Effect.succeed(true) }),
            },
            portDiscoveryLayer: PortScanner.layerTestWith({
              hasAgentServerForThreads: () => Effect.succeed(row.listening === true),
            }),
          }),
        ),
        Effect.provideService(HostProcess.InternetAddress, Ref.get(address)),
        Effect.provideService(HostProcess.NetworkInterfaces, () => {
          if (row.hidden) throw new Error("Unknown system error 97");
          return {
            up: Object.entries(row.up ?? { [row.address ?? ""]: "aa:00:00:00:00:03" }).map(
              ([ip, mac]) => ({
                address: ip,
                mac,
                netmask: "255.255.255.0",
                family: "IPv4" as const,
                internal: false,
                cidr: null,
              }),
            ),
          };
        }),
      );
    }),
  );

  it.effect(
    "a replaced program reopens a shared session unless another thread is starting on it",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const replaced = yield* Ref.make(false);
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          const open = Effect.fnUntraced(function* (name: string) {
            const threadId = ThreadId.make(`thread-provider-session-manager-${name}`);
            yield* eventSink.write({
              events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
            });
            return manager.open({
              ...makeTestAdmission().input,
              threadId,
              providerSessionId,
              modelSelection,
              runtimePolicy,
            });
          });
          const openFirst = Effect.scoped(yield* open("first"));
          const openSecond = yield* open("second");
          const original = yield* openFirst;
          yield* Ref.set(replaced, true);
          const reopened = yield* openFirst;
          assert.notStrictEqual(reopened, original);
          yield* Ref.set(replaced, false);
          yield* Effect.gen(function* () {
            assert.strictEqual(yield* openSecond, reopened);
            yield* Ref.set(replaced, true);
            assert.strictEqual(yield* openFirst, reopened);
          }).pipe(Effect.scoped);
          // The second thread's start ended without a turn.
          assert.notStrictEqual(yield* openFirst, reopened);
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              runtime: { programReplaced: Ref.get(replaced) },
            }),
          ),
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
                    ? Deferred.succeed(handshakeStarted, undefined).pipe(
                        Effect.andThen(Effect.never),
                      )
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
                providerThread: makeProviderThread({
                  idAllocator,
                  threadId,
                  providerSessionId,
                  now,
                }),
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
    "ProviderSessionManagerV2 keeps a shared session busy when a stopped start still ends its turn",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        // Like OpenCode2, a stopped start can still emit turn.terminal later.
        const holdStart = yield* Ref.make(false);
        const startHeld = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const threadA = ThreadId.make("thread-provider-session-manager-stopped-ended-a");
          const threadB = ThreadId.make("thread-provider-session-manager-stopped-ended-b");
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId: threadA, now }),
              yield* makeThreadCreatedEvent({ idAllocator, threadId: threadB, now }),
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
          const providerThreadOf = (threadId: ThreadId) =>
            makeProviderThread({
              idAllocator,
              threadId,
              providerSessionId,
              now,
              nativeThreadId: `native-${threadId}`,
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
                providerThread: providerThreadOf(threadId),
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

          yield* Ref.set(holdStart, true);
          const startingA = yield* startTurn(threadA).pipe(Effect.forkChild);
          yield* Deferred.await(startHeld);
          yield* Fiber.interrupt(startingA);

          const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
          assert.isDefined(queue);
          yield* Queue.offer(queue!, {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: providerThreadOf(threadA).id,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: CODEX_DRIVER,
              nativeTurnId: "native-turn-stopped-a",
            }),
            runOrdinal: 1,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });

          yield* TestClock.adjust("2 seconds");
          yield* Effect.yieldNow;
          assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
          assert.equal((yield* Ref.get(state)).closeCount, 0);
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 1000,
              startTurn: Ref.get(holdStart).pipe(
                Effect.flatMap((hold) =>
                  hold
                    ? Deferred.succeed(startHeld, undefined).pipe(Effect.andThen(Effect.never))
                    : Effect.void,
                ),
              ),
            }),
          ),
        );
      }),
  );

  it.effect("ProviderSessionManagerV2 gives up on a provider that never confirms a Stop", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-unresponsive-stop");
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
        const stopping = yield* runtime
          .interruptTurn({
            providerThread: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
            providerTurnId: idAllocator.derive.providerTurn({
              driver: CODEX_DRIVER,
              nativeTurnId: "native-turn-unresponsive",
            }),
          })
          .pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust(ProviderSessionManager.PROVIDER_INTERRUPT_TIMEOUT_MS);
        assert.equal((yield* Fiber.join(stopping))._tag, "ProviderAdapterInterruptTimeoutError");
      }).pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, interruptTurn: Effect.never })),
      );
    }),
  );

  // A failed start can leave its native thread gone, as when Claude rejects a resume.
  it.effect("ProviderSessionManagerV2 resumes a thread natively again after its start failed", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-failed-start-resume");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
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
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId: `native-${threadId}`,
        });
        const resume = runtime.resumeThread({
          providerThread,
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* resume;
        yield* resume;
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        yield* startTestTurn(runtime, {
          ...makeTestAdmission().input,
          appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
            text: "turn",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        }).pipe(Effect.flip);
        yield* resume;
        assert.equal((yield* Ref.get(state)).resumeCount, 2);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            startTurn: Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CODEX_DRIVER,
                detail: "query ended before the turn could start",
              }),
            ),
          }),
        ),
      );
    }),
  );

  it.effect("ProviderSessionManagerV2 still idles out a session releaseUnlessBusy kept", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-kept-idles");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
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
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId: `native-${threadId}`,
        });
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        yield* startTestTurn(runtime, {
          ...makeTestAdmission().input,
          appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread,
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

        assert.isFalse(
          yield* manager.releaseUnlessBusy({
            providerSessionId,
            ownProviderThreadIds: [providerThread.id],
            throughRunOrdinal: 1,
            keepIf: Effect.succeed(true),
            reason: "manual_shutdown",
          }),
        );
        assert.isTrue(yield* manager.isLive(providerSessionId));
        // The stopped run 1 never reports its end.
        yield* TestClock.adjust("2 seconds");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
    }),
  );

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
                  messageId: yield* idAllocator.allocate.message({
                    threadId: stopping,
                    ordinal: 1,
                  }),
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

  it.effect(
    "ProviderSessionManagerV2 stops a session still opening when its layer shuts down",
    () =>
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
          const firstClient = yield* runtime.subscribeEvents!();
          const secondClient = yield* runtime.subscribeEvents!();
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
          const replacementClient = yield* replacement.subscribeEvents!();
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
    { startMs: 500, expiresDuringAttach: false },
    { startMs: 900, expiresDuringAttach: true },
  ])(
    "ProviderSessionManagerV2 keeps a shared session live while a second thread attaches at $startMs ms",
    ({ startMs }) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const armed = yield* Ref.make(false);
        const paused = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const first = ThreadId.make("thread-provider-session-manager-attach-idle-a");
          const second = ThreadId.make("thread-provider-session-manager-attach-idle-b");
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId: first, now }),
              yield* makeThreadCreatedEvent({ idAllocator, threadId: second, now }),
            ],
          });
          const runtime = yield* manager.open({
            threadId: first,
            providerSessionId,
            modelSelection,
            runtimePolicy,
            ...makeTestAdmission().input,
          });
          yield* TestClock.adjust(startMs);
          yield* Ref.set(armed, true);
          const opening = yield* manager
            .open({
              threadId: second,
              providerSessionId,
              modelSelection,
              runtimePolicy,
              ...makeTestAdmission().input,
            })
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(paused);
          yield* TestClock.adjust(200);
          assert.isTrue(yield* manager.isLive(providerSessionId));
          yield* Deferred.succeed(resume, undefined);
          assert.strictEqual(yield* Fiber.join(opening), runtime);
          assert.isTrue(yield* manager.isLive(providerSessionId));
        }).pipe(
          Effect.provide(
            layerTest({ state, idleTimeoutMs: 1_000, pauseAttachWrite: { armed, paused, resume } }),
          ),
        );
      }),
  );

  it.effect.each([
    { resume: "native resume", supportsNativeResume: true, minutes: 2 },
    { resume: "native resume and a viewer", supportsNativeResume: true, viewed: true, minutes: 8 },
    {
      resume: "native resume, its own process and a viewer",
      supportsNativeResume: true,
      shared: false,
      viewed: true,
      minutes: 8,
    },
    {
      resume: "restart resume and its own idle timeout",
      supportsNativeResume: true,
      canResumeAfterRestart: true,
      runtimeIdleTimeoutMs: 30 * 60_000,
      minutes: 30,
    },
    { resume: "no native resume", supportsNativeResume: false, minutes: 30 },
    {
      resume: "turn resume but no restart resume",
      supportsNativeResume: true,
      canResumeAfterRestart: false,
      minutes: 30,
    },
  ])(
    "ProviderSessionManagerV2 releases an idle session with $resume after $minutes minutes",
    ({
      supportsNativeResume,
      canResumeAfterRestart,
      runtimeIdleTimeoutMs,
      shared = true,
      viewed,
      minutes,
    }) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const capabilities = {
          ...CodexCapabilities,
          sessions: {
            ...CodexCapabilities.sessions,
            supportsMultipleProviderThreadsPerSession: shared,
          },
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
          const runtime = yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          if (viewed) {
            yield* (yield* ThreadViewers.ThreadViewers).view(threadId);
            const thread = { idAllocator, threadId, providerSessionId, now: yield* DateTime.now };
            const previous = makeProviderThread({ ...thread, nativeThreadId: "before-clear" });
            yield* runtime.resumeThread({ providerThread: previous });
            yield* manager.holdForTurnStart(
              { providerSessionId, providerThreadId: previous.id, runOrdinal: 1 },
              Effect.void,
            );
            yield* runtime.resumeThread({ providerThread: makeProviderThread(thread) });
          }
          yield* TestClock.adjust(minutes * 60_000 - 1_000);
          assert.isTrue(yield* manager.isLive(providerSessionId));
          // A settlement sweep must not renew the session's idle timer.
          assert.isTrue(
            Option.isSome(yield* manager.get(providerSessionId, { touchActivity: false })),
          );
          if (viewed) {
            assert.deepEqual(
              (yield* Ref.get(state)).unloadedNativeThreadIds,
              shared ? ["before-clear"] : [],
            );
          }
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

  // Two native threads can share both the conversation and the app-server.
  it.effect("only the native thread that started a server stays loaded", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const threadId = ThreadId.make("thread-with-listener");
      const providerSessionId = ProviderSessionId.make("session-with-listener");
      yield* Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        yield* (yield* EventSink.EventSinkV2).write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        for (const nativeThreadId of ["server-owner", "replacement"]) {
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId,
          });
          yield* runtime.resumeThread({ providerThread });
          yield* manager.holdForTurnStart(
            { providerSessionId, providerThreadId: providerThread.id, runOrdinal: 1 },
            Effect.void,
          );
        }
        yield* TestClock.adjust("3 minutes");
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["replacement"]);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            runtime: { listenerLoadId: (thread) => thread.nativeThreadRef?.nativeId ?? undefined },
            portDiscoveryLayer: PortScanner.layerTestWith({
              hasAgentServerForThreads: (threads, scope) =>
                Effect.succeed(
                  threads.has(threadId) &&
                    (!scope ||
                      (scope.sessionId === providerSessionId &&
                        (!scope.loadId || scope.loadId === "server-owner"))),
                ),
            }),
          }),
        ),
      );
    }),
  );

  it.effect.each(["completed", "stalled"] as const)(
    "ProviderSessionManagerV2 defers idle release for a background compaction up to the pin limit (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-background-compaction");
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
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
          });
          const preparing = yield* runtime.prepareCompaction!({
            providerThread,
            modelSelection,
          }).pipe(Effect.scoped, Effect.forkChild);

          yield* Deferred.await(started);
          yield* TestClock.adjust("2 minutes");
          assert.isTrue(yield* manager.isLive(providerSessionId));
          if (outcome === "completed") {
            yield* Deferred.succeed(finish, undefined);
            const prepared = yield* Fiber.join(preparing);
            // A ready copy is lost with its session, so the pin holds until the copy is discarded.
            yield* TestClock.adjust("2 minutes");
            assert.isTrue(yield* manager.isLive(providerSessionId));
            yield* runtime.discardPreparedCompaction!(prepared!);
          }
          yield* TestClock.adjust(outcome === "stalled" ? "4 minutes" : "2 minutes");
          assert.isFalse(yield* manager.isLive(providerSessionId));
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              capabilities: ExclusiveCapabilities,
              maxIdlePinMs: 4 * 60_000,
              prepareCompaction: () =>
                Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(finish)),
                  Effect.as({
                    nativeThreadId: "copy",
                    sourceNativeThreadId: "native-thread",
                    cutPoint: "cut",
                  }),
                ),
            }),
          ),
        );
      }),
  );

  it.effect.each(["completed", "interrupted"] as const)(
    "ProviderSessionManagerV2 keeps a session while its baseline waits, then releases it (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-turn-start-waits-on-baseline");
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          // Jones: opens carry the start admission.
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: `native-${threadId}`,
          });
          const baselineDone = yield* Deferred.make<void>();
          const baselineStarted = yield* Deferred.make<void>();
          const waiting = yield* manager
            .holdForTurnStart(
              { providerSessionId, providerThreadId: providerThread.id, runOrdinal: 1 },
              Deferred.succeed(baselineStarted, undefined).pipe(
                Effect.andThen(Deferred.await(baselineDone)),
              ),
            )
            .pipe(Effect.forkChild);

          yield* Deferred.await(baselineStarted);
          yield* TestClock.adjust("5 seconds");
          assert.isTrue(yield* manager.isLive(providerSessionId));

          if (outcome === "interrupted") yield* Fiber.interrupt(waiting);
          else {
            yield* Deferred.succeed(baselineDone, undefined);
            yield* Fiber.join(waiting);
          }
          yield* TestClock.adjust("2 seconds");
          assert.isFalse(yield* manager.isLive(providerSessionId));
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
      }),
  );

  const idleReleaseAroundRun = (start: "startTurn" | "compactThread" | "resumeTurn") =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`thread-${start}-outlasts-idle-timeout`);
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const admission = makeTestAdmission();
        const runtime = yield* manager.open({
          ...admission.input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const subscriber = yield* runtime.subscribeEvents!();
        const terminal = yield* subscriber.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
          Effect.forkScoped,
        );
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId: `native-${threadId}`,
        });
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const run = {
          ...admission.input,
          appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread,
          modelSelection,
          runtimePolicy,
        };
        yield* persistTestTurnTarget(run);
        const messageId = yield* idAllocator.allocate.message({ threadId, ordinal: 1 });
        const message = {
          createdBy: "user",
          creationSource: "web",
          messageId,
          text: start === "compactThread" ? "/compact" : "next request",
          attachments: [],
        } as const;
        if (start === "resumeTurn") {
          yield* runtime.resumeTurn!({ ...run, messageId });
        } else {
          yield* runtime[start]!({ ...run, message });
        }

        // A running compaction or continuation can go minutes without a provider event.
        yield* TestClock.adjust("2 seconds");
        assert.isTrue(yield* manager.isLive(providerSessionId));

        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(queue);
        yield* Queue.offer(queue!, {
          type: "turn.terminal",
          driver: CODEX_DRIVER,
          providerThreadId: providerThread.id,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CODEX_DRIVER,
            nativeTurnId: `native-turn-${start}`,
          }),
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        // The event pump marks the run idle before it publishes the event.
        yield* Fiber.join(terminal);
        yield* TestClock.adjust("2 seconds");
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.equal(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)?.status,
          "stopped",
        );
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
    });

  it.effect.each([
    { run: "start", start: "startTurn" },
    { run: "compaction", start: "compactThread" },
    { run: "manual continuation", start: "resumeTurn" },
  ] as const)(
    "ProviderSessionManagerV2 keeps a session through a $run that outlasts the idle timeout",
    ({ start }) => idleReleaseAroundRun(start),
  );

  it.effect.each(["session metadata", "session status changes", "provider work"] as const)(
    "ProviderSessionManagerV2 expires idle sessions according to %s",
    (activity) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const threadId = ThreadId.make("thread-session-metadata-idle");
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
          const subscriber = yield* runtime.subscribeEvents!();
          const observed = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          yield* subscriber.events.pipe(
            Stream.runForEach((event) => Queue.offer(observed, event)),
            Effect.ignore,
            Effect.forkScoped,
          );
          const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
          assert.isDefined(queue);
          const waitingSession = { ...runtime.providerSession, status: "waiting" as const };
          yield* Queue.offer(queue!, {
            type: "provider_session.updated",
            driver: CODEX_DRIVER,
            providerSession: waitingSession,
          });
          yield* Queue.take(observed);

          for (const text of ["Watching 1 file", "Watching 2 files"]) {
            yield* TestClock.adjust("300 millis");
            yield* Queue.offer(queue!, {
              type: "provider_session.updated",
              driver: CODEX_DRIVER,
              providerSession: {
                ...waitingSession,
                extensionStatuses: [{ key: "watch", text }],
              },
            });
            yield* Queue.take(observed);
          }
          yield* TestClock.adjust("300 millis");
          const statuses = [{ key: "watch", text: "Watching 3 files" }];
          yield* Queue.offer(
            queue!,
            activity === "provider work"
              ? {
                  type: "provider_thread.updated",
                  driver: CODEX_DRIVER,
                  providerThread: makeProviderThread({
                    idAllocator,
                    threadId,
                    providerSessionId,
                    now: yield* DateTime.now,
                  }),
                }
              : {
                  type: "provider_session.updated",
                  driver: CODEX_DRIVER,
                  providerSession: {
                    ...waitingSession,
                    status: activity === "session status changes" ? "ready" : "waiting",
                    extensionStatuses: statuses,
                  },
                },
          );
          yield* Queue.take(observed);
          if (activity !== "provider work") {
            assert.deepEqual(
              (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)
                ?.extensionStatuses,
              // Metadata alone is written at most once a second, so the first text still stands.
              activity === "session metadata"
                ? [{ key: "watch", text: "Watching 1 file" }]
                : statuses,
            );
          }
          const afterSequence = yield* eventSink.latestSequence({ threadId });
          yield* TestClock.adjust("100 millis");
          assert.equal(yield* manager.isLive(providerSessionId), activity !== "session metadata");
          if (activity !== "session metadata") {
            yield* TestClock.adjust("900 millis");
          }
          assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
          yield* eventSink
            .stream({ threadId, afterSequence, eventType: "provider-session.updated" })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "provider-session.updated" &&
                  stored.event.payload.status === "stopped",
              ),
              Stream.runHead,
            );
          assert.deepEqual(
            (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)
              ?.extensionStatuses,
            [],
          );
          assert.equal((yield* Ref.get(state)).openCount, 1);
          assert.equal((yield* Ref.get(state)).closeCount, 1);
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
      }),
  );

  function openWorkModeRetentionSession(
    lineage?: OrchestrationV2AppThread["lineage"],
    established = false,
  ) {
    return Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const fixture = workModeFixture();
      const message = established
        ? {
            ...fixture.messages[0]!,
            id: MessageId.make("work-mode:retention"),
            text: "@@@@@",
            createdBy: "system" as const,
            creationSource: "server" as const,
          }
        : fixture.messages[0]!;
      const thread = {
        ...fixture.thread,
        ...(lineage === undefined ? {} : { lineage }),
        createdAt: now,
        updatedAt: now,
      };
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make("retention:thread"),
          type: "thread.created",
          threadId: thread.id,
          occurredAt: now,
          payload: thread,
        },
        {
          id: EventId.make("retention:run"),
          type: "run.created",
          threadId: thread.id,
          occurredAt: now,
          payload: {
            ...fixture.runs[0]!,
            userMessageId: message.id,
            requestedAt: now,
            startedAt: now,
            completedAt: now,
          },
        },
        {
          id: EventId.make("retention:message"),
          type: "message.updated",
          threadId: thread.id,
          occurredAt: now,
          payload: { ...message, createdAt: now, updatedAt: now },
        },
        {
          id: EventId.make("retention:context"),
          type: "provider-thread.updated",
          threadId: thread.id,
          occurredAt: now,
          payload: { ...fixture.providerThreads[0]!, createdAt: now, updatedAt: now },
        },
        {
          id: EventId.make("retention:turn"),
          type: "provider-turn.updated",
          threadId: thread.id,
          occurredAt: now,
          payload: {
            ...fixture.providerTurns[0]!,
            startedAt: now,
            completedAt: now,
            tokenUsage: { usedTokens: 1, inputTokens: 1, updatedAt: DateTime.formatIso(now) },
          },
        },
      ];
      yield* sink.write({ events });
      const providerSessionId = fixture.providerSessions[0]!.id;
      yield* manager.open({
        ...makeTestAdmission().input,
        threadId: thread.id,
        providerSessionId,
        modelSelection: thread.modelSelection,
        runtimePolicy,
        initialNativeThreadId: fixture.providerThreads[0]!.nativeThreadRef!.nativeId!,
      });
      return { threadId: thread.id, providerSessionId };
    });
  }

  it.effect(
    "ProviderSessionManagerV2 retains Work mode across nine intervals then releases on disable",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const settings = yield* ServerSettings.ServerSettingsService;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const { threadId, providerSessionId } = yield* openWorkModeRetentionSession(
            undefined,
            true,
          );
          yield* TestClock.adjust("30 minutes");
          assert.equal((yield* Ref.get(state)).closeCount, 0);
          for (let round = 0; round < 9; round++) {
            yield* TestClock.adjust("55 minutes");
            assert.equal((yield* Ref.get(state)).closeCount, 0);
          }
          assert.equal((yield* Ref.get(state)).closeCount, 0);
          yield* settings.updateSettings({ workModeEnabled: false });
          yield* TestClock.adjust("1 minute");
          yield* projections.getThreadProjection(threadId);
          assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
          assert.equal((yield* Ref.get(state)).openCount, 1);
          assert.equal((yield* Ref.get(state)).closeCount, 1);
          assert.equal(
            (yield* projections.getThreadProjection(threadId)).providerSessions[0]!.status,
            "stopped",
          );
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 30 * 60_000,
              serverSettingsLayer: ServerSettings.layerTest({ workModeEnabled: true }),
            }),
          ),
        );
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 releases retained Work mode at the next check after settlement",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const { threadId, providerSessionId } = yield* openWorkModeRetentionSession();
          yield* TestClock.adjust("56 minutes");
          assert.equal((yield* Ref.get(state)).closeCount, 0);
          const now = yield* DateTime.now;
          yield* projections.apply({
            id: EventId.make("retention:settle"),
            type: "thread.settled",
            threadId,
            occurredAt: now,
            payload: {
              ...(yield* projections.getThread(threadId)),
              settledAt: now,
              updatedAt: now,
            },
          });
          yield* TestClock.adjust("1 minute");
          yield* projections.getThreadProjection(threadId);
          assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
          assert.equal((yield* Ref.get(state)).closeCount, 1);
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 30 * 60_000,
              serverSettingsLayer: ServerSettings.layerTest({ workModeEnabled: true }),
            }),
          ),
        );
      }),
  );

  it.effect.each(["subagent", "fork"] as const)(
    "ProviderSessionManagerV2 keeps the 30-minute idle timeout for a %s",
    (relationshipToParent) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const { threadId, providerSessionId } = yield* openWorkModeRetentionSession({
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent,
            rootThreadId: ThreadId.make("parent"),
          });
          yield* TestClock.adjust(30 * 60_000 - 1);
          assert.equal((yield* Ref.get(state)).closeCount, 0);
          yield* TestClock.adjust(1);
          yield* projections.getThreadProjection(threadId);
          assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
          assert.equal((yield* Ref.get(state)).closeCount, 1);
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 30 * 60_000,
              serverSettingsLayer: ServerSettings.layerTest({ workModeEnabled: true }),
            }),
          ),
        );
      }),
  );
  it.effect(
    "ProviderSessionManagerV2 manual shutdown wins over Work mode residency without reopening",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const { providerSessionId } = yield* openWorkModeRetentionSession();
          yield* TestClock.adjust("56 minutes");
          assert.equal((yield* Ref.get(state)).closeCount, 0);
          yield* manager.release({ providerSessionId, reason: "manual_shutdown" });
          assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
          yield* TestClock.adjust("9 hours");
          assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
          assert.equal((yield* Ref.get(state)).openCount, 1);
          assert.equal((yield* Ref.get(state)).closeCount, 1);
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 30 * 60_000,
              serverSettingsLayer: ServerSettings.layerTest({ workModeEnabled: true }),
            }),
          ),
        );
      }),
  );

  it.effect(
    "server shutdown awaits every slow session close within one concurrent close window",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const finalized = yield* Ref.make(0);
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const threads: ThreadId[] = [];
          for (let index = 0; index < 3; index++) {
            const threadId = ThreadId.make(`concurrent-slow-close-${index}`);
            threads.push(threadId);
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
          }
          const stopping = yield* manager.shutdown.pipe(Effect.forkChild);
          yield* TestClock.adjust("10 seconds");
          const closedInOneWindow = yield* Ref.get(finalized);
          // Drain even a serial regression before asserting, so its slow fixture
          // finalizers do not remain parked when the assertion fails.
          yield* TestClock.adjust("20 seconds");
          yield* Fiber.join(stopping);
          assert.equal(closedInOneWindow, 3);
          for (const threadId of threads)
            assert.equal(
              (yield* projections.getThreadProjection(threadId)).providerSessions.at(-1)?.status,
              "stopped",
            );
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              beforeOpen: () =>
                Effect.addFinalizer(() =>
                  Effect.sleep("10 seconds").pipe(
                    Effect.andThen(Ref.update(finalized, (count) => count + 1)),
                  ),
                ),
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
        const bufferedSubscription = yield* runtime.subscribeEvents!();
        const activeSubscription = yield* runtime.subscribeEvents!();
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
        const subscription = yield* runtime.subscribeEvents!();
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

  it.effect("ProviderSessionManagerV2 fails a turn whose provider retry never resumes", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const interrupted = yield* Deferred.make<void>();
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-retry-stall");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        yield* eventSink.write({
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
        const runtime = yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const subscription = yield* runtime.subscribeEvents!();
        const published = yield* Queue.unbounded<void>();
        // The pump updates the stall watch before it publishes a turn item.
        const collected = yield* subscription.events.pipe(
          Stream.tap((event) =>
            event.type === "turn_item.updated" ? Queue.offer(published, undefined) : Effect.void,
          ),
          Stream.runCollect,
          Effect.forkScoped,
        );
        const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(adapterQueue);
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: CODEX_DRIVER,
          nativeTurnId: "retry-stall-turn",
        });
        const failure = makeProviderFailure({
          message: "Rate limit exceeded",
          code: "rate_limited",
          class: "usage_limit",
          retryable: true,
        });
        const retry = { attempt: 2, maxAttempts: 5, retryDelayMs: 60_000 };
        const retryItem = (status: "running" | "interrupted") =>
          makeProviderRetryTurnItem({
            driver: CODEX_DRIVER,
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: providerThread.id,
            providerTurnId,
            itemOrdinal: 3,
            failure,
            retry,
            status,
            startedAt: now,
            updatedAt: now,
          });
        yield* Queue.offer(adapterQueue!, {
          type: "turn_item.updated",
          driver: CODEX_DRIVER,
          turnItem: retryItem("running"),
        });
        yield* Queue.take(published);
        const offerOutput = (outputThreadId: ThreadId) =>
          Queue.offer(adapterQueue!, {
            type: "turn_item.updated",
            driver: CODEX_DRIVER,
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CODEX_DRIVER,
                nativeItemId: `retry-stall-output-${outputThreadId}`,
              }),
              threadId: outputThreadId,
              runId: null,
              nodeId: null,
              providerThreadId: providerThread.id,
              providerTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 4,
              type: "compaction",
              driver: CODEX_DRIVER,
              status: "running",
              title: "Compacting context",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          }).pipe(Effect.andThen(Queue.take(published)));
        // The stall window is 15 minutes plus the provider's announced retry delay.
        yield* TestClock.adjust("15 minutes");
        assert.equal((yield* Ref.get(state)).interruptCount, 0);
        // Output on the retry's thread proves the provider is alive, so a new window starts.
        yield* offerOutput(threadId);
        yield* TestClock.adjust("1 minute");
        // Another thread's output lets the timer start its next wait and does not count.
        yield* offerOutput(ThreadId.make("thread-provider-session-manager-retry-stall-other"));
        yield* TestClock.adjust("15 minutes");
        assert.equal((yield* Ref.get(state)).interruptCount, 0);
        yield* TestClock.adjust("1 minute");
        yield* Deferred.await(interrupted);
        yield* Queue.offer(adapterQueue!, {
          type: "turn_item.updated",
          driver: CODEX_DRIVER,
          turnItem: retryItem("interrupted"),
        });
        yield* Queue.offer(adapterQueue!, {
          type: "provider_turn.updated",
          driver: CODEX_DRIVER,
          threadId,
          providerTurn: {
            id: providerTurnId,
            providerThreadId: providerThread.id,
            nodeId: idAllocator.derive.rootNode({
              runId: idAllocator.derive.run({ threadId, ordinal: 1 }),
            }),
            runAttemptId: null,
            nativeTurnRef: null,
            ordinal: 1,
            status: "interrupted",
            startedAt: now,
            completedAt: now,
          },
        });
        yield* Queue.offer(adapterQueue!, {
          type: "turn.terminal",
          driver: CODEX_DRIVER,
          providerThreadId: providerThread.id,
          providerTurnId,
          runOrdinal: 1,
          status: "interrupted",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Queue.offer(adapterQueue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: { ...runtime.providerSession, status: "stopped", updatedAt: now },
        });
        yield* Queue.end(adapterQueue!);

        const events = Array.from(yield* Fiber.join(collected));
        const terminal = events.find((event) => event.type === "turn.terminal");
        const providerTurn = events.find((event) => event.type === "provider_turn.updated");
        assert.equal(
          providerTurn?.type === "provider_turn.updated" ? providerTurn.providerTurn.status : null,
          "failed",
        );
        assert.deepEqual(terminal, {
          type: "turn.terminal",
          driver: CODEX_DRIVER,
          providerThreadId: providerThread.id,
          providerTurnId,
          runOrdinal: 1,
          failureItemOrdinal: 3,
          failureItemId: retryItem("running").id,
          status: "failed",
          failure: { ...failure, retryable: false },
          retry,
          retryStartedAt: now,
          threadDisposition: "reusable",
        });
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60 * 60_000,
            interruptTurn: Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid),
          }),
        ),
      );
    }),
  );

  // The stalled-retry backstop stops the turn once; a provider that then ends nothing must not
  // leave the thread running, so the session is replaced within the stop and settle bounds.
  const stalledRetryEscalationTest = (input: {
    readonly name: string;
    readonly interruptTurn: (interrupted: Deferred.Deferred<void>) => Effect.Effect<void>;
    /** What the stop alone takes before the provider's terminal is awaited. */
    readonly stopMillis: number;
  }) =>
    it.effect(input.name, () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const interrupted = yield* Deferred.make<void>();
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-provider-session-manager-retry-stall-escalation");
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
          });
          yield* eventSink.write({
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
          const runtime = yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const subscription = yield* runtime.subscribeEvents!();
          const published = yield* Queue.unbounded<void>();
          const consumed = yield* Deferred.make<Exit.Exit<void, unknown>>();
          yield* subscription.events.pipe(
            Stream.tap((event) =>
              event.type === "turn_item.updated" ? Queue.offer(published, undefined) : Effect.void,
            ),
            Stream.runDrain,
            Effect.exit,
            Effect.flatMap((exit) => Deferred.succeed(consumed, exit)),
            Effect.forkScoped,
          );
          const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
          assert.isDefined(adapterQueue);
          const providerTurnId = idAllocator.derive.providerTurn({
            driver: CODEX_DRIVER,
            nativeTurnId: "retry-stall-escalation-turn",
          });
          yield* Queue.offer(adapterQueue!, {
            type: "turn_item.updated",
            driver: CODEX_DRIVER,
            turnItem: makeProviderRetryTurnItem({
              driver: CODEX_DRIVER,
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: providerThread.id,
              providerTurnId,
              itemOrdinal: 3,
              failure: makeProviderFailure({
                message: "Rate limit exceeded",
                code: "rate_limited",
                class: "usage_limit",
                retryable: true,
              }),
              retry: { attempt: 2, maxAttempts: 5, retryDelayMs: 60_000 },
              status: "running",
              startedAt: now,
              updatedAt: now,
            }),
          });
          yield* Queue.take(published);

          // The stall window is 15 minutes plus the provider's announced retry delay.
          yield* TestClock.adjust("16 minutes");
          yield* Deferred.await(interrupted);
          const stopSentAt = yield* Clock.currentTimeMillis;
          // The provider never ends the turn. Step the clock until the session is replaced, so the
          // bounds are measured rather than assumed.
          for (let second = 0; second < 120 && !(yield* Deferred.isDone(consumed)); second += 1) {
            yield* TestClock.adjust("1 second");
          }
          const replacedAfterMillis = (yield* Clock.currentTimeMillis) - stopSentAt;
          assert.isTrue(yield* Deferred.isDone(consumed), "the stalled session was replaced");
          // Never before the stop has had its own bound and the turn its settle grace.
          assert.isAtLeast(replacedAfterMillis, input.stopMillis + 30_000);
          assert.isAtMost(replacedAfterMillis, input.stopMillis + 30_000 + 3_000);
          const exit = yield* Deferred.await(consumed);
          assert.isTrue(Exit.isFailure(exit));
          const failure = Exit.isFailure(exit)
            ? (Cause.squash(exit.cause) as ProviderAdapter.ProviderAdapterEventStreamError)
            : undefined;
          assert.equal(failure?._tag, "ProviderAdapterEventStreamError");
          assert.equal(failure?.raisedByT3, true);
          assert.equal((yield* Ref.get(state)).interruptCount, 1);
          assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        });

        yield* effect.pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60 * 60_000,
              interruptTurn: input.interruptTurn(interrupted),
            }),
          ),
        );
      }),
    );

  stalledRetryEscalationTest({
    name: "ProviderSessionManagerV2 replaces a session whose stalled retry stop times out",
    interruptTurn: (interrupted) =>
      Deferred.succeed(interrupted, undefined).pipe(Effect.andThen(Effect.never)),
    stopMillis: ProviderSessionManager.PROVIDER_INTERRUPT_TIMEOUT_MS,
  });

  stalledRetryEscalationTest({
    name: "ProviderSessionManagerV2 replaces a session whose acknowledged stop ends no turn",
    interruptTurn: (interrupted) => Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid),
    stopMillis: 0,
  });

  it.effect(
    "ProviderSessionManagerV2 sweeps a released thread's cut-off tool calls once, not once per subscriber",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const sweeps: ToolCallSweepGate = {
          arrivals: yield* Queue.unbounded<ThreadId>(),
          gate: yield* Deferred.make<void>(),
        };
        const subscriberCount = 4;
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-provider-session-manager-release-sweep");
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "provider-thread.updated",
                threadId,
                driver: CODEX_DRIVER,
                occurredAt: now,
                payload: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
              },
            ],
          });
          // Jones: opens carry the start admission.
          const runtime = yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const consumers = yield* Effect.forEach(Array.from({ length: subscriberCount }), () =>
            runtime.subscribeEvents!().pipe(
              Effect.flatMap((subscription) =>
                subscription.events.pipe(Stream.runDrain, Effect.exit, Effect.forkScoped),
              ),
            ),
          );
          const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
          assert.isDefined(adapterQueue);
          yield* Queue.offer(adapterQueue!, {
            type: "provider_session.updated",
            driver: CODEX_DRIVER,
            providerSession: { ...runtime.providerSession, status: "stopped", updatedAt: now },
          });
          yield* Queue.end(adapterQueue!);
          yield* Effect.forEach(consumers, Fiber.join, { discard: true });
          // Every subscriber has closed, so each post-drain sweep has been started.
          yield* Effect.yieldNow;

          // One sweep for the release records and one post-drain sweep for the single thread.
          const sweepsStarted = yield* Queue.size(sweeps.arrivals);
          yield* Deferred.succeed(sweeps.gate, undefined);
          assert.isAtMost(sweepsStarted, 2);
        });

        yield* effect.pipe(
          Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, toolCallSweepGate: sweeps })),
        );
      }),
  );

  it.effect("a pull request watch started by the current run counts as a pending wake", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-watch-wake");
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const threadCreated = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });

        yield* eventSink.write({
          events: [
            threadCreated,
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "run.created",
              threadId,
              runId,
              nodeId: idAllocator.derive.rootNode({ runId }),
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: makeRun(threadId, runId, now, { status: "running" }),
            },
          ],
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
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

        const later = DateTime.formatIso(DateTime.add(now, { seconds: 1 }));
        const watch: ThreadPullRequestWatch = {
          startedAt: later,
          headSha: "abc123",
          failedChecks: [],
          passed: false,
          passedChecks: [],
          checksPending: true,
          remarksThrough: later,
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        };
        const hasPendingWakeWith = Effect.fnUntraced(function* (
          fields: Pick<ThreadPullRequestLink, "watch" | "endedWatch">,
        ) {
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "thread.pull-request-synced",
                threadId,
                occurredAt: now,
                payload: {
                  ...threadCreated.payload,
                  pullRequests: [
                    {
                      host: "github.com",
                      repository: "pingdotgg/t3code",
                      number: 1,
                      url: "https://github.com/pingdotgg/t3code/pull/1",
                      source: "agent",
                      linkedAt: later,
                      snapshot: null,
                      stack: null,
                      ...fields,
                    },
                  ],
                },
              },
            ],
          });
          return yield* captured!.hasPendingWake!;
        });

        assert.isFalse(yield* hasPendingWakeWith({}));
        assert.isFalse(yield* hasPendingWakeWith({ endedWatch: watch }));
        assert.isTrue(yield* hasPendingWakeWith({ watch }));
        // These can all stop waiting without news, which would leave a paused goal stuck.
        const { checksPending: _unread, ...unreadWatch } = watch;
        for (const silent of [
          { ...watch, checksPending: false },
          unreadWatch,
          { ...watch, checksAwaitedSince: later },
          { ...watch, passed: true, passedChecks: ["test"] },
        ]) {
          assert.isFalse(yield* hasPendingWakeWith({ watch: silent }));
        }
        const untilMerged = { watch: { ...unreadWatch, until: "merged" as const } };
        assert.isTrue(yield* hasPendingWakeWith(untilMerged));

        // The agent merged it itself: the read under way ends the watch without a wake.
        const { byThread } = yield* AgentPullRequestEnds.AgentPullRequestEnds;
        const merged = (number: number) =>
          new Map([["merge", { named: new Set([number]), succeeded: true }]]);
        byThread.set(threadId, merged(1));
        assert.isFalse(yield* hasPendingWakeWith(untilMerged));
        byThread.set(threadId, merged(2));
        assert.isTrue(yield* hasPendingWakeWith(untilMerged));
        byThread.delete(threadId);

        const earlier = DateTime.formatIso(DateTime.subtract(now, { minutes: 1 }));
        const olderWatch = { ...watch, startedAt: earlier };
        assert.isFalse(yield* hasPendingWakeWith({ watch: olderWatch }));
        assert.isTrue(yield* hasPendingWakeWith({ watch: { ...olderWatch, requestedAt: later } }));

        // A goal woken by its own watch waits for it again in the next run.
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                ...makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
                goal: { objective: "Land the PR", status: "active", startedAt: earlier },
              },
            },
          ],
        });
        assert.isTrue(yield* hasPendingWakeWith({ watch: olderWatch }));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs })));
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
          // With an active Codex goal, an open watch awaiting checks (including before the first
          // read) counts as a pending wake unless the thread is settled.
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "provider-thread.updated",
                threadId,
                driver: CODEX_DRIVER,
                occurredAt: now,
                payload: {
                  ...makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
                  goal: { objective: "Wait for CI", status: "active", startedAt: at },
                },
              },
            ],
          });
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
          for (const settledFields of [
            { settledAt: now },
            { settledOverride: "settled" as const },
          ]) {
            yield* eventSink.write({
              events: [
                {
                  id: yield* idAllocator.allocate.event({ threadId }),
                  type: "thread.pull-request-synced",
                  threadId,
                  occurredAt: now,
                  payload: {
                    ...thread,
                    ...settledFields,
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
                          checksPending: true,
                          remarksThrough: at,
                          remarkIds: [],
                          conflicting: false,
                          wakes: 0,
                        },
                      },
                    ],
                  },
                },
              ],
            });
            assert.isFalse(yield* captured!.hasPendingWake!);
          }
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "thread.pull-request-synced",
                threadId,
                occurredAt: now,
                payload: thread,
              },
            ],
          });

          const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
          const nodeId = idAllocator.derive.rootNode({ runId });
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "run.created",
                threadId,
                runId,
                nodeId,
                driver: CODEX_DRIVER,
                occurredAt: now,
                payload: makeRun(threadId, runId, now, { status: "completed" }),
              },
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "subagent.updated",
                threadId,
                nodeId,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  id: nodeId,
                  threadId,
                  runId,
                  parentNodeId: nodeId,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CODEX_DRIVER,
                  providerInstanceId: modelSelection.instanceId,
                  providerThreadId: null,
                  childThreadId: null,
                  nativeTaskRef: null,
                  prompt: "Delegated work",
                  title: null,
                  model: null,
                  status: "running",
                  result: null,
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
            ],
          });
          assert.isTrue(yield* captured!.hasPendingWake!);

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

  it.effect.each([{ relationshipToParent: "subagent", subagent: true }] as const)(
    "ProviderSessionManagerV2 marks MCP credentials of delegated children ($relationshipToParent)",
    ({ relationshipToParent, subagent }) =>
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
          const threadId = ThreadId.make("thread-provider-session-manager-mcp-lineage");
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          const created = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });
          const parentThreadId = ThreadId.make("thread-provider-session-manager-mcp-parent");
          yield* eventSink.write({
            events: [
              {
                ...created,
                payload: {
                  ...created.payload,
                  lineage:
                    relationshipToParent === null
                      ? created.payload.lineage
                      : { parentThreadId, relationshipToParent, rootThreadId: parentThreadId },
                },
              },
            ],
          });
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });

          const token = (yield* Ref.get(mcpConfigs))[0]?.authorizationHeader.replace(
            /^Bearer\s+/,
            "",
          );
          assert.isDefined(token);
          assert.equal((yield* registry.resolve(token!))?.thread.subagent, subagent);
          yield* manager.close(providerSessionId);
        });

        yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs })));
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

  it.effect(
    "ProviderSessionManagerV2 fills MCP servers' environment variables and leaves out one that isn't set",
    () =>
      Effect.gen(function* () {
        const captured = yield* runBrowserAccessScenario({
          enableAgentBrowserAccess: true,
          projectOverride: true,
          mcpServers: {
            linear: {
              enabled: true,
              transport: {
                type: "http",
                url: "https://mcp.linear.app/${LINEAR_PATH:-mcp}",
                headers: [
                  { name: "Authorization", value: "Bearer ${LINEAR_TOKEN}", sensitive: false },
                ],
              },
            },
            tracker: {
              enabled: true,
              transport: {
                type: "stdio",
                command: "tracker-mcp",
                args: [],
                env: [{ name: "TOKEN", value: "${env:TRACKER_TOKEN}", sensitive: false }],
              },
            },
          },
        }).pipe(
          Effect.provideService(HostProcess.Environment, { LINEAR_TOKEN: "lin-123" }),
          // No login shell to read on Windows, so only the environment counts.
          Effect.provideService(HostProcess.Platform, "win32"),
        );
        assert.deepEqual(captured?.tools?.servers, [
          {
            name: "linear",
            transport: {
              type: "http",
              url: "https://mcp.linear.app/mcp",
              headers: [{ name: "Authorization", value: "Bearer lin-123", sensitive: false }],
            },
          },
        ]);
      }),
  );

  it.effect("ProviderSessionManagerV2 revokes MCP credentials when release persistence fails", () =>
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
        const threadId = ThreadId.make("thread-provider-session-manager-mcp-release-failure");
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
        const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(token);
        assert.isDefined(yield* registry.resolve(token!));

        const closeError = yield* manager.close(providerSessionId).pipe(Effect.flip);
        assert.equal(closeError._tag, "ProviderSessionCloseError");
        assert.isUndefined(yield* mcpSessions.read(threadId));
        assert.isUndefined(yield* registry.resolve(token!));
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
            failReleaseEventWrites: true,
          }),
        ),
      );
    }),
  );

  it.effect(
    "ProviderSessionManagerV2 keeps a thread attached when an earlier attach of it is interrupted",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const armed = yield* Ref.make(false);
        const paused = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const registry = yield* McpSessionRegistry.McpSessionRegistry;
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const now = yield* DateTime.now;
          const owner = ThreadId.make("thread-provider-session-manager-attach-race-owner");
          const threadId = ThreadId.make("thread-provider-session-manager-attach-race");
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId: owner, now }),
              yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
            ],
          });
          const runtime = yield* manager.open({
            ...makeTestAdmission().input,
            threadId: owner,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const resume = runtime.resumeThread({
            threadId,
            providerThread: makeProviderThread({
              idAllocator,
              threadId,
              providerSessionId,
              now,
              nativeThreadId: "native-attach-race",
            }),
          });

          yield* Ref.set(armed, true);
          const first = yield* resume.pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(paused);
          const second = yield* resume.pipe(Effect.forkChild({ startImmediately: true }));
          yield* Fiber.interrupt(first);
          yield* Fiber.join(second);

          const config = yield* mcpSessions.read(threadId);
          assert.isDefined(config);
          const token = config!.authorizationHeader.replace(/^Bearer\s+/, "");
          assert.equal((yield* registry.resolve(token))?.thread.threadId, threadId);
        }).pipe(
          Effect.provide(
            layerTest({ state, idleTimeoutMs: 60_000, pauseAttachWrite: { armed, paused } }),
          ),
        );
      }),
  );

  // regression: #15571 an interrupted session start did not clean up
  it.effect(
    "ProviderSessionManagerV2 keeps a replacement session's attachment when a stale attach is interrupted",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const armed = yield* Ref.make(false);
        const paused = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const registry = yield* McpSessionRegistry.McpSessionRegistry;
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const eventStore = yield* EventStore.EventStoreV2;
          const now = yield* DateTime.now;
          const owner = ThreadId.make("thread-provider-session-manager-stale-attach-owner");
          const threadId = ThreadId.make("thread-provider-session-manager-stale-attach");
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId: owner, now }),
              yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
            ],
          });
          const runtime = yield* manager.open({
            ...makeTestAdmission().input,
            threadId: owner,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });

          yield* Ref.set(armed, true);
          const stale = yield* runtime
            .resumeThread({
              threadId,
              providerThread: makeProviderThread({
                idAllocator,
                threadId,
                providerSessionId,
                now,
                nativeThreadId: "native-stale-attach",
              }),
            })
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(paused);

          yield* manager.release({ providerSessionId, reason: "runtime_error" });
          const replacement = yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const config = yield* mcpSessions.read(threadId);
          assert.isDefined(config);

          yield* Fiber.interrupt(stale);

          assert.equal(
            (yield* mcpSessions.read(threadId))?.providerSessionId,
            config!.providerSessionId,
          );
          const token = config!.authorizationHeader.replace(/^Bearer\s+/, "");
          assert.equal((yield* registry.resolve(token))?.thread.threadId, threadId);
          const attachedEvents = eventStore
            .read({ threadId, eventType: "provider-session.attached" })
            .pipe(
              Stream.runCollect,
              Effect.map((events) => events.length),
            );
          const attachedBefore = yield* attachedEvents;
          yield* replacement.resumeThread({
            threadId,
            providerThread: makeProviderThread({
              idAllocator,
              threadId,
              providerSessionId,
              now,
              nativeThreadId: "native-stale-attach",
            }),
          });
          assert.equal(yield* attachedEvents, attachedBefore);
        }).pipe(
          Effect.provide(
            layerTest({ state, idleTimeoutMs: 60_000, pauseAttachWrite: { armed, paused } }),
          ),
        );
      }),
  );

  // regression: #15571 an interrupted session start did not clean up
  it.effect(
    "ProviderSessionManagerV2 revokes a reused credential after a resume stopped while checking it",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const armed = yield* Ref.make(false);
        const paused = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const registry = yield* McpSessionRegistry.McpSessionRegistry;
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const now = yield* DateTime.now;
          const owner = ThreadId.make("thread-provider-session-manager-resolve-stop-owner");
          const threadId = ThreadId.make("thread-provider-session-manager-resolve-stop");
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId: owner, now }),
              yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
            ],
          });
          const runtime = yield* manager.open({
            ...makeTestAdmission().input,
            threadId: owner,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const resume = runtime.resumeThread({
            threadId,
            providerThread: makeProviderThread({
              idAllocator,
              threadId,
              providerSessionId,
              now,
              nativeThreadId: "native-resolve-stop",
            }),
          });
          yield* resume;
          yield* manager.detach({ providerSessionId, threadId });
          const config = yield* mcpSessions.read(threadId);
          assert.isDefined(config);
          const token = config!.authorizationHeader.replace(/^Bearer\s+/, "");

          yield* Ref.set(armed, true);
          const stopped = yield* resume.pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(paused);
          yield* Fiber.interrupt(stopped);

          yield* manager.release({ providerSessionId, reason: "manual_shutdown" });
          assert.isUndefined(yield* registry.resolve(token));
        }).pipe(
          Effect.provide(
            layerTest({ state, idleTimeoutMs: 60_000, pauseResolve: { armed, paused } }),
          ),
        );
      }),
  );

  it.effect("ProviderSessionManagerV2 duplicate detach preserves replacement MCP credentials", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const revokedRoutes: Array<string> = [];
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-replacement-mcp");
        const oldSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const replacementSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId: oldSessionId,
          modelSelection,
          runtimePolicy,
        });
        const original = (yield* Ref.get(mcpConfigs)).at(-1);
        yield* manager.detach({ providerSessionId: oldSessionId, threadId });
        // The detached attachment's gateway routes end with it.
        assert.deepStrictEqual([...new Set(revokedRoutes)], [original?.providerSessionId]);
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId: replacementSessionId,
          modelSelection,
          runtimePolicy,
        });

        const replacement = (yield* Ref.get(mcpConfigs)).at(-1);
        assert.isDefined(replacement);
        const replacementToken = replacement?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(replacementToken);
        assert.equal(
          (yield* mcpSessions.read(threadId))?.providerSessionId,
          replacement?.providerSessionId,
        );

        yield* manager.detach({ providerSessionId: oldSessionId, threadId });

        assert.equal(
          (yield* mcpSessions.read(threadId))?.providerSessionId,
          replacement?.providerSessionId,
        );
        assert.equal((yield* registry.resolve(replacementToken!))?.thread.threadId, threadId);
        // A late duplicate of the old detach leaves the replacement's gateway routes alone.
        assert.deepStrictEqual([...new Set(revokedRoutes)], [original?.providerSessionId]);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            capabilities: ExclusiveCapabilities,
            mcpConfigs,
          }).pipe(
            Layer.provide(
              Layer.mock(McpGateway.McpGateway)({
                route: (input) => Effect.succeed(input.tools),
                forgetThread: () => Effect.void,
                revokeCredential: (credentialId) =>
                  Effect.sync(() => void revokedRoutes.push(credentialId)),
              }),
            ),
          ),
        ),
      );
    }),
  );

  it.effect(
    "ProviderSessionManagerV2 keeps a thread's MCP credential stable across detach and re-attach on a shared session",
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
          const threadId = ThreadId.make("thread-provider-session-manager-stable-mcp");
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

          const original = (yield* Ref.get(mcpConfigs)).at(-1);
          assert.isDefined(original);
          const originalToken = original?.authorizationHeader.replace(/^Bearer\s+/, "");
          assert.isDefined(originalToken);

          yield* manager.detach({ providerSessionId, threadId, detail: "Workspace changed." });
          assert.equal(
            (yield* registry.resolve(originalToken!))?.thread.threadId,
            threadId,
            "detach must not revoke the credential the live provider process still holds",
          );

          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          assert.equal(
            (yield* mcpSessions.read(threadId))?.providerSessionId,
            original?.providerSessionId,
            "re-attach must reuse the existing credential, not rotate it",
          );
          assert.equal((yield* registry.resolve(originalToken!))?.thread.threadId, threadId);

          yield* manager.close(providerSessionId);
          assert.isUndefined(yield* registry.resolve(originalToken!));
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
    "ProviderSessionManagerV2 protects a reused credential from a predecessor release during open",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const mcpConfigs = yield* Ref.make<
          ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
        >([]);
        const duringOpen = yield* Ref.make<Effect.Effect<void>>(Effect.void);
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const registry = yield* McpSessionRegistry.McpSessionRegistry;
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-provider-session-manager-open-race");
          const s1 = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          const s2 = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });

          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId: s1,
            modelSelection,
            runtimePolicy,
          });
          const original = (yield* Ref.get(mcpConfigs)).at(-1);
          const originalToken = original?.authorizationHeader.replace(/^Bearer\s+/, "");
          assert.isDefined(originalToken);
          yield* manager.detach({ providerSessionId: s1, threadId });

          // ACP and OpenCode consume credentials during openSession; predecessor release must not revoke them before entry publication.
          yield* Ref.set(duringOpen, manager.close(s1).pipe(Effect.orDie));
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId: s2,
            modelSelection,
            runtimePolicy,
          });

          const slot = yield* mcpSessions.read(threadId);
          assert.equal(
            slot?.providerSessionId,
            original?.providerSessionId,
            "the credential the adapter was configured with must remain current",
          );
          assert.equal(
            (yield* registry.resolve(originalToken!))?.thread.threadId,
            threadId,
            "the predecessor release must not revoke a credential reserved by an in-flight open",
          );
          yield* manager.close(s2);
        });

        yield* effect.pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 1_000,
              mcpConfigs,
              beforeOpen: (input) =>
                input.providerSessionId === undefined
                  ? Effect.void
                  : Ref.get(duringOpen).pipe(
                      Effect.flatten,
                      Effect.tap(() => Ref.set(duringOpen, Effect.void)),
                    ),
            }),
          ),
        );
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 ends a reused credential's gateway route when re-attaching fails",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const mcpConfigs = yield* Ref.make<
          ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
        >([]);
        const armed = yield* Ref.make(false);
        const paused = yield* Deferred.make<void>();
        const revokedRoutes: Array<string> = [];
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const registry = yield* McpSessionRegistry.McpSessionRegistry;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-provider-session-manager-reattach-fails");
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
          const original = (yield* Ref.get(mcpConfigs)).at(-1);
          const originalToken = original?.authorizationHeader.replace(/^Bearer\s+/, "");
          assert.isDefined(originalToken);
          yield* manager.detach({ providerSessionId, threadId });
          revokedRoutes.length = 0;

          // The re-attach reuses the credential and restores its route, then fails to publish.
          yield* Ref.set(armed, true);
          const reattach = yield* manager
            .open({
              threadId,
              providerSessionId,
              modelSelection,
              runtimePolicy,
              ...makeTestAdmission().input,
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(paused);
          yield* Fiber.interrupt(reattach);

          // The route ends; the credential the still-running process holds does not.
          assert.deepStrictEqual(revokedRoutes, [original?.providerSessionId]);
          assert.equal((yield* registry.resolve(originalToken!))?.thread.threadId, threadId);
        });

        yield* effect.pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 1_000,
              mcpConfigs,
              pauseAttachWrite: { armed, paused },
            }).pipe(
              Layer.provide(
                Layer.mock(McpGateway.McpGateway)({
                  route: (input) => Effect.succeed(input.tools),
                  forgetThread: () => Effect.void,
                  revokeCredential: (credentialId) =>
                    Effect.sync(() => void revokedRoutes.push(credentialId)),
                }),
              ),
            ),
          ),
        );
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

  it.effect(
    "ProviderSessionManagerV2 stops serving prompt suggestions once a thread is deleted",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-provider-session-manager-suggestion");
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          const created = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });
          yield* eventSink.write({ events: [created] });
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
          const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
          const suggest = (text: string) =>
            Queue.offer(queue!, {
              type: "prompt_suggestion.updated",
              driver: CODEX_DRIVER,
              threadId,
              runId,
              text,
            });
          const received = yield* Queue.unbounded<OrchestrationV2PromptSuggestion>();
          yield* manager.subscribePromptSuggestion(threadId).pipe(
            Stream.runForEach((suggestion) => Queue.offer(received, suggestion)),
            Effect.forkScoped,
          );
          assert.isNull(yield* Queue.take(received));

          yield* suggest("add tests");
          assert.deepEqual(yield* Queue.take(received), { runId, text: "add tests" });

          yield* eventSink.write({
            events: [
              {
                ...created,
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "thread.deleted",
                payload: { ...created.payload, deletedAt: now },
              },
            ],
          });
          // A late Codex sample can land after deletion; the open subscription must drop it.
          yield* suggest("ship it");
          assert.isNull(yield* Queue.take(received));
        });

        yield* effect.pipe(
          Effect.scoped,
          Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })),
        );
      }),
  );

  const openSessionWithBackgroundCommand = (fixtureName: string) =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = yield* idAllocator.allocate.thread({
        fixtureName,
        projectId: yield* idAllocator.allocate.project({ fixtureName }),
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const otherProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const pendingBackgroundTasks = [
        { taskId: "dev-server", kind: "command", description: "python3 -m http.server" },
      ] as const;
      const providerThreads = [
        {
          ...makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
          pendingBackgroundTasks,
        },
        {
          ...makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId: otherProviderSessionId,
            now,
            nativeThreadId: "native-thread-other-session",
          }),
          pendingBackgroundTasks,
        },
      ];
      const writeProviderThread = (payload: OrchestrationV2ProviderThread) =>
        Effect.gen(function* () {
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "provider-thread.updated",
                threadId,
                driver: CODEX_DRIVER,
                occurredAt: now,
                payload,
              },
            ],
          });
        });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* Effect.forEach(providerThreads, writeProviderThread);
      const toolCall = (
        nativeItemId: string,
        providerThread: OrchestrationV2ProviderThread,
        status: "running" | "completed",
        startedAt: DateTime.Utc,
      ) =>
        ({
          id: idAllocator.derive.turnItemFromProviderItem({ driver: CODEX_DRIVER, nativeItemId }),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: providerThread.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status,
          title: null,
          startedAt,
          completedAt: status === "completed" ? startedAt : null,
          updatedAt: startedAt,
          type: "dynamic_tool",
          toolName: "mcp__t3-code__t3_worktree_handoff",
          input: {},
        }) satisfies OrchestrationV2TurnItem;
      const cutOffNodeId = idAllocator.derive.nodeFromProviderItem({
        driver: CODEX_DRIVER,
        nativeItemId: "cut-off",
      });
      const seededToolCalls = {
        cutOff: {
          ...toolCall("cut-off", providerThreads[0]!, "running", now),
          nodeId: cutOffNodeId,
        },
        finished: toolCall("finished", providerThreads[0]!, "completed", now),
        otherSession: toolCall("other-session", providerThreads[1]!, "running", now),
        // Started by a replacement session after the release.
        replacement: toolCall(
          "replacement",
          providerThreads[0]!,
          "running",
          DateTime.add(now, { hours: 1 }),
        ),
      };
      const writeToolCall = (payload: OrchestrationV2TurnItem) =>
        Effect.gen(function* () {
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "turn-item.updated",
                threadId,
                driver: CODEX_DRIVER,
                occurredAt: now,
                payload,
              },
            ],
          });
        });
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "node.updated",
            threadId,
            nodeId: cutOffNodeId,
            driver: CODEX_DRIVER,
            occurredAt: now,
            payload: {
              id: cutOffNodeId,
              threadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: cutOffNodeId,
              kind: "tool_call",
              status: "running",
              countsForRun: true,
              providerThreadId: providerThreads[0]!.id,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
      yield* Effect.forEach(Object.values(seededToolCalls), writeToolCall);
      const cutOffNodeStatus = Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const projection = yield* projectionStore.getThreadProjection(threadId);
        return projection.nodes.find((node) => node.id === cutOffNodeId)?.status;
      });
      // A background native subagent that outlived its completed run; Claude records no provider thread on it.
      const nativeSubagentRunId = idAllocator.derive.run({ threadId, ordinal: 1 });
      const nativeSubagentId = idAllocator.derive.nodeFromProviderItem({
        driver: CODEX_DRIVER,
        nativeItemId: "background-agent",
      });
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "subagent.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: nativeSubagentId,
              threadId,
              runId: nativeSubagentRunId,
              parentNodeId: idAllocator.derive.rootNode({ runId: nativeSubagentRunId }),
              origin: "provider_native",
              createdBy: "agent",
              driver: CODEX_DRIVER,
              providerInstanceId: modelSelection.instanceId,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: {
                driver: CODEX_DRIVER,
                nativeId: "background-agent",
                strength: "strong",
              },
              prompt: "sleep 150; echo done",
              title: "Background agent",
              model: null,
              status: "running",
              result: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          },
        ],
      });
      yield* manager.open({
        ...makeTestAdmission().input,
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const nativeSubagentStatus = Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const projection = yield* projectionStore.getThreadProjection(threadId);
        return projection.subagents.find((subagent) => subagent.id === nativeSubagentId)?.status;
      });
      const toolCallStatus = (id: OrchestrationV2TurnItem["id"]) =>
        Effect.gen(function* () {
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const projection = yield* projectionStore.getThreadProjection(threadId);
          return projection.turnItems.find((item) => item.id === id)?.status;
        });
      const toolCalls = Effect.gen(function* () {
        const statusOf = (seeded: OrchestrationV2TurnItem) => toolCallStatus(seeded.id);
        return {
          cutOff: yield* statusOf(seededToolCalls.cutOff),
          finished: yield* statusOf(seededToolCalls.finished),
          otherSession: yield* statusOf(seededToolCalls.otherSession),
          replacement: yield* statusOf(seededToolCalls.replacement),
        };
      });
      const rosters = Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const projection = yield* projectionStore.getThreadProjection(threadId);
        return providerThreads.map((seeded) =>
          (
            projection.providerThreads.find((thread) => thread.id === seeded.id)
              ?.pendingBackgroundTasks ?? []
          ).map((task) => task.taskId),
        );
      });
      return {
        threadId,
        providerSessionId,
        providerThreads,
        writeProviderThread,
        rosters,
        seededToolCalls,
        writeToolCall,
        toolCalls,
        toolCallStatus,
        nativeSubagentStatus,
        cutOffNodeStatus,
      };
    });

  const seedBackgroundRuns = (
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    completedRuns = 1,
  ) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const now = yield* DateTime.now;
      for (let ordinal = 1; ordinal <= completedRuns + 1; ordinal++) {
        const runId = ids.derive.run({ threadId, ordinal });
        const rootNodeId = ids.derive.rootNode({ runId });
        yield* sink.write({
          events: [
            {
              id: yield* ids.allocate.event({ threadId }),
              type: "run.created",
              threadId,
              runId,
              nodeId: rootNodeId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                id: runId,
                threadId,
                ordinal,
                providerInstanceId: modelSelection.instanceId,
                modelSelection,
                providerThreadId,
                userMessageId: MessageId.make(`message:parent-${ordinal}`),
                rootNodeId,
                activeAttemptId: null,
                status: ordinal <= completedRuns ? "completed" : "queued",
                requestedAt: now,
                startedAt: ordinal <= completedRuns ? now : null,
                completedAt: ordinal <= completedRuns ? now : null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });
      }
      return ids.derive.run({ threadId, ordinal: 1 });
    });

  // regression: #15993 a worktree handoff left its tool call running, so the thread stayed Waiting
  it.effect.each(["detach", "stream failure", "provider stop", "early close"] as const)(
    "ProviderSessionManagerV2 clears background work after queued events drain on %s",
    (release) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const effect = Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const {
            threadId,
            providerSessionId,
            providerThreads,
            rosters,
            toolCalls,
            seededToolCalls,
            writeToolCall,
            nativeSubagentStatus,
            cutOffNodeStatus,
          } = yield* openSessionWithBackgroundCommand("provider-session-manager-detach-roster");
          yield* seedBackgroundRuns(threadId, providerThreads[0]!.id);
          const runtime = Option.getOrThrow(yield* manager.get(providerSessionId));
          const subscription = yield* runtime.subscribeEvents!();
          const consuming = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          const consumer = yield* subscription.events.pipe(
            Stream.tap(() =>
              Deferred.succeed(consuming, undefined).pipe(
                Effect.andThen(Deferred.await(resume)),
                Effect.andThen(writeToolCall(seededToolCalls.cutOff)),
              ),
            ),
            (events) => (release === "early close" ? events.pipe(Stream.take(1)) : events),
            Stream.runDrain,
            Effect.exit,
            Effect.forkScoped,
          );
          const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
          yield* Queue.offer(queue, {
            type: "provider_session.updated",
            driver: CODEX_DRIVER,
            providerSession: runtime.providerSession,
          });
          yield* Deferred.await(consuming);
          assert.deepStrictEqual(yield* rosters, [["dev-server"], ["dev-server"]]);

          const eventSink = yield* EventSink.EventSinkV2;
          const afterSequence = yield* eventSink.latestSequence({ threadId });
          if (release === "detach" || release === "early close") {
            yield* manager.detach({ providerSessionId, threadId, detail: "Workspace changed." });
          } else {
            if (release === "provider stop") {
              yield* Queue.offer(queue, {
                type: "provider_session.updated",
                driver: CODEX_DRIVER,
                providerSession: { ...runtime.providerSession, status: "stopped" },
              });
            }
            yield* Queue.end(queue);
          }
          const interrupts = (count: number) =>
            eventSink.stream({ threadId, afterSequence }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "turn-item.updated" &&
                  event.payload.id === seededToolCalls.cutOff.id &&
                  event.payload.status === "interrupted",
              ),
              Stream.take(count),
              Stream.runDrain,
            );
          const waitsForDrain = release === "stream failure" || release === "provider stop";
          if (!waitsForDrain) yield* interrupts(1);
          // Native stream endings drain the queued event before release cleanup.
          // Explicit detach still cleans up once before the consumer's late write.
          yield* Deferred.succeed(resume, undefined);
          const consumed = yield* Fiber.join(consumer);
          assert.equal(
            Exit.isFailure(consumed),
            release !== "provider stop" && release !== "early close",
          );
          // regression: #22971 only a detach names its thread, so a handoff run can settle on it.
          assert.equal(
            Exit.isFailure(consumed)
              ? (Cause.squash(consumed.cause) as ProviderAdapter.ProviderAdapterEventStreamError)
                  .detachedThreadId
              : undefined,
            release === "detach" ? threadId : undefined,
          );
          // A run ends the work it tracks only when the adapter reported its runtime failing.
          assert.equal(
            Exit.isFailure(consumed)
              ? (Cause.squash(consumed.cause) as ProviderAdapter.ProviderAdapterEventStreamError)
                  .raisedByT3
              : undefined,
            Exit.isFailure(consumed) ? true : undefined,
          );
          yield* interrupts(waitsForDrain ? 1 : 2);
          if (waitsForDrain) {
            // Subscriber completion precedes the asynchronous native release records.
            // Wait for this exact producer's durable roster update before reading it.
            yield* eventSink.stream({ threadId, afterSequence }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "provider-thread.updated" &&
                  event.payload.id === seededToolCalls.cutOff.providerThreadId &&
                  event.payload.pendingBackgroundTasks?.length === 0,
              ),
              Stream.take(1),
              Stream.runDrain,
            );
          }

          assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
          assert.deepStrictEqual(yield* rosters, [[], ["dev-server"]]);
          assert.deepStrictEqual(yield* toolCalls, {
            cutOff: "interrupted",
            finished: "completed",
            otherSession: "running",
            replacement: "running",
          });
          assert.equal(yield* cutOffNodeStatus, "interrupted");
          // regression: #36548 a native subagent the dead process ran stayed running after its run completed
          assert.notInclude(["pending", "running", "waiting"], yield* nativeSubagentStatus);
        });

        yield* effect.pipe(
          Effect.provide(
            layerTest({ state, idleTimeoutMs: 60_000, capabilities: ExclusiveCapabilities }),
          ),
        );
      }),
  );

  it.effect.each(["abandon", "invalidate", "unrelated clear", "later revision"] as const)(
    "settles work only for the generation cleared by its own finalizer (%s)",
    (operation) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const opened = yield* Deferred.make<ProviderRuntimeLifecycle>();
        let finalize: Effect.Effect<void> = Effect.void;
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const fixture = yield* openSessionWithBackgroundCommand(`native-generation-${operation}`);
          const { threadId, providerSessionId, providerThreads, toolCalls, rosters } = fixture;
          const lifecycle = yield* Deferred.await(opened);
          // The fixture writes the other session last. Select the one we will bind.
          yield* fixture.writeProviderThread(providerThreads[0]!);
          const generation = yield* lifecycle.reserve(threadId);
          const requested = requestedRuntimeIdentity(modelSelection, CODEX_DRIVER);
          const bound = yield* lifecycle.bind({
            providerThread: providerThreads[0]!,
            runtimeGeneration: generation,
            requested,
            observed: unobservedRuntimeIdentity(),
          });
          yield* seedBackgroundRuns(threadId, bound.id);
          const ownClear =
            operation === "invalidate"
              ? lifecycle.invalidate(runtimeBinding(bound, generation)!)
              : lifecycle.abandon(generation);
          const unrelated = operation === "unrelated clear" || operation === "later revision";
          const revision =
            bound.runtimeIdentity!.evidenceRevision! + (operation === "later revision" ? 2 : 1);
          finalize = Effect.gen(function* () {
            if (operation !== "unrelated clear") yield* ownClear;
            if (unrelated) {
              yield* fixture.writeProviderThread({
                ...bound,
                runtimeIdentity: {
                  requested,
                  observed: unobservedRuntimeIdentity(),
                  evidenceRevision: revision,
                },
              });
            }
          }).pipe(Effect.orDie);

          yield* manager.close(providerSessionId);
          const current = (yield* store.getThreadRecords(threadId, [
            "providerThreads",
          ])).providerThreads.find((thread) => thread.id === bound.id);
          assert.isUndefined(current?.runtimeIdentity?.runtimeGeneration);
          assert.equal(current?.runtimeIdentity?.evidenceRevision, revision);
          assert.equal((yield* toolCalls).cutOff, unrelated ? "running" : "interrupted");
          assert.equal(yield* fixture.nativeSubagentStatus, unrelated ? "running" : "interrupted");
          assert.deepEqual(yield* rosters, [unrelated ? ["dev-server"] : [], ["dev-server"]]);
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              beforeOpen: (input) =>
                Deferred.succeed(opened, input.runtimeLifecycle!).pipe(
                  Effect.andThen(Effect.addFinalizer(() => finalize)),
                ),
            }),
          ),
        );
      }),
  );

  it.effect.each(["failed", "timed out", "rebound"] as const)(
    "holds native background work across an unconfirmed or superseded close (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const closing = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const sink = yield* EventSink.EventSinkV2;
          const fixture = yield* openSessionWithBackgroundCommand(`native-close-${outcome}`);
          const { threadId, providerSessionId, rosters, toolCalls, nativeSubagentStatus } = fixture;
          yield* seedBackgroundRuns(threadId, fixture.providerThreads[0]!.id);
          const release = yield* manager
            .close(providerSessionId)
            .pipe(Effect.exit, Effect.forkChild);
          yield* Deferred.await(closing);
          if (outcome === "timed out") {
            yield* TestClock.adjust(PROVIDER_SCOPE_CLOSE_TIMEOUT_MS + 1);
          } else {
            if (outcome === "rebound") {
              yield* fixture.writeProviderThread({
                ...fixture.providerThreads[0]!,
                providerSessionId: ProviderSessionId.make("replacement"),
              });
            }
            yield* Deferred.succeed(finish, undefined);
          }
          assert.equal(Exit.isFailure(yield* Fiber.join(release)), outcome === "failed");
          assert.deepStrictEqual(yield* rosters, [["dev-server"], ["dev-server"]]);
          assert.equal((yield* toolCalls).cutOff, "running");
          assert.equal(yield* nativeSubagentStatus, "running");
          if (outcome !== "timed out") return;

          // A terminal from an already admitted event wins while finalization is still blocked.
          const now = yield* DateTime.now;
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const selected = fixture.providerThreads[1]!.id;
          assert.equal(
            (yield* store.getThreadRecords(threadId, [])).thread.activeProviderThreadId,
            selected,
          );
          yield* fixture.writeToolCall({
            ...fixture.seededToolCalls.cutOff,
            status: "completed",
            completedAt: now,
            updatedAt: now,
          });
          const afterSequence = yield* sink.latestSequence({ threadId });
          yield* Deferred.succeed(finish, undefined);
          yield* sink.stream({ threadId, afterSequence }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "subagent.updated" && event.payload.status === "interrupted",
            ),
            Stream.runHead,
          );
          assert.deepStrictEqual(yield* rosters, [[], ["dev-server"]]);
          assert.equal(
            (yield* store.getThreadRecords(threadId, [])).thread.activeProviderThreadId,
            selected,
          );
          assert.equal(yield* nativeSubagentStatus, "interrupted");
          assert.deepStrictEqual(yield* toolCalls, {
            cutOff: "completed",
            finished: "completed",
            otherSession: "running",
            replacement: "running",
          });
          assert.equal((yield* Ref.get(state)).closeCount, 1);
        }).pipe(
          Effect.ensuring(Deferred.succeed(finish, undefined)),
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              beforeOpen: () =>
                Effect.addFinalizer(() =>
                  Deferred.succeed(closing, undefined).pipe(
                    Effect.andThen(Deferred.await(finish)),
                    Effect.andThen(
                      outcome === "failed" ? Effect.die("unconfirmed close") : Effect.void,
                    ),
                  ),
                ),
            }),
          ),
        );
      }),
  );

  // Jones: late proof settles everything its failed close held, not only the writer fence.
  it.effect(
    "a failed close settles sign-out and background work once its exit is proved late",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const exited = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const sink = yield* EventSink.EventSinkV2;
          const fixture = yield* openSessionWithBackgroundCommand("native-close-proved-late");
          const { threadId, providerSessionId, toolCalls, nativeSubagentStatus } = fixture;
          yield* seedBackgroundRuns(threadId, fixture.providerThreads[0]!.id);
          const signOut = manager
            .closeInstance(modelSelection.instanceId, { awaitRetirement: true })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(yield* manager.close(providerSessionId).pipe(Effect.exit)));
          assert.isTrue(
            Exit.isFailure(yield* signOut),
            "the process may still use the credentials",
          );
          yield* TestClock.adjust("1 hour");
          assert.isTrue(Exit.isFailure(yield* signOut), "elapsed time is not proof");
          assert.equal((yield* toolCalls).cutOff, "running");
          assert.equal(yield* nativeSubagentStatus, "running");

          const afterSequence = yield* sink.latestSequence({ threadId });
          yield* Deferred.succeed(exited, undefined);
          yield* sink.stream({ threadId, afterSequence }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "subagent.updated" && event.payload.status === "interrupted",
            ),
            Stream.runHead,
          );
          assert.equal((yield* toolCalls).cutOff, "interrupted");
          assert.equal(yield* nativeSubagentStatus, "interrupted");
          assert.isTrue(Exit.isSuccess(yield* signOut));
          assert.equal((yield* Ref.get(state)).closeCount, 1);
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              runtime: { awaitLateRetirement: Deferred.await(exited) },
              beforeOpen: () => Effect.addFinalizer(() => Effect.die("unconfirmed close")),
            }),
          ),
        );
      }),
  );

  it.effect.each(["missing", "on another session"] as const)(
    "keeps an itemless native subagent when its owning run is %s",
    (owner) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const { threadId, providerSessionId, providerThreads, nativeSubagentStatus } =
            yield* openSessionWithBackgroundCommand(`itemless-native-agent-${owner}`);
          if (owner === "on another session")
            yield* seedBackgroundRuns(threadId, providerThreads[1]!.id);
          yield* manager.close(providerSessionId);
          assert.equal(yield* nativeSubagentStatus, "running");
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
      }),
  );

  it.effect("draining a failed stream alone cannot end native work with an empty roster", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const closing = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const fixture = yield* openSessionWithBackgroundCommand("native-drain-before-close");
        const { threadId, providerSessionId, toolCalls, nativeSubagentStatus } = fixture;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const runId = yield* seedBackgroundRuns(threadId, fixture.providerThreads[0]!.id);
        const continuation = outbox.get(`effect:restart-continuation:${runId}`);
        yield* fixture.writeProviderThread({
          ...fixture.providerThreads[0]!,
          pendingBackgroundTasks: [],
        });
        const afterSequence = yield* sink.latestSequence({ threadId });
        yield* Queue.end((yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!);
        yield* Deferred.await(closing);
        assert.equal((yield* toolCalls).cutOff, "running");
        assert.equal(yield* nativeSubagentStatus, "running");
        yield* TestClock.adjust(PROVIDER_SCOPE_CLOSE_TIMEOUT_MS + 1);
        yield* sink.stream({ threadId, afterSequence }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-session.updated" && event.payload.status === "error",
          ),
          Stream.runHead,
        );
        assert.isTrue(Option.isNone(yield* continuation));
        assert.equal(yield* nativeSubagentStatus, "running");
        yield* Deferred.succeed(finish, undefined);
        yield* sink.stream({ threadId, afterSequence }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" && event.payload.status === "interrupted",
          ),
          Stream.runHead,
        );
        assert.equal((yield* toolCalls).cutOff, "interrupted");
        assert.equal(yield* nativeSubagentStatus, "interrupted");
        assert.equal(
          Option.getOrUndefined(yield* continuation)?.request.type,
          "provider-runtime.continue",
        );
        assert.deepStrictEqual(
          (yield* store.getThreadRecords(threadId, ["runs"])).runs.map((run) => run.status),
          ["completed", "queued"],
        );
      }).pipe(
        Effect.ensuring(Deferred.succeed(finish, undefined)),
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            hangSessionScopeClose: true,
            scopeCloseReached: closing,
            scopeCloseGate: finish,
          }),
        ),
      );
    }),
  );

  // Replay adapter writes one at a time so release can fall between any two of them.
  const makeNativePrefix = Effect.fnUntraced(function* (completedRuns = 1) {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const sink = yield* EventSink.EventSinkV2;
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const session = yield* openSessionWithBackgroundCommand("native-prefix");
    const { threadId, providerSessionId, providerThreads } = session;
    const provider = providerThreads[0]!;
    const runId = yield* seedBackgroundRuns(threadId, provider.id, completedRuns);
    const ingest = (event: ProviderAdapterEvent) =>
      ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: provider.providerInstanceId,
        threadId,
        event,
      });
    const { thread, subagents } = yield* store.getThreadRecords(threadId, ["subagents"]);
    const agent = subagents[0]!;
    const now = yield* DateTime.now;
    type Row = {
      [
        K in
          | "thread.created"
          | "node.updated"
          | "provider-thread.updated"
          | "provider-turn.updated"
          | "subagent.updated"
          | "turn-item.updated"
      ]: Pick<Extract<OrchestrationV2DomainEvent, { type: K }>, "type" | "payload">;
    };
    const write = (id: ThreadId, row: Row[keyof Row]) =>
      Effect.gen(function* () {
        const eventId = yield* ids.allocate.event({ threadId: id });
        yield* sink.write({
          events: [{ ...row, id: eventId, threadId: id, occurredAt: yield* DateTime.now }],
        });
      });

    const child = (
      parent: OrchestrationV2AppThread,
      name: string,
      parentNodeId: NodeId,
      parentTurnId: ProviderTurnId,
      ordinal = 1,
      startedAt = now,
      activity?: {
        id: string;
        forkNodeId?: NodeId;
        runId?: RunId;
        registered?: OrchestrationV2ProviderThread;
      },
    ) => {
      const driver = CODEX_DRIVER;
      const nativeItemId = activity
        ? `${activity.id}:${name}`
        : parent === thread
          ? "background-agent"
          : name;
      const nativeTaskRef = { driver, nativeId: nativeItemId, strength: "strong" } as const;
      const id = ids.derive.nodeFromProviderItem({ driver, nativeItemId });
      const childThreadId = ids.derive.subagentThread({ driver, nativeThreadId: name });
      const owner = activity?.registered ?? {
        ...makeProviderThread({
          idAllocator: ids,
          threadId: childThreadId,
          nativeThreadId: name,
          providerSessionId,
          now: startedAt,
        }),
        forkedFrom: {
          providerThreadId: parent === thread ? provider.id : parent.activeProviderThreadId!,
          providerTurnId: parentTurnId,
        },
      };
      const fork = makeSubagentChildThread({
        parentThread: parent,
        childThreadId,
        parentNodeId: activity?.forkNodeId ?? id,
        activeProviderThreadId: owner.id,
        providerInstanceId: agent.providerInstanceId,
        modelSelection,
        title: name,
        now,
        createdBy: "agent",
        creationSource: "provider",
      });
      const task = {
        ...agent,
        id,
        threadId: parent.id,
        runId: activity?.runId ?? (parent === thread ? runId : null),
        parentNodeId,
        childThreadId,
        providerThreadId: owner.id,
        nativeTaskRef,
        startedAt,
        updatedAt: startedAt,
      };
      const node = {
        id,
        threadId: parent.id,
        runId: task.runId,
        parentNodeId,
        rootNodeId: parentNodeId,
        kind: "subagent",
        status: "running",
        countsForRun: false,
        providerThreadId: owner.id,
        providerTurnId: parentTurnId,
        nativeItemRef: nativeTaskRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt: null,
      } as const;
      const item = {
        id: ids.derive.turnItemFromProviderItem({ driver, nativeItemId }),
        threadId: parent.id,
        runId: task.runId,
        nodeId: id,
        providerThreadId: owner.id,
        providerTurnId: parentTurnId,
        nativeItemRef: nativeTaskRef,
        parentItemId: null,
        ordinal: 101,
        status: "running",
        title: name,
        startedAt,
        completedAt: null,
        updatedAt: startedAt,
        type: "subagent",
        subagentId: id,
        origin: "provider_native",
        driver,
        providerInstanceId: agent.providerInstanceId,
        childThreadId,
        prompt: task.prompt,
        result: null,
      } as const;
      const nativeTurnId = name + "-turn-" + ordinal;
      const rootId = ids.derive.nodeFromProviderItem({
        driver,
        nativeItemId: (ordinal === 1 ? nativeItemId : nativeTurnId) + ":thread-root",
      });
      const turn = {
        id: ids.derive.providerTurn({ driver, nativeTurnId }),
        providerThreadId: owner.id,
        nodeId: rootId,
        runAttemptId: null,
        nativeTurnRef: { driver, nativeId: nativeTurnId, strength: "strong" },
        ordinal,
        status: "running",
        startedAt,
        completedAt: null,
      } as const;
      const root = {
        ...node,
        id: rootId,
        threadId: childThreadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: rootId,
        kind: "root_turn",
        providerTurnId: turn.id,
      } as const;
      const reopenTask = ingest({ type: "subagent.updated", driver, subagent: task });
      const reopen = Effect.gen(function* () {
        yield* reopenTask;
        yield* ingest({ type: "turn_item.updated", driver, turnItem: item });
      });
      const startThrough = (cut: "active" | "before root" | "root") =>
        Effect.gen(function* () {
          if (ordinal === 1 || (activity && !activity.registered)) {
            // A fresh adapter's createOnly leaves the original child fork in place.
            yield* ingest({
              type: "app_thread.created",
              driver,
              appThread: fork,
              ...(ordinal > 1 && { createOnly: true }),
            });
            yield* ingest({
              type: "node.updated",
              driver,
              node: activity
                ? { ...node, nativeItemRef: { ...nativeTaskRef, nativeId: activity.id } }
                : node,
            });
            if (ordinal === 1)
              yield* ingest({
                type: "node.updated",
                driver,
                node: { ...root, providerTurnId: null },
              });
            yield* ingest({ type: "provider_thread.updated", driver, providerThread: owner });
            if (activity) yield* reopen;
          }
          yield* reopen;
          yield* ingest({
            type: "provider_thread.updated",
            driver,
            providerThread: { ...owner, status: "active", updatedAt: startedAt },
          });
          if (cut === "active") return;
          yield* ingest({
            type: "provider_turn.updated",
            driver,
            threadId: childThreadId,
            providerTurn: turn,
          });
          if (cut === "before root") return;
          yield* ingest({ type: "node.updated", driver, node: root });
        });
      const finish = (
        completedAt: DateTime.Utc,
        cut: "turn" | "root" | "idle" | "node" | "task" | "item" = "item",
        result: string | null = null,
        status: "completed" | "failed" | "interrupted" = "completed",
      ) =>
        Effect.gen(function* () {
          const end = { status, completedAt };
          yield* ingest({
            type: "provider_turn.updated",
            driver,
            threadId: childThreadId,
            providerTurn: { ...turn, ...end },
          });
          if (cut === "turn") return;
          yield* ingest({ type: "node.updated", driver, node: { ...root, ...end } });
          if (cut === "root") return;
          yield* ingest({
            type: "provider_thread.updated",
            driver,
            providerThread: { ...owner, updatedAt: completedAt },
          });
          if (cut === "idle") return;
          yield* ingest({ type: "node.updated", driver, node: { ...node, ...end } });
          if (cut === "node") return;
          yield* ingest({
            type: "subagent.updated",
            driver,
            subagent: { ...task, ...end, result, updatedAt: completedAt },
          });
          if (cut === "task") return;
          yield* ingest({
            type: "turn_item.updated",
            driver,
            turnItem: { ...item, ...end, result, updatedAt: completedAt },
          });
        });
      const tool = (name: string, startedAt: DateTime.Utc, dynamicInput?: unknown) =>
        Effect.gen(function* () {
          const id = ids.derive.nodeFromProviderItem({ driver, nativeItemId: name });
          const nativeItemRef = { driver, nativeId: name, strength: "strong" } as const;
          const providerTurnId = name === "other turn" ? ProviderTurnId.make("other") : turn.id;
          const common = { nativeItemRef, providerTurnId, startedAt };
          const toolNode = {
            ...root,
            ...common,
            id,
            parentNodeId: root.id,
            kind: "tool_call",
          } as const;
          const toolItem = {
            ...common,
            id: ids.derive.turnItemFromProviderItem({ driver, nativeItemId: name }),
            threadId: childThreadId,
            runId: null,
            nodeId: id,
            providerThreadId: owner.id,
            nativeItemRef:
              name === "wrong item" ? { ...nativeItemRef, nativeId: "another" } : nativeItemRef,
            parentItemId: null,
            ordinal: ordinal * 100 + 2,
            status: "running",
            title: name,
            completedAt: null,
            updatedAt: startedAt,
            ...(dynamicInput === undefined
              ? { type: "command_execution" as const, input: "sleep 5" }
              : { type: "dynamic_tool" as const, toolName: "monitor", input: dynamicInput }),
          } satisfies OrchestrationV2TurnItem;
          yield* ingest({ type: "node.updated", driver, node: toolNode });
          yield* ingest({ type: "turn_item.updated", driver, turnItem: toolItem });
          return { node: toolNode, item: toolItem };
        });
      return {
        task,
        item,
        node,
        root,
        turn,
        fork,
        owner,
        reopenTask,
        reopen,
        startThrough,
        start: startThrough("root"),
        finish,
        tool,
      };
    };
    const parentTurnId = ProviderTurnId.make("root-provider-turn");
    const first = child(thread, "child", agent.parentNodeId, parentTurnId);
    const read = (id: ThreadId) =>
      store.getThreadRecords(id, ["subagents", "nodes", "providerTurns", "turnItems", "runs"]);
    return {
      ids,
      thread,
      agent,
      provider,
      now,
      write,
      read,
      child,
      first,
      parentTurnId,
      close: manager.close(providerSessionId),
    };
  });
  const openNativePrefix = makeNativePrefix();

  it.effect.each(["task", "node", "item", "other child", "other turn", "other run"] as const)(
    "native prefix: Muse reveals a session after the root stopped adopting children (%s)",
    (cut) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const { ids, thread, provider, first, write, read, close, now } = yield* openNativePrefix;
          const driver = ProviderDriverKind.make("muse");
          const providerThreadId = provider.id;
          const providerInstanceId = provider.providerInstanceId;
          yield* write(thread.id, {
            type: "provider-thread.updated",
            payload: { ...provider, driver },
          });
          const oldRef = { driver, nativeId: "agent", strength: "strong" } as const;
          const ref = { ...oldRef, nativeId: "late-session" };
          const childThreadId = ids.derive.subagentThread({
            driver,
            providerInstanceId,
            nativeThreadId: cut === "other child" ? "wrong" : ref.nativeId,
          });
          const shared = { driver, providerThreadId, childThreadId };
          const task = { ...first.task, ...shared, nativeTaskRef: ref };
          const node = { ...first.node, providerThreadId, nativeItemRef: oldRef };
          const item = {
            ...first.item,
            driver,
            providerThreadId,
            childThreadId: null,
            nativeItemRef: oldRef,
          };
          yield* write(thread.id, {
            type: "subagent.updated",
            payload: { ...task, childThreadId: null, nativeTaskRef: oldRef },
          });
          yield* write(thread.id, { type: "node.updated", payload: node });
          yield* write(thread.id, { type: "turn-item.updated", payload: item });
          yield* TestClock.adjust(10);
          // The run still accepts the parent updates after rejecting app_thread.created.
          const updatedAt = DateTime.add(now, { milliseconds: 10 });
          yield* write(thread.id, { type: "subagent.updated", payload: { ...task, updatedAt } });
          if (cut !== "task")
            yield* write(thread.id, {
              type: "node.updated",
              payload: { ...node, nativeItemRef: ref },
            });
          if (cut !== "task" && cut !== "node")
            yield* write(thread.id, {
              type: "turn-item.updated",
              payload: {
                ...item,
                ...shared,
                nativeItemRef: ref,
                updatedAt,
                providerTurnId:
                  cut === "other turn" ? ProviderTurnId.make("other") : item.providerTurnId,
                runId: cut === "other run" ? RunId.make("other") : item.runId,
              },
            });
          yield* close;
          const after = yield* read(thread.id);
          const expected = cut.startsWith("other") ? "running" : "interrupted";
          assert.equal(after.subagents[0]?.status, expected);
          assert.equal(after.nodes.find((n) => n.id === node.id)?.status, expected);
          assert.equal(after.turnItems.find((i) => i.id === item.id)?.status, expected);
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
      }),
  );

  it.effect.each(["turn", "root", "node"] as const)(
    "native prefix: Codex result survives a close after the terminal %s write",
    (cut) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const { thread, first, write, read, close } = yield* openNativePrefix;
          yield* first.start;
          yield* TestClock.adjust(1000);
          const completedAt = yield* DateTime.now;
          const answer = { result: "exact child answer", updatedAt: completedAt };
          yield* write(thread.id, {
            type: "subagent.updated",
            payload: { ...first.task, ...answer },
          });
          yield* write(thread.id, {
            type: "turn-item.updated",
            payload: { ...first.item, ...answer },
          });
          yield* first.finish(completedAt, cut);
          yield* TestClock.adjust(200);
          yield* close;
          const parent = yield* read(thread.id);
          const child = yield* read(first.fork.id);
          for (const row of [
            parent.subagents[0],
            parent.nodes.find((n) => n.id === first.node.id),
            parent.turnItems.find((i) => i.id === first.item.id),
            child.nodes[0],
            child.providerTurns[0],
          ]) {
            assert.equal(row?.status, "completed");
            assert.deepEqual(row?.completedAt, completedAt);
          }
          assert.equal(parent.subagents[0]?.result, answer.result);
          assert.equal(parent.turnItems.find((i) => i.type === "subagent")?.result, answer.result);
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
      }),
  );

  it.effect.each([
    "turn",
    "root",
    "node",
    "task",
    "running",
    "before root",
    "other fork",
    "other parent turn",
    "other activity",
    "other root",
    "other session",
    "other generation",
    "queued",
  ] as const)("native prefix: a fresh Codex session reuses the original fork (%s)", (cut) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      let finalize: Effect.Effect<void> = Effect.void;
      yield* Effect.gen(function* () {
        const { ids, thread, child, agent, parentTurnId, now, write, read, close } =
          yield* openNativePrefix;
        const original = child(thread, "child", agent.parentNodeId, parentTurnId, 1, now, {
          id: "spawn",
          ...(cut === "other fork" ? { forkNodeId: NodeId.make("foreign") } : {}),
        });
        yield* original.start;
        yield* original.finish(now, "item", "old result");
        yield* TestClock.adjust(1000);
        const runId = ids.derive.run({ threadId: thread.id, ordinal: cut === "queued" ? 2 : 1 });
        const next = child(
          thread,
          "child",
          ids.derive.rootNode({ runId }),
          ProviderTurnId.make("new-parent-turn"),
          2,
          yield* DateTime.now,
          { id: "interacted", runId },
        );
        yield* next.startThrough(cut === "before root" ? "before root" : "root");
        yield* TestClock.adjust(1000);
        const completedAt = yield* DateTime.now;
        const answer = { result: "new result", updatedAt: completedAt };
        const terminal = cut === "turn" || cut === "root" || cut === "node" || cut === "task";
        if (terminal) {
          yield* write(thread.id, {
            type: "subagent.updated",
            payload: { ...next.task, ...answer },
          });
          yield* write(thread.id, {
            type: "turn-item.updated",
            payload: { ...next.item, ...answer },
          });
          yield* next.finish(completedAt, cut, answer.result);
        }
        if (cut === "other parent turn")
          yield* write(original.fork.id, {
            type: "provider-thread.updated",
            payload: original.owner,
          });
        if (cut === "other activity")
          yield* write(thread.id, {
            type: "node.updated",
            payload: { ...next.node, nativeItemRef: original.task.nativeTaskRef },
          });
        if (cut === "other root")
          yield* write(original.fork.id, {
            type: "node.updated",
            payload: { ...next.root, nativeItemRef: original.task.nativeTaskRef },
          });
        if (cut === "other session" || cut === "other generation")
          finalize = write(original.fork.id, {
            type: "provider-thread.updated",
            payload:
              cut === "other session"
                ? { ...next.owner, providerSessionId: ProviderSessionId.make("replacement") }
                : {
                    ...next.owner,
                    runtimeIdentity: {
                      runtimeGeneration: "replacement-generation",
                      requested: requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
                      observed: unobservedRuntimeIdentity(),
                    },
                  },
          }).pipe(Effect.orDie);
        yield* TestClock.adjust(100);
        yield* close;
        const parent = yield* read(thread.id);
        const after = yield* read(original.fork.id);
        const expected = terminal
          ? "completed"
          : cut === "running" || cut === "before root"
            ? "interrupted"
            : "running";
        const task = parent.subagents.find((row) => row.id === next.task.id);
        const item = parent.turnItems.find((row) => row.id === next.item.id);
        const root = after.nodes.find((n) => n.id === next.root.id);
        if (cut === "before root") assert.isUndefined(root);
        for (const row of [
          task,
          item,
          parent.nodes.find((n) => n.id === next.node.id),
          ...(cut === "before root" ? [] : [root]),
          after.providerTurns.find((t) => t.id === next.turn.id),
        ]) {
          assert.equal(row?.status, expected);
          if (terminal) assert.deepEqual(row?.completedAt, completedAt);
        }
        assert.equal(task?.result, terminal ? answer.result : null);
        assert.equal(item?.type === "subagent" && item.result, terminal ? answer.result : null);
        assert.equal(
          parent.subagents.find((row) => row.id === original.task.id)?.result,
          "old result",
        );
        assert.deepEqual(after.nodes.find((n) => n.id === original.root.id)?.completedAt, now);
        assert.deepEqual(
          parent.runs.map((run) => run.status),
          ["completed", "queued"],
        );
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            beforeOpen: () => Effect.addFinalizer(() => finalize),
          }),
        ),
      );
    }),
  );

  it.effect.each([
    ["spawn", "goal", 2, "before root", "running", "valid"],
    ["spawn", "goal", 2, "running", "running", "valid"],
    ["spawn", "goal", 2, "turn", "failed", "valid"],
    ["spawn", "goal", 2, "root", "failed", "valid"],
    ["spawn", "goal", 3, "idle", "interrupted", "valid"],
    ["spawn", "goal", 3, "node", "completed", "valid"],
    ["spawn", "goal", 3, "task", "failed", "valid"],
    ["spawn", "run", 2, "before root", "running", "valid"],
    ["spawn", "run", 2, "running", "running", "valid"],
    ["spawn", "run", 2, "turn", "failed", "valid"],
    ["spawn", "run", 2, "root", "failed", "valid"],
    ["spawn", "run", 2, "idle", "interrupted", "valid"],
    ["spawn", "run", 3, "root", "completed", "valid"],
    ["spawn", "run", 3, "node", "failed", "valid"],
    ["spawn", "run", 3, "item", "interrupted", "valid"],
    ["spawn", "run", 3, "root", "failed", "reversed parents"],
    ["spawn", "run", 3, "node", "completed", "wrong item turn"],
    ["spawn", "run", 2, "before root", "running", "stale item"],
    ["spawn", "run", 2, "before root", "running", "wrong provider"],
    ["spawn", "goal", 2, "before root", "running", "wrong prior"],
    ["spawn", "goal", 2, "reopen", "running", "valid"],
    ["spawn", "run", 2, "active", "running", "valid"],
    ["spawn", "goal", 2, "running", "running", "wrong root"],
    ["spawn", "run", 2, "turn", "completed", "missing terminal root"],
    ["interacted", "run", 3, "before root", "running", "valid"],
    ["interacted", "goal", 3, "before root", "running", "valid"],
    ["interacted", "goal", 3, "before root", "running", "wrong prior"],
    ["interacted", "run", 3, "before root", "running", "wrong provider"],
    ["interacted", "goal", 3, "node", "interrupted", "valid"],
    ["interacted", "run", 3, "item", "failed", "valid"],
    ["interacted", "run", 3, "active", "running", "valid"],
    ["interacted", "goal", 3, "running", "running", "wrong root"],
    ["interacted", "run", 3, "turn", "completed", "missing terminal root"],
    ["interacted", "run", 3, "turn", "completed", "valid"],
    ["interacted", "run", 3, "root", "completed", "valid"],
    ["interacted", "run", 3, "node", "completed", "valid"],
    ["interacted", "run", 4, "root", "completed", "valid"],
    ["interacted", "run", 4, "node", "completed", "valid"],
    ["interacted", "run", 4, "task", "completed", "valid"],
    ["interacted", "run", 4, "node", "completed", "wrong fork"],
    ["interacted", "run", 4, "node", "completed", "wrong item turn"],
    ["interacted", "goal", 3, "running", "running", "valid"],
    ["interacted", "goal", 3, "turn", "completed", "valid"],
    ["interacted", "goal", 3, "root", "completed", "valid"],
    ["interacted", "goal", 4, "node", "completed", "wrong item turn"],
    ["interacted", "goal", 4, "root", "failed", "reversed parents"],
    ["interacted", "goal", 4, "reopen", "running", "valid"],
    ["interacted", "run", 4, "reopen", "running", "valid"],
    ["interacted", "run", 3, "turn", "failed", "valid"],
    ["interacted", "run", 3, "root", "failed", "valid"],
    ["interacted", "run", 3, "idle", "interrupted", "valid"],
    ["interacted", "goal", 3, "root", "failed", "valid"],
    ["interacted", "goal", 4, "idle", "interrupted", "valid"],
    ["interacted", "goal", 4, "task", "failed", "valid"],
    // The next child turn reuses both the task and the last parent turn. The
    // previous failure and the new start can have identical native timestamps.
    ["spawn", "run", 3, "task only", "running", "valid", "failed"],
    ["spawn", "run", 3, "reopen", "running", "valid", "failed"],
    ["spawn", "goal", 3, "active", "running", "valid", "interrupted"],
    ["spawn", "run", 3, "before root", "running", "valid", "failed"],
    ["spawn", "goal", 3, "running", "running", "valid", "interrupted"],
    ["spawn", "run", 3, "running", "running", "valid", "failed"],
    ["spawn", "run", 3, "turn", "failed", "valid", "interrupted"],
    ["spawn", "goal", 3, "root", "failed", "valid", "failed"],
    ["spawn", "run", 3, "idle", "interrupted", "valid", "failed"],
    ["spawn", "run", 3, "node", "failed", "valid", "completed"],
    ["spawn", "goal", 3, "node", "failed", "valid", "failed"],
    ["spawn", "goal", 3, "task", "failed", "valid", "interrupted"],
    ["spawn", "run", 3, "item", "interrupted", "valid", "failed"],
    ["spawn", "run", 3, "running", "running", "wrong prior", "failed"],
    ["spawn", "goal", 3, "before root", "running", "wrong item turn", "interrupted"],
    ["spawn", "run", 3, "running", "running", "wrong root", "failed"],
    ["spawn", "run", 3, "root", "failed", "missing terminal event", "interrupted"],
    ["spawn", "goal", 3, "reopen", "running", "replayed terminal", "failed"],
    ["interacted", "run", 3, "reopen", "running", "valid", "failed"],
    ["interacted", "run", 3, "root", "failed", "valid", "interrupted"],
    ["interacted", "run", 3, "before root", "running", "wrong prior", "failed"],
    ["interacted", "goal", 4, "reopen", "running", "valid", "interrupted"],
    ["interacted", "run", 4, "before root", "running", "valid", "failed"],
    ["interacted", "goal", 4, "node", "interrupted", "valid", "interrupted"],
    ["interacted", "run", 4, "running", "running", "wrong fork", "failed"],
    // A terminal predecessor also survives a move to a different parent.
    ["spawn", "run", 3, "before root", "running", "valid", "failed", "move"],
    ["spawn", "goal", 3, "running", "running", "valid", "interrupted", "move"],
    ["spawn", "run", 3, "root", "failed", "valid", "interrupted", "move"],
    ["spawn", "run", 3, "running", "running", "wrong prior", "failed", "move"],
    ["spawn", "goal", 3, "running", "running", "reversed parents", "interrupted", "move"],
    ["interacted", "goal", 4, "before root", "running", "valid", "interrupted", "move"],
    ["interacted", "run", 4, "running", "running", "valid", "failed", "move"],
    ["interacted", "goal", 4, "turn", "failed", "valid", "failed", "move"],
    ["interacted", "run", 4, "idle", "interrupted", "valid", "failed", "move"],
    ["interacted", "run", 4, "running", "running", "wrong prior", "interrupted", "move"],
    // The original adapter can reopen under its original registration turn, too.
    ["spawn", "run", 2, "turn", "failed", "valid", "completed"],
    ["spawn", "run", 2, "root", "failed", "valid", "completed"],
    ["spawn", "run", 2, "idle", "interrupted", "valid", "completed"],
    ["spawn", "run", 2, "node", "failed", "valid", "completed"],
    ["spawn", "run", 2, "root", "failed", "valid", "interrupted"],
    ["spawn", "run", 2, "root", "failed", "missing terminal event", "completed"],
    ["spawn", "run", 2, "root", "failed", "contradictory terminal", "completed"],
  ] as const)(
    "native prefix: Codex keeps the registration fork (%s, %s, turn %i, %s, %s, %s) [case %#]",
    ([activity, mode, ordinal, cut, status, evidence, priorStatus, move]) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          // A /goal successor advances the provider turn in the same run and root.
          const registrationIndex = activity === "spawn" ? 1 : 2;
          const noTurn = cut === "task only" || cut === "reopen" || cut === "active";
          const beforeRoot = cut === "before root" || evidence === "missing terminal root";
          const repeat = priorStatus !== undefined && move !== "move";
          const priorFailed = priorStatus !== undefined && priorStatus !== "completed";
          const parentOrdinal = (index: number) =>
            repeat && index === ordinal ? index - 1 : index;
          const runOrdinal = (index: number) =>
            mode === "goal"
              ? Math.min(parentOrdinal(index), registrationIndex)
              : parentOrdinal(index);
          const { ids, thread, provider, child, write, read, close } = yield* makeNativePrefix(
            runOrdinal(ordinal),
          );
          const start = (index: number, registered?: OrchestrationV2ProviderThread) =>
            Effect.gen(function* () {
              const runId = ids.derive.run({ threadId: thread.id, ordinal: runOrdinal(index) });
              const root = ids.derive.rootNode({ runId });
              const driver = CODEX_DRIVER;
              const nativeTurnId = "parent-" + parentOrdinal(index);
              const id = ids.derive.providerTurn({ driver, nativeTurnId });
              const startedAt = yield* DateTime.now;
              if (parentOrdinal(index) === index)
                yield* write(thread.id, {
                  type: "provider-turn.updated",
                  payload: {
                    id,
                    providerThreadId: provider.id,
                    nodeId: root,
                    runAttemptId: ids.derive.runAttempt({ runId, attemptOrdinal: 1 }),
                    nativeTurnRef: { driver, nativeId: nativeTurnId, strength: "strong" },
                    ordinal:
                      evidence === "reversed parents" && index === ordinal - 1
                        ? ordinal + 1
                        : index,
                    status: "completed",
                    startedAt,
                    completedAt: startedAt,
                  },
                });
              const execution = child(thread, "child", root, id, index, startedAt, {
                id: index === 1 ? "spawn" : activity,
                runId,
                ...(registered && { registered }),
              });
              if (index === ordinal && cut === "task only") yield* execution.reopenTask;
              else if (index === ordinal && cut === "reopen") yield* execution.reopen;
              else if (index === ordinal && (cut === "active" || beforeRoot))
                yield* execution.startThrough(cut === "active" ? "active" : "before root");
              else yield* execution.start;
              return execution;
            });
          const original = yield* start(1);
          let registration = original;
          if (activity === "interacted") {
            yield* original.finish(yield* DateTime.now, "item", "original");
            yield* TestClock.adjust(1000);
            registration = yield* start(2);
          }
          const retainedAt = DateTime.add(yield* DateTime.now, { milliseconds: 40 });
          yield* registration.tool("retained", retainedAt);
          yield* registration.tool("monitor", retainedAt, { persistent: true });
          let previous = registration;
          for (let index = registrationIndex + 1; index <= ordinal; index++) {
            const prior = index === ordinal && priorStatus ? priorStatus : "completed";
            const at = yield* DateTime.now;
            if (index === ordinal && priorFailed) {
              yield* previous.tool("in turn", at);
              yield* previous.tool("failed command", DateTime.add(at, { milliseconds: 40 }));
            }
            yield* previous.finish(at, "item", prior === "completed" ? "prior" : null, prior);
            // At reopen only the new task and item exist. All child rows can still
            // describe earlier executions, even with identical rounded timestamps.
            if (
              repeat
                ? index < ordinal || ordinal === 2 || (mode === "run" && cut === "running")
                : !noTurn
            )
              yield* TestClock.adjust(1000);
            if (index < ordinal) previous = yield* start(index, registration.owner);
          }
          const next = yield* start(ordinal, registration.owner);
          if (status === "completed") yield* TestClock.adjust(1000);
          const completedAt = yield* DateTime.now;
          const answer = {
            result: status === "completed" ? "latest" : null,
            updatedAt: completedAt,
          };
          if (answer.result !== null) {
            yield* write(thread.id, {
              type: "subagent.updated",
              payload: { ...next.task, ...answer },
            });
            yield* write(thread.id, {
              type: "turn-item.updated",
              payload: { ...next.item, ...answer },
            });
          }
          if (evidence === "wrong root")
            yield* write(next.fork.id, {
              type: "node.updated",
              payload: { ...next.root, providerTurnId: previous.turn.id },
            });
          if (evidence === "missing terminal event" || evidence === "contradictory terminal") {
            // A projection can outlive the event needed to order a same-second end.
            const store = yield* ProjectionStore.ProjectionStoreV2;
            const threadId = next.fork.id;
            if (evidence === "contradictory terminal")
              yield* next.finish(completedAt, "turn", null, "interrupted");
            yield* store.apply({
              id: yield* ids.allocate.event({ threadId }),
              threadId,
              occurredAt: completedAt,
              type: "provider-turn.updated",
              payload: { ...next.turn, status, completedAt },
            });
            yield* store.apply({
              id: yield* ids.allocate.event({ threadId }),
              threadId,
              occurredAt: completedAt,
              type: "node.updated",
              payload: { ...next.root, status, completedAt },
            });
          } else if (status !== "running")
            yield* next.finish(completedAt, cut, answer.result, status);
          if (evidence === "replayed terminal")
            yield* write(previous.fork.id, {
              type: "provider-turn.updated",
              payload: { ...previous.turn, status: priorStatus, completedAt },
            });
          if (evidence === "wrong fork")
            yield* write(next.fork.id, {
              type: "provider-thread.updated",
              payload: { ...next.owner, forkedFrom: original.owner.forkedFrom },
            });
          if (evidence === "wrong provider")
            yield* write(next.fork.id, {
              type: "provider-thread.updated",
              payload: {
                ...next.owner,
                status: "active",
                forkedFrom: {
                  providerThreadId: ProviderThreadId.make("foreign"),
                  providerTurnId: registration.item.providerTurnId,
                },
              },
            });
          if (evidence === "wrong prior")
            yield* write(next.fork.id, {
              type: "node.updated",
              payload: {
                ...previous.root,
                status: priorStatus ?? "completed",
                completedAt: previous.task.startedAt,
                providerTurnId: next.turn.id,
              },
            });
          if (evidence === "wrong item turn" || evidence === "stale item")
            yield* write(thread.id, {
              type: "turn-item.updated",
              payload: {
                ...next.item,
                ...answer,
                providerTurnId: (repeat ? registration : previous).item.providerTurnId,
              },
            });
          yield* TestClock.adjust(100);
          const releasedAt = yield* DateTime.now;
          yield* close;
          const parent = yield* read(thread.id);
          const after = yield* read(next.fork.id);
          const task = parent.subagents.find((row) => row.id === next.task.id);
          const item = parent.turnItems.find((row) => row.id === next.item.id);
          const refused = noTurn || evidence !== "valid";
          const expected = refused ? "running" : status === "running" ? "interrupted" : status;
          const end = refused ? null : status === "running" ? releasedAt : completedAt;
          for (const row of cut === "task only" ? [task] : [task, item]) {
            assert.equal(row?.status, expected);
            assert.deepEqual(row?.completedAt, end);
          }
          if (cut === "task only") {
            assert.equal(item?.status, priorStatus);
            assert.deepEqual(item?.completedAt, previous.task.startedAt);
          }
          assert.equal(task?.result, answer.result);
          assert.equal(item?.type === "subagent" && item.result, answer.result);
          const node = parent.nodes.find((row) => row.id === next.node.id);
          const priorNode = cut !== "node" && cut !== "task" && cut !== "item";
          assert.equal(node?.providerTurnId, (priorNode ? previous : next).item.providerTurnId);
          assert.equal(node?.parentNodeId, (priorNode ? previous : next).task.parentNodeId);
          assert.equal(node?.status, priorNode ? (priorStatus ?? "completed") : status);
          assert.deepEqual(node?.completedAt, priorNode ? previous.task.startedAt : completedAt);
          if (activity === "interacted")
            assert.equal(
              parent.subagents.find((row) => row.id === original.task.id)?.result,
              "original",
            );
          assert.equal(parent.runs.at(-1)?.status, "queued");
          for (const row of [
            after.nodes.find((row) => row.id === previous.root.id),
            after.providerTurns.find((row) => row.id === previous.turn.id),
          ]) {
            assert.equal(row?.status, priorStatus ?? "completed");
            assert.deepEqual(row?.completedAt, previous.task.startedAt);
          }
          const root = after.nodes.find((row) => row.id === next.root.id);
          const turn = after.providerTurns.find((row) => row.id === next.turn.id);
          if (noTurn || beforeRoot) assert.isUndefined(root);
          if (noTurn) assert.isUndefined(turn);
          const published = noTurn ? [] : beforeRoot ? [turn] : [root, turn];
          for (const row of published) {
            assert.equal(row?.status, refused ? status : expected);
            assert.deepEqual(
              row?.completedAt,
              refused ? (status === "running" ? null : completedAt) : end,
            );
          }
          // The registration can itself be the interrupted predecessor. Its
          // rounded end still bounds commands when the reopened task has no end.
          const registrationCompleted = registration !== previous || !priorFailed;
          for (const row of [
            after.turnItems.find((i) => i.title === "retained"),
            after.nodes.find((n) => n.nativeItemRef?.nativeId === "retained"),
            after.turnItems.find((i) => i.title === "monitor"),
            after.nodes.find((n) => n.nativeItemRef?.nativeId === "monitor"),
          ])
            assert.equal(
              row?.status,
              refused || !registrationCompleted ? "running" : "interrupted",
            );
          if (priorFailed) {
            for (const row of [
              after.turnItems.find((i) => i.title === "in turn"),
              after.nodes.find((n) => n.nativeItemRef?.nativeId === "in turn"),
            ])
              assert.equal(row?.status, refused ? "running" : "interrupted");
            for (const row of [
              after.turnItems.find((i) => i.title === "failed command"),
              after.nodes.find((n) => n.nativeItemRef?.nativeId === "failed command"),
            ])
              assert.equal(row?.status, "running");
          }
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
      }),
  );

  it.effect.each(["task", "item", "root", "other session", "other root"] as const)(
    "native prefix: Codex reopens a grandchild under the resumed child (%s)",
    (cut) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const { thread, first, child, agent, parentTurnId, now, write, read, close } =
            yield* openNativePrefix;
          yield* first.start;
          const prior = child(first.fork, "leaf", first.root.id, first.turn.id);
          yield* prior.start;
          yield* prior.finish(now);
          yield* first.finish(now);
          yield* TestClock.adjust(1000);
          const startedAt = yield* DateTime.now;
          const next = child(thread, "child", agent.parentNodeId, parentTurnId, 2, startedAt);
          yield* next.start;
          const leaf = child(first.fork, "leaf", next.root.id, next.turn.id, 2, startedAt);
          if (cut === "task" || cut === "item") {
            yield* write(first.fork.id, { type: "subagent.updated", payload: leaf.task });
            if (cut === "item")
              yield* write(first.fork.id, { type: "turn-item.updated", payload: leaf.item });
          } else yield* leaf.start;
          if (cut === "other session")
            yield* write(leaf.fork.id, {
              type: "provider-thread.updated",
              payload: { ...leaf.owner, providerSessionId: ProviderSessionId.make("replacement") },
            });
          if (cut === "other root")
            yield* write(first.fork.id, {
              type: "node.updated",
              payload: {
                ...prior.node,
                rootNodeId: NodeId.make("another"),
                status: "completed",
                completedAt: now,
              },
            });
          yield* close;
          const parent = yield* read(thread.id);
          const middle = yield* read(first.fork.id);
          const last = yield* read(leaf.fork.id);
          const expected = cut.startsWith("other") ? "running" : "interrupted";
          assert.equal(parent.subagents[0]?.status, "interrupted");
          assert.equal(middle.subagents[0]?.status, expected);
          assert.equal(middle.turnItems[0]?.status, cut === "task" ? "completed" : expected);
          const previousNode = middle.nodes.find((n) => n.id === prior.node.id);
          assert.equal(previousNode?.status, "completed");
          assert.deepEqual(previousNode?.completedAt, now);
          assert.equal(previousNode?.parentNodeId, first.root.id);
          assert.equal(last.nodes.find((n) => n.id === prior.root.id)?.status, "completed");
          assert.equal(last.providerTurns.find((t) => t.id === prior.turn.id)?.status, "completed");
          if (cut !== "task" && cut !== "item") {
            assert.equal(last.nodes.find((n) => n.id === leaf.root.id)?.status, expected);
            assert.equal(last.providerTurns.find((t) => t.id === leaf.turn.id)?.status, expected);
          }
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
      }),
  );

  it.effect.each(["task", "reopen", "replay", "replay only", "turn", "root"] as const)(
    "native prefix: a same-second Codex resume does not inherit the previous answer (%s)",
    (cut) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const { thread, first, child, agent, parentTurnId, now, write, read, close } =
            yield* openNativePrefix;
          yield* first.start;
          const retainedAt = DateTime.add(now, { milliseconds: 40 });
          yield* first.tool("command", retainedAt);
          yield* first.tool("monitor", retainedAt, { persistent: true });
          if (cut === "replay only") {
            // The first terminal event was pruned. The old start still precedes
            // the reopen even though the only retained end comes after it.
            const end = { status: "completed", completedAt: now } as const;
            yield* write(first.fork.id, {
              type: "node.updated",
              payload: { ...first.root, ...end },
            });
            yield* write(thread.id, { type: "node.updated", payload: { ...first.node, ...end } });
            yield* write(thread.id, {
              type: "subagent.updated",
              payload: { ...first.task, ...end },
            });
            yield* write(thread.id, {
              type: "turn-item.updated",
              payload: { ...first.item, ...end },
            });
          } else yield* first.finish(now);
          const next = child(thread, "child", agent.parentNodeId, parentTurnId, 2, now);
          if (cut === "root") yield* next.start;
          else if (cut === "reopen" || cut === "replay" || cut === "replay only") {
            yield* next.reopen;
            if (cut !== "reopen")
              yield* write(first.fork.id, {
                type: "provider-turn.updated",
                payload: { ...first.turn, status: "completed", completedAt: now },
              });
          } else {
            yield* write(thread.id, { type: "subagent.updated", payload: next.task });
            if (cut === "turn") {
              yield* write(thread.id, { type: "turn-item.updated", payload: next.item });
              yield* write(first.fork.id, {
                type: "provider-thread.updated",
                payload: { ...next.owner, status: "active" },
              });
              yield* write(first.fork.id, { type: "provider-turn.updated", payload: next.turn });
            }
          }
          yield* TestClock.adjust(50);
          yield* close;
          const parent = yield* read(thread.id);
          const after = yield* read(first.fork.id);
          const expected = cut === "replay only" ? "running" : "interrupted";
          assert.equal(parent.subagents[0]?.status, expected);
          assert.deepEqual(
            parent.subagents[0]?.completedAt,
            expected === "running" ? null : yield* DateTime.now,
          );
          assert.equal(
            parent.turnItems.find((i) => i.id === next.item.id)?.status,
            cut === "task" ? "completed" : expected,
          );
          assert.equal(parent.nodes.find((n) => n.id === first.node.id)?.status, "completed");
          assert.equal(after.nodes.find((n) => n.id === first.root.id)?.status, "completed");
          assert.equal(
            after.providerTurns.find((t) => t.id === first.turn.id)?.status,
            "completed",
          );
          for (const name of ["command", "monitor"]) {
            assert.equal(after.turnItems.find((i) => i.title === name)?.status, expected);
            assert.equal(
              after.nodes.find((n) => n.nativeItemRef?.nativeId === name)?.status,
              expected,
            );
          }
          if (cut === "turn" || cut === "root")
            assert.equal(
              after.providerTurns.find((t) => t.id === next.turn.id)?.status,
              "interrupted",
            );
          else assert.isUndefined(after.providerTurns.find((t) => t.id === next.turn.id));
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
      }),
  );

  it.effect.each(["task", "item", "active", "before root", "root", "replacement"] as const)(
    "native prefix: Codex retains tools across a later reopen under the original parent (%s)",
    (cut) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        let finalize = Effect.void;
        yield* Effect.gen(function* () {
          const { thread, first, child, agent, parentTurnId, write, read, close } =
            yield* openNativePrefix;
          yield* first.start;
          yield* TestClock.adjust(1000);
          const completedAt = yield* DateTime.now;
          yield* TestClock.adjust(40);
          const at = yield* DateTime.now;
          const command = yield* first.tool("command", at);
          const monitor = yield* first.tool("monitor", at, { persistent: true });
          yield* first.finish(completedAt, "item", "prior answer");
          yield* TestClock.adjust(960);
          const next = child(
            thread,
            "child",
            agent.parentNodeId,
            parentTurnId,
            2,
            yield* DateTime.now,
          );
          if (cut === "task") yield* next.reopenTask;
          else if (cut === "item" || cut === "replacement") yield* next.reopen;
          else yield* next.startThrough(cut);
          if (cut === "replacement")
            finalize = write(first.fork.id, {
              type: "provider-thread.updated",
              payload: { ...first.owner, providerSessionId: ProviderSessionId.make("replacement") },
            }).pipe(Effect.orDie);
          yield* TestClock.adjust(100);
          const releasedAt = yield* DateTime.now;
          yield* close;
          const parent = yield* read(thread.id);
          const after = yield* read(first.fork.id);
          const expected = cut === "replacement" ? "running" : "interrupted";
          const task = parent.subagents.find((row) => row.id === next.task.id);
          assert.equal(task?.status, expected);
          assert.isNull(task?.result);
          assert.equal(
            parent.turnItems.find((i) => i.id === next.item.id)?.status,
            cut === "task" ? "completed" : expected,
          );
          for (const row of [
            parent.nodes.find((n) => n.id === first.node.id),
            after.nodes.find((n) => n.id === first.root.id),
            after.providerTurns.find((t) => t.id === first.turn.id),
          ]) {
            assert.equal(row?.status, "completed");
            assert.deepEqual(row?.completedAt, completedAt);
          }
          for (const { node, item } of [command, monitor]) {
            for (const row of [
              after.nodes.find((n) => n.id === node.id),
              after.turnItems.find((i) => i.id === item.id),
            ]) {
              assert.equal(row?.status, expected, item.type);
              assert.deepEqual(row?.completedAt, cut === "replacement" ? null : releasedAt);
            }
          }
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              beforeOpen: () => Effect.addFinalizer(() => finalize),
            }),
          ),
        );
      }),
  );

  it.effect("native prefix: only exact retained pairs can cross the Codex tool cutoff", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const { first, write, read, close, now } = yield* openNativePrefix;
        yield* first.start;
        const at = DateTime.add(now, { milliseconds: 40 });
        const persistent = { persistent: true };
        const childId = first.fork.id;
        const ordinary = yield* first.tool("ordinary", now, {});
        const monitor = yield* first.tool("monitor", at, persistent);
        const completed = yield* first.tool("finished", at, persistent);
        const foreign = yield* first.tool("foreign", at, persistent);
        const stale = yield* first.tool("stale", at);
        const unpaired = yield* first.tool("unpaired", at, persistent);
        const reused = yield* first.tool("reused", at);
        const invalid = [
          yield* first.tool("nonpersistent", at, { persistent: "true" }),
          yield* first.tool("missing flag", at, {}),
          yield* first.tool("after release", DateTime.add(now, { milliseconds: 101 }), persistent),
          foreign,
          stale,
          unpaired,
          reused,
        ];
        yield* write(childId, {
          type: "turn-item.updated",
          payload: { ...foreign.item, providerThreadId: ProviderThreadId.make("other") },
        });
        yield* write(childId, {
          type: "turn-item.updated",
          payload: { ...stale.item, startedAt: DateTime.add(at, { milliseconds: 1 }) },
        });
        yield* write(childId, {
          type: "turn-item.updated",
          payload: { ...unpaired.item, nodeId: null },
        });
        const nativeItemRef = { ...reused.node.nativeItemRef, nativeId: "different" };
        yield* write(childId, { type: "node.updated", payload: { ...reused.node, nativeItemRef } });
        yield* write(childId, {
          type: "turn-item.updated",
          payload: { ...reused.item, nativeItemRef },
        });
        yield* first.finish(now);
        const end = { status: "completed", completedAt: at } as const;
        yield* write(childId, { type: "node.updated", payload: { ...completed.node, ...end } });
        yield* write(childId, {
          type: "turn-item.updated",
          payload: { ...completed.item, ...end },
        });
        yield* TestClock.adjust(100);
        yield* close;
        const after = yield* read(childId);
        const check = ({ node, item }: typeof monitor, status: string) => {
          assert.equal(after.nodes.find((row) => row.id === node.id)?.status, status, item.title);
          assert.equal(
            after.turnItems.find((row) => row.id === item.id)?.status,
            status,
            item.title,
          );
        };
        check(ordinary, "interrupted");
        check(monitor, "interrupted");
        check(completed, "completed");
        for (const pair of invalid) check(pair, "running");
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }),
  );

  it.effect.each([
    "single",
    "reopened",
    "same start",
    "failed",
    "interrupted",
    "mismatched root",
  ] as const)(
    "native prefix: only the completed Codex turn's same-second background command ends (%s)",
    (history) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const { first, write, read, close, child, thread, agent, parentTurnId } =
            yield* openNativePrefix;
          yield* first.start;
          if (history !== "same start") yield* TestClock.adjust(1000);
          const completedAt = yield* DateTime.now;
          const cases = [
            ["command", history === "single" ? 830 : 100],
            ["next second", 1000],
            ["other turn", 300],
            ["after release", history === "single" ? 1500 : 700],
            ["wrong item", 40],
          ] as const;
          for (const [name, ms] of cases) {
            const startedAt = DateTime.add(completedAt, { milliseconds: ms });
            yield* first.tool(name, startedAt);
          }
          yield* first.finish(completedAt);
          const successorStatus =
            history === "failed" || history === "interrupted" ? history : "completed";
          const second = child(thread, "child", agent.parentNodeId, parentTurnId, 2, completedAt);
          if (history !== "single") {
            yield* second.start;
            yield* second.finish(completedAt, "item", "successor", successorStatus);
            if (history === "mismatched root")
              yield* write(first.fork.id, {
                type: "node.updated",
                payload: {
                  ...first.root,
                  status: "completed",
                  completedAt,
                  providerTurnId: second.turn.id,
                },
              });
          }
          // A separate later turn in this projection must not mask the completed one
          // or inherit its outcome, even if its native task reference is identical.
          const later = child(
            thread,
            "child",
            agent.parentNodeId,
            parentTurnId,
            history === "single" ? 2 : 3,
            DateTime.add(completedAt, { seconds: 1 }),
          );
          yield* write(first.fork.id, { type: "provider-turn.updated", payload: later.turn });
          yield* write(first.fork.id, { type: "node.updated", payload: later.root });
          yield* TestClock.adjust(history === "single" ? 1200 : 600);
          yield* close;
          const after = yield* read(first.fork.id);
          for (const [name] of cases) {
            const expected =
              name === "command" && history !== "mismatched root" ? "interrupted" : "running";
            assert.equal(after.turnItems.find((i) => i.title === name)?.status, expected, name);
            assert.equal(
              after.nodes.find((n) => n.nativeItemRef?.nativeId === name)?.status,
              expected,
              name,
            );
          }
          assert.equal(after.providerTurns[0]?.status, "completed");
          assert.equal(after.providerTurns.find((t) => t.id === later.turn.id)?.status, "running");
          assert.equal(after.nodes.find((n) => n.id === later.root.id)?.status, "running");
          assert.deepEqual(
            after.nodes.find((n) => n.id === first.root.id)?.completedAt,
            completedAt,
          );
          if (history !== "single") {
            const parent = yield* read(thread.id);
            const task = parent.subagents.find((row) => row.id === second.task.id);
            const item = parent.turnItems.find((row) => row.id === second.item.id);
            for (const row of [
              task,
              item,
              parent.nodes.find((n) => n.id === second.node.id),
              after.nodes.find((n) => n.id === second.root.id),
              after.providerTurns.find((t) => t.id === second.turn.id),
            ]) {
              assert.equal(row?.status, successorStatus);
              assert.deepEqual(row?.completedAt, completedAt);
            }
            assert.equal(task?.result, "successor");
            assert.equal(item?.type === "subagent" && item.result, "successor");
          }
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
      }),
  );

  const seedCodexDescendants = (
    thread: OrchestrationV2AppThread,
    providerSessionId: ProviderSessionId,
    root: OrchestrationV2ExecutionNode,
    agent: OrchestrationV2Subagent,
    now: DateTime.Utc,
  ) =>
    Effect.gen(function* () {
      const ids = yield* IdAllocator.IdAllocatorV2;
      const sink = yield* EventSink.EventSinkV2;
      const scope = { threadId: thread.id, occurredAt: now };
      const driver = CODEX_DRIVER;

      yield* sink.write({
        events: [
          { ...scope, type: "node.updated", id: yield* ids.allocate.event(scope), payload: root },
          {
            ...scope,
            type: "provider-turn.updated",
            id: yield* ids.allocate.event(scope),
            payload: {
              id: root.providerTurnId!,
              providerThreadId: root.providerThreadId!,
              nodeId: root.id,
              runAttemptId: null,
              nativeTurnRef: { driver, nativeId: "child-turn", strength: "strong" },
              ordinal: 1,
              status: root.status === "completed" ? "completed" : "running",
              startedAt: now,
              completedAt: root.completedAt,
            },
          },
        ],
      });
      for (const title of ["owned", "replacement", "app-owned", "unrelated root"]) {
        const childThreadId = ThreadId.make("grandchild-" + title);
        const provider = makeProviderThread({
          idAllocator: ids,
          threadId: childThreadId,
          providerSessionId:
            title === "replacement" ? ProviderSessionId.make("other") : providerSessionId,
          nativeThreadId: title,
          now,
        });
        const id = NodeId.make("node-" + title);
        const childRoot = NodeId.make("root-" + title);
        const parentNodeId = title === "unrelated root" ? NodeId.make("different-root") : root.id;
        const nativeTaskRef = { driver, nativeId: title, strength: "strong" } as const;
        const task = {
          ...agent,
          id,
          title,
          threadId: thread.id,
          runId: null,
          parentNodeId,
          nativeTaskRef,
          childThreadId,
          providerThreadId: provider.id,
          origin: title === "app-owned" ? ("app_owned" as const) : ("provider_native" as const),
        };
        const childScope = { threadId: childThreadId, occurredAt: now };
        const base = {
          ...root,
          nativeItemRef: nativeTaskRef,
          providerThreadId: provider.id,
          status: "running",
          completedAt: null,
        } as const;
        yield* sink.write({
          events: [
            {
              ...childScope,
              id: yield* ids.allocate.event(childScope),
              type: "thread.created",
              payload: makeSubagentChildThread({
                parentThread: thread,
                childThreadId,
                parentNodeId: id,
                activeProviderThreadId: provider.id,
                providerInstanceId: agent.providerInstanceId,
                modelSelection,
                title,
                now,
                createdBy: "agent",
                creationSource: "provider",
              }),
            },
            {
              ...scope,
              id: yield* ids.allocate.event(scope),
              type: "node.updated",
              payload: { ...base, kind: "subagent", id, parentNodeId, rootNodeId: parentNodeId },
            },
            {
              ...childScope,
              id: yield* ids.allocate.event(childScope),
              type: "node.updated",
              payload: {
                ...base,
                threadId: childThreadId,
                id: childRoot,
                rootNodeId: childRoot,
                providerTurnId: null,
              },
            },
            {
              ...childScope,
              id: yield* ids.allocate.event(childScope),
              type: "provider-thread.updated",
              payload: provider,
            },
            {
              ...scope,
              id: yield* ids.allocate.event(scope),
              type: "subagent.updated",
              payload: task,
            },
            {
              ...scope,
              id: yield* ids.allocate.event(scope),
              type: "turn-item.updated",
              payload: {
                id: ids.derive.turnItemFromProviderItem({ driver, nativeItemId: title }),
                threadId: thread.id,
                runId: null,
                nodeId: id,
                providerThreadId: provider.id,
                providerTurnId: root.providerTurnId,
                nativeItemRef: nativeTaskRef,
                parentItemId: null,
                ordinal: 102,
                status: "running",
                title,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                type: "subagent",
                subagentId: id,
                origin: task.origin,
                driver,
                providerInstanceId: task.providerInstanceId,
                childThreadId,
                prompt: task.prompt,
                result: null,
              },
            },
          ],
        });
      }
    });

  const workflowMembers = [
    "running",
    "completed",
    "queued",
    "app-owned",
    "replacement",
    "different-root",
    "later",
    "unlisted",
    "coordinator-completed",
    "coordinator-failed",
    "node-completed",
    "leaf-completed",
    "starting",
    "starting-wrong-root",
    "starting-wrong-member",
    "starting-queued",
  ] as const;
  const nativeWorkflow = workflowMembers.map((label, index) => ({
    index,
    label,
    state: label === "completed" || label === "queued" ? label : ("running" as const),
    childThreadId: ThreadId.make(`member-${index}`),
  }));

  // Claude projects each workflow member on the coordinator transcript without a run or item.
  const seedWorkflowMembers = (
    childThread: OrchestrationV2AppThread,
    root: OrchestrationV2ExecutionNode,
    agent: OrchestrationV2Subagent,
    driver: ProviderDriverKind,
    now: DateTime.Utc,
  ) =>
    Effect.gen(function* () {
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const sink = yield* EventSink.EventSinkV2;
      const childThreadId = childThread.id;
      for (const member of nativeWorkflow) {
        const nativeId = `${childThreadId}:agent:${member.index}`;
        const ref = { driver, nativeId, strength: "strong" } as const;
        const id = idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId: nativeId });
        const memberRootId = NodeId.make(`root-${member.index}`);
        const status = member.state === "queued" ? "pending" : member.state;
        const startedAt =
          member.label === "later"
            ? DateTime.add(now, { hours: 1 })
            : status === "pending"
              ? null
              : now;
        const completedAt = status === "completed" ? now : null;
        const starting = member.label.startsWith("starting");
        const node = { ...root, status, startedAt, completedAt, nativeItemRef: ref } as const;
        // The coordinator publishes its snapshot, then each member node, leaf root and task.
        const terminalNode = { ...node, status: "completed", completedAt: now } as const;
        const nodeWritten = member.label === "node-completed" || member.label === "leaf-completed";
        const memberThread = makeSubagentChildThread({
          parentThread: childThread,
          childThreadId: member.childThreadId,
          parentNodeId: id,
          activeProviderThreadId:
            member.label === "replacement" ? ProviderThreadId.make("replacement") : null,
          providerInstanceId: agent.providerInstanceId,
          modelSelection,
          title: member.label,
          now,
          createdBy: "agent",
          creationSource: "provider",
        });
        yield* sink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: memberThread.id }),
              type: "thread.created",
              threadId: memberThread.id,
              occurredAt: now,
              payload: memberThread,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
              type: "node.updated",
              threadId: childThreadId,
              nodeId: id,
              occurredAt: now,
              payload: {
                ...(nodeWritten ? terminalNode : node),
                id,
                parentNodeId: root.id,
                kind: "subagent",
              },
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: memberThread.id }),
              type: "node.updated",
              threadId: memberThread.id,
              nodeId: memberRootId,
              occurredAt: now,
              payload: {
                ...(member.label === "leaf-completed" ? terminalNode : node),
                threadId: memberThread.id,
                id: memberRootId,
                rootNodeId: memberRootId,
                nativeItemRef: member.label === "different-root" ? root.nativeItemRef : ref,
                startedAt:
                  member.label === "starting-wrong-root"
                    ? DateTime.add(now, { milliseconds: 1 })
                    : startedAt,
              },
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
              type: "subagent.updated",
              threadId: childThreadId,
              occurredAt: now,
              payload: {
                ...agent,
                id,
                driver,
                threadId: childThreadId,
                runId: null,
                parentNodeId: root.id,
                origin: member.label === "app-owned" ? "app_owned" : "provider_native",
                childThreadId: memberThread.id,
                nativeTaskRef: ref,
                status: starting ? "pending" : status,
                startedAt: starting ? null : startedAt,
                completedAt,
                result: status === "completed" ? "done" : null,
              },
            },
          ],
        });
      }
    });

  it.effect.each([
    { driver: "codex", owner: "original" },
    { driver: "codex", owner: "replacement" },
    { driver: "claudeAgent", owner: "original" },
    { driver: "cursor", owner: "original" },
    { driver: "muse", owner: "original" },
    { driver: "muse", owner: "replacement" },
    { driver: "muse", owner: "another task" },
    { driver: "muse", owner: "rebound node" },
    { driver: "claudeAgent", owner: "replacement" },
    { driver: "cursor", owner: "another task" },
    { driver: "claudeAgent", owner: "original", terminal: "completed" },
    { driver: "claudeAgent", owner: "original", terminal: "failed" },
    { driver: "claudeAgent", owner: "replacement", terminal: "completed" },
    { driver: "claudeAgent", owner: "newer item", terminal: "completed" },
    { driver: "claudeAgent", owner: "original", workflow: true },
    { driver: "claudeAgent", owner: "original", gap: "before root" },
    { driver: "claudeAgent", owner: "another task", gap: "before root" },
    { driver: "claudeAgent", owner: "replacement", gap: "before root" },
    { driver: "claudeAgent", owner: "wrong ref", gap: "before root" },
    { driver: "muse", owner: "original", gap: "revealed agent" },
    { driver: "muse", owner: "original", gap: "revealed child" },
    { driver: "muse", owner: "original", gap: "updated node" },
    { driver: "muse", owner: "other child", gap: "revealed child" },
    { driver: "muse", owner: "other turn", gap: "revealed child" },
    { driver: "muse", owner: "newer item", gap: "revealed child" },
    { driver: "codex", owner: "original", gap: "reopened task" },
    { driver: "codex", owner: "original", gap: "reopened turn" },
    { driver: "codex", owner: "original", tree: true },
    { driver: "codex", owner: "original", tree: true, terminal: "completed" },
    { driver: "codex", owner: "replacement", tree: true },
    { driver: "codex", owner: "original", gap: "reopened item" },
    { driver: "codex", owner: "replacement", gap: "reopened item" },
    { driver: "codex", owner: "active node", gap: "reopened item" },
    { driver: "codex", owner: "newer node", gap: "reopened item" },
  ] as const)(
    "native close only settles a completed root's child on its original session %j",
    (scenario) =>
      Effect.gen(function* () {
        const { driver: kind, owner } = scenario;
        const terminal = "terminal" in scenario ? scenario.terminal : undefined;
        const gap = "gap" in scenario ? scenario.gap : undefined;
        const previousRoot = gap === "reopened task" || gap === "reopened turn";
        const reopened = previousRoot || gap === "reopened item";
        const priorMuse = kind === "muse" && gap !== undefined;
        const beforeRoot = gap === "before root";
        const tree = "tree" in scenario;
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const sink = yield* EventSink.EventSinkV2;
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const {
            threadId,
            providerSessionId,
            providerThreads,
            writeProviderThread,
            writeToolCall,
            nativeSubagentStatus,
          } = yield* openSessionWithBackgroundCommand(`native-child-${owner}`);
          const now = yield* DateTime.now;
          const driver = ProviderDriverKind.make(kind);
          const transcript = kind !== "codex";
          const { thread, subagents } = yield* store.getThreadRecords(threadId, ["subagents"]);
          const agent = subagents[0]!;
          const nativeTaskRef = {
            driver,
            nativeId: "background-agent",
            strength: "strong",
          } as const;
          if (transcript) {
            yield* writeProviderThread({ ...providerThreads[0]!, driver });
          }
          const runId = yield* seedBackgroundRuns(threadId, providerThreads[0]!.id);
          const childThreadId = ThreadId.make("native-child");
          const child = makeProviderThread({
            idAllocator,
            threadId: childThreadId,
            providerSessionId,
            nativeThreadId: "child",
            now,
          });
          const childNodeId = NodeId.make("native-child-root");
          const childProviderId = transcript ? null : child.id;
          const members = "workflow" in scenario ? nativeWorkflow : [];
          const prior = DateTime.subtract(now, { seconds: 1 });
          const previousRunId = idAllocator.derive.run({ threadId, ordinal: 0 });
          const oldRef = { ...nativeTaskRef, nativeId: "before-reveal" };
          const parentTurnId = ProviderTurnId.make("parent-turn");
          const childId = gap === "revealed agent" ? null : childThreadId;
          const task = {
            ...agent,
            driver,
            nativeTaskRef,
            childThreadId: childId,
            providerThreadId: kind === "muse" ? providerThreads[0]!.id : childProviderId,
            ...(members.length === 0
              ? {}
              : {
                  workflow: {
                    phases: [],
                    agents: members
                      .filter((member) => member.label !== "unlisted")
                      .map((member) =>
                        member.label.startsWith("coordinator-") ||
                        member.label.endsWith("-completed")
                          ? {
                              ...member,
                              state:
                                member.label === "coordinator-failed"
                                  ? ("failed" as const)
                                  : ("completed" as const),
                              startedAt: DateTime.toEpochMillis(now),
                              completedAt: DateTime.toEpochMillis(now),
                              result: "recorded by coordinator",
                            }
                          : member.label.startsWith("starting")
                            ? {
                                ...member,
                                state:
                                  member.label === "starting-queued"
                                    ? ("queued" as const)
                                    : ("running" as const),
                                startedAt:
                                  DateTime.toEpochMillis(now) +
                                  (member.label === "starting-wrong-member" ? 1 : 0),
                              }
                            : member,
                      ),
                  },
                }),
          };
          const childThread = makeSubagentChildThread({
            parentThread: thread,
            childThreadId,
            parentNodeId: owner === "another task" ? NodeId.make("different-task") : agent.id,
            activeProviderThreadId: childProviderId,
            providerInstanceId: agent.providerInstanceId,
            modelSelection,
            title: "Child",
            now,
            createdBy: "agent",
            creationSource: "provider",
          });
          const root = {
            id: childNodeId,
            threadId: childThreadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: childNodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: false,
            providerThreadId: childProviderId,
            providerTurnId: tree ? ProviderTurnId.make("child-turn") : null,
            nativeItemRef: nativeTaskRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          } as const;
          yield* sink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
                type: "thread.created",
                threadId: childThreadId,
                occurredAt: now,
                payload: childThread,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "subagent.updated",
                threadId,
                occurredAt: now,
                payload: task,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "node.updated",
                threadId,
                nodeId: agent.id,
                occurredAt: now,
                payload: {
                  ...root,
                  id: agent.id,
                  threadId,
                  runId: reopened ? previousRunId : runId,
                  parentNodeId: reopened
                    ? idAllocator.derive.rootNode({ runId: previousRunId })
                    : agent.parentNodeId,
                  rootNodeId: reopened
                    ? idAllocator.derive.rootNode({ runId: previousRunId })
                    : agent.parentNodeId,
                  kind: "subagent",
                  startedAt: reopened ? prior : now,
                  providerTurnId: parentTurnId,
                  nativeItemRef:
                    owner === "wrong ref" || (priorMuse && gap !== "updated node")
                      ? oldRef
                      : nativeTaskRef,
                  providerThreadId:
                    owner === "rebound node"
                      ? providerThreads[1]!.id
                      : (childProviderId ?? providerThreads[0]!.id),
                  status:
                    reopened && owner !== "active node" ? "completed" : (terminal ?? "running"),
                  completedAt:
                    owner === "newer node"
                      ? DateTime.add(now, { milliseconds: 1 })
                      : reopened && owner !== "active node"
                        ? prior
                        : terminal === undefined
                          ? null
                          : now,
                },
              },
              ...(beforeRoot || childId === null
                ? []
                : [
                    {
                      id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
                      type: "node.updated" as const,
                      threadId: childThreadId,
                      nodeId: childNodeId,
                      occurredAt: now,
                      payload: previousRoot
                        ? {
                            ...root,
                            status: "completed" as const,
                            startedAt: prior,
                            completedAt: prior,
                          }
                        : root,
                    },
                  ]),
            ],
          });
          if (!transcript || owner === "replacement") {
            yield* sink.write({
              events: [
                {
                  id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
                  type: "provider-thread.updated",
                  threadId: childThreadId,
                  occurredAt: now,
                  payload: {
                    ...child,
                    driver,
                    providerSessionId:
                      owner === "replacement"
                        ? ProviderSessionId.make("replacement")
                        : providerSessionId,
                  },
                },
              ],
            });
          }
          if (tree)
            yield* seedCodexDescendants(
              childThread,
              providerSessionId,
              terminal === undefined ? root : { ...root, status: terminal, completedAt: now },
              task,
              now,
            );
          if ((transcript && !beforeRoot && childId !== null) || tree) {
            // Tools have a separate runless node below the child root.
            const nodeId = NodeId.make("native-child-tool");
            const nativeItemRef = { ...nativeTaskRef, nativeId: "child-tool" };
            const scope = { threadId: childThreadId, nodeId, driver, occurredAt: now };
            yield* sink.write({
              events: [
                {
                  ...scope,
                  id: yield* idAllocator.allocate.event(scope),
                  type: "node.updated",
                  payload: {
                    ...root,
                    id: nodeId,
                    parentNodeId: childNodeId,
                    kind: "tool_call",
                    nativeItemRef,
                  },
                },
                {
                  ...scope,
                  id: yield* idAllocator.allocate.event(scope),
                  type: "turn-item.updated",
                  payload: {
                    id: idAllocator.derive.turnItemFromProviderItem({
                      driver,
                      nativeItemId: nativeItemRef.nativeId,
                    }),
                    threadId: childThreadId,
                    runId: null,
                    nodeId,
                    providerThreadId: childProviderId,
                    providerTurnId: root.providerTurnId,
                    nativeItemRef,
                    parentItemId: null,
                    ordinal: 101,
                    status: "running",
                    title: null,
                    startedAt: now,
                    completedAt: null,
                    updatedAt: now,
                    type: "dynamic_tool",
                    toolName: "read",
                    input: {},
                  },
                },
              ],
            });
          }
          if (members.length > 0) yield* seedWorkflowMembers(childThread, root, agent, driver, now);
          const itemId = idAllocator.derive.turnItemFromProviderItem({
            driver,
            nativeItemId: "native-child-item",
          });
          const itemWritten = !beforeRoot && gap !== "reopened task" && !(tree && terminal);
          if (itemWritten)
            yield* writeToolCall({
              id: itemId,
              threadId,
              runId,
              nodeId: agent.id,
              providerThreadId: reopened || tree ? child.id : providerThreads[0]!.id,
              providerTurnId:
                owner === "other turn" ? ProviderTurnId.make("other-turn") : parentTurnId,
              nativeItemRef: priorMuse ? oldRef : nativeTaskRef,
              parentItemId: null,
              ordinal: 3,
              status: "running",
              title: null,
              startedAt: owner === "newer item" ? DateTime.add(now, { milliseconds: 50 }) : now,
              completedAt: null,
              updatedAt: now,
              type: "subagent",
              subagentId: agent.id,
              origin: "provider_native",
              driver,
              providerInstanceId: modelSelection.instanceId,
              childThreadId:
                owner === "other child" ? ThreadId.make("other-child") : priorMuse ? null : childId,
              prompt: agent.prompt,
              result: null,
            });
          if (gap === "reopened turn") {
            // Codex commits the runless turn before its node. Only the exact turn's
            // derived root can bridge that gap, even with the same start timestamp.
            for (const nativeTurnId of ["resumed", "other"]) {
              yield* sink.write({
                events: [
                  {
                    id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
                    type: "provider-turn.updated",
                    threadId: childThreadId,
                    occurredAt: now,
                    payload: {
                      id: idAllocator.derive.providerTurn({ driver, nativeTurnId }),
                      providerThreadId: child.id,
                      nodeId: idAllocator.derive.nodeFromProviderItem({
                        driver,
                        nativeItemId:
                          nativeTurnId === "resumed" ? "resumed:thread-root" : "unrelated",
                      }),
                      runAttemptId: null,
                      nativeTurnRef: { driver, nativeId: nativeTurnId, strength: "strong" },
                      ordinal: nativeTurnId === "resumed" ? 2 : 3,
                      status: "running",
                      startedAt: now,
                      completedAt: null,
                    },
                  },
                ],
              });
            }
          }
          if (terminal !== undefined) {
            // Claude emits the terminal task before the child root and parent item.
            yield* sink.write({
              events: [
                {
                  id: yield* idAllocator.allocate.event({ threadId }),
                  type: "subagent.updated",
                  threadId,
                  occurredAt: now,
                  payload: {
                    ...task,
                    status: terminal,
                    completedAt: now,
                    result: "native outcome",
                  },
                },
              ],
            });
            yield* TestClock.adjust(100);
          }
          if (members.length > 0 || gap !== undefined) yield* TestClock.adjust(100);
          yield* manager.close(providerSessionId);
          const expected = owner === "original" ? "interrupted" : "running";
          const taskStatus = owner === "original" ? (terminal ?? expected) : expected;
          const parent = yield* store.getThreadRecords(threadId, [
            "runs",
            "turnItems",
            "subagents",
            "nodes",
          ]);
          assert.deepStrictEqual(
            parent.runs.map((run) => run.status),
            ["completed", "queued"],
          );
          assert.equal(yield* nativeSubagentStatus, terminal ?? expected);
          const taskNode = parent.nodes.find((entry) => entry.id === agent.id);
          assert.equal(
            taskNode?.status,
            reopened && owner !== "active node" ? "completed" : (terminal ?? expected),
          );
          if (reopened && owner === "original") {
            assert.deepEqual(taskNode?.completedAt, prior);
            assert.equal(taskNode?.runId, previousRunId);
          }
          const item = parent.turnItems.find((item) => item.id === itemId);
          assert.equal(item?.status, itemWritten ? taskStatus : undefined);
          if (terminal !== undefined) {
            assert.equal(parent.subagents[0]?.result, "native outcome");
            assert.deepEqual(parent.subagents[0]?.completedAt, now);
          }
          if (terminal !== undefined && itemWritten) {
            assert.equal(
              item?.type === "subagent" && item.result,
              owner === "original" ? "native outcome" : null,
            );
            assert.deepEqual(item?.completedAt, owner === "original" ? now : null);
          }
          const after = yield* store.getThreadRecords(childThreadId, [
            "nodes",
            "turnItems",
            "subagents",
            "providerTurns",
          ]);
          if (gap === "reopened turn") {
            assert.deepStrictEqual(
              after.providerTurns.map((turn) => [turn.nativeTurnRef?.nativeId, turn.status]),
              [
                ["resumed", "interrupted"],
                ["other", "running"],
              ],
            );
          }
          if (tree) {
            assert.equal(after.providerTurns[0]?.status, taskStatus);
            assert.lengthOf(after.subagents, 4);
            for (const nested of after.subagents) {
              const status = nested.title === "owned" ? expected : "running";
              assert.equal(nested.status, status, nested.title ?? "");
              assert.equal(after.nodes.find((node) => node.id === nested.id)?.status, status);
              assert.equal(
                after.turnItems.find((item) => item.nodeId === nested.id)?.status,
                status,
              );
              const leaf = yield* store.getThreadRecords(nested.childThreadId!, ["nodes"]);
              assert.equal(leaf.nodes[0]?.status, status);
            }
          }
          for (const member of members) {
            const nested = after.subagents.find(
              (entry) => entry.childThreadId === member.childThreadId,
            );
            const recorded =
              member.label.startsWith("coordinator-") || member.label.endsWith("-completed");
            const expectedMember = recorded
              ? member.label === "coordinator-failed"
                ? "failed"
                : "completed"
              : member.label === "running" || member.label === "starting"
                ? "interrupted"
                : member.state === "queued"
                  ? "pending"
                  : member.state;
            const stillQueued = member.label.startsWith("starting-");
            assert.equal(nested?.status, stillQueued ? "pending" : expectedMember, member.label);
            if (member.label === "starting") assert.deepEqual(nested?.startedAt, now);
            assert.equal(
              nested?.result,
              recorded ? "recorded by coordinator" : member.state === "completed" ? "done" : null,
            );
            if (recorded) assert.deepEqual(nested?.completedAt, now);
            assert.equal(
              after.nodes.find((node) => node.id === nested?.id)?.status,
              expectedMember,
            );
            const leaf = yield* store.getThreadRecords(member.childThreadId, ["nodes"]);
            assert.equal(leaf.nodes[0]?.status, expectedMember, member.label);
          }
          if (beforeRoot || childId === null) {
            assert.isEmpty(after.nodes);
            assert.isEmpty(after.turnItems);
            return;
          }
          assert.deepStrictEqual(
            after.nodes.filter((node) => node.kind !== "subagent").map((node) => node.status),
            previousRoot
              ? ["completed"]
              : transcript || tree
                ? [taskStatus, expected]
                : [taskStatus],
          );
          assert.deepStrictEqual(
            after.turnItems
              .filter((item) => !tree || item.type !== "subagent")
              .map((item) => item.status),
            transcript || tree ? [expected] : [],
          );
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
      }),
  );

  it.effect("a native close leaves local and remote app-owned tasks on the same run alone", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sink = yield* EventSink.EventSinkV2;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const { threadId, providerSessionId, providerThreads } =
          yield* openSessionWithBackgroundCommand("native-close-delegations");
        yield* seedBackgroundRuns(threadId, providerThreads[0]!.id);
        const { subagents } = yield* store.getThreadRecords(threadId, ["subagents"]);
        const agent = subagents[0]!;
        for (const target of [
          { childThreadId: ThreadId.make("local-child") },
          {
            childThreadId: null,
            remoteChild: {
              environmentId: EnvironmentId.make("remote"),
              threadId: ThreadId.make("remote-child"),
              label: "Remote",
            },
          },
        ]) {
          yield* sink.write({
            events: [
              {
                id: yield* ids.allocate.event({ threadId }),
                type: "subagent.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: {
                  ...agent,
                  ...target,
                  id: NodeId.make(target.childThreadId ?? "remote-child"),
                  origin: "app_owned",
                  nativeTaskRef: null,
                },
              },
            ],
          });
        }
        yield* manager.close(providerSessionId);
        const after = yield* store.getThreadRecords(threadId, ["subagents"]);
        assert.equal(after.subagents.length, 3);
        for (const task of after.subagents) {
          assert.equal(task.status, task.id === agent.id ? "interrupted" : "running");
        }
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }),
  );

  it.effect("keeps unresolved Cursor shell evidence when a live session is released", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const { threadId, providerSessionId, providerThreads, writeProviderThread, rosters } =
          yield* openSessionWithBackgroundCommand("provider-session-manager-cursor-release");
        const runId = RunId.make("run:released-cursor-shell");
        const provider = providerThreads[0]!;
        yield* writeProviderThread({
          ...provider,
          driver: ProviderDriverKind.make("cursor"),
          pendingBackgroundTasks: [{ ...provider.pendingBackgroundTasks[0]!, runId }],
        });

        yield* manager.close(providerSessionId);

        assert.deepStrictEqual(yield* rosters, [[], ["dev-server"]]);
        const projection = yield* projectionStore.getThreadProjection(threadId);
        const released = projection.providerThreads.find(({ id }) => id === provider.id);
        assert.deepStrictEqual(released?.unconfirmedBackgroundTasks, [
          { taskId: "dev-server", runId },
        ]);
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, capabilities: ExclusiveCapabilities }),
        ),
      );
    }),
  );

  it.effect.each(["a runtime whose tasks can outlive it", "server shutdown"] as const)(
    "ProviderSessionManagerV2 keeps the background work after the release of %s",
    (release) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const effect = Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const { providerSessionId, rosters, toolCalls } = yield* openSessionWithBackgroundCommand(
            "provider-session-manager-outliving-roster",
          );

          yield* release === "server shutdown"
            ? manager.release({ providerSessionId, reason: "server_shutdown" })
            : manager.close(providerSessionId);

          assert.deepStrictEqual(yield* rosters, [["dev-server"], ["dev-server"]]);
          assert.equal((yield* toolCalls).cutOff, "running");
        });

        yield* effect.pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              ...(release === "server shutdown" ? {} : { backgroundTasksEndWithProcess: false }),
            }),
          ),
        );
      }),
  );

  // regression: #40147 a provider process exit lost settled runs' background work with no note or wake
  it.effect.each(["stream failure", "detach", "query exit"] as const)(
    "ProviderSessionManagerV2 notes and wakes the run whose background work a %s cancels",
    (release) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const effect = Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const { threadId, providerSessionId, providerThreads, seededToolCalls } =
            yield* openSessionWithBackgroundCommand("provider-session-manager-exit-note");
          const now = yield* DateTime.now;
          const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
          const rootNodeId = idAllocator.derive.rootNode({ runId });
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "run.created",
                threadId,
                runId,
                nodeId: rootNodeId,
                driver: CODEX_DRIVER,
                occurredAt: now,
                payload: {
                  id: runId,
                  threadId,
                  ordinal: 1,
                  providerInstanceId: modelSelection.instanceId,
                  modelSelection,
                  providerThreadId: providerThreads[0]!.id,
                  userMessageId: MessageId.make("message:provider-session-manager-exit-note"),
                  rootNodeId,
                  activeAttemptId: null,
                  status: "completed",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: now,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
            ],
          });
          const afterSequence = yield* eventSink.latestSequence({ threadId });
          const expectedWork: Array<OrchestrationV2RestartCancelledBackgroundWork> = [
            {
              kind: "shell",
              label: "python3 -m http.server (id dev-server)",
              id: "dev-server",
            },
          ];
          if (release !== "query exit") {
            expectedWork.push({
              kind: "task",
              label: "mcp__t3-code__t3_worktree_handoff",
              id: seededToolCalls.cutOff.id,
            });
          }
          const continuation = outbox.get(`effect:restart-continuation:${runId}`);
          if (release === "detach") {
            yield* manager.detach({ providerSessionId, threadId, detail: "Workspace changed." });
            assert.isTrue(Option.isNone(yield* continuation));
          } else {
            const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
            if (release === "query exit") {
              yield* Queue.offer(queue, {
                type: "background_work.lost",
                driver: CODEX_DRIVER,
                threadId,
                providerThreadId: providerThreads[0]!.id,
                tasks: providerThreads[0]!.pendingBackgroundTasks,
              });
            } else {
              yield* Queue.end(queue);
            }
            yield* eventSink.stream({ threadId, afterSequence }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.background-work-cancelled" &&
                  event.payload.restartCancelledBackgroundWork.length === expectedWork.length,
              ),
              Stream.take(1),
              Stream.runDrain,
            );
            assert.deepStrictEqual(Option.getOrUndefined(yield* continuation)?.request, {
              type: "provider-runtime.continue",
              sourceRunId: runId,
              cause: "provider_exit",
            });
            if (release === "query exit") assert.isTrue(yield* manager.isLive(providerSessionId));
          }
          const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
          assert.deepStrictEqual(
            runs.find((run) => run.id === runId)?.restartCancelledBackgroundWork,
            release === "detach" ? undefined : expectedWork,
          );
        });

        yield* effect.pipe(
          Effect.provide(
            layerTest({ state, idleTimeoutMs: 60_000, capabilities: ExclusiveCapabilities }),
          ),
        );
      }),
  );

  it.effect("idle release clears only its roster even when liveness was checked", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sink = yield* EventSink.EventSinkV2;
        const { threadId, providerSessionId, providerThreads, rosters } =
          yield* openSessionWithBackgroundCommand("provider-session-manager-idle-roster");
        assert.deepEqual(yield* rosters, [["dev-server"], ["dev-server"]]);
        const afterSequence = yield* sink.latestSequence({ threadId });

        yield* TestClock.adjust(600);
        assert.isTrue(yield* manager.isLive(providerSessionId));
        yield* TestClock.adjust(400);
        yield* sink.stream({ threadId, afterSequence }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-thread.updated" &&
              event.payload.id === providerThreads[0]!.id &&
              event.payload.pendingBackgroundTasks?.length === 0,
          ),
          Stream.take(1),
          Stream.runDrain,
        );

        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.deepEqual(yield* rosters, [[], ["dev-server"]]);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
    }),
  );

  it.effect(
    "ProviderSessionManagerV2 does not idle-release a session that turns busy during the pending-work check",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const firstCheck = yield* Ref.make(true);
        const checkEntered = yield* Deferred.make<void>();
        const checkGate = yield* Deferred.make<void>();
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const projectId = yield* idAllocator.allocate.project({
            fixtureName: "provider-session-manager-busy-during-check",
          });
          const threadId = yield* idAllocator.allocate.thread({
            fixtureName: "provider-session-manager-busy-during-check",
            projectId,
          });
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
          });
          const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
          const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
          const rootNodeId = idAllocator.derive.rootNode({ runId });
          const providerTurnId = idAllocator.derive.providerTurn({
            driver: CODEX_DRIVER,
            nativeTurnId: "native-turn-busy-during-check",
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
          yield* runtime.events.pipe(Stream.runDrain, Effect.forkScoped);
          const appThread = (yield* projectionStore.getThreadProjection(threadId)).thread;

          yield* TestClock.adjust("1 second");
          yield* Deferred.await(checkEntered);

          const turnFiber = yield* startTestTurn(runtime, {
            ...makeTestAdmission().input,
            appThread,
            threadId,
            runId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId,
            rootNodeId,
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
              text: "hello",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          }).pipe(Effect.forkDetach);
          for (let i = 0; i < 10; i += 1) {
            yield* Effect.yieldNow;
          }
          yield* Deferred.succeed(checkGate, undefined);
          yield* Fiber.join(turnFiber);
          yield* Effect.yieldNow;

          assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
          assert.equal((yield* Ref.get(state)).closeCount, 0);

          const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
          assert.isDefined(queue);
          yield* Queue.offer(queue!, {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: providerThread.id,
            providerTurnId,
            runOrdinal: 1,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* TestClock.adjust("1 second");
          yield* Effect.yieldNow;
          assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
          assert.equal((yield* Ref.get(state)).closeCount, 1);
        });

        yield* effect.pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 1000,
              hasPendingBackgroundWork: Effect.uninterruptible(
                Effect.gen(function* () {
                  if (yield* Ref.getAndSet(firstCheck, false)) {
                    yield* Deferred.succeed(checkEntered, undefined);
                    yield* Deferred.await(checkGate);
                  }
                  return false;
                }),
              ),
            }),
          ),
        );
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 does not apply a stale idle pin to a replacement session",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const firstCheck = yield* Ref.make(true);
        const checkEntered = yield* Deferred.make<void>();
        const checkGate = yield* Deferred.make<void>();
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const threadId = yield* idAllocator.allocate.thread({
            fixtureName: "provider-session-manager-stale-pin",
            projectId: yield* idAllocator.allocate.project({
              fixtureName: "provider-session-manager-stale-pin",
            }),
          });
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

          yield* TestClock.adjust("1 second");
          yield* Deferred.await(checkEntered);

          const closeFiber = yield* manager
            .close(providerSessionId)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* TestClock.adjust(0);
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                manager.open({
                  ...makeTestAdmission().input,
                  threadId,
                  providerSessionId,
                  modelSelection,
                  runtimePolicy,
                }),
              ),
            ),
          );
          assert.equal((yield* Ref.get(state)).openCount, 1);

          yield* Deferred.succeed(checkGate, undefined);
          yield* Fiber.join(closeFiber);
          yield* TestClock.adjust(0);

          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          assert.equal((yield* Ref.get(state)).openCount, 2);
          assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
          assert.equal((yield* Ref.get(state)).closeCount, 1);

          yield* TestClock.adjust("1 second");
          yield* Effect.yieldNow;
          assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
          assert.equal((yield* Ref.get(state)).closeCount, 2);
        });

        yield* effect.pipe(
          Effect.ensuring(Deferred.succeed(checkGate, undefined)),
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 1000,
              maxIdlePinMs: 60_000,
              hasPendingBackgroundWork: Effect.uninterruptible(
                Effect.gen(function* () {
                  if (yield* Ref.getAndSet(firstCheck, false)) {
                    yield* Deferred.succeed(checkEntered, undefined);
                    yield* Deferred.await(checkGate);
                    return true;
                  }
                  return false;
                }),
              ),
            }),
          ),
        );
      }),
  );

  it.effect.each(["drain", "replace", "shutdown"] as const)(
    "ProviderSessionManagerV2 waits for terminal subscriber settlement before dead scope close (%s)",
    (mode) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        let starts = 0;
        const processing = yield* Deferred.make<void>();
        const finishProcessing = yield* Deferred.make<void>();
        const observerFinished = yield* Deferred.make<void>();
        const firstScopeClosed = yield* Deferred.make<void>();
        const lifecycleStates: Array<{ lifecycle: ProviderRuntimeLifecycle; generation?: string }> =
          [];
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const context = yield* Layer.buildWithScope(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            startTurn: Effect.sync(() => {
              starts++;
            }),
            beforeOpen: (input) =>
              Effect.gen(function* () {
                const lifecycle = input.runtimeLifecycle!;
                const opened: (typeof lifecycleStates)[number] = { lifecycle };
                lifecycleStates.push(opened);
                yield* Effect.addFinalizer(() =>
                  (opened.generation === undefined
                    ? Effect.void
                    : lifecycle.abandon(opened.generation).pipe(Effect.orDie)
                  ).pipe(
                    Effect.andThen(
                      lifecycleStates[0] === opened
                        ? Deferred.succeed(firstScopeClosed, undefined)
                        : Effect.void,
                    ),
                  ),
                );
              }),
          }),
          scope,
        );
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const ids = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make(`thread-subscriber-settlement-${mode}`);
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
          const original = lifecycleStates[0]!;
          original.generation = yield* original.lifecycle.reserve(threadId);
          const providerThread = yield* original.lifecycle.bind({
            providerThread: makeProviderThread({
              idAllocator: ids,
              threadId,
              providerSessionId,
              now,
            }),
            runtimeGeneration: original.generation,
            requested: requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
            observed: unobservedRuntimeIdentity(),
          });
          const originalBinding = runtimeBinding(providerThread, original.generation)!;
          const subscription = yield* runtime.subscribeEvents!();
          const observer = yield* runtime.subscribeEvents!();
          let processed = false;
          const consumer = yield* subscription.events.pipe(
            Stream.runForEach(() =>
              Deferred.succeed(processing, undefined).pipe(
                Effect.andThen(Deferred.await(finishProcessing)),
                Effect.andThen(
                  Effect.sync(() => {
                    processed = true;
                  }),
                ),
              ),
            ),
            Effect.exit,
            Effect.forkScoped,
          );
          yield* observer.events.pipe(
            Stream.runDrain,
            Effect.exit,
            Effect.andThen(Deferred.succeed(observerFinished, undefined)),
            Effect.forkScoped,
          );
          const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
          yield* Queue.offer(queue, {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: providerThread.id,
            providerTurnId: ProviderTurnId.make("settlement-turn"),
            runOrdinal: 1,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Deferred.await(processing);
          yield* Queue.end(queue);
          yield* Deferred.await(observerFinished);
          yield* Effect.yieldNow;
          assert.equal(yield* manager.isLive(providerSessionId), false);
          assert.equal(
            (yield* Ref.get(state)).closeCount,
            0,
            "scope must remain open while terminal processing is held",
          );
          assert.equal(
            (yield* store.getThreadProjection(threadId)).providerThreads[0]?.runtimeIdentity
              ?.runtimeGeneration,
            original.generation,
            "the terminal generation must remain bound until processing exits",
          );
          const lateSubscription = yield* runtime.subscribeEvents!();
          const lateResult = yield* lateSubscription.events.pipe(Stream.runDrain, Effect.exit);
          assert.equal(
            lateResult._tag,
            "Failure",
            "a removed runtime cannot admit an un-signaled subscriber",
          );
          yield* lateSubscription.close;
          yield* lateSubscription.close;
          if (mode === "shutdown") {
            yield* Scope.close(scope, Exit.void);
            assert.equal((yield* Ref.get(state)).closeCount, 1);
            assert.equal(processed, false);
            yield* Fiber.interrupt(consumer);
            return;
          }
          let replacementGeneration: string | undefined;
          let replacement: ProviderAdapter.ProviderAdapterSessionRuntime | undefined;
          if (mode === "replace") {
            assert.isTrue(
              Exit.isFailure(
                yield* Effect.exit(
                  manager.open({
                    ...makeTestAdmission().input,
                    threadId,
                    providerSessionId,
                    modelSelection,
                    runtimePolicy,
                  }),
                ),
              ),
            );
            assert.equal((yield* Ref.get(state)).openCount, 1);
          }
          yield* Deferred.succeed(finishProcessing, undefined);
          yield* Fiber.join(consumer);
          yield* Deferred.await(firstScopeClosed);
          yield* manager.close(providerSessionId);
          assert.equal(processed, true);
          assert.equal((yield* Ref.get(state)).closeCount, 1);
          if (mode === "replace") {
            replacement = yield* manager.open({
              ...makeTestAdmission().input,
              threadId,
              providerSessionId,
              modelSelection,
              runtimePolicy,
            });
            assert.notEqual(replacement, runtime);
            const next = lifecycleStates[1]!;
            next.generation = yield* next.lifecycle.reserve(threadId);
            replacementGeneration = next.generation;
            yield* next.lifecycle.bind({
              providerThread,
              runtimeGeneration: next.generation,
              requested: requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
              observed: unobservedRuntimeIdentity(),
            });
            yield* original.lifecycle.invalidate(originalBinding);
            assert.equal(yield* manager.isLive(providerSessionId), true);
            assert.equal(
              (yield* store.getThreadProjection(threadId)).providerSessions.at(-1)?.status,
              "ready",
            );
            assert.equal(
              (yield* store.getThreadProjection(threadId)).providerThreads[0]?.runtimeIdentity
                ?.runtimeGeneration,
              replacementGeneration,
            );
            assert.equal(starts, 0, "process loss and replacement do not start a turn");
            const resumed = yield* replacement.resumeThread({
              threadId,
              providerThread,
              modelSelection,
              runtimePolicy,
            });
            assert.equal(
              resumed.nativeThreadRef?.nativeId,
              providerThread.nativeThreadRef?.nativeId,
            );
            assert.equal((yield* Ref.get(state)).resumeCount, 1);
            const runId = ids.derive.run({ threadId, ordinal: 2 });
            yield* startTestTurn(replacement, {
              ...makeTestAdmission().input,
              appThread: (yield* store.getThreadProjection(threadId)).thread,
              threadId,
              runId,
              runOrdinal: 2,
              providerTurnOrdinal: 1,
              attemptId: ids.derive.runAttempt({ runId, attemptOrdinal: 1 }),
              rootNodeId: ids.derive.rootNode({ runId }),
              providerThread: resumed,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: yield* ids.allocate.message({ threadId, ordinal: 2 }),
                text: "Next explicit request",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            });
            assert.equal(starts, 1);
            assert.equal((yield* Ref.get(state)).openCount, 2);
          }
        }).pipe(
          Effect.ensuring(Deferred.succeed(finishProcessing, undefined)),
          Effect.provide(context),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "ProviderSessionManagerV2 drains a queued terminal before same-session replacement",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const processing = yield* Deferred.make<void>();
        const finishProcessing = yield* Deferred.make<void>();
        const firstScopeClosed = yield* Deferred.make<void>();
        let opens = 0;
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const context = yield* Layer.buildWithScope(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            beforeOpen: () =>
              Effect.gen(function* () {
                if (opens++ === 0) {
                  yield* Effect.addFinalizer(() => Deferred.succeed(firstScopeClosed, undefined));
                }
              }),
          }),
          scope,
        );
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const ids = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("queued-terminal-replacement");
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
          const providerThread = makeProviderThread({
            idAllocator: ids,
            threadId,
            providerSessionId,
            now,
          });
          const subscription = yield* runtime.subscribeEvents!();
          const observer = yield* runtime.subscribeEvents!();
          const received: ProviderAdapterEvent[] = [];
          const consumer = yield* subscription.events.pipe(
            Stream.runForEach((event) =>
              Effect.gen(function* () {
                received.push(event);
                if (received.length === 1) {
                  yield* Deferred.succeed(processing, undefined);
                  yield* Deferred.await(finishProcessing);
                }
                assert.equal((yield* Ref.get(state)).closeCount, 0);
              }),
            ),
            Effect.exit,
            Effect.forkScoped,
          );
          const observerFiber = yield* observer.events.pipe(
            Stream.runDrain,
            Effect.exit,
            Effect.forkScoped,
          );
          const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
          const earlierEvent: ProviderAdapterEvent = {
            type: "provider_session.updated",
            driver: CODEX_DRIVER,
            providerSession: runtime.providerSession,
          };
          const terminal: ProviderAdapterEvent = {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: providerThread.id,
            providerTurnId: ProviderTurnId.make("queued-terminal-turn"),
            runOrdinal: 1,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          };
          yield* Queue.offer(queue, earlierEvent);
          yield* Deferred.await(processing);
          yield* Queue.offer(queue, terminal);
          yield* Queue.end(queue);
          const observerResult = yield* Fiber.join(observerFiber);
          assert.isTrue(Exit.isFailure(observerResult));
          assert.equal(yield* manager.isLive(providerSessionId), false);
          assert.equal((yield* Ref.get(state)).closeCount, 0);
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                manager.open({
                  ...makeTestAdmission().input,
                  threadId,
                  providerSessionId,
                  modelSelection,
                  runtimePolicy,
                }),
              ),
            ),
          );
          assert.equal((yield* Ref.get(state)).openCount, 1);
          yield* Deferred.succeed(finishProcessing, undefined);
          const result = yield* Fiber.join(consumer);
          assert.deepStrictEqual(received, [earlierEvent, terminal]);
          assert.isTrue(Exit.isFailure(result));
          if (Exit.isFailure(result) && Exit.isFailure(observerResult)) {
            const failure = Cause.squash(result.cause);
            assert.equal(failure, Cause.squash(observerResult.cause));
            assert.instanceOf(failure, ProviderAdapterEventStreamError);
            assert.equal(
              (failure as ProviderAdapterEventStreamError).cause,
              "Provider event stream ended unexpectedly.",
            );
          }
          yield* Deferred.await(firstScopeClosed);
          yield* manager.close(providerSessionId);
          assert.equal((yield* Ref.get(state)).closeCount, 1);
          const replacement = yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          assert.notEqual(replacement, runtime);
          assert.equal(yield* manager.isLive(providerSessionId), true);
          assert.equal(Option.getOrThrow(yield* manager.get(providerSessionId)), replacement);
        }).pipe(
          Effect.ensuring(Deferred.succeed(finishProcessing, undefined)),
          Effect.provide(context),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "ProviderSessionManagerV2 preserves the original producer stream failure after subscriber settlement",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const failure = new Error("synthetic producer transport failure");
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const ids = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("original-producer-failure");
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
          const subscription = yield* runtime.subscribeEvents!();
          const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
          yield* Queue.offer(queue, {
            type: "provider_session.updated",
            driver: CODEX_DRIVER,
            providerSession: runtime.providerSession,
          });
          const result = yield* subscription.events.pipe(Stream.runDrain, Effect.exit);
          assert.isTrue(Exit.isFailure(result));
          if (Exit.isFailure(result)) assert.equal(Cause.squash(result.cause), failure);
          assert.equal(yield* manager.isLive(providerSessionId), false);
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              beforeEventDelivery: () => Effect.die(failure),
            }),
          ),
        );
      }),
  );

  it.effect("ProviderSessionManagerV2 releases sessions when provider event streams fail", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const releaseRecorded = yield* Deferred.make<void>();
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-stream-error",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-stream-error",
          projectId,
        });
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
        yield* runtime.events.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);
        yield* Deferred.await(releaseRecorded);

        const liveSession = yield* manager.get(providerSessionId);
        const runtimeState = yield* Ref.get(state);
        const projection = yield* projectionStore.getThreadProjection(threadId);

        assert.isTrue(Option.isNone(liveSession));
        assert.equal(runtimeState.closeCount, 1);
        assert.equal(projection.providerSessions.at(-1)?.status, "error");
        assert.equal(
          projection.providerSessions.at(-1)?.lastError,
          "The provider event stream closed unexpectedly. Retry the turn; if it keeps failing, check the provider and server logs.",
        );
        // The step the session was starting on ended with it.
        assert.isUndefined(projection.providerSessions.at(-1)?.startupPhase);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            failEventStream: true,
            startupPhase: "launch",
            releaseRecorded,
          }),
        ),
      );
    }),
  );

  it.effect.each([false, true])(
    "ProviderSessionManagerV2 preserves a request resolved after release planning (resolved = %s)",
    (resolveWhileReleasing) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const pause = {
          onReleaseOnly: true as const,
          paused: yield* Deferred.make<void>(),
          resume: yield* Deferred.make<void>(),
        };
        const flaky: FlakyReleaseWrites | undefined = resolveWhileReleasing
          ? {
              failing: yield* Ref.make<"none" | "session" | "session-and-requests">("none"),
              failures: yield* Queue.unbounded<void>(),
              pauseRequestWrites: pause,
            }
          : undefined;
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const projectId = yield* idAllocator.allocate.project({
            fixtureName: "provider-session-manager-request-expire",
          });
          const threadId = yield* idAllocator.allocate.thread({
            fixtureName: "provider-session-manager-request-expire",
            projectId,
          });
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
          });

          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          const pendingRequest = yield* makePendingRuntimeRequestEvents({
            idAllocator,
            threadId,
            providerSessionId,
            providerThread,
            now,
          });
          yield* eventSink.write({ events: pendingRequest.events });
          const historical = yield* makePendingRuntimeRequestEvents({
            idAllocator,
            threadId,
            providerSessionId,
            providerThread,
            now,
          });
          yield* eventSink.write({
            events: historical.events.map((event) =>
              event.type === "runtime-request.updated"
                ? { ...event, payload: { ...event.payload, status: "resolved", resolvedAt: now } }
                : event,
            ),
          });
          assert.deepEqual(
            (yield* projectionStore.getThreadRecords(threadId, ["nodes", "turnItems"], {
              nodeIds: [pendingRequest.nodeId],
              turnItemRequestIds: [pendingRequest.requestId],
            })).turnItems.map((item) => item.id),
            [pendingRequest.events.find((event) => event.type === "turn-item.updated")!.payload.id],
          );
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const release = manager.release({
            providerSessionId,
            reason: "runtime_error",
            detail: "process exited",
          });
          if (resolveWhileReleasing) {
            const closing = yield* release.pipe(Effect.forkScoped({ startImmediately: true }));
            yield* Deferred.await(pause.paused);
            yield* eventSink.write({
              events: yield* Effect.forEach(pendingRequest.events, (event) =>
                Effect.gen(function* () {
                  const id = yield* idAllocator.allocate.event({ threadId, providerSessionId });
                  if (event.type === "runtime-request.updated")
                    return {
                      ...event,
                      id,
                      payload: { ...event.payload, status: "resolved" as const, resolvedAt: now },
                    };
                  if (event.type === "node.updated")
                    return {
                      ...event,
                      id,
                      payload: { ...event.payload, status: "completed" as const, completedAt: now },
                    };
                  return {
                    ...event,
                    id,
                    payload: { ...event.payload, status: "completed" as const, completedAt: now },
                  };
                }),
              ),
            });
            yield* Deferred.succeed(pause.resume, undefined);
            yield* Fiber.join(closing);
          } else {
            yield* release;
          }

          const projection = yield* projectionStore.getThreadProjection(threadId);
          const request = projection.runtimeRequests.find(
            (request) => request.id === pendingRequest.requestId,
          );
          assert.equal(
            projection.runtimeRequests.find((request) => request.id === historical.requestId)
              ?.status,
            "resolved",
          );
          const requestNode = projection.nodes.find((node) => node.id === request?.nodeId);
          const requestTurnItem = projection.turnItems.find(
            (item) => item.type === "approval_request" && item.requestId === request?.id,
          );

          assert.equal(request?.status, resolveWhileReleasing ? "resolved" : "expired");
          assert.equal(
            request?.responseCapability.type,
            resolveWhileReleasing ? "live" : "not_resumable",
          );
          assert.equal(requestNode?.status, resolveWhileReleasing ? "completed" : "failed");
          assert.equal(requestTurnItem?.status, resolveWhileReleasing ? "completed" : "failed");
        });

        yield* effect.pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 1000,
              ...(flaky === undefined ? {} : { flakyReleaseWrites: flaky }),
            }),
          ),
        );
      }),
  );
  it.effect("ProviderSessionManagerV2 retries release records that failed to persist", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const flaky: FlakyReleaseWrites = {
        failing: yield* Ref.make<"none" | "session" | "session-and-requests">("session"),
        failures: yield* Queue.unbounded<void>(),
      };
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-release-retry");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const pendingRequest = yield* makePendingRuntimeRequestEvents({
          idAllocator,
          threadId,
          providerSessionId,
          providerThread,
          now,
        });
        yield* eventSink.write({ events: pendingRequest.events });
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        assert.isTrue(Exit.isFailure(yield* Effect.exit(manager.close(providerSessionId))));
        yield* Queue.take(flaky.failures);
        const afterClose = yield* projectionStore.getThreadProjection(threadId);
        assert.equal(afterClose.runtimeRequests.at(-1)?.responseCapability.type, "not_resumable");
        assert.equal(afterClose.providerSessions.at(-1)?.status, "ready");

        yield* TestClock.adjust("1 second");
        yield* Queue.take(flaky.failures);
        yield* Ref.set(flaky.failing, "none");
        const stopped = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
            eventType: "provider-session.updated",
          })
          .pipe(Stream.runHead, Effect.forkScoped);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(stopped);

        const afterRetry = yield* projectionStore.getThreadProjection(threadId);
        assert.equal(afterRetry.providerSessions.at(-1)?.status, "stopped");
      });

      yield* effect.pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, flakyReleaseWrites: flaky })),
      );
    }),
  );

  // regression: #15048 runs got stuck after a failed session release
  it.effect("ProviderSessionManagerV2 release retries leave a replacement session alone", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const flaky: FlakyReleaseWrites = {
        failing: yield* Ref.make<"none" | "session" | "session-and-requests">("none"),
        failures: yield* Queue.unbounded<void>(),
      };
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread-provider-session-manager-release-replacement");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const writePendingRequest = Effect.gen(function* () {
          const now = yield* DateTime.now;
          const request = yield* makePendingRuntimeRequestEvents({
            idAllocator,
            threadId,
            providerSessionId,
            providerThread: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
            now,
          });
          yield* eventSink.write({ events: request.events });
          return request.requestId;
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        const oldRequestId = yield* writePendingRequest;
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* Ref.set(flaky.failing, "session-and-requests");
        assert.isTrue(Exit.isFailure(yield* Effect.exit(manager.close(providerSessionId))));
        yield* Queue.take(flaky.failures);
        yield* Queue.take(flaky.failures);
        yield* Ref.set(flaky.failing, "none");

        yield* TestClock.adjust("500 millis");
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const newRequestId = yield* writePendingRequest;
        const replacementStatus = (yield* projectionStore.getThreadProjection(
          threadId,
        )).providerSessions.at(-1)?.status;
        const settled = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
            eventType: "runtime-request.updated",
          })
          .pipe(Stream.runHead, Effect.forkScoped);
        yield* TestClock.adjust("500 millis");
        yield* Fiber.join(settled);

        const projection = yield* projectionStore.getThreadProjection(threadId);
        const request = (id: typeof oldRequestId) =>
          projection.runtimeRequests.find((candidate) => candidate.id === id);
        assert.equal(request(oldRequestId)?.responseCapability.type, "not_resumable");
        assert.equal(request(newRequestId)?.responseCapability.type, "live");
        assert.equal(projection.providerSessions.at(-1)?.status, replacementStatus);
      });

      yield* effect.pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, flakyReleaseWrites: flaky })),
      );
    }),
  );

  it.effect(
    "ProviderSessionManagerV2 a release status write in flight does not overwrite a replacement",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const pause = {
          paused: yield* Deferred.make<void>(),
          resume: yield* Deferred.make<void>(),
        };
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const threadId = ThreadId.make("thread-provider-session-manager-release-write-in-flight");
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          const open = manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const latestStatus = projectionStore
            .getThreadProjection(threadId)
            .pipe(Effect.map((projection) => projection.providerSessions.at(-1)?.status));
          yield* open;

          // The old release has decided to write, and its stopped record is still persisting...
          const closing = yield* manager.close(providerSessionId).pipe(Effect.forkChild);
          yield* Deferred.await(pause.paused);
          assert.isFalse(yield* manager.isLive(providerSessionId));

          // Reopening the same id may start, but its status is serialized after the release.
          const reopening = yield* open.pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.succeed(pause.resume, undefined);
          yield* Fiber.join(reopening);
          yield* Fiber.join(closing);

          assert.equal((yield* Ref.get(state)).openCount, 2);
          assert.isTrue(yield* manager.isLive(providerSessionId));
          assert.equal(yield* latestStatus, "ready");
        });

        yield* effect.pipe(
          Effect.provide(
            layerTest({ state, idleTimeoutMs: 60_000, pauseReleaseStatusWrite: pause }),
          ),
        );
      }),
  );

  const makeTestProviderInstance = (
    instanceId: ProviderInstanceId,
    auth: ProviderAuthService.ProviderAuthController,
    adapter?: ProviderAdapter.ProviderAdapter["Service"],
  ) => ({
    instanceId,
    auth,
    driverKind: CODEX_DRIVER,
    enabled: true,
    displayName: undefined,
    continuationIdentity: { driverKind: CODEX_DRIVER, continuationKey: instanceId },
    // Sign-out carries the snapshot along but must not read it.
    snapshot: {
      get getSnapshot(): never {
        throw new Error("Sign-out does not refresh provider snapshots");
      },
    } as never,
    get orchestrationAdapter(): ProviderAdapter.ProviderAdapter["Service"] {
      if (adapter !== undefined) return adapter;
      throw new Error("Sign-out does not need an adapter");
    },
    get textGeneration(): never {
      throw new Error("Sign-out does not need text generation");
    },
  });

  /** One registry for the manager and auth service, so a test can rebind or remove a peer. */
  const makeSignOutRegistry = () => {
    const instances = new Map<ProviderInstanceId, ReturnType<typeof makeTestProviderInstance>>();
    const layerWithAdapter = (adapter?: ProviderAdapter.ProviderAdapter["Service"]) => {
      const lookup = (id: ProviderInstanceId) => {
        const instance = instances.get(id);
        return instance === undefined || adapter === undefined
          ? instance
          : makeTestProviderInstance(id, instance.auth, {
              ...adapter,
              instanceId: id,
              checksVersionAtHandshake: true,
            });
      };
      return Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        getCatalogSource: lookup,
        getInstance: (id) => Effect.sync(() => lookup(id)),
        listInstances: Effect.sync(() => [...instances.values()]),
      });
    };
    return {
      instances,
      layer: layerWithAdapter(),
      layerWithAdapter,
    };
  };

  const stubSignOutAuth = (
    instanceId: ProviderInstanceId,
    credentialBinding: NonNullable<ProviderAuthService.ProviderAuthController["credentialBinding"]>,
  ): ProviderAuthService.ProviderAuthController => {
    const state = {
      instanceId,
      phase: "idle" as const,
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
    };
    return {
      credentialBinding,
      start: () => Effect.die("A peer does not start sign-in here"),
      logout: () => Effect.die("A peer does not sign out here"),
      cancel: () => Effect.die("No cancellation expected"),
      complete: () => Effect.die("No completion expected"),
      subscribe: () => Stream.succeed(state),
    };
  };

  /** The service the auth layer builds: sign-out releases through the session manager. */
  const makeSessionAuthService = ProviderSessionManager.ProviderSessionManagerV2.pipe(
    Effect.flatMap((sessions) => ProviderAuthService.makeWithRelease(sessions.release)),
  );

  const makeSignOutTestService = Effect.fnUntraced(function* (
    logout: Effect.Effect<void>,
    options: {
      readonly registry: ReturnType<typeof makeSignOutRegistry>;
      readonly instanceId?: ProviderInstanceId;
      readonly credentialBinding?: NonNullable<
        ProviderAuthService.ProviderAuthController["credentialBinding"]
      >;
    },
  ) {
    const instanceId = options.instanceId ?? modelSelection.instanceId;
    const { registry } = options;
    const auth = yield* ProviderAuthFlow.make({
      instanceId,
      credentialBinding: options.credentialBinding ?? { owner: "provider", key: "test-codex" },
      methods: Effect.succeed([]),
      authenticate: () => Effect.void,
      logout,
    });
    registry.instances.set(instanceId, makeTestProviderInstance(instanceId, auth));
    return yield* makeSessionAuthService.pipe(Effect.provide(registry.layer));
  }, Effect.provide(NodeCrypto.layer));

  const openCredentialTestSession = Effect.fnUntraced(function* (threadId: ThreadId) {
    const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const sink = yield* EventSink.EventSinkV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const providerSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId: modelSelection.instanceId,
      threadId,
    });
    yield* sink.write({
      events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now })],
    });
    return {
      manager,
      providerSessionId,
      open: manager.open({
        ...makeTestAdmission().input,
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      }),
    };
  });

  it.effect("sign-out retires the adapter's original binding after a rebind during MCP setup", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpStarted = yield* Deferred.make<void>();
      const finishMcp = yield* Deferred.make<void>();
      const registry = makeSignOutRegistry();
      const peer = modelSelection.instanceId;
      const original = { owner: "provider", key: "original-credentials" } as const;
      const replacement = { ...original, key: "replacement-credentials" };
      registry.instances.set(peer, makeTestProviderInstance(peer, stubSignOutAuth(peer, original)));
      yield* Effect.gen(function* () {
        const { manager, open, providerSessionId } = yield* openCredentialTestSession(
          ThreadId.make("credential-rebind-during-mcp"),
        );
        const opening = yield* open.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.gen(function* () {
          yield* Deferred.await(mcpStarted);
          registry.instances.set(
            peer,
            makeTestProviderInstance(peer, stubSignOutAuth(peer, replacement)),
          );
        }).pipe(Effect.ensuring(Deferred.succeed(finishMcp, undefined)));
        yield* Fiber.join(opening);

        const instanceId = ProviderInstanceId.make("original-credential-owner");
        const auth = yield* makeSignOutTestService(Effect.void, {
          registry,
          instanceId,
          credentialBinding: original,
        });
        yield* auth.logout({ instanceId });
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            instanceRegistryLayer: registry.layerWithAdapter,
            mcpRegistryLayer: Layer.effect(
              McpSessionRegistry.McpSessionRegistry,
              Effect.gen(function* () {
                const delegate = yield* McpSessionRegistry.McpSessionRegistry;
                return McpSessionRegistry.McpSessionRegistry.of({
                  ...delegate,
                  issue: (input) =>
                    Deferred.succeed(mcpStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(finishMcp)),
                      Effect.andThen(delegate.issue(input)),
                    ),
                });
              }),
            ).pipe(Layer.provide(layerTestMcpRegistry)),
          }),
        ),
      );
    }),
  );

  it.effect("sign-out of a new binding leaves the peer's old live session untouched", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const registry = makeSignOutRegistry();
      const peer = modelSelection.instanceId;
      const original = { owner: "provider", key: "original-credentials" } as const;
      const replacement = { ...original, key: "replacement-credentials" };
      registry.instances.set(peer, makeTestProviderInstance(peer, stubSignOutAuth(peer, original)));
      yield* Effect.gen(function* () {
        const { manager, open, providerSessionId } = yield* openCredentialTestSession(
          ThreadId.make("credential-rebind-with-live-session"),
        );
        const runtime = yield* open;
        registry.instances.set(
          peer,
          makeTestProviderInstance(peer, stubSignOutAuth(peer, replacement)),
        );

        for (const instanceId of [ProviderInstanceId.make("replacement-credential-owner"), peer]) {
          const auth = yield* makeSignOutTestService(Effect.void, {
            registry,
            instanceId,
            credentialBinding: replacement,
          });
          assert.equal((yield* auth.logout({ instanceId })).phase, "idle");
          const current = yield* manager.get(providerSessionId);
          assert.isTrue(Option.isSome(current) && current.value === runtime);
          assert.equal((yield* Ref.get(state)).closeCount, 0);
        }
      }).pipe(
        Effect.provide(layerTest({ state, instanceRegistryLayer: registry.layerWithAdapter })),
      );
    }),
  );

  it.effect("sign-out waits for an idle release that already recorded a stopped session", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const closing = yield* Deferred.make<void>();
      const finishClose = yield* Deferred.make<void>();
      const releaseRecorded = yield* Deferred.make<void>();
      const logoutCalls = yield* Ref.make(0);
      const registry = makeSignOutRegistry();
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const auth = yield* makeSignOutTestService(
          Ref.update(logoutCalls, (count) => count + 1),
          {
            registry,
          },
        );
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("idle-release-hung-close");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(closing);
        assert.isFalse(yield* manager.isLive(providerSessionId));

        yield* TestClock.adjust("30 seconds");
        yield* Deferred.await(releaseRecorded);
        assert.equal(
          (yield* projections.getThreadProjection(threadId)).providerSessions.at(-1)?.status,
          "stopped",
        );
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        assert.notInclude(yield* projections.getRecoveryThreadIds("runtime"), threadId);

        const signOut = yield* auth
          .logout({ instanceId: modelSelection.instanceId })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("74 seconds");
        assert.isUndefined(signOut.pollUnsafe());
        assert.equal(yield* Ref.get(logoutCalls), 0);
        yield* Deferred.succeed(finishClose, undefined);
        assert.equal((yield* Fiber.join(signOut)).phase, "idle");
        assert.equal((yield* Ref.get(state)).closeCount, 1);
        assert.equal(yield* Ref.get(logoutCalls), 1);
      }).pipe(
        Effect.ensuring(Deferred.succeed(finishClose, undefined)),
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            hangSessionScopeClose: true,
            scopeCloseReached: closing,
            scopeCloseGate: finishClose,
            releaseRecorded,
            instanceRegistryLayer: registry.layerWithAdapter,
          }),
        ),
      );
    }),
  );

  it.effect("sign-out can finish after a release is interrupted before scope close starts", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const releaseReached = yield* Deferred.make<void>();
      const pauseRelease = yield* Ref.make(false);
      const registry = makeSignOutRegistry();
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const auth = yield* makeSignOutTestService(Effect.void, { registry });
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("interrupted-release-before-scope-close");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        yield* Ref.set(pauseRelease, true);
        const release = yield* manager.close(providerSessionId).pipe(Effect.forkChild);
        yield* Deferred.await(releaseReached);
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        yield* Fiber.interrupt(release);

        const signOut = yield* auth
          .logout({ instanceId: modelSelection.instanceId })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("75 seconds");
        assert.equal((yield* Fiber.join(signOut)).phase, "idle");
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            backgroundTasksEndWithProcess: true,
            instanceRegistryLayer: registry.layerWithAdapter,
            beforeReleaseRosterRead: Ref.get(pauseRelease).pipe(
              Effect.flatMap((pause) =>
                pause
                  ? Deferred.succeed(releaseReached, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
              ),
            ),
          }),
        ),
      );
    }),
  );

  it.effect.each(["removed", "rebound"] as const)(
    "sign-out waits for a shared-binding peer %s after its idle release recorded stopped",
    (change) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const closing = yield* Deferred.make<void>();
        const finishClose = yield* Deferred.make<void>();
        const releaseRecorded = yield* Deferred.make<void>();
        const logoutCalls = yield* Ref.make(0);
        const registry = makeSignOutRegistry();
        const binding = { owner: "provider", key: "test-shared" } as const;
        // The session belongs to a peer that shares the signing-out instance's credentials.
        const peer = modelSelection.instanceId;
        registry.instances.set(
          peer,
          makeTestProviderInstance(peer, stubSignOutAuth(peer, binding)),
        );
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const sink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make(`shared-peer-${change}-after-idle-release`);
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: peer,
            threadId,
          });
          yield* sink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* TestClock.adjust("1 second");
          yield* Deferred.await(closing);
          yield* TestClock.adjust("30 seconds");
          yield* Deferred.await(releaseRecorded);
          assert.equal(
            (yield* projections.getThreadProjection(threadId)).providerSessions.at(-1)?.status,
            "stopped",
          );
          assert.equal((yield* Ref.get(state)).closeCount, 0);

          if (change === "removed") registry.instances.delete(peer);
          else
            registry.instances.set(
              peer,
              makeTestProviderInstance(
                peer,
                stubSignOutAuth(peer, { ...binding, key: "test-replacement" }),
              ),
            );
          const auth = yield* makeSignOutTestService(
            Ref.update(logoutCalls, (count) => count + 1),
            {
              registry,
              instanceId: ProviderInstanceId.make("shared-sign-out"),
              credentialBinding: binding,
            },
          );
          const signOut = yield* auth
            .logout({ instanceId: ProviderInstanceId.make("shared-sign-out") })
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* TestClock.adjust("74 seconds");
          assert.isUndefined(signOut.pollUnsafe());
          assert.equal(yield* Ref.get(logoutCalls), 0);
          yield* Deferred.succeed(finishClose, undefined);
          assert.equal((yield* Fiber.join(signOut)).phase, "idle");
          assert.equal((yield* Ref.get(state)).closeCount, 1);
          assert.equal(yield* Ref.get(logoutCalls), 1);
        }).pipe(
          Effect.ensuring(Deferred.succeed(finishClose, undefined)),
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 1000,
              hangSessionScopeClose: true,
              scopeCloseReached: closing,
              scopeCloseGate: finishClose,
              releaseRecorded,
              instanceRegistryLayer: registry.layerWithAdapter,
            }),
          ),
        );
      }),
  );

  it.effect("sign-out waits for the native teardown of a failed session open", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const teardownStarted = yield* Deferred.make<void>();
      const finishTeardown = yield* Deferred.make<void>();
      const nativeClosed = yield* Ref.make(false);
      const logouts = yield* Ref.make<ReadonlyArray<boolean>>([]);
      const registry = makeSignOutRegistry();
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const auth = yield* makeSignOutTestService(
          Ref.get(nativeClosed).pipe(
            Effect.flatMap((closed) => Ref.update(logouts, (all) => [...all, closed])),
          ),
          { registry },
        );
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("failed-open-native-teardown");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const open = yield* manager
          .open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
        // The failed startup is still tearing down its own native process.
        yield* Deferred.await(teardownStarted);

        const signOut = yield* auth
          .logout({ instanceId: modelSelection.instanceId })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("74 seconds");
        assert.isUndefined(signOut.pollUnsafe());
        assert.deepEqual(yield* Ref.get(logouts), []);

        yield* Deferred.succeed(finishTeardown, undefined);
        assert.isTrue(Exit.isFailure(yield* Fiber.join(open)));
        assert.equal((yield* Fiber.join(signOut)).phase, "idle");
        assert.deepEqual(yield* Ref.get(logouts), [true]);
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(
        Effect.ensuring(Deferred.succeed(finishTeardown, undefined)),
        Effect.provide(
          layerTest({
            state,
            instanceRegistryLayer: registry.layerWithAdapter,
            beforeOpen: () =>
              Effect.gen(function* () {
                // Like a credential-scoped startup: native resources live in a child scope
                // that the failed open closes itself before the manager sees the failure.
                const native = yield* Scope.make();
                yield* Scope.addFinalizer(yield* Scope.Scope, Scope.close(native, Exit.void));
                yield* Scope.addFinalizer(
                  native,
                  Deferred.succeed(teardownStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(finishTeardown)),
                    Effect.andThen(Ref.set(nativeClosed, true)),
                  ),
                );
                yield* Scope.close(native, Exit.void);
                return yield* Effect.die("native startup failed");
              }),
          }),
        ),
      );
    }),
  );

  const makeSignOutServiceFor = Effect.fnUntraced(function* (
    auth: ProviderAuthService.ProviderAuthController,
    registry: ReturnType<typeof makeSignOutRegistry>,
    instanceId: ProviderInstanceId,
  ) {
    registry.instances.set(instanceId, makeTestProviderInstance(instanceId, auth));
    return yield* makeSessionAuthService.pipe(Effect.provide(registry.layer));
  });

  /** The generic flow and a controller with its own native sign-out sequence. */
  const makeSignOutController = Effect.fnUntraced(function* (
    kind: "generic" | "antigravity",
    instanceId: ProviderInstanceId,
    nativeSignOut: Effect.Effect<void>,
  ) {
    if (kind === "generic") {
      return yield* ProviderAuthFlow.make({
        instanceId,
        credentialBinding: { owner: "provider", key: "test-codex" },
        methods: Effect.succeed([]),
        authenticate: () => Effect.void,
        logout: nativeSignOut,
      });
    }
    const antigravity = yield* makeAntigravityAuth({
      instanceId,
      makeRuntime: () =>
        Effect.succeed({
          initialize: () =>
            Effect.succeed({
              protocolVersion: 1,
              agentCapabilities: { auth: { logout: {} } },
            } satisfies AcpSchema.InitializeResponse),
          start: () => Effect.die("Sign-out does not start a provider session"),
          request: () => nativeSignOut.pipe(Effect.as({})),
        } satisfies AntigravityAuthRuntime),
      onAuthenticated: () => Effect.void,
      onSignedOut: Effect.void,
    });
    return antigravity.controller;
  }, Effect.provide(NodeCrypto.layer));

  it.effect.each(["generic", "antigravity"] as const)(
    "%s sign-out waits for a teardown that a concurrent release still owns",
    (kind) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const closing = yield* Deferred.make<void>();
        const finishClose = yield* Deferred.make<void>();
        // Each native sign-out records how many session teardowns had finished.
        const nativeSignOuts = yield* Ref.make<ReadonlyArray<number>>([]);
        const registry = makeSignOutRegistry();
        yield* Effect.gen(function* () {
          const instanceId = modelSelection.instanceId;
          const controller = yield* makeSignOutController(
            kind,
            instanceId,
            Ref.get(state).pipe(
              Effect.flatMap(({ closeCount }) =>
                Ref.update(nativeSignOuts, (all) => [...all, closeCount]),
              ),
            ),
          );
          const auth = yield* makeSignOutServiceFor(controller, registry, instanceId);
          const { manager, open, providerSessionId } = yield* openCredentialTestSession(
            ThreadId.make(`concurrent-release-before-${kind}-sign-out`),
          );
          yield* open;
          // Another release removes the live entry, then wedges in native teardown.
          const releasing = yield* manager
            .close(providerSessionId)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(closing);
          assert.isFalse(yield* manager.isLive(providerSessionId));

          const signOut = yield* auth
            .logout({ instanceId })
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* TestClock.adjust("10 seconds");
          assert.isUndefined(signOut.pollUnsafe());
          // Past the shared close budget, retirement still holds native sign-out.
          yield* TestClock.adjust(`${PROVIDER_SCOPE_CLOSE_TIMEOUT_MS} millis`);
          assert.isUndefined(signOut.pollUnsafe());
          assert.deepEqual(yield* Ref.get(nativeSignOuts), []);

          yield* Deferred.succeed(finishClose, undefined);
          assert.equal((yield* Fiber.join(signOut)).phase, "idle");
          yield* Fiber.join(releasing);
          assert.deepEqual(yield* Ref.get(nativeSignOuts), [1]);
        }).pipe(
          Effect.ensuring(Deferred.succeed(finishClose, undefined)),
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              hangSessionScopeClose: true,
              scopeCloseReached: closing,
              scopeCloseGate: finishClose,
              instanceRegistryLayer: registry.layerWithAdapter,
            }),
          ),
        );
      }),
  );

  it.effect.each(["succeeds", "fails"] as const)(
    "sign-out's credential-scoped release joins a close another release owns when teardown %s",
    (outcome) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const teardownStarted = yield* Deferred.make<void>();
        const finishTeardown = yield* Deferred.make<void>();
        const defect = new Error("Native teardown failed");
        yield* Effect.gen(function* () {
          const { manager, open, providerSessionId } = yield* openCredentialTestSession(
            ThreadId.make(`credential-release-joins-teardown-that-${outcome}`),
          );
          yield* open;
          const releasing = yield* manager
            .close(providerSessionId)
            .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(teardownStarted);
          assert.isFalse(yield* manager.isLive(providerSessionId));

          const credentialRelease = yield* manager
            .release({
              providerSessionId,
              reason: "manual_shutdown",
              credentialOwner: { instanceId: modelSelection.instanceId },
            })
            .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
          yield* TestClock.adjust("10 seconds");
          assert.isUndefined(credentialRelease.pollUnsafe());

          yield* Deferred.succeed(finishTeardown, undefined);
          assert.equal(
            Exit.isSuccess(yield* Fiber.join(credentialRelease)),
            outcome === "succeeds",
          );
          assert.equal(Exit.isSuccess(yield* Fiber.join(releasing)), outcome === "succeeds");
          // The failed close stays recorded, so a later credential release still fails.
          const retry = yield* manager
            .release({
              providerSessionId,
              reason: "manual_shutdown",
              credentialOwner: { instanceId: modelSelection.instanceId },
            })
            .pipe(Effect.exit);
          assert.equal(Exit.isSuccess(retry), outcome === "succeeds");
        }).pipe(
          Effect.ensuring(Deferred.succeed(finishTeardown, undefined)),
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              beforeOpen: () =>
                Effect.gen(function* () {
                  yield* Scope.addFinalizer(
                    yield* Scope.Scope,
                    Deferred.succeed(teardownStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(finishTeardown)),
                      Effect.andThen(outcome === "fails" ? Effect.die(defect) : Effect.void),
                    ),
                  );
                }),
            }),
          ),
        );
      }),
  );

  it.effect("a failed startup teardown inside credential access keeps sign-out blocked", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const nativeSignOuts = yield* Ref.make(0);
      const registry = makeSignOutRegistry();
      const defect = new Error("Native teardown failed");
      yield* Effect.gen(function* () {
        const auth = yield* makeSignOutTestService(
          Ref.update(nativeSignOuts, (count) => count + 1),
          { registry },
        );
        const { manager, open, providerSessionId } = yield* openCredentialTestSession(
          ThreadId.make("failed-credential-access-startup-teardown"),
        );
        assert.isTrue(Exit.isFailure(yield* Effect.exit(open)));
        assert.isFalse(yield* manager.isLive(providerSessionId));

        for (const _attempt of [1, 2]) {
          const failure = yield* Effect.flip(
            auth.logout({ instanceId: modelSelection.instanceId }),
          );
          assert.equal(failure.operation, "stopSessions");
        }
        assert.equal(yield* Ref.get(nativeSignOuts), 0);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            instanceRegistryLayer: registry.layerWithAdapter,
            beforeOpen: () =>
              Effect.gen(function* () {
                // Startup runs in the credential-access child scope: its teardown fails, then
                // startup fails, so that child closes before the manager closes the session scope.
                yield* Scope.addFinalizer(yield* Scope.Scope, Effect.die(defect));
                return yield* Effect.die("native startup failed");
              }),
          }),
        ),
      );
    }),
  );

  it.effect(
    "ProviderSessionManagerV2 waits for the original writer to retire before reopening",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const scopeCloseReached = yield* Deferred.make<void>();
        const scopeCloseGate = yield* Deferred.make<void>();
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const threadId = ThreadId.make(
            "thread-provider-session-manager-release-after-replacement",
          );
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          const latestSession = projectionStore
            .getThreadProjection(threadId)
            .pipe(Effect.map((projection) => projection.providerSessions.at(-1)));
          const open = manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* open;

          // The old runtime is still shutting down after it left the live map.
          const closing = yield* manager.close(providerSessionId).pipe(Effect.forkChild);
          yield* Deferred.await(scopeCloseReached);
          const refused = yield* open.pipe(Effect.flip);
          assert.include(String(refused.cause), "original native writer has not finished retiring");
          assert.equal((yield* Ref.get(state)).openCount, 1);
          yield* Deferred.succeed(scopeCloseGate, undefined);
          yield* Fiber.join(closing);

          yield* open;
          yield* manager.release({
            providerSessionId,
            reason: "runtime_error",
            detail: "replacement failed",
          });
          assert.isFalse(yield* manager.isLive(providerSessionId));
          assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
          const recorded = yield* latestSession;
          assert.equal(recorded?.status, "error");
          assert.equal(recorded?.lastError, "replacement failed");
          assert.equal((yield* Ref.get(state)).closeCount, 2);

          assert.equal((yield* Ref.get(state)).openCount, 2);
        });

        yield* effect.pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              hangSessionScopeClose: true,
              scopeCloseReached,
              scopeCloseGate,
            }),
          ),
        );
      }),
  );

  // regression: #15048 runs got stuck after a failed session release
  it.effect(
    "ProviderSessionManagerV2 retains the writer fence after an unknown-control finalizer fails",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const sink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("uncertain-native-scope-close");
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
          yield* manager.open(input);
          const released = yield* Effect.exit(
            manager.release({
              providerSessionId,
              reason: "manual_shutdown",
            }),
          );
          assert.isTrue(
            Exit.isFailure(released),
            "a failed adapter finalizer cannot confirm scope cleanup",
          );
          assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
          assert.isTrue(Exit.isFailure(yield* Effect.exit(manager.open(input))));
          assert.equal((yield* Ref.get(state)).openCount, 1);
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              beforeOpen: (input) =>
                Effect.addFinalizer(() =>
                  Effect.die(
                    new ProviderControlOutcomeUnknown({
                      driver: CODEX_DRIVER,
                      providerSessionId: input.providerSessionId,
                      nativeThreadId: "synthetic-unconfirmed-native-thread",
                      operation: "retire",
                    }),
                  ),
                ),
            }),
          ),
        );
      }),
  );

  it.effect("ProviderSessionManagerV2 keeps each failed release's cleanup", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const flaky: FlakyReleaseWrites = {
        failing: yield* Ref.make<"none" | "session" | "session-and-requests">("none"),
        failures: yield* Queue.unbounded<void>(),
      };
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const firstThreadId = ThreadId.make("thread-provider-session-manager-release-each-a");
        const secondThreadId = ThreadId.make("thread-provider-session-manager-release-each-b");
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
        const secondThreadRequest = yield* makePendingRuntimeRequestEvents({
          idAllocator,
          threadId: secondThreadId,
          providerSessionId,
          providerThread: makeProviderThread({
            idAllocator,
            threadId: secondThreadId,
            providerSessionId,
            now,
          }),
          now,
        });
        yield* eventSink.write({ events: secondThreadRequest.events });
        const failRelease = (failedWrites: number) =>
          Effect.gen(function* () {
            yield* Ref.set(flaky.failing, "session-and-requests");
            assert.isTrue(Exit.isFailure(yield* Effect.exit(manager.close(providerSessionId))));
            yield* Effect.repeat(Queue.take(flaky.failures), { times: failedWrites - 1 });
            yield* Ref.set(flaky.failing, "none");
          });

        yield* manager.open({
          ...makeTestAdmission().input,
          threadId: firstThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId: secondThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* failRelease(2);
        yield* TestClock.adjust("500 millis");
        yield* manager.open({
          ...makeTestAdmission().input,
          threadId: firstThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* failRelease(1);

        const settled = yield* eventSink
          .stream({
            threadId: secondThreadId,
            afterSequence: yield* eventSink.latestSequence({ threadId: secondThreadId }),
            eventType: "runtime-request.updated",
          })
          .pipe(Stream.runHead, Effect.forkScoped);
        yield* TestClock.adjust("500 millis");
        yield* Fiber.join(settled);

        const projection = yield* projectionStore.getThreadProjection(secondThreadId);
        assert.equal(projection.runtimeRequests.at(-1)?.responseCapability.type, "not_resumable");
      });

      yield* effect.pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, flakyReleaseWrites: flaky })),
      );
    }),
  );

  it.effect(
    "ProviderSessionManagerV2 settles a request the event pump persists during release",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const flaky: FlakyReleaseWrites = {
          failing: yield* Ref.make<"none" | "session" | "session-and-requests">("none"),
          failures: yield* Queue.unbounded<void>(),
          pauseRequestWrites: {
            paused: yield* Deferred.make<void>(),
            resume: yield* Deferred.make<void>(),
          },
        };
        const pause = flaky.pauseRequestWrites!;
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-provider-session-manager-release-pump");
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
          const createdAt = DateTime.add(now, { seconds: 1 });
          const pendingRequest = yield* makePendingRuntimeRequestEvents({
            idAllocator,
            threadId,
            providerSessionId,
            providerThread: makeProviderThread({
              idAllocator,
              threadId,
              providerSessionId,
              now: createdAt,
            }),
            now: createdAt,
          });
          const adapterEvents = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
          assert.isDefined(adapterEvents);
          yield* Queue.offerAll(adapterEvents!, pendingRequest.providerEvents);
          yield* Deferred.await(pause.paused);
          const closed = yield* manager
            .close(providerSessionId)
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* TestClock.adjust("1 second");
          yield* Deferred.succeed(pause.resume, undefined);
          yield* Fiber.join(closed);

          const projection = yield* projectionStore.getThreadProjection(threadId);
          const request = projection.runtimeRequests.find(
            (candidate) => candidate.id === pendingRequest.requestId,
          );
          assert.equal(request?.responseCapability.type, "not_resumable");
        });

        yield* effect.pipe(
          Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, flakyReleaseWrites: flaky })),
        );
      }),
  );

  it.effect.each(["manual_shutdown", "server_shutdown"] as const)(
    "ProviderSessionManagerV2 preserves questions only for server shutdown (%s)",
    (reason) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const projectId = yield* idAllocator.allocate.project({
            fixtureName: "provider-session-manager-request-expire",
          });
          const threadId = yield* idAllocator.allocate.thread({
            fixtureName: "provider-session-manager-request-expire",
            projectId,
          });
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
          });

          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          const pendingRequest = yield* makePendingRuntimeRequestEvents({
            idAllocator,
            threadId,
            providerSessionId,
            providerThread,
            now,
          });
          yield* eventSink.write({
            events: pendingRequest.events.map((event) =>
              event.type === "turn-item.updated"
                ? {
                    ...event,
                    payload: {
                      ...event.payload,
                      type: "user_input_request",
                      questions: [
                        { id: "color", header: "Color", question: "Which color?", options: [] },
                      ],
                    },
                  }
                : event.type === "runtime-request.updated"
                  ? { ...event, payload: { ...event.payload, kind: "user_input" } }
                  : event,
            ),
          });
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* manager.release({
            providerSessionId,
            reason,
          });

          const projection = yield* projectionStore.getThreadProjection(threadId);
          const request = projection.runtimeRequests.at(-1);
          const requestNode = projection.nodes.find((node) => node.id === request?.nodeId);
          const requestTurnItem = projection.turnItems.find(
            (item) => item.type === "user_input_request" && item.requestId === request?.id,
          );

          const preserved = reason === "server_shutdown";
          assert.equal(request?.status, preserved ? "pending" : "cancelled");
          assert.equal(request?.responseCapability.type, preserved ? "live" : "not_resumable");
          assert.equal(requestNode?.status, preserved ? "waiting" : "cancelled");
          assert.equal(requestTurnItem?.status, preserved ? "waiting" : "cancelled");
        });

        yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 cancels a pending approval when a detach releases its session",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const projectId = yield* idAllocator.allocate.project({
            fixtureName: "provider-session-manager-detach-request",
          });
          const threadId = yield* idAllocator.allocate.thread({
            fixtureName: "provider-session-manager-detach-request",
            projectId,
          });
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
          });

          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          const pendingRequest = yield* makePendingRuntimeRequestEvents({
            idAllocator,
            threadId,
            providerSessionId,
            providerThread,
            now,
          });
          yield* eventSink.write({ events: pendingRequest.events });
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });

          yield* manager.detach({ providerSessionId, threadId, detail: "Workspace changed." });

          assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
          const projection = yield* projectionStore.getThreadProjection(threadId);
          const request = projection.runtimeRequests.find(
            (candidate) => candidate.id === pendingRequest.requestId,
          );
          assert.equal(request?.status, "cancelled");
          assert.equal(request?.responseCapability.type, "not_resumable");
        });

        yield* effect.pipe(
          Effect.provide(
            layerTest({ state, idleTimeoutMs: 60_000, capabilities: ExclusiveCapabilities }),
          ),
        );
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 persists session-scoped requests and recovered commands without a run",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const projectId = yield* idAllocator.allocate.project({
            fixtureName: "provider-session-manager-session-request",
          });
          const threadId = yield* idAllocator.allocate.thread({
            fixtureName: "provider-session-manager-session-request",
            projectId,
          });
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
          });

          const otherThreadId = yield* idAllocator.allocate.thread({
            fixtureName: "unattached-shell-owner",
            projectId,
          });
          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
              yield* makeThreadCreatedEvent({ idAllocator, threadId: otherThreadId, now }),
            ],
          });
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const pendingRequest = yield* makePendingRuntimeRequestEvents({
            idAllocator,
            threadId,
            providerSessionId,
            providerThread,
            now,
          });
          const shellId = "sh_recovered";
          const command = {
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: CODEX_DRIVER,
              nativeItemId: shellId,
            }),
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: providerThread.id,
            providerTurnId: null,
            nativeItemRef: { driver: CODEX_DRIVER, nativeId: shellId, strength: "strong" as const },
            parentItemId: null,
            ordinal: 0,
            status: "running" as const,
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "command_execution" as const,
            input: "echo retained",
            output: "retained",
          };
          const anchored = {
            ...command,
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: CODEX_DRIVER,
              nativeItemId: "sh_anchored",
            }),
            runId: idAllocator.derive.run({ threadId, ordinal: 1 }),
          };
          const commandEvents = [
            {
              type: "turn_item.updated" as const,
              driver: CODEX_DRIVER,
              turnItem: anchored,
              sessionScoped: true,
            },
            {
              type: "turn_item.updated" as const,
              driver: CODEX_DRIVER,
              turnItem: command,
              sessionScoped: true,
            },
            {
              type: "provider_thread.updated" as const,
              driver: CODEX_DRIVER,
              providerThread: {
                ...providerThread,
                pendingBackgroundTasks: [{ taskId: shellId, kind: "command" as const }],
              },
              sessionScoped: true,
            },
            {
              type: "turn_item.updated" as const,
              driver: CODEX_DRIVER,
              sessionScoped: true,
              turnItem: {
                ...command,
                status: "completed" as const,
                output: "retained\nfinished",
                completedAt: now,
              },
            },
            {
              type: "provider_thread.updated" as const,
              driver: CODEX_DRIVER,
              providerThread: { ...providerThread, pendingBackgroundTasks: [] },
              sessionScoped: true,
            },
          ];
          const afterSequence = yield* eventSink.latestSequence({ threadId });
          const persistedFiber = yield* eventSink.stream({ threadId, afterSequence }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "runtime-request.updated" ||
                stored.event.type === "node.updated" ||
                (stored.event.type === "turn-item.updated" &&
                  stored.event.payload.type === "approval_request"),
            ),
            Stream.take(3),
            Stream.runCollect,
            Effect.forkScoped,
          );
          const adapterEvents = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
          assert.isDefined(adapterEvents);
          yield* Queue.offerAll(adapterEvents!, [
            ...commandEvents,
            {
              type: "turn_item.updated",
              driver: CODEX_DRIVER,
              sessionScoped: true,
              turnItem: { ...command, threadId: otherThreadId },
            },
            {
              type: "provider_thread.updated",
              driver: CODEX_DRIVER,
              providerThread: { ...providerThread, appThreadId: otherThreadId },
              sessionScoped: true,
            },
            ...pendingRequest.providerEvents,
          ]);
          const persisted = Array.from(yield* Fiber.join(persistedFiber));

          assert.sameMembers(
            persisted.map((stored) => stored.event.type),
            ["runtime-request.updated", "node.updated", "turn-item.updated"],
          );
          const projection = yield* projectionStore.getThreadProjection(threadId);
          const request = projection.runtimeRequests.find(
            (candidate) => candidate.id === pendingRequest.requestId,
          );
          const node = projection.nodes.find((candidate) => candidate.id === pendingRequest.nodeId);
          const turnItem = projection.turnItems.find(
            (candidate) =>
              candidate.type === "approval_request" &&
              candidate.requestId === pendingRequest.requestId,
          );
          const recovered = projection.turnItems.find((item) => item.id === command.id);
          assert.deepInclude(recovered, {
            runId: null,
            status: "completed",
            output: "retained\nfinished",
          });
          assert.deepEqual(
            projection.providerThreads.find((item) => item.id === providerThread.id)
              ?.pendingBackgroundTasks,
            [],
          );
          assert.deepInclude(
            projection.turnItems.find((item) => item.id === anchored.id),
            { runId: anchored.runId, output: "retained" },
          );
          assert.isEmpty(projection.runs);
          const unrelated = yield* projectionStore.getThreadProjection(otherThreadId);
          assert.isEmpty(unrelated.turnItems);
          assert.isEmpty(unrelated.providerThreads);
          assert.equal(request?.status, "pending");
          assert.equal(request?.providerTurnId, null);
          assert.equal(node?.runId, null);
          assert.equal(node?.status, "waiting");
          assert.equal(turnItem?.runId, null);
          assert.equal(turnItem?.status, "waiting");
        });

        yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
      }),
  );

  it.effect.each([
    { name: "default load key", normalizeThreadLoadModelSelection: undefined },
    {
      name: "Codex load key",
      normalizeThreadLoadModelSelection: normalizeCodexThreadLoadModelSelection,
    },
  ])(
    "ProviderSessionManagerV2 opens one shared runtime, broadcasts events, and detaches threads independently ($name)",
    ({ normalizeThreadLoadModelSelection }) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const listening = yield* Ref.make(true);
        const settings = yield* ServerSettings.ServerSettingsService.pipe(
          Effect.provide(ServerSettings.layerTest()),
        );
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const sql = yield* SqlClient.SqlClient;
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
            const subscription = yield* secondRuntime.subscribeEvents!();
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
            assert.equal(
              (yield* Ref.get(state)).resumeCount,
              resumeCount,
              `${effort} effort reload`,
            );
          }
          // The viewer returns while a dev server is still keeping both idle timers alive.
          yield* TestClock.adjust("3 minutes");
          yield* (yield* ThreadViewers.ThreadViewers).view(secondThreadId);
          yield* Ref.set(listening, false);
          yield* TestClock.adjust("3 minutes");
          assert.isTrue(yield* manager.isLive(providerSessionId));
          yield* resumeSecondThread;
          assert.equal((yield* Ref.get(state)).resumeCount, resumeCount);
          yield* secondRuntime.resumeThread({
            providerThread: secondProviderThread,
            threadId: secondThreadId,
            modelSelection: { ...modelSelection, model: "gpt-5.4-mini" },
            runtimePolicy,
          });
          assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);
          yield* resumeSecondThread;
          assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);
          // Linked environments are always on, so no setting change reloads a thread's tools.
          assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);
          const subscribe = firstRuntime.subscribeEvents;
          assert.isDefined(subscribe);
          if (subscribe === undefined) return;
          const firstSubscription = yield* subscribe();
          const secondSubscription = yield* subscribe();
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

          assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [secondNativeThreadId]);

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
            policy: ProviderAdapter.ProviderAdapterRuntimePolicy;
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

          // Undecodable, so a detach that reads finished turns fails to interrupt the running one.
          yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
          (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json)
          VALUES ('finished-turn', ${firstThreadId}, ${firstProviderThread.id}, 'finished-node', 0,
            'completed', '{}')`;
          yield* manager.detach({ providerSessionId, threadId: firstThreadId });
          assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
          assert.equal((yield* Ref.get(state)).closeCount, 0);
          assert.equal((yield* Ref.get(state)).interruptCount, 1);
          assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [
            secondNativeThreadId,
            "native-thread:first",
          ]);

          yield* manager.detach({ providerSessionId, threadId: secondThreadId });
          yield* TestClock.adjust("2 minutes");
          assert.equal((yield* Ref.get(state)).closeCount, 1);
        });

        yield* effect.pipe(
          Effect.provide(
            Layer.merge(
              layerTest({
                state,
                ...(normalizeThreadLoadModelSelection === undefined
                  ? {}
                  : { normalizeThreadLoadModelSelection }),
                portDiscoveryLayer: PortScanner.layerTestWith({
                  hasAgentServerForThreads: () => Ref.get(listening),
                }),
                serverSettingsLayer: Layer.succeed(ServerSettings.ServerSettingsService, settings),
              }),
              layerTestDatabase,
            ),
          ),
        );
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 detaching a parent keeps an attached delegated child's thread loaded",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const projectId = yield* idAllocator.allocate.project({
            fixtureName: "provider-session-manager-delegated-child",
          });
          const parentThreadId = yield* idAllocator.allocate.thread({
            fixtureName: "provider-session-manager-delegated-child-parent",
            projectId,
          });
          const childThreadId = yield* idAllocator.allocate.thread({
            fixtureName: "provider-session-manager-delegated-child-child",
            projectId,
          });
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          const parentProviderThread = makeProviderThread({
            idAllocator,
            threadId: parentThreadId,
            providerSessionId,
            now,
            nativeThreadId: "native-parent",
          });
          const childProviderThread = makeProviderThread({
            idAllocator,
            threadId: childThreadId,
            providerSessionId,
            now,
            nativeThreadId: "native-child",
          });
          const childRunId = idAllocator.derive.run({ threadId: childThreadId, ordinal: 2 });
          const parentRunId = idAllocator.derive.run({ threadId: parentThreadId, ordinal: 1 });
          const subagentId = idAllocator.derive.rootNode({ runId: childRunId });

          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId: parentThreadId, now }),
              yield* makeThreadCreatedEvent({ idAllocator, threadId: childThreadId, now }),
              {
                id: yield* idAllocator.allocate.event({ threadId: parentThreadId }),
                type: "provider-thread.updated",
                threadId: parentThreadId,
                driver: CODEX_DRIVER,
                occurredAt: now,
                payload: parentProviderThread,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
                type: "provider-thread.updated",
                threadId: childThreadId,
                driver: CODEX_DRIVER,
                occurredAt: now,
                payload: childProviderThread,
              },
              // The delegated task record already finished; the child was then sent a
              // follow-up and is running a later turn of its own.
              {
                id: yield* idAllocator.allocate.event({ threadId: parentThreadId }),
                type: "subagent.updated",
                threadId: parentThreadId,
                nodeId: subagentId,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  id: subagentId,
                  threadId: parentThreadId,
                  runId: null,
                  parentNodeId: idAllocator.derive.rootNode({ runId: parentRunId }),
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CODEX_DRIVER,
                  providerInstanceId: modelSelection.instanceId,
                  providerThreadId: childProviderThread.id,
                  childThreadId,
                  nativeTaskRef: null,
                  prompt: "Delegated work",
                  title: "Delegated child",
                  model: modelSelection.model,
                  status: "completed",
                  result: "first result",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
              {
                id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
                type: "provider-turn.updated",
                threadId: childThreadId,
                runId: childRunId,
                driver: CODEX_DRIVER,
                occurredAt: now,
                payload: {
                  id: idAllocator.derive.providerTurn({
                    driver: CODEX_DRIVER,
                    nativeTurnId: "native-child-turn",
                  }),
                  providerThreadId: childProviderThread.id,
                  nodeId: idAllocator.derive.rootNode({ runId: childRunId }),
                  runAttemptId: null,
                  nativeTurnRef: null,
                  ordinal: 2,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              },
            ],
          });
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId: parentThreadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId: childThreadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });

          yield* manager.detach({ providerSessionId, threadId: parentThreadId });

          const afterParentDetach = yield* Ref.get(state);
          assert.equal(afterParentDetach.interruptCount, 0);
          assert.deepEqual(afterParentDetach.unloadedNativeThreadIds, ["native-parent"]);

          yield* manager.detach({ providerSessionId, threadId: childThreadId });
          assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [
            "native-parent",
            "native-child",
          ]);
        });

        yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 invalidates only errored threads and keeps reusable session errors cached",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const openCachedRuntime = Effect.fnUntraced(function* (
            threadId: ThreadId,
            sharedSessionId?: ProviderSessionId,
          ) {
            const providerSessionId =
              sharedSessionId ??
              (yield* idAllocator.allocate.providerSession({
                providerInstanceId: modelSelection.instanceId,
                threadId,
              }));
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
            const providerThread = makeProviderThread({
              idAllocator,
              threadId,
              providerSessionId,
              now,
              nativeThreadId: String(threadId),
            });
            const resume = runtime.resumeThread({
              providerThread,
              threadId,
              modelSelection,
              runtimePolicy,
            });
            yield* resume;
            yield* resume;
            return { runtime, providerThread, resume };
          });
          const failed = yield* openCachedRuntime(ThreadId.make("idle-failed-runtime"));
          const healthy = yield* openCachedRuntime(ThreadId.make("idle-healthy-runtime"));
          const sibling = yield* openCachedRuntime(
            ThreadId.make("idle-healthy-sibling"),
            failed.runtime.providerSessionId,
          );
          assert.strictEqual(sibling.runtime, failed.runtime);
          assert.equal((yield* Ref.get(state)).openCount, 2);
          assert.equal((yield* Ref.get(state)).resumeCount, 3);

          const queue = (yield* Ref.get(state)).eventQueues.get(
            String(failed.runtime.providerSessionId),
          );
          assert.isDefined(queue);
          const publish = Effect.fnUntraced(function* (
            event: ProviderAdapter.ProviderAdapterEvent,
          ) {
            const subscription = yield* failed.runtime.subscribeEvents!();
            yield* Queue.offer(queue!, event);
            // Observing the exact event ensures the manager has handled it before resuming.
            assert.deepEqual(yield* subscription.events.pipe(Stream.runHead), Option.some(event));
          });
          const countRawResumes = Effect.fnUntraced(function* (cached: typeof failed) {
            const before = (yield* Ref.get(state)).resumeCount;
            yield* cached.resume;
            return (yield* Ref.get(state)).resumeCount - before;
          });
          yield* publish({
            type: "provider_thread.updated",
            driver: CODEX_DRIVER,
            providerThread: failed.providerThread,
          });
          yield* publish({
            type: "provider_session.updated",
            driver: CODEX_DRIVER,
            providerSession: {
              ...failed.runtime.providerSession,
              status: "error",
              lastError: "Reusable turn failure",
            },
          });
          const afterSessionError = {
            reusableThread: yield* countRawResumes(failed),
            siblingThread: yield* countRawResumes(sibling),
          };

          yield* publish({
            type: "provider_thread.updated",
            driver: CODEX_DRIVER,
            providerThread: { ...failed.providerThread, status: "error" },
          });
          const afterThreadError = {
            healthyRuntime: yield* countRawResumes(healthy),
            siblingThread: yield* countRawResumes(sibling),
            failedThread: yield* countRawResumes(failed),
            failedThreadAgain: yield* countRawResumes(failed),
          };
          assert.deepEqual(
            { afterSessionError, afterThreadError },
            {
              afterSessionError: { reusableThread: 0, siblingThread: 0 },
              afterThreadError: {
                healthyRuntime: 0,
                siblingThread: 0,
                failedThread: 1,
                failedThreadAgain: 0,
              },
            },
          );
        });

        yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 keeps an attached native child loaded when its parent detaches",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const { manager, parent, resumeChild } = yield* makeNativeChildFixture();
          yield* resumeChild;
          yield* manager.detach(parent);

          assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);
          // The child's next turn trusts the manager's loaded cache, so the
          // native thread must still be loaded for that turn to be heard.
          yield* resumeChild;
          assert.equal((yield* Ref.get(state)).resumeCount, 1);
          assert.isTrue(yield* manager.isLive(parent.providerSessionId));
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })), Effect.scoped);
      }),
  );

  // regression: #48590 a native subagent kept its MCP servers after its parent's idle unload
  it.effect.each([{ childAttached: false }] as const)(
    "ProviderSessionManagerV2 idle-unloads a parent's unattached native child (child attached: $childAttached)",
    ({ childAttached }) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const { parent, runtime, resumeChild } = yield* makeNativeChildFixture();
          if (childAttached) yield* resumeChild;
          const now = yield* DateTime.now;
          const { threadId, providerSessionId } = parent;
          const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
          });
          yield* eventSink.write({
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
          yield* runtime.startTurn({
            ...makeTestAdmission().input,
            appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
            threadId,
            runId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId }),
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "server",
              messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
              text: "Spawn a subagent.",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          });
          const subscription = yield* runtime.subscribeEvents!();
          yield* Queue.offer((yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!, {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: providerThread.id,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: CODEX_DRIVER,
              nativeTurnId: "native-parent-turn",
            }),
            runOrdinal: 1,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* subscription.events.pipe(Stream.runHead);
          yield* TestClock.adjust("1 second");

          assert.deepEqual(
            (yield* Ref.get(state)).unloadedNativeThreadIds,
            childAttached ? ["native-thread"] : ["native-thread", "native-child-thread"],
          );
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 1000,
              // Another thread's work keeps the shared session open past the parent's idle unload.
              hasPendingBackgroundWork: Effect.succeed(true),
            }),
          ),
          Effect.scoped,
        );
      }),
  );

  it.effect.each([
    { keptOpen: true, archive: "succeeds" },
    { keptOpen: false, archive: "succeeds" },
    { keptOpen: false, archive: "fails" },
    { keptOpen: false, archive: "hangs" },
  ] as const)(
    "ProviderSessionManagerV2 archives an idle delegated child once its parent has the result (session kept open: $keptOpen, archive $archive)",
    ({ keptOpen, archive }) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const unloads = yield* Queue.unbounded<string>();
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const parentThreadId = ThreadId.make("thread-provider-session-manager-archive-parent");
          const parentRunId = idAllocator.derive.run({ threadId: parentThreadId, ordinal: 1 });
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId: parentThreadId, now })],
          });
          let deliverPending: OrchestrationV2DomainEvent | undefined;
          for (const delivery of ["pending", "delivered"] as const) {
            const threadId = ThreadId.make(`thread-provider-session-manager-archive-${delivery}`);
            const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
            const taskId = idAllocator.derive.rootNode({ runId });
            const providerThread = makeProviderThread({
              idAllocator,
              threadId,
              providerSessionId,
              now,
              nativeThreadId: `native-${delivery}`,
            });
            const created = yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now,
              delegatedBy: parentThreadId,
            });
            const taskEvent = (state: "pending" | "delivered") =>
              Effect.gen(function* () {
                return {
                  id: yield* idAllocator.allocate.event({ threadId: parentThreadId }),
                  type: "subagent.updated",
                  threadId: parentThreadId,
                  nodeId: taskId,
                  providerInstanceId: modelSelection.instanceId,
                  occurredAt: now,
                  payload: {
                    id: taskId,
                    threadId: parentThreadId,
                    runId: parentRunId,
                    parentNodeId: idAllocator.derive.rootNode({ runId: parentRunId }),
                    origin: "app_owned",
                    createdBy: "agent",
                    driver: CODEX_DRIVER,
                    providerInstanceId: modelSelection.instanceId,
                    providerThreadId: null,
                    childThreadId: threadId,
                    nativeTaskRef: null,
                    prompt: "Delegated work",
                    title: null,
                    model: null,
                    completionDelivery: { state, observedByRunId: null },
                    status: "completed",
                    result: "Done.",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
                } satisfies OrchestrationV2DomainEvent;
              });
            if (delivery === "pending") deliverPending = yield* taskEvent("delivered");
            yield* eventSink.write({
              events: [
                {
                  ...created,
                  payload: { ...created.payload, forkedFrom: { type: "node", nodeId: taskId } },
                },
                yield* taskEvent(delivery),
              ],
            });
            const runtime = yield* manager.open({
              ...makeTestAdmission().input,
              threadId,
              providerSessionId,
              modelSelection,
              runtimePolicy,
            });
            yield* startTestTurn(runtime, {
              ...makeTestAdmission().input,
              appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
              threadId,
              runId,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
              rootNodeId: idAllocator.derive.rootNode({ runId }),
              providerThread,
              message: {
                createdBy: "agent",
                creationSource: "server",
                messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
                text: "Delegated work",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            });
            // The pump marks the thread idle before subscribers see its terminal.
            const subscription = yield* runtime.subscribeEvents!();
            yield* Queue.offer(
              (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!,
              {
                type: "turn.terminal",
                driver: CODEX_DRIVER,
                providerThreadId: providerThread.id,
                providerTurnId: idAllocator.derive.providerTurn({
                  driver: CODEX_DRIVER,
                  nativeTurnId: `native-turn-${delivery}`,
                }),
                runOrdinal: 1,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            );
            yield* subscription.events.pipe(Stream.runHead);
          }

          yield* TestClock.adjust("1 second");
          assert.equal(yield* Queue.take(unloads), "archive:native-delivered");
          if (archive !== "succeeds") {
            if (archive === "hangs") yield* TestClock.adjust("10 seconds");
            // An archive that never finished may have left the thread loaded.
            assert.equal(yield* Queue.take(unloads), "unload:native-delivered");
            return;
          }
          // The pending child stays loaded, and keeps the session open, until its parent takes the result.
          yield* eventSink.write({ events: [deliverPending!] });
          yield* TestClock.adjust("1 second");
          assert.equal(yield* Queue.take(unloads), "archive:native-pending");
          if (!keptOpen) assert.equal(yield* Queue.take(unloads), "close");
        });

        yield* effect.pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 1000,
              unloads,
              ...(archive === "fails"
                ? { archive: unimplemented("archive refused") }
                : archive === "hangs"
                  ? { archive: Effect.never }
                  : {}),
              // Another thread's work keeps the shared session open past the children's idle unloads.
              hasPendingBackgroundWork: Effect.succeed(keptOpen),
            }),
          ),
        );
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 archives a delivered delegated child when a settle detaches it before its idle unload",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const unloads = yield* Queue.unbounded<string>();
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const parentThreadId = ThreadId.make("thread-provider-session-manager-settle-parent");
          const parentRunId = idAllocator.derive.run({ threadId: parentThreadId, ordinal: 1 });
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          const threadId = ThreadId.make("thread-provider-session-manager-settle-child");
          const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
          const taskId = idAllocator.derive.rootNode({ runId });
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: "native-settled",
          });
          const created = yield* makeThreadCreatedEvent({
            idAllocator,
            threadId,
            now,
            delegatedBy: parentThreadId,
          });
          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId: parentThreadId, now }),
              {
                ...created,
                payload: { ...created.payload, forkedFrom: { type: "node", nodeId: taskId } },
              },
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: providerThread,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId: parentThreadId }),
                type: "subagent.updated",
                threadId: parentThreadId,
                nodeId: taskId,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  id: taskId,
                  threadId: parentThreadId,
                  runId: parentRunId,
                  parentNodeId: idAllocator.derive.rootNode({ runId: parentRunId }),
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CODEX_DRIVER,
                  providerInstanceId: modelSelection.instanceId,
                  providerThreadId: null,
                  childThreadId: threadId,
                  nativeTaskRef: null,
                  prompt: "Delegated work",
                  title: null,
                  model: null,
                  completionDelivery: { state: "delivered", observedByRunId: null },
                  status: "completed",
                  result: "Done.",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              } satisfies OrchestrationV2DomainEvent,
            ],
          });
          const admission = makeTestAdmission();
          const runtime = yield* manager.open({
            ...admission.input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* runtime.startTurn({
            ...admission.input,
            appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
            threadId,
            runId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId }),
            providerThread,
            message: {
              createdBy: "agent",
              creationSource: "server",
              messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
              text: "Delegated work",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          });
          const subscription = yield* runtime.subscribeEvents!();
          yield* Queue.offer((yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!, {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: providerThread.id,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: CODEX_DRIVER,
              nativeTurnId: "native-turn-settled",
            }),
            runOrdinal: 1,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* subscription.events.pipe(Stream.runHead);

          // Auto-settle detaches the finished child before its idle unload fires.
          yield* manager.detach({ providerSessionId, threadId });
          assert.equal(yield* Queue.take(unloads), "archive:native-settled");
        });

        yield* effect.pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 1000,
              unloads,
              hasPendingBackgroundWork: Effect.succeed(true),
            }),
          ),
        );
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 unloads each idle native thread a fresh session replaced in the same app thread",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-provider-session-manager-fresh-rounds");
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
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
          // Each scheduled "fresh session" round opens a new native thread in the same app thread.
          for (const round of [1, 2]) {
            const runId = idAllocator.derive.run({ threadId, ordinal: round });
            const providerThread = makeProviderThread({
              idAllocator,
              threadId,
              providerSessionId,
              now,
              nativeThreadId: `native-round-${round}`,
            });
            yield* startTestTurn(runtime, {
              ...makeTestAdmission().input,
              appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
              threadId,
              runId,
              runOrdinal: round,
              providerTurnOrdinal: 1,
              attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
              rootNodeId: idAllocator.derive.rootNode({ runId }),
              providerThread,
              message: {
                createdBy: "user",
                creationSource: "server",
                messageId: yield* idAllocator.allocate.message({ threadId, ordinal: round }),
                text: "Reply with OK.",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            });
            const subscription = yield* runtime.subscribeEvents!();
            yield* Queue.offer(
              (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!,
              {
                type: "turn.terminal",
                driver: CODEX_DRIVER,
                providerThreadId: providerThread.id,
                providerTurnId: idAllocator.derive.providerTurn({
                  driver: CODEX_DRIVER,
                  nativeTurnId: `native-turn-${round}`,
                }),
                runOrdinal: round,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            );
            yield* subscription.events.pipe(Stream.runHead);
          }

          yield* TestClock.adjust("1 second");
          assert.sameMembers(
            [...(yield* Ref.get(state)).unloadedNativeThreadIds],
            ["native-round-1", "native-round-2"],
          );
        });

        yield* effect.pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 1000,
              // Keep the shared app-server open, as other conversations do.
              hasPendingBackgroundWork: Effect.succeed(true),
            }),
          ),
        );
      }),
  );

  it.effect(
    "account transfer retires the parent writer when its projection includes an attached native child",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const reached = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const retired: Array<ProviderThreadId> = [];
        const target = ProviderInstanceId.make("native-parent-target");
        yield* Effect.gen(function* () {
          const fixture = yield* makeNativeChildFixture();
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const parentProvider = {
            ...makeProviderThread({
              idAllocator: fixture.idAllocator,
              threadId: fixture.parent.threadId,
              providerSessionId: fixture.parent.providerSessionId,
              nativeThreadId: "native-parent-thread",
              now: fixture.now,
            }),
            runtimeIdentity: {
              runtimeGeneration: "native-parent-generation",
              requested: ProviderAdapter.requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
              observed: ProviderAdapter.unobservedRuntimeIdentity(),
            },
          };
          yield* fixture.eventSink.write({
            events: [
              {
                id: yield* fixture.idAllocator.allocate.event({
                  threadId: fixture.parent.threadId,
                }),
                type: "provider-thread.updated",
                threadId: fixture.parent.threadId,
                occurredAt: fixture.now,
                payload: parentProvider,
              },
            ],
          });
          yield* fixture.runtime.resumeThread({
            providerThread: parentProvider,
            threadId: fixture.parent.threadId,
            modelSelection,
            runtimePolicy,
          });
          yield* fixture.resumeChild;
          const before = yield* store.getThreadRecords(fixture.parent.threadId, [
            "providerThreads",
          ]);
          assert.lengthOf(before.providerThreads, 2);
          yield* store.apply({
            id: EventId.make("native-parent:select-target"),
            type: "thread.model-selection-updated",
            threadId: fixture.parent.threadId,
            occurredAt: fixture.now,
            payload: {
              ...(yield* store.getThread(fixture.parent.threadId)),
              modelSelection: { ...modelSelection, instanceId: target },
              providerInstanceId: target,
            },
          });
          yield* fixture.manager.detach({ ...fixture.parent, retireOnAccountTransfer: true });
          yield* Deferred.await(reached);
          assert.deepEqual(retired, [parentProvider.id]);
          assert.isTrue(yield* fixture.manager.hasRetiredWriter!(fixture.parent));
          const waiting = yield* fixture.manager.awaitThreadRetirement!({
            threadId: fixture.parent.threadId,
            instanceId: target,
          }).pipe(Effect.forkChild);
          yield* Deferred.succeed(released, undefined);
          yield* Fiber.join(waiting);
          yield* fixture.resumeChild;
          assert.equal((yield* Ref.get(state)).resumeCount, 2);
          assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);
          assert.equal((yield* Ref.get(state)).closeCount, 0);
          assert.isTrue(yield* fixture.manager.isLive(fixture.parent.providerSessionId));
        }).pipe(
          Effect.ensuring(Deferred.succeed(released, undefined)),
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              getMetadata: () =>
                Effect.succeed({
                  driver: CODEX_DRIVER,
                  continuationKey: "shared-parent-and-child",
                  enabled: true,
                  capabilities: CodexCapabilities,
                }),
              retireThreadForTransfer: ({ providerThread, allowProducerRetirement }) =>
                Effect.gen(function* () {
                  assert.isFalse(allowProducerRetirement);
                  retired.push(providerThread.id);
                  yield* Deferred.succeed(reached, undefined);
                  yield* Deferred.await(released);
                  return {
                    binding: ProviderAdapter.runtimeBinding(
                      providerThread,
                      "native-parent-generation",
                    )!,
                    evidence: "thread_closed" as const,
                  };
                }),
            }),
          ),
        );
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 unloads the handoff thread and keeps its child with background work loaded",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const { manager, parent, resumeChild, runtime } = yield* makeNativeChildFixture();
          const now = yield* DateTime.now;
          const { threadId, providerSessionId } = parent;
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
          });
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "provider-thread.updated",
                threadId,
                driver: CODEX_DRIVER,
                occurredAt: now,
                payload: providerThread,
              },
            ],
          });
          yield* runtime.resumeThread({ providerThread, threadId, modelSelection, runtimePolicy });
          yield* resumeChild;

          // A restart_and_resume switch moves the same row to the other instance's session.
          const otherInstanceId = ProviderInstanceId.make("codex-other");
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "provider-thread.updated",
                threadId,
                driver: CODEX_DRIVER,
                occurredAt: now,
                payload: {
                  ...providerThread,
                  providerInstanceId: otherInstanceId,
                  providerSessionId: idAllocator.derive.providerSession({
                    providerInstanceId: otherInstanceId,
                  }),
                },
              },
            ],
          });
          yield* manager.detach({ ...parent, handoffProviderThread: providerThread });

          assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["native-thread"]);
          assert.isTrue(yield* manager.isLive(providerSessionId));
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 1000,
              hasPendingBackgroundWorkForThread: Effect.succeed(true),
            }),
          ),
          Effect.scoped,
        );
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 detaches an idle-unloaded thread so later session updates skip it",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const eventStore = yield* EventStore.EventStoreV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const finishedThreadId = ThreadId.make("thread-provider-session-manager-idle-detach");
          const liveThreadId = ThreadId.make("thread-provider-session-manager-idle-detach-live");
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId: finishedThreadId, now }),
              yield* makeThreadCreatedEvent({ idAllocator, threadId: liveThreadId, now }),
            ],
          });
          const admission = makeTestAdmission();
          const runtime = yield* manager.open({
            ...admission.input,
            threadId: finishedThreadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId: liveThreadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const runId = idAllocator.derive.run({ threadId: finishedThreadId, ordinal: 1 });
          const providerThread = makeProviderThread({
            idAllocator,
            threadId: finishedThreadId,
            providerSessionId,
            now,
            nativeThreadId: "native-idle-detach",
          });
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: finishedThreadId }),
                type: "provider-thread.updated",
                threadId: finishedThreadId,
                occurredAt: now,
                payload: providerThread,
              },
            ],
          });
          yield* runtime.startTurn({
            ...admission.input,
            appThread: (yield* projectionStore.getThreadProjection(finishedThreadId)).thread,
            threadId: finishedThreadId,
            runId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId }),
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "server",
              messageId: yield* idAllocator.allocate.message({
                threadId: finishedThreadId,
                ordinal: 1,
              }),
              text: "Reply with OK.",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          });
          const subscription = yield* runtime.subscribeEvents!();
          const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
          yield* Queue.offer(adapterQueue, {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: providerThread.id,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: CODEX_DRIVER,
              nativeTurnId: "native-idle-detach-turn",
            }),
            runOrdinal: 1,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* subscription.events.pipe(Stream.runHead);
          yield* TestClock.adjust("1 second");
          assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["native-idle-detach"]);

          // The pump persists a session update before it publishes it to subscribers.
          const updates = yield* runtime.subscribeEvents!();
          yield* Queue.offer(adapterQueue, {
            type: "provider_session.updated",
            driver: CODEX_DRIVER,
            providerSession: { ...runtime.providerSession, startupPhase: "mcp", updatedAt: now },
          });
          yield* updates.events.pipe(Stream.runHead);

          const count = (threadId: ThreadId, eventType: OrchestrationV2DomainEvent["type"]) =>
            eventStore.read({ threadId, eventType }).pipe(
              Stream.runCollect,
              Effect.map((events) => events.length),
            );
          assert.equal(yield* count(finishedThreadId, "provider-session.detached"), 1);
          assert.equal(yield* count(finishedThreadId, "provider-session.updated"), 0);
          assert.equal(yield* count(liveThreadId, "provider-session.updated"), 1);
        });

        yield* effect.pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 1000,
              hasPendingBackgroundWork: Effect.succeed(true),
            }),
          ),
        );
      }),
  );
  function runIdleThreadUnloadScenario<E>(
    name: string,
    scenario: (input: {
      readonly state: Ref.Ref<TestProviderRuntimeState>;
      readonly manager: ProviderSessionManager.ProviderSessionManagerV2Shape;
      readonly providerSessionId: ProviderSessionId;
      readonly threadA: ThreadId;
      readonly threadB: ThreadId;
      readonly providerThreadOf: (threadId: ThreadId) => OrchestrationV2ProviderThread;
      /** Starts run `ordinal` on a thread and returns once the provider accepted it. */
      readonly startTurn: (threadId: ThreadId, ordinal: number) => Effect.Effect<void>;
      readonly compact: (
        threadId: ThreadId,
        ordinal: number,
      ) => Effect.Effect<void, never, Scope.Scope>;
      readonly endTurn: (threadId: ThreadId, ordinal: number) => Effect.Effect<void>;
      readonly resume: (threadId: ThreadId) => Effect.Effect<void>;
    }) => Effect.Effect<
      void,
      E,
      ProjectionStore.ProjectionStoreV2 | ServerSettings.ServerSettingsService
    >,
    options: {
      readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
      readonly workMode?: boolean;
      readonly beforeOpen?: (input: ProviderAdapterOpenSessionInput) => Effect.Effect<void>;
      readonly readThreadActivity?: ProviderAdapterSessionRuntime["readThreadActivity"];
      readonly captureRuntimeStop?: ProviderAdapterSessionRuntime["captureRuntimeStop"];
    } = {},
  ) {
    return Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const fixture = workModeFixture();
        const retained = options.workMode ? yield* openWorkModeRetentionSession() : undefined;
        const threadA =
          retained?.threadId ?? ThreadId.make(`thread-provider-session-manager-${name}-a`);
        const threadB = ThreadId.make(`thread-provider-session-manager-${name}-b`);
        const providerSessionId =
          retained?.providerSessionId ??
          idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
        yield* eventSink.write({
          events: [
            ...(retained
              ? []
              : [yield* makeThreadCreatedEvent({ idAllocator, threadId: threadA, now })]),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadB, now }),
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
        const providerThreadOf = (threadId: ThreadId) =>
          retained && threadId === threadA
            ? fixture.providerThreads[0]!
            : makeProviderThread({
                idAllocator,
                threadId,
                providerSessionId,
                now,
                nativeThreadId: `native-${threadId}`,
              });
        const resume = (threadId: ThreadId) =>
          runtime
            .resumeThread({
              providerThread: providerThreadOf(threadId),
              threadId,
              modelSelection,
              runtimePolicy,
            })
            .pipe(Effect.asVoid, Effect.orDie);
        const makeTurnInput = (threadId: ThreadId, ordinal: number) =>
          Effect.gen(function* () {
            yield* resume(threadId);
            const runId = idAllocator.derive.run({ threadId, ordinal });
            const turn = {
              ...makeTestAdmission().input,
              appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
              threadId,
              runId,
              runOrdinal: ordinal,
              providerTurnOrdinal: ordinal,
              attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
              rootNodeId: idAllocator.derive.rootNode({ runId }),
              providerThread: providerThreadOf(threadId),
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: yield* idAllocator.allocate.message({ threadId, ordinal }),
                text: "turn",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            } satisfies ProviderAdapter.ProviderAdapterTurnInput;
            yield* persistTestTurnTarget(turn);
            return turn;
          }).pipe(
            Effect.provideService(EventSink.EventSinkV2, eventSink),
            Effect.provideService(IdAllocator.IdAllocatorV2, idAllocator),
            Effect.orDie,
          );
        const startTurn = (threadId: ThreadId, ordinal: number) =>
          makeTurnInput(threadId, ordinal).pipe(Effect.flatMap(runtime.startTurn), Effect.orDie);
        const compact = (threadId: ThreadId, ordinal: number) =>
          makeTurnInput(threadId, ordinal).pipe(
            Effect.flatMap(runtime.compactForContextHandoff!),
            Effect.asVoid,
            Effect.orDie,
          );
        const subscribe = runtime.subscribeEvents;
        assert.isDefined(subscribe);
        const endTurn = (threadId: ThreadId, ordinal: number) =>
          Effect.scoped(
            Effect.gen(function* () {
              const subscription = yield* Effect.acquireRelease(subscribe!(), (sub) => sub.close);
              const received = yield* subscription.events.pipe(
                Stream.filter((event) => event.type === "turn.terminal"),
                Stream.runHead,
                Effect.forkScoped,
              );
              const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
              assert.isDefined(queue);
              yield* Queue.offer(queue!, {
                type: "turn.terminal",
                driver: CODEX_DRIVER,
                providerThreadId: providerThreadOf(threadId).id,
                providerTurnId: idAllocator.derive.providerTurn({
                  driver: CODEX_DRIVER,
                  nativeTurnId: `native-turn-${threadId}-${ordinal}`,
                }),
                runOrdinal: ordinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              });
              yield* Fiber.join(received);
            }),
          ).pipe(Effect.orDie);

        yield* startTurn(threadB, 1);
        yield* scenario({
          state,
          manager,
          providerSessionId,
          threadA,
          threadB,
          providerThreadOf,
          startTurn,
          compact,
          endTurn,
          resume,
        });
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            compactForContextHandoff: () => Effect.succeed({ usedTokens: 1000, maxTokens: 200000 }),
            ...(options.workMode
              ? { serverSettingsLayer: ServerSettings.layerTest({ workModeEnabled: true }) }
              : {}),
            ...(options.beforeOpen === undefined ? {} : { beforeOpen: options.beforeOpen }),
            ...(options.readThreadActivity === undefined
              ? {}
              : { readThreadActivity: options.readThreadActivity }),
            ...(options.captureRuntimeStop === undefined
              ? {}
              : { captureRuntimeStop: options.captureRuntimeStop }),
            ...(options.hasPendingBackgroundWorkForThread === undefined
              ? {}
              : { hasPendingBackgroundWorkForThread: options.hasPendingBackgroundWorkForThread }),
          }),
        ),
      );
    });
  }

  it.effect.each(["dispatch", "failure"] as const)(
    "keeps handoff maintenance loaded through delivery and releases its lease: %s",
    (outcome) =>
      runIdleThreadUnloadScenario(
        `handoff-${outcome}`,
        ({ state, threadA, compact, startTurn, endTurn }) =>
          Effect.gen(function* () {
            yield* Effect.scoped(
              Effect.gen(function* () {
                yield* compact(threadA, 1);
                yield* TestClock.adjust("2 seconds");
                assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);
                if (outcome === "dispatch") yield* startTurn(threadA, 1);
                else return yield* Effect.fail("synthetic delivery failure");
              }),
            ).pipe(Effect.ignore);
            yield* TestClock.adjust("2 seconds");
            if (outcome === "dispatch") {
              assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);
              yield* endTurn(threadA, 1);
              yield* TestClock.adjust("2 seconds");
            }
            assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [
              `native-${threadA}`,
            ]);
          }),
      ),
  );

  it.effect(
    "ProviderSessionManagerV2 unloads a shared-runtime thread left idle, and reloads it on its next turn",
    () =>
      runIdleThreadUnloadScenario(
        "idle-unload",
        ({ state, manager, providerSessionId, threadA, startTurn, endTurn, resume }) =>
          Effect.gen(function* () {
            yield* startTurn(threadA, 1);
            assert.equal((yield* Ref.get(state)).resumeCount, 2);
            yield* endTurn(threadA, 1);

            yield* TestClock.adjust("500 millis");
            yield* startTurn(threadA, 2);
            yield* TestClock.adjust("1 second");
            assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);

            yield* endTurn(threadA, 2);
            yield* TestClock.adjust("1 second");
            assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [
              `native-${threadA}`,
            ]);
            assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
            assert.equal((yield* Ref.get(state)).closeCount, 0);

            const resumes = (yield* Ref.get(state)).resumeCount;
            yield* resume(threadA);
            assert.equal((yield* Ref.get(state)).resumeCount, resumes + 1);
          }),
      ),
  );

  it.effect.each(["disable", "settlement"] as const)(
    "ProviderSessionManagerV2 retains only the eligible shared-runtime Work mode thread until %s",
    (release) =>
      runIdleThreadUnloadScenario(
        `work-mode-unload-${release}`,
        ({ state, threadA, threadB, startTurn, endTurn }) =>
          Effect.gen(function* () {
            const settings = yield* ServerSettings.ServerSettingsService;
            const projections = yield* ProjectionStore.ProjectionStoreV2;
            yield* startTurn(threadA, 2);
            yield* endTurn(threadA, 2);
            yield* endTurn(threadB, 1);
            yield* TestClock.adjust("1 second");
            assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [
              `native-${threadB}`,
            ]);
            yield* TestClock.adjust("55 minutes");
            assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [
              `native-${threadB}`,
            ]);
            if (release === "disable") {
              yield* settings.updateSettings({ workModeEnabled: false });
            } else {
              const now = yield* DateTime.now;
              yield* projections.apply({
                id: EventId.make("idle-unload:settle"),
                type: "thread.settled",
                threadId: threadA,
                occurredAt: now,
                payload: {
                  ...(yield* projections.getThread(threadA)),
                  settledAt: now,
                  updatedAt: now,
                },
              });
            }
            // Keep the process busy so this proves thread unload, not session eviction.
            yield* startTurn(threadB, 2);
            yield* TestClock.adjust("1 minute");
            assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [
              `native-${threadB}`,
              workModeFixture().providerThreads[0]!.nativeThreadRef!.nativeId!,
            ]);
            assert.equal((yield* Ref.get(state)).closeCount, 0);
          }),
        { workMode: true },
      ),
  );

  it.effect("ProviderSessionManagerV2 rejects unloaded runtime reads without native probes", () =>
    Effect.gen(function* () {
      const controller = yield* Ref.make<ProviderRuntimeLifecycle | undefined>(undefined);
      const probes = yield* Ref.make(0);
      yield* runIdleThreadUnloadScenario(
        "unloaded-runtime-read",
        ({ manager, threadA, providerThreadOf, startTurn, endTurn, resume }) =>
          Effect.gen(function* () {
            yield* startTurn(threadA, 1);
            const lifecycle = yield* Ref.get(controller);
            if (!lifecycle) return yield* Effect.die("Missing runtime lifecycle");
            const generation = yield* lifecycle.reserve(threadA);
            const provider = providerThreadOf(threadA);
            yield* lifecycle.bind({
              providerThread: provider,
              runtimeGeneration: generation,
              requested: requestedRuntimeIdentity(modelSelection, CODEX_DRIVER),
              observed: unobservedRuntimeIdentity(),
            });
            const attachment = yield* manager.readCurrentThreadRuntimeAttachment!(threadA);
            assert.equal(attachment.status, "attached");
            if (attachment.status !== "attached") return yield* Effect.die("Expected attachment");

            yield* endTurn(threadA, 1);
            yield* TestClock.adjust("1 second");
            if (attachment.status === "attached") assert.isFalse(yield* attachment.isCurrent);
            assert.equal(
              (yield* manager.readCurrentThreadRuntimeAttachment!(threadA)).status,
              "stopped",
            );
            assert.deepEqual(yield* manager.observeThreadActivity!(threadA), {
              status: "unknown",
              reason: "runtime_binding_changed",
            });
            assert.isNull(yield* manager.captureCurrentThreadRuntimeStop!(threadA));

            assert.equal(yield* Ref.get(probes), 0);
            yield* resume(threadA);
            assert.equal(
              (yield* manager.readCurrentThreadRuntimeAttachment!(threadA)).status,
              "attached",
            );
            yield* manager.observeThreadActivity!(threadA);
            yield* manager.captureCurrentThreadRuntimeStop!(threadA);
            assert.equal(yield* Ref.get(probes), 2);
          }),
        {
          beforeOpen: (input) => Ref.set(controller, input.runtimeLifecycle),
          readThreadActivity: () =>
            Ref.update(probes, (count) => count + 1).pipe(
              Effect.as({ status: "unknown", reason: "test-probe" } as const),
            ),
          captureRuntimeStop: () => Ref.update(probes, (count) => count + 1).pipe(Effect.as(null)),
        },
      );
    }),
  );

  it.effect(
    "ProviderSessionManagerV2 keeps an idle shared-runtime thread loaded while its background work runs",
    () =>
      Effect.gen(function* () {
        const pendingWork = yield* Ref.make(true);
        yield* runIdleThreadUnloadScenario(
          "idle-unload-pinned",
          ({ state, threadA, startTurn, endTurn }) =>
            Effect.gen(function* () {
              yield* startTurn(threadA, 1);
              yield* endTurn(threadA, 1);
              yield* TestClock.adjust("3 seconds");
              assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);

              yield* Ref.set(pendingWork, false);
              yield* TestClock.adjust("1 second");
              assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [
                `native-${threadA}`,
              ]);
            }),
          { hasPendingBackgroundWorkForThread: Ref.get(pendingWork) },
        );
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 re-attaching a thread waits for its in-flight unload, then reloads it",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const unloadStarted = yield* Deferred.make<void>();
        const releaseUnload = yield* Deferred.make<void>();
        let resumesBeforeUnload: number | undefined;
        const beforeUnload = Effect.gen(function* () {
          yield* Deferred.succeed(unloadStarted, undefined);
          yield* Deferred.await(releaseUnload);
          resumesBeforeUnload = (yield* Ref.get(state)).resumeCount;
        });
        const effect = Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const projectId = yield* idAllocator.allocate.project({
            fixtureName: "provider-session-manager-unload-race",
          });
          const threadId = yield* idAllocator.allocate.thread({
            fixtureName: "provider-session-manager-unload-race-a",
            projectId,
          });
          const otherThreadId = yield* idAllocator.allocate.thread({
            fixtureName: "provider-session-manager-unload-race-b",
            projectId,
          });
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
          });
          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
              yield* makeThreadCreatedEvent({ idAllocator, threadId: otherThreadId, now }),
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "provider-thread.updated",
                threadId,
                driver: CODEX_DRIVER,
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
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId: otherThreadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const resume = runtime.resumeThread({
            providerThread,
            threadId,
            modelSelection,
            runtimePolicy,
          });
          yield* resume;

          const detach = yield* manager
            .detach({ providerSessionId, threadId })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(unloadStarted);
          const reattach = yield* resume.pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Deferred.succeed(releaseUnload, undefined);
          yield* Fiber.join(detach);
          yield* Fiber.join(reattach);

          assert.equal(resumesBeforeUnload, 1);
          assert.equal((yield* Ref.get(state)).resumeCount, 2);
          assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["native-thread"]);
          assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        });

        yield* effect.pipe(
          Effect.provide(layerTest({ state, idleTimeoutMs: 1000, beforeUnload })),
          Effect.scoped,
        );
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 rejects a second thread when the provider runtime is exclusive",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const settings = yield* ServerSettings.ServerSettingsService.pipe(
          Effect.provide(ServerSettings.layerTest()),
        );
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
              serverSettingsLayer: Layer.succeed(ServerSettings.ServerSettingsService, settings),
            }),
          ),
        );
      }),
  );

  it.effect.each([
    { kind: "exclusive", capabilities: ExclusiveCapabilities, reopen: true },
    { kind: "shared", capabilities: CodexCapabilities, reopen: false },
  ])("handles a workspace change for $kind sessions", ({ capabilities, reopen }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped();
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const threadId = ThreadId.make("thread-relocated-workspace");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        const input = {
          ...makeTestAdmission().input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        };
        const original = yield* manager.open(input);
        const moved = { ...input, runtimePolicy: { ...runtimePolicy, cwd } };
        const error = yield* manager
          .open({ ...moved, expectedDriver: ProviderDriverKind.make("antigravity") })
          .pipe(Effect.flip);
        assert.equal(error._tag, "ProviderSessionOpenError");
        assert.strictEqual(yield* manager.open(input), original);
        if (reopen) {
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now: yield* DateTime.now,
          });
          const busy = yield* manager.holdForTurnStart(
            { providerSessionId, providerThreadId: providerThread.id, runOrdinal: 1 },
            manager.open(moved).pipe(Effect.flip),
          );
          assert.instanceOf(busy, ProviderSessionManager.ProviderSessionOpenError);
          assert.include(String(busy.cause), "busy in the previous working directory");
          assert.strictEqual(yield* manager.open(input), original);
        }
        const replacement = yield* manager.open(moved);
        assert.equal(replacement !== original, reopen);
        assert.equal(replacement.providerSession.cwd, reopen ? cwd : runtimePolicy.cwd);
        assert.strictEqual(yield* manager.open(moved), replacement);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, capabilities })));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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

  it.effect("rejects a workspace on a disconnected drive before opening a provider session", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped();
      // Windows answers stat on a disconnected mapped drive with errno UNKNOWN, not ENOENT.
      const layerDisconnectedDrive = Layer.succeed(FileSystem.FileSystem, {
        ...fileSystem,
        stat: (path) =>
          path === cwd
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "stat",
                  pathOrDescriptor: path,
                }),
              )
            : fileSystem.stat(path),
      });
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const threadId = ThreadId.make("thread-disconnected-workspace");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        const result = yield* manager
          .open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy: { ...runtimePolicy, cwd },
          })
          .pipe(Effect.result);
        assert.equal((yield* Ref.get(state)).openCount, 0);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, ProviderWorkspaceMissingError);
        }
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, fileSystemLayer: layerDisconnectedDrive }),
        ),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("reports a deleted workspace before admission checks that also depend on it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const cwd = `${root}/removed-project-root`;
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const threadId = ThreadId.make("thread-removed-project-root");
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
        // Production admission resolves the workspace path and fails when it is gone.
        const admission = makeTestAdmission();
        admission.withdraw();
        const error = yield* manager
          .open({
            ...admission.input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy: { ...runtimePolicy, cwd },
          })
          .pipe(Effect.flip);
        assert.instanceOf(error, ProviderWorkspaceMissingError);
        assert.include(error.message, cwd);
        assert.equal(admission.checks(), 0);
        assert.equal((yield* Ref.get(state)).openCount, 0);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "rejects a deleted workspace before reusing a live session without changing its state",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped();
        const cwd = `${root}/workspace`;
        yield* fileSystem.makeDirectory(cwd);
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const threadId = ThreadId.make("thread-deleted-live-workspace");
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
          const input = {
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy: { ...runtimePolicy, cwd },
          };
          const runtime = yield* manager.open(input);
          const before = yield* projectionStore.getThreadProjection(threadId);
          yield* fileSystem.remove(cwd, { recursive: true });
          const error = yield* manager.open(input).pipe(Effect.flip);
          assert.instanceOf(error, ProviderWorkspaceMissingError);
          assert.equal((yield* Ref.get(state)).openCount, 1);
          assert.equal((yield* Ref.get(state)).closeCount, 0);
          assert.strictEqual(Option.getOrThrow(yield* manager.get(providerSessionId)), runtime);
          assert.deepEqual(
            (yield* projectionStore.getThreadProjection(threadId)).providerSessions,
            before.providerSessions,
          );
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "ProviderSessionManagerV2 applies project device access independently of browser access",
    () =>
      Effect.gen(function* () {
        const enabled = yield* runBrowserAccessScenario({
          enableAgentBrowserAccess: false,
          projectOverride: false,
          deviceOverride: true,
          enableDeviceSupport: true,
        });
        assert.isTrue(enabled?.capabilities?.has("device"));
        assert.isFalse(enabled?.browserToolsAvailable);
        const denied = yield* runBrowserAccessScenario({
          enableAgentBrowserAccess: false,
          projectOverride: false,
          deviceOverride: true,
          enableDeviceSupport: true,
          projectExists: false,
        });
        assert.isFalse(denied?.capabilities?.has("device"));
      }),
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
        const validationSpans: Tracer.Span[] = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            if (
              span.name === "ProviderSessionManager.validateProviderEvent" ||
              span.name === "ProviderEventOrigin.revalidateProviderEventOrigin"
            ) {
              validationSpans.push(span);
            }
            return span;
          },
        });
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
          const subscription = yield* runtime.subscribeEvents!();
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
            } satisfies ProviderAdapterEvent,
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
            } satisfies ProviderAdapterEvent,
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
              enableTracer: true,
              beforeEventDelivery: () =>
                Effect.gen(function* () {
                  if (boundary !== "enqueue-to-pump" || pausedFirst) return;
                  pausedFirst = true;
                  yield* Deferred.succeed(paused, undefined);
                  yield* Deferred.await(resume);
                }),
            }),
          ),
          Effect.withTracer(tracer),
          Effect.withTracerEnabled(true),
        );
        assert.deepStrictEqual(
          validationSpans.map((span) => span.name),
          ["ProviderEventOrigin.revalidateProviderEventOrigin"],
        );
        const status = validationSpans[0]!.status;
        if (status._tag !== "Ended" || !Exit.isFailure(status.exit)) {
          assert.fail("Expected a failed span for the retired producer");
        }
        assert.instanceOf(
          Cause.squash(status.exit.cause),
          ProviderEventOrigin.ProviderEventOriginStaleError,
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
          const captured = (yield* Ref.get(observedOrigins)).filter(
            (origin) => origin !== undefined,
          );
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
            assert.deepEqual(
              writes[boundaryIndex + 1]?.runtimeIdentity?.observed,
              candidateObserved,
            );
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
        if (lifecycle === undefined)
          return yield* Effect.die(new Error("missing launch lifecycle"));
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
        if (lifecycle === undefined)
          return yield* Effect.die(new Error("missing launch lifecycle"));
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
        if (lifecycle === undefined)
          return yield* Effect.die(new Error("missing launch lifecycle"));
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
              if (result.status === "unknown")
                assert.equal(result.reason, "runtime_binding_changed");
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
            installationGateLayer: Layer.succeed(
              ProviderInstallationGate.ProviderInstallationGate,
              {
                execute: (_instanceId, gated) =>
                  Effect.sync(() => {
                    admitted = false;
                  }).pipe(Effect.andThen(gated)),
                update: () => Effect.die("unused"),
                setInstallationResolver: () => Effect.void,
              },
            ),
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
          yield* manager.isMcpCallerAttached({
            ...caller,
            threadId: ThreadId.make("other-thread"),
          }),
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

  it.effect.each([
    { changed: "delegated child", before: "child-producer", after: null },
    { changed: "delegated child", before: "child-producer", after: "next-child-producer" },
    { changed: "delegated child", before: null, after: "child-producer" },
    { changed: "launching thread", before: "parent-producer", after: null },
    { changed: "launching thread", before: "parent-producer", after: "other-producer" },
    { changed: "launching thread", before: null, after: "other-producer" },
  ] as const)(
    "launch admission compares only the launching thread's predecessors: $changed $before -> $after",
    ({ changed, before, after }) =>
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
          const parentId = ThreadId.make("launch-parent");
          const childId = ThreadId.make("launch-delegated-child");
          const parentRunId = ids.derive.run({ threadId: parentId, ordinal: 1 });
          const requested = ProviderAdapter.requestedRuntimeIdentity(modelSelection, CODEX_DRIVER);
          const observed = ProviderAdapter.unobservedRuntimeIdentity();
          // Each thread has its own provider session on the same provider instance.
          const makeRow = Effect.fnUntraced(function* (threadId: ThreadId) {
            return makeProviderThread({
              idAllocator: ids,
              threadId,
              providerSessionId: yield* ids.allocate.providerSession({
                threadId,
                providerInstanceId: modelSelection.instanceId,
              }),
              nativeThreadId: `native-${threadId}`,
              now,
            });
          });
          const parent = yield* makeRow(parentId);
          const child = yield* makeRow(childId);
          const writeGeneration = Effect.fnUntraced(function* (
            row: OrchestrationV2ProviderThread,
            threadId: ThreadId,
            runtimeGeneration: string | null,
            clears: string | null = null,
          ) {
            yield* sink.write({
              // Session teardown clears a stored generation through this boundary.
              ...(clears === null
                ? {}
                : { runtimeIdentityBoundary: { expectedGeneration: clears } }),
              events: [
                {
                  id: yield* ids.allocate.event({ threadId }),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: now,
                  payload: {
                    ...row,
                    runtimeIdentity: {
                      ...(runtimeGeneration === null ? {} : { runtimeGeneration }),
                      requested,
                      observed,
                    },
                  },
                },
              ],
            });
          });
          yield* sink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator: ids, threadId: parentId, now }),
              yield* makeThreadCreatedEvent({ idAllocator: ids, threadId: childId, now }),
            ],
          });
          const changesChild = changed === "delegated child";
          yield* writeGeneration(parent, parentId, changesChild ? null : before);
          yield* writeGeneration(child, childId, changesChild ? before : null);
          yield* sink.write({
            events: [
              {
                id: yield* ids.allocate.event({ threadId: parentId }),
                type: "subagent.updated",
                threadId: parentId,
                occurredAt: now,
                payload: {
                  id: ids.derive.nodeFromProviderItem({
                    driver: CODEX_DRIVER,
                    nativeItemId: "delegated-task",
                  }),
                  threadId: parentId,
                  runId: parentRunId,
                  parentNodeId: ids.derive.rootNode({ runId: parentRunId }),
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CODEX_DRIVER,
                  providerInstanceId: modelSelection.instanceId,
                  providerThreadId: child.id,
                  childThreadId: childId,
                  nativeTaskRef: null,
                  prompt: "Reply READY",
                  title: "Delegated child",
                  model: null,
                  status: "completed",
                  result: "READY",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
          // The parent's projection reaches the child's provider thread.
          assert.sameMembers(
            (yield* store.getThreadRecords(parentId, ["providerThreads"])).providerThreads.map(
              (row) => row.id,
            ),
            [parent.id, child.id],
          );
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId: parentId,
            providerSessionId: parent.providerSessionId!,
            modelSelection,
            runtimePolicy,
          });
          const lifecycle = yield* Ref.get(lifecycleRef);
          assert.isDefined(lifecycle);
          const runtimeGeneration = yield* lifecycle!.reserve(parentId);
          yield* writeGeneration(
            changesChild ? child : parent,
            changesChild ? childId : parentId,
            after,
            after === null ? before : null,
          );
          const admission = lifecycle!.admit({ runtimeGeneration, threadId: parentId });
          if (!changesChild) {
            const error = yield* admission.pipe(Effect.flip);
            assert.equal(error._tag, "ProviderRuntimeBindingError");
            assert.equal(
              error.message,
              "Provider runtime binding failed [previous_generation_mismatch].",
            );
            return;
          }
          yield* admission;
          const bound = yield* lifecycle!.bind({
            providerThread: parent,
            runtimeGeneration,
            requested,
            observed,
          });
          assert.equal(bound.runtimeIdentity?.runtimeGeneration, runtimeGeneration);
          assert.equal(
            (yield* store.getThreadProjection(childId)).providerThreads[0]?.runtimeIdentity
              ?.runtimeGeneration ?? null,
            after,
          );
        }).pipe(
          Effect.provide(
            layerTest({
              state,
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
          assert.equal(
            recovered.nativeThreadRef?.nativeId,
            providerThread.nativeThreadRef?.nativeId,
          );
          assert.isDefined(recovered.runtimeIdentity?.runtimeGeneration);
          assert.equal(recovered.runtimeIdentity?.observed.model.status, "unknown");
          assert.equal((yield* Ref.get(state)).resumeCount, 1);
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              publishNativeLoads: true,
              beforePublication,
            }),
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

  const retainedLoadCases = [
    ["codex", "ensure", "before dispatch"],
    ["codex", "ensure", "with unknown outcome"],
    ["opencode", "ensure", "before dispatch"],
    ["opencode", "ensure", "before model change"],
    ["opencode", "ensure", "with unknown outcome"],
    ["opencode", "fork", "before dispatch"],
    ["opencode", "fork", "with unknown outcome"],
  ] as const;

  it.effect.each(retainedLoadCases)(
    "handles a failed retained %s %s %s",
    ([kind, operation, stage]) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make(kind);
        const state = yield* Ref.make(emptyState);
        const refusal = (id: ThreadId) => {
          const refused = new ProviderAdapter.ProviderAdapterProtocolError({
            driver,
            detail: "Synthetic native load admission refusal.",
          });
          return stage === "with unknown outcome"
            ? refused
            : new StartAdmission.UnappliedEnsureThread(id, refused, operation);
        };
        let loadCount = 0;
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
          const providerThread = {
            ...makeProviderThread({
              idAllocator: ids,
              threadId,
              providerSessionId,
              now,
            }),
            driver,
          };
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
          const load = (selection: ModelSelection) =>
            operation === "ensure"
              ? runtime.ensureThread({
                  threadId,
                  modelSelection: selection,
                  runtimePolicy,
                  existingProviderThread: providerThread,
                })
              : runtime.forkThread({
                  targetThreadId: threadId,
                  sourceProviderThread: providerThread,
                  modelSelection: selection,
                  runtimePolicy,
                });
          assert.isTrue(Exit.isFailure(yield* load(modelSelection).pipe(Effect.exit)));
          const retried = yield* load(
            stage === "before model change"
              ? { ...modelSelection, model: "opencode/other" }
              : modelSelection,
          ).pipe(Effect.exit);
          if (stage !== "with unknown outcome") {
            assert.isTrue(Exit.isSuccess(retried));
            assert.equal(loadCount, 2);
          } else {
            assert.isTrue(Exit.isFailure(retried));
            assert.equal(loadCount, 1);
          }
          assert.equal((yield* Ref.get(state)).openCount, 1);
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              getMetadata: () =>
                Effect.succeed({
                  driver,
                  continuationKey: kind,
                  enabled: true,
                  capabilities: CodexCapabilities,
                }),
              ensureThread: (input) =>
                Effect.suspend(() => {
                  if (++loadCount !== 1) return Effect.succeed(input.existingProviderThread!);
                  return Effect.fail(
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver,
                      threadId: input.threadId,
                      cause: refusal(input.threadId),
                    }),
                  );
                }),
              runtime: {
                forkThread: ({ sourceProviderThread, targetThreadId }) =>
                  Effect.suspend(() => {
                    if (++loadCount !== 1)
                      return Effect.succeed({
                        ...sourceProviderThread,
                        appThreadId: targetThreadId,
                      });
                    return Effect.fail(
                      new ProviderAdapter.ProviderAdapterForkThreadError({
                        driver,
                        providerThreadId: sourceProviderThread.id,
                        cause: refusal(targetThreadId),
                      }),
                    );
                  }),
              },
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
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              publishNativeLoads: true,
              beforePublication,
            }),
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
          assert.equal(
            recovered.nativeThreadRef?.nativeId,
            providerThread.nativeThreadRef?.nativeId,
          );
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
          ProviderAdapter.ProviderAdapterSessionRuntime["retireThreadForTransfer"]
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
          Effect.provide(
            layerTest({ state, idleTimeoutMs: 60_000, retireThreadForTransfer: proof }),
          ),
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

  it.effect(
    "refuses an interrupt from the previous account generation before calling the adapter",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const { runtime, providerThread } = yield* openTransferFixture(
            "interrupt-account-generation",
          );
          const interrupt = (target: OrchestrationV2ProviderThread) =>
            runtime.interruptTurn({
              providerThread: target,
              providerTurnId: ProviderTurnId.make("interrupt-account-turn"),
            });
          const stale = yield* interrupt({
            ...providerThread,
            runtimeIdentity: { ...providerThread.runtimeIdentity, runtimeGeneration: "retired" },
          }).pipe(Effect.flip);
          assert.equal(stale._tag, "ProviderRuntimeBindingError");
          assert.equal((yield* Ref.get(state)).interruptCount, 0);
          yield* interrupt(providerThread);
          assert.equal((yield* Ref.get(state)).interruptCount, 1);
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
      }),
  );

  it.effect("a committed restart permits only the captured writer and turn to be interrupted", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const { runtime, providerThread, threadId, sink, idAllocator, now } =
          yield* openTransferFixture("restart-interrupt");
        yield* runtime.resumeThread({ providerThread, threadId });
        const replacementProviderSessionId = ProviderSessionId.make(
          "restart-interrupt:replacement",
        );
        yield* sink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              occurredAt: now,
              payload: { ...providerThread, providerSessionId: replacementProviderSessionId },
            },
          ],
        });
        const providerTurnId = ProviderTurnId.make("restart-interrupt:turn");
        const binding = runtimeBinding(
          providerThread,
          providerThread.runtimeIdentity.runtimeGeneration,
        )!;
        const restart = { binding, providerTurnId, replacementProviderSessionId };
        const interrupt = runtime.interruptTurn({ providerThread, providerTurnId });
        for (const capture of [
          undefined,
          { ...restart, providerTurnId: ProviderTurnId.make("restart-interrupt:stale") },
          { ...restart, binding: { ...binding, runtimeGeneration: "retired" } },
          { ...restart, replacementProviderSessionId: ProviderSessionId.make("other") },
        ]) {
          const error = yield* interrupt.pipe(
            Effect.provideService(StartAdmission.CurrentRestartInterrupt, capture),
            Effect.flip,
          );
          assert.equal(error._tag, "ProviderRuntimeBindingError");
        }
        assert.equal((yield* Ref.get(state)).interruptCount, 0);
        yield* interrupt.pipe(
          Effect.provideService(StartAdmission.CurrentRestartInterrupt, restart),
        );
        assert.equal((yield* Ref.get(state)).interruptCount, 1);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }),
  );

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
      const proof: NonNullable<ProviderAdapterSessionRuntime["retireThreadForTransfer"]> = ({
        providerThread,
        allowProducerRetirement,
      }) =>
        Effect.gen(function* () {
          retirementCount += 1;
          assert.isTrue(allowProducerRetirement);
          assert.isDefined(source);
          if (mode === "exact") {
            assert.deepEqual(providerThread, source);
            const queue = (yield* Ref.get(state)).eventQueues.get(
              String(source!.providerSessionId),
            )!;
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
        const replacementProviderSessionId = ProviderSessionId.make(
          "committed-transfer:replacement",
        );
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

  it.effect.each(["prompt", "slow", "failed"] as const)(
    "a provider without per-thread retirement is retired by its own %s session close",
    (close) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const closing = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const fixture = yield* openTransferFixture(`close-is-retirement-${close}`);
          const binding = runtimeBinding(
            fixture.providerThread,
            fixture.providerThread.runtimeIdentity.runtimeGeneration,
          )!;
          const replacement = {
            ...fixture.input,
            providerSessionId: ProviderSessionId.make(`close-is-retirement-${close}:replacement`),
          };
          const detach = yield* fixture.manager
            .detach({
              providerSessionId: fixture.providerSessionId,
              threadId: fixture.threadId,
              providerThreadId: fixture.providerThread.id,
              requireWriterRetirement: true,
            })
            .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
          if (close === "prompt") {
            assert.isTrue(Exit.isSuccess(yield* Fiber.join(detach)));
          } else {
            yield* Effect.raceFirst(Deferred.await(closing), Fiber.await(detach));
            assert.isTrue(yield* Deferred.isDone(closing), "the switch closes the old session");
            yield* TestClock.adjust("11 seconds");
            assert.isTrue(Exit.isFailure(yield* Fiber.join(detach)));
            const captured = yield* fixture.manager.captureThreadRetirement!(binding);
            assert.isNotNull(captured);
            const receipt = yield* captured!.awaitRetired.pipe(
              Effect.forkChild({ startImmediately: true }),
            );
            const early = yield* fixture.manager
              .open(replacement)
              .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
            yield* TestClock.adjust("1 second");
            assert.equal((yield* Ref.get(state)).openCount, 1, "no second writer before the close");
            assert.isUndefined(receipt.pollUnsafe());
            if (close === "failed") {
              yield* Deferred.die(gate, "Synthetic session close failure.");
              yield* TestClock.adjust("5 minutes");
              assert.isUndefined(receipt.pollUnsafe(), "a failed close proves nothing");
              assert.equal((yield* Ref.get(state)).openCount, 1);
              yield* Fiber.interrupt(receipt);
              yield* Fiber.interrupt(early);
              return;
            }
            yield* Fiber.interrupt(early);
            yield* Deferred.succeed(gate, undefined);
            assert.equal((yield* Fiber.join(receipt)).evidence, "producer_exited");
          }
          assert.equal((yield* Ref.get(state)).closeCount, 1);
          yield* fixture.manager.open(replacement);
          assert.equal((yield* Ref.get(state)).openCount, 2);
        }).pipe(
          // Teardown closes the same scope, so a failed assertion must not leave it gated.
          Effect.ensuring(Deferred.succeed(gate, undefined)),
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              capabilities: ExclusiveCapabilities,
              closedProcessesExited: Effect.succeed(true),
              ...(close === "prompt"
                ? {}
                : {
                    hangSessionScopeClose: true,
                    scopeCloseReached: closing,
                    scopeCloseGate: gate,
                  }),
            }),
          ),
        );
      }),
  );

  it.effect.each([
    ["cannot confirm that its processes exited", {}],
    ["lost the exit of one of its processes", { closedProcessesExited: Effect.succeed(false) }],
    [
      "leaves background tasks running after its process",
      { closedProcessesExited: Effect.succeed(true), backgroundTasksEndWithProcess: false },
    ],
  ] as const)("a session close is no proof for an adapter that %s", ([, claim]) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const fixture = yield* openTransferFixture("close-is-no-proof");
        const detached = yield* fixture.manager
          .detach({
            providerSessionId: fixture.providerSessionId,
            threadId: fixture.threadId,
            providerThreadId: fixture.providerThread.id,
            requireWriterRetirement: true,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(detached));
        const replacement = yield* fixture.manager
          .open({
            ...fixture.input,
            providerSessionId: ProviderSessionId.make("close-is-no-proof:replacement"),
          })
          .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("1 second");
        assert.equal((yield* Ref.get(state)).openCount, 1, "no second writer");
        yield* Fiber.interrupt(replacement);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            capabilities: ExclusiveCapabilities,
            ...claim,
          }),
        ),
      );
    }),
  );

  it.effect("a closed session admits its replacement only once its last process exited", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const exited = yield* Deferred.make<boolean>();
      yield* Effect.gen(function* () {
        const fixture = yield* openTransferFixture("late-process-exit");
        const detach = yield* fixture.manager
          .detach({
            providerSessionId: fixture.providerSessionId,
            threadId: fixture.threadId,
            providerThreadId: fixture.providerThread.id,
            requireWriterRetirement: true,
          })
          .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("1 second");
        assert.equal((yield* Ref.get(state)).closeCount, 1, "the old session closed cleanly");
        assert.isUndefined(detach.pollUnsafe(), "its close alone is no proof");
        yield* Deferred.succeed(exited, true);
        assert.isTrue(Exit.isSuccess(yield* Fiber.join(detach)));
        yield* fixture.manager.open({
          ...fixture.input,
          providerSessionId: ProviderSessionId.make("late-process-exit:replacement"),
        });
        assert.equal((yield* Ref.get(state)).openCount, 2);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            capabilities: ExclusiveCapabilities,
            closedProcessesExited: Deferred.await(exited),
          }),
        ),
      );
    }),
  );

  /** An in-memory `agy` that serves every session of one process. */
  const makeSharedAgy = Effect.fnUntraced(function* (
    closeAnswer: "acknowledged" | "refused",
    onClose: Effect.Effect<void>,
  ) {
    const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
    const closed: Array<unknown> = [];
    const closes = yield* Queue.unbounded<void>();
    let sessions = 0;
    const end = Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)).pipe(
      Effect.andThen(Queue.end(stdout)),
      Effect.asVoid,
    );
    const answer = (method: string, params: { readonly sessionId?: string }) => {
      switch (method) {
        case "initialize":
          return {
            result: {
              protocolVersion: 1,
              agentInfo: { name: "Antigravity ACP Server", version: "1.6.4" },
              agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
              authMethods: [{ id: "oauth-personal", name: "Google" }],
            },
          };
        case "session/new":
          sessions += 1;
          return { result: { sessionId: `00000000-0000-4000-8000-00000000000${sessions}` } };
        case "session/close":
          closed.push(params.sessionId);
          Queue.offerUnsafe(closes, undefined);
          return closeAnswer === "acknowledged"
            ? { result: {} }
            : { error: { code: -32603, message: "busy" } };
        default:
          return { result: { configOptions: [] } };
      }
    };
    const child = ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      exitCode: Deferred.await(exit),
      exitStatus: Effect.never,
      isRunning: Deferred.isDone(exit).pipe(Effect.map((done) => !done)),
      kill: () => end,
      stdin: Sink.forEach((chunk: Uint8Array) =>
        Effect.forEach(
          new TextDecoder().decode(chunk).split("\n").filter(Boolean),
          (line) => {
            const { id, method, params } = JSON.parse(line);
            if (id === undefined || method === undefined) return Effect.void;
            return Effect.andThen(method === "session/close" ? onClose : Effect.void, () =>
              Queue.offer(
                stdout,
                new TextEncoder().encode(
                  `${JSON.stringify({ jsonrpc: "2.0", id, ...answer(method, params ?? {}) })}\n`,
                ),
              ),
            );
          },
          { discard: true },
        ),
      ),
      stdout: Stream.fromQueue(stdout),
      stderr: Stream.never,
      all: Stream.never,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
    return { child, closed, closes, end, exited: Deferred.isDone(exit) };
  });

  /** Antigravity threads on one `agy`. The fixture's thread is the one a test switches away. */
  const withSharedAgyThreads = <A, E, R>(
    name: string,
    closeAnswer: "acknowledged" | "refused",
    use: (input: {
      readonly fixture: TransferFixture;
      readonly agy: Effect.Success<ReturnType<typeof makeSharedAgy>>;
      readonly detach: Effect.Effect<void, ProviderSessionManager.ProviderSessionManagerV2Error>;
      readonly replace: ReturnType<TransferFixture["manager"]["open"]>;
      readonly state: Ref.Ref<TestProviderRuntimeState>;
    }) => Effect.Effect<A, E, R>,
    options: {
      /** When a child record of the switched thread turns up that nobody can read. */
      readonly damagedChild?: "before the switch" | "during the close";
      /** When another thread connects to the process. */
      readonly sibling?: "from the start" | "after the check" | "never";
    } = {},
  ) =>
    Effect.gen(function* () {
      const { damagedChild, sibling: siblingJoins = "from the start" } = options;
      const state = yield* Ref.make(emptyState);
      const fs = yield* FileSystem.FileSystem;
      const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-shared-agy-" });
      const children = `${profileDirectory}/antigravity-acp/brain/00000000-0000-4000-8000-000000000001/.system_generated/subagents`;
      const damage = fs
        .makeDirectory(children, { recursive: true })
        .pipe(
          Effect.andThen(
            fs.writeFileString(`${children}/99999999-9999-4000-8000-999999999999.json`, "{"),
          ),
          Effect.orDie,
        );
      if (damagedChild === "before the switch") yield* damage;
      const agy = yield* makeSharedAgy(
        closeAnswer,
        damagedChild === "during the close" ? damage : Effect.void,
      );
      const processes = yield* makeSharedAcpProcesses<void>({ preserveSiblings: true });
      const instanceId = ProviderInstanceId.make("antigravity-shared");
      const spawner = ChildProcessSpawner.make(() => Effect.die("the shared agent is not spawned"));
      let starts = 0;
      const connection = processes
        .connect({
          key: "agy",
          start: Effect.gen(function* () {
            starts += 1;
            yield* Effect.addFinalizer(() => agy.end);
            return { launch: undefined, agent: { child: agy.child, beginTeardown: () => {} } };
          }),
          onSession: () => Effect.void,
        })
        .pipe(Effect.map(({ agent }) => agent));
      const testScope = yield* Scope.Scope;
      let ready = false;
      const adapter = yield* makeAntigravityAdapter({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        profileDirectory,
        makeRuntime: (runtimeInput) =>
          makeAntigravityAcpRuntime({
            ...runtimeInput,
            spawn: { command: "unused", args: [] },
            childProcessSpawner: spawner,
            connect: connection,
          }),
      });
      const opened: Array<ProviderAdapter.ProviderAdapterSessionRuntime> = [];
      return yield* Effect.gen(function* () {
        const fixture = yield* openTransferFixture(name);
        const sibling = ThreadId.make(`${name}:sibling`);
        yield* fixture.sink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator: fixture.idAllocator,
              threadId: sibling,
              now: fixture.now,
            }),
          ],
        });
        if (siblingJoins === "from the start")
          yield* fixture.manager.open({
            ...fixture.input,
            threadId: sibling,
            providerSessionId: ProviderSessionId.make(`${name}:sibling-session`),
          });
        ready = true;
        assert.equal(opened.length, siblingJoins === "from the start" ? 2 : 1);
        assert.equal(starts, 1, "the threads use one process");
        return yield* use({
          fixture,
          agy,
          state,
          detach: fixture.manager.detach({
            providerSessionId: fixture.providerSessionId,
            threadId: fixture.threadId,
            providerThreadId: fixture.providerThread.id,
            requireWriterRetirement: true,
          }),
          replace: fixture.manager.open({
            ...fixture.input,
            providerSessionId: ProviderSessionId.make(`${name}:replacement`),
          }),
        });
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            capabilities: ExclusiveCapabilities,
            beforeOpen: (input) =>
              ready
                ? Effect.void
                : adapter
                    .openSession({
                      threadId: input.threadId,
                      providerSessionId: input.providerSessionId,
                      modelSelection: { instanceId, model: "gemini-test" },
                      runtimePolicy: input.runtimePolicy,
                    })
                    .pipe(
                      Effect.tap((runtime) => Effect.sync(() => opened.push(runtime))),
                      Effect.orDie,
                      Effect.asVoid,
                    ),
            closedProcessesExited: Effect.suspend(() => opened[0]!.closedProcessesExited!),
            runtime: {
              closeMayLeaveWork: Effect.suspend(
                () => opened[0]!.closeMayLeaveWork ?? Effect.succeed(false),
              ).pipe(
                Effect.tap(() =>
                  siblingJoins === "after the check"
                    ? connection.pipe(Scope.provide(testScope), Effect.orDie)
                    : Effect.void,
                ),
              ),
            },
          }),
        ),
      );
    }).pipe(Effect.provide(AdapterHarness.testLayer()));

  it.effect("a thread leaves a shared Antigravity process while another thread keeps it", () =>
    withSharedAgyThreads("shared-agy", "acknowledged", ({ agy, detach, replace, state }) =>
      Effect.gen(function* () {
        // Real time: the adapter reads real files, which a jumped clock would not wait for.
        yield* detach.pipe(TestClock.withLive);
        yield* replace;
        assert.equal((yield* Ref.get(state)).openCount, 3);
        assert.include(agy.closed, "00000000-0000-4000-8000-000000000001");
        assert.notInclude(agy.closed, "00000000-0000-4000-8000-000000000002");
        assert.isFalse(yield* agy.exited, "the sibling keeps its process");
      }),
    ),
  );

  it.effect("a refused close on a shared Antigravity process still waits for its exit", () =>
    withSharedAgyThreads("shared-agy-refused", "refused", ({ agy, detach, replace, state }) =>
      Effect.gen(function* () {
        const detached = yield* detach.pipe(Effect.forkChild({ startImmediately: true }));
        // The adapter asks once, and its connection once more as it leaves.
        yield* Queue.take(agy.closes);
        yield* Queue.take(agy.closes);
        yield* TestClock.withLive(Effect.sleep("100 millis"));
        assert.isUndefined(detached.pollUnsafe());
        assert.isFalse(yield* agy.exited, "no process is stopped for one thread");
        assert.equal((yield* Ref.get(state)).openCount, 2);
        yield* agy.end;
        yield* Fiber.join(detached);
        yield* replace;
        assert.equal((yield* Ref.get(state)).openCount, 3);
      }),
    ),
  );

  it.effect("a shared Antigravity thread with an unreadable child record is not switched", () =>
    withSharedAgyThreads(
      "shared-agy-damaged",
      "acknowledged",
      ({ agy, detach, state }) =>
        Effect.gen(function* () {
          const refused = yield* detach.pipe(TestClock.withLive, Effect.flip);
          assert.equal(findTransferRefusal(refused)?.reason, "work_may_continue");
          assert.deepEqual(agy.closed, []);
          assert.equal((yield* Ref.get(state)).closeCount, 0);
        }),
      { damagedChild: "before the switch" },
    ),
  );

  it.effect.each([
    ["a child record nobody can read turns up", { damagedChild: "during the close" }],
    [
      "another thread joins after the check",
      { damagedChild: "before the switch", sibling: "after the check" },
    ],
  ] as const)(
    "an acknowledged Antigravity close still waits for the process exit when %s",
    ([, options]) =>
      withSharedAgyThreads(
        "shared-agy-late",
        "acknowledged",
        ({ agy, detach, replace }) =>
          Effect.gen(function* () {
            const detached = yield* detach.pipe(Effect.forkChild({ startImmediately: true }));
            yield* Queue.take(agy.closes);
            yield* TestClock.withLive(Effect.sleep("200 millis"));
            assert.isUndefined(detached.pollUnsafe());
            assert.isFalse(yield* agy.exited, "no process is stopped for one thread");
            yield* agy.end;
            yield* Fiber.join(detached);
            yield* replace;
          }),
        options,
      ),
  );

  it.effect("the only thread on its Antigravity process may leave it with a child at work", () =>
    withSharedAgyThreads(
      "shared-agy-alone",
      "acknowledged",
      ({ agy, detach, replace }) =>
        Effect.gen(function* () {
          yield* detach.pipe(TestClock.withLive);
          assert.isTrue(yield* agy.exited, "its last thread ends the process");
          yield* replace;
        }),
      { damagedChild: "before the switch", sibling: "never" },
    ),
  );

  it.effect("a switch is refused before detaching while the source's work could outlive it", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mayLeaveWork = yield* Ref.make(true);
      yield* Effect.gen(function* () {
        const fixture = yield* openTransferFixture("outliving-work");
        yield* recordRunningTurn(fixture);
        const source = {
          threadId: fixture.threadId,
          providerSessionId: fixture.providerSessionId,
        };
        const detach = fixture.manager.detach({
          ...source,
          providerThreadId: fixture.providerThread.id,
          requireWriterRetirement: true,
        });
        assert.isFalse(yield* fixture.manager.canProveThreadTransfer!(source));
        const refused = yield* detach.pipe(Effect.flip);
        assert.equal(findTransferRefusal(refused)?.reason, "work_may_continue");
        // A failed start shows its direct cause's message, so the refusal must be that cause.
        assert.strictEqual(refused.cause, findTransferRefusal(refused));
        assert.equal((yield* Ref.get(state)).interruptCount, 0, "its turn keeps running");
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        assert.strictEqual(yield* fixture.manager.open(fixture.input), fixture.runtime);
        yield* Ref.set(mayLeaveWork, false);
        assert.isTrue(yield* fixture.manager.canProveThreadTransfer!(source));
        yield* detach;
        yield* fixture.manager.open({
          ...fixture.input,
          providerSessionId: ProviderSessionId.make("outliving-work:replacement"),
        });
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            capabilities: ExclusiveCapabilities,
            closedProcessesExited: Effect.succeed(true),
            runtime: { closeMayLeaveWork: Ref.get(mayLeaveWork) },
          }),
        ),
      );
    }),
  );

  type DetachRequest = Extract<
    EffectOutbox.OrchestrationEffectV2["request"],
    { readonly type: "provider-session.detach" }
  >;
  type TransferFixture = Effect.Success<ReturnType<typeof openTransferFixture>>;
  const fixtureBinding = (fixture: TransferFixture, runtimeGeneration?: string) =>
    runtimeBinding(
      fixture.providerThread,
      runtimeGeneration ?? fixture.providerThread.runtimeIdentity.runtimeGeneration,
    )!;
  const recordTransferGeneration = (fixture: TransferFixture, runtimeGeneration: string) =>
    Effect.gen(function* () {
      yield* fixture.sink.write({
        runtimeIdentityBoundary: {
          expectedGeneration: fixture.providerThread.runtimeIdentity.runtimeGeneration,
        },
        events: [
          {
            id: yield* fixture.idAllocator.allocate.event({ threadId: fixture.threadId }),
            type: "provider-thread.updated",
            threadId: fixture.threadId,
            occurredAt: fixture.now,
            payload: {
              ...fixture.providerThread,
              runtimeIdentity: { ...fixture.providerThread.runtimeIdentity, runtimeGeneration },
            },
          },
        ],
      });
    });
  const recordRunningTurn = (fixture: TransferFixture) =>
    Effect.gen(function* () {
      yield* fixture.sink.write({
        events: [
          {
            id: yield* fixture.idAllocator.allocate.event({ threadId: fixture.threadId }),
            type: "provider-turn.updated",
            threadId: fixture.threadId,
            occurredAt: fixture.now,
            payload: {
              id: ProviderTurnId.make(`${fixture.threadId}:turn`),
              providerThreadId: fixture.providerThread.id,
              nodeId: NodeId.make(`${fixture.threadId}:node`),
              runAttemptId: null,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: fixture.now,
              completedAt: null,
            },
          },
        ],
      });
    });

  it.effect("a transfer whose exit cannot be proved leaves the source attached and running", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const fixture = yield* openTransferFixture("unprovable-transfer");
        yield* recordRunningTurn(fixture);
        const detached = yield* fixture.manager
          .detach({
            providerSessionId: fixture.providerSessionId,
            threadId: fixture.threadId,
            providerThreadId: fixture.providerThread.id,
            requireWriterRetirement: true,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(detached));
        assert.equal((yield* Ref.get(state)).interruptCount, 0, "the turn keeps running");
        assert.strictEqual(
          yield* fixture.manager.open(fixture.input),
          fixture.runtime,
          "the source still owns the thread",
        );
        const replacement = {
          ...fixture.input,
          providerSessionId: ProviderSessionId.make("unprovable-transfer:replacement"),
        };
        assert.isTrue(Exit.isFailure(yield* Effect.exit(fixture.manager.open(replacement))));
        assert.equal((yield* Ref.get(state)).openCount, 1, "no second writer");
        yield* fixture.manager.close(fixture.providerSessionId);
        yield* fixture.manager.open(replacement);
        assert.equal((yield* Ref.get(state)).openCount, 2, "a closed source frees the thread");
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, capabilities: ExclusiveCapabilities }),
        ),
      );
    }),
  );

  it.effect.each([
    ["a switch", {}],
    ["an account transfer", { retireOnAccountTransfer: true }],
    ["a restart", { requireWriterRetirement: true }],
  ] as const)(
    "%s accepted for an earlier agent leaves the newer one on that session alone",
    ([, options]) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const fixture = yield* openTransferFixture("stale-transfer");
          const sibling = ThreadId.make("stale-transfer:sibling");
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
          const original = fixtureBinding(fixture);
          yield* recordTransferGeneration(fixture, "newer-generation");
          yield* recordRunningTurn(fixture);
          const detach = fixture.manager
            .detach({
              providerSessionId: fixture.providerSessionId,
              threadId: fixture.threadId,
              ...options,
            })
            .pipe(Effect.provideService(CurrentTransferSource, [original]));
          const detached = yield* Effect.exit(detach);
          assert.equal(Exit.isFailure(detached), "requireWriterRetirement" in options);
          const after = yield* Ref.get(state);
          assert.equal(after.interruptCount, 0);
          assert.equal(after.closeCount, 0);
          assert.deepEqual(after.unloadedNativeThreadIds, []);
          assert.isFalse(
            yield* fixture.manager.hasRetiredWriter!({
              providerSessionId: fixture.providerSessionId,
              threadId: fixture.threadId,
            }),
          );
          assert.isFalse(
            yield* fixture.manager.proveThreadWriterAbsent!({
              startsNewConversation: true,
              threadId: fixture.threadId,
              providerSessionId: fixture.providerSessionId,
              runtimeGeneration: "newer-generation",
            }),
            "the newer agent stays attached",
          );
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              retireThreadForTransfer: () => Effect.die("the newer agent must not be retired"),
            }),
          ),
        );
      }),
  );

  it.effect.each(["still retiring", "failed to retire", "closed without proof"] as const)(
    "a session close releases the captured writer's retirement observer only when proven: %s",
    (mode) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const retiring = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const proven = mode !== "closed without proof";
        yield* Effect.gen(function* () {
          const fixture = yield* openTransferFixture("teardown-observer");
          const binding = fixtureBinding(fixture);
          const detach = yield* fixture.manager
            .detach({
              providerSessionId: fixture.providerSessionId,
              threadId: fixture.threadId,
              providerThreadId: fixture.providerThread.id,
              requireWriterRetirement: true,
            })
            .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(retiring);
          const observer = yield* fixture.manager.captureThreadRetirement!(binding);
          assert.isNotNull(observer);
          if (mode === "failed to retire")
            assert.isTrue(Exit.isFailure(yield* Fiber.join(detach)), "native retirement failed");
          yield* Effect.exit(fixture.manager.close(fixture.providerSessionId));
          if (mode === "still retiring")
            assert.isTrue(
              Exit.isSuccess(yield* Fiber.join(detach)),
              "the proven teardown completes the retirement ledger",
            );
          const receipt = yield* observer!.awaitRetired.pipe(
            Effect.timeoutOption("5 seconds"),
            Effect.forkChild({ startImmediately: true }),
          );
          yield* TestClock.adjust("5 seconds");
          assert.deepEqual(
            yield* Fiber.join(receipt),
            proven ? Option.some({ binding, evidence: "producer_exited" as const }) : Option.none(),
            proven
              ? "the exact observer is released with the ledger, not left waiting"
              : "a failed close proves nothing",
          );
          assert.strictEqual(yield* fixture.manager.captureThreadRetirement!(binding), observer);
          if (mode === "closed without proof") yield* Fiber.interrupt(detach);
        }).pipe(
          Effect.ensuring(Deferred.succeed(gate, undefined)),
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              retireThreadForTransfer: () =>
                Deferred.succeed(retiring, undefined).pipe(
                  Effect.andThen(mode === "failed to retire" ? Effect.void : Deferred.await(gate)),
                  Effect.andThen(Effect.die("synthetic native retirement failure")),
                ),
              ...(proven
                ? {}
                : { beforeOpen: () => Effect.addFinalizer(() => Effect.die("unconfirmed close")) }),
            }),
          ),
        );
      }),
  );

  it.effect.each(["still retiring", "failed to retire"] as const)(
    "idle timeout never closes a session or clears a %s transfer fence, while explicit close still proves it",
    (mode) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const retiring = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const fixture = yield* openTransferFixture(`idle-fence-${mode}`);
          const binding = fixtureBinding(fixture);
          const detach = yield* fixture.manager
            .detach({
              providerSessionId: fixture.providerSessionId,
              threadId: fixture.threadId,
              providerThreadId: fixture.providerThread.id,
              requireWriterRetirement: true,
            })
            .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(retiring);
          const observer = yield* fixture.manager.captureThreadRetirement!(binding);
          assert.isNotNull(observer);
          if (mode === "failed to retire")
            assert.isTrue(Exit.isFailure(yield* Fiber.join(detach)), "native retirement failed");
          const waiting = yield* observer!.awaitRetired.pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          // Elapsed idle time and activity touches must not close the session or lift the fence.
          yield* TestClock.adjust("5 minutes");
          yield* fixture.manager.get(fixture.providerSessionId);
          yield* TestClock.adjust("5 minutes");
          assert.equal((yield* Ref.get(state)).closeCount, 0);
          assert.isUndefined(waiting.pollUnsafe());
          assert.isFalse(
            yield* fixture.manager.proveThreadWriterAbsent!({
              threadId: fixture.threadId,
              providerSessionId: fixture.providerSessionId,
              runtimeGeneration: binding.runtimeGeneration,
            }),
          );
          // An explicit close still closes the session and releases the retained observer.
          yield* fixture.manager.close(fixture.providerSessionId);
          assert.equal((yield* Ref.get(state)).closeCount, 1);
          assert.deepEqual(yield* Fiber.join(waiting), {
            binding,
            evidence: "producer_exited" as const,
          });
          if (mode === "still retiring")
            assert.isTrue(
              Exit.isFailure(yield* Fiber.join(detach)),
              "detach timed out its caller wait while the transfer remained pending",
            );
        }).pipe(
          Effect.ensuring(Deferred.succeed(gate, undefined)),
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              retireThreadForTransfer: () =>
                Deferred.succeed(retiring, undefined).pipe(
                  Effect.andThen(mode === "failed to retire" ? Effect.void : Deferred.await(gate)),
                  Effect.andThen(Effect.die("synthetic native retirement failure")),
                ),
            }),
          ),
        );
      }),
  );

  it.effect("idle timeout resumes after a per-thread transfer retirement succeeds", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const gate = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const fixture = yield* openTransferFixture("idle-resumes-after-transfer");
        const binding = fixtureBinding(fixture);
        const detach = yield* fixture.manager
          .detach({
            providerSessionId: fixture.providerSessionId,
            threadId: fixture.threadId,
            providerThreadId: fixture.providerThread.id,
            requireWriterRetirement: true,
          })
          .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("5 minutes");
        assert.isTrue(
          Exit.isFailure(yield* Fiber.join(detach)),
          "detach's short caller deadline elapsed while the transfer worker kept running",
        );
        assert.equal((yield* Ref.get(state)).closeCount, 0, "idle timeout waits for transfer");
        yield* Deferred.succeed(gate, undefined);
        const observer = yield* fixture.manager.captureThreadRetirement!(binding);
        assert.deepEqual(yield* observer!.awaitRetired, {
          binding,
          evidence: "thread_closed" as const,
        });
        yield* TestClock.adjust("61 seconds");
        assert.equal((yield* Ref.get(state)).closeCount, 1, "idle timeout runs once transfer ends");
      }).pipe(
        Effect.ensuring(Deferred.succeed(gate, undefined)),
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            retireThreadForTransfer: ({ providerThread }) =>
              Deferred.await(gate).pipe(
                Effect.as({
                  binding: runtimeBinding(
                    providerThread,
                    providerThread.runtimeIdentity!.runtimeGeneration!,
                  )!,
                  evidence: "thread_closed" as const,
                }),
              ),
          }),
        ),
      );
    }),
  );

  it.effect("a delayed switch names the agent its command saw, not the one there now", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const fixture = yield* openTransferFixture("accepted-source");
        const sql = yield* SqlClient.SqlClient;
        const commandId = CommandId.make("accepted-source:switch");
        const resultSequence = yield* fixture.sink.latestSequence({ threadId: fixture.threadId });
        yield* recordTransferGeneration(fixture, "newer-generation");
        const read = (request: Partial<DetachRequest>, accepted = resultSequence) =>
          readTransferSource(
            {
              commandId,
              threadId: fixture.threadId,
              request: {
                type: "provider-session.detach",
                providerSessionId: fixture.providerSessionId,
                detail: SELECTION_CHANGED,
                ...request,
              },
            },
            {
              getByCommandId: () =>
                Effect.succeedSome({
                  commandId,
                  threadId: fixture.threadId,
                  commandType: "provider.switch",
                  acceptedAt: fixture.now,
                  resultSequence: accepted,
                  status: "accepted",
                  error: null,
                }),
            },
            Option.some(sql),
          );
        assert.deepEqual(yield* read({}), [fixtureBinding(fixture)]);
        assert.deepEqual(yield* read({}, resultSequence + 1), [
          fixtureBinding(fixture, "newer-generation"),
        ]);
        assert.deepEqual(yield* read({ handoffProviderThread: fixture.providerThread }), [
          fixtureBinding(fixture),
        ]);
        assert.isUndefined(yield* read({}, 0), "nothing recorded");
        assert.isUndefined(
          yield* read({ detail: "Thread archived.", revokeMcpCredential: true }),
          "an archive ends whatever agent is there",
        );
        // A pruning pass publishes its boundary, then deletes: the newest writer can go first.
        yield* sql`INSERT INTO orchestration_v2_projection_metadata
          (projection_name, schema_version, last_sequence, updated_at)
        VALUES (${EVENT_LOG_PRUNED_THROUGH_PROJECTION}, 1, ${resultSequence}, ${DateTime.formatIso(fixture.now)})`;
        assert.deepEqual(
          yield* read({}, resultSequence + 1),
          [fixtureBinding(fixture, "newer-generation")],
          "a writer recorded after the pruned history is still the latest",
        );
        yield* sql`UPDATE orchestration_v2_projection_metadata SET last_sequence = ${resultSequence + 1}
        WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH_PROJECTION}`;
        yield* sql`DELETE FROM orchestration_events WHERE sequence = ${resultSequence + 1}`;
        assert.isUndefined(
          yield* read({}, resultSequence + 1),
          "an older writer never stands in for a pruned one",
        );
      }).pipe(
        Effect.provide(Layer.merge(layerTest({ state, idleTimeoutMs: 60_000 }), layerTestDatabase)),
      );
    }),
  );

  it.effect.each([true, false])(
    "a held switch reads its own exclusive session's end as proof only when its processes exited (%s)",
    (processesExited) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const fixture = yield* openTransferFixture("held-exclusive-source");
          const binding = fixtureBinding(fixture);
          const source = yield* captureExclusiveSource(fixture.manager, fixture.providerSessionId);
          if (source === null) return yield* Effect.die("Missing exclusive source");
          assert.isTrue(yield* source.isLive);
          assert.isFalse(yield* source.exited(binding), "a live session is no proof");
          yield* fixture.manager.close(fixture.providerSessionId);
          assert.isFalse(yield* source.isLive);
          assert.equal(yield* source.exited(binding), processesExited);
          yield* fixture.manager.open(fixture.input);
          assert.isFalse(yield* source.isLive, "a later runtime is not the captured one");
          assert.isFalse(yield* source.exited(binding));
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              capabilities: ExclusiveCapabilities,
              closedProcessesExited: Effect.succeed(processesExited),
            }),
          ),
        );
      }),
  );

  it.effect.each(["can still be proved", "can never be proved"] as const)(
    "a held switch never reads a failed session close as an exit: it %s",
    (proof) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const ended = yield* Deferred.make<void>();
        const provable = proof === "can still be proved";
        yield* Effect.gen(function* () {
          const fixture = yield* openTransferFixture("held-failed-close");
          const binding = fixtureBinding(fixture);
          const source = yield* captureExclusiveSource(fixture.manager, fixture.providerSessionId);
          yield* Effect.exit(fixture.manager.close(fixture.providerSessionId));
          assert.isFalse(yield* source!.isLive, "the session itself is gone");
          assert.isFalse(yield* source!.exited(binding));
          yield* TestClock.adjust("1 hour");
          assert.isFalse(yield* source!.exited(binding), "elapsed time is not proof");
          yield* Deferred.succeed(ended, undefined);
          yield* TestClock.adjust("1 second");
          assert.equal(yield* source!.exited(binding), provable);
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              capabilities: ExclusiveCapabilities,
              // As Claude reports it: true, and valid only once its session finalizer succeeded.
              closedProcessesExited: Effect.succeed(true),
              ...(provable ? { runtime: { awaitLateRetirement: Deferred.await(ended) } } : {}),
              beforeOpen: () => Effect.addFinalizer(() => Effect.die("unconfirmed close")),
            }),
          ),
        );
      }),
  );

  it.effect("a detach that failed before it began can be repeated and proves the exit", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const interrupt = yield* Ref.make<Effect.Effect<void>>(Effect.die("synthetic interrupt"));
      yield* Effect.gen(function* () {
        const fixture = yield* openTransferFixture("repeated-detach");
        yield* recordRunningTurn(fixture);
        const binding = fixtureBinding(fixture);
        const detach = fixture.manager
          .detach({
            providerSessionId: fixture.providerSessionId,
            threadId: fixture.threadId,
            providerThreadId: fixture.providerThread.id,
            requireWriterRetirement: true,
          })
          .pipe(Effect.provideService(CurrentTransferSource, [binding]));
        const source = yield* captureExclusiveSource(fixture.manager, fixture.providerSessionId);
        assert.isTrue(Exit.isFailure(yield* Effect.exit(detach)));
        assert.isNull(yield* fixture.manager.captureThreadRetirement!(binding));
        assert.isTrue(yield* source!.isLive, "the agent is still running");
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        yield* Ref.set(interrupt, Effect.void);
        yield* detach;
        const retirement = yield* fixture.manager.captureThreadRetirement!(binding);
        assert.deepEqual(yield* retirement!.awaitRetired, { binding, evidence: "producer_exited" });
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            capabilities: ExclusiveCapabilities,
            closedProcessesExited: Effect.succeed(true),
            interruptTurn: Ref.get(interrupt).pipe(Effect.flatten),
          }),
        ),
      );
    }),
  );

  it.effect("a process shared between threads is never captured for the two-minute stop", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const fixture = yield* openTransferFixture("held-shared-source");
        assert.isNull(yield* captureExclusiveSource(fixture.manager, fixture.providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, closedProcessesExited: Effect.succeed(true) }),
        ),
      );
    }),
  );

  it.effect("an agent that loads while the old turn is interrupted is not detached", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const swap = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      let retirements = 0;
      yield* Effect.gen(function* () {
        const fixture = yield* openTransferFixture("swap-during-interrupt");
        yield* recordRunningTurn(fixture);
        yield* Ref.set(
          swap,
          recordTransferGeneration(fixture, "newer-generation").pipe(Effect.orDie),
        );
        const detached = yield* fixture.manager
          .detach({
            providerSessionId: fixture.providerSessionId,
            threadId: fixture.threadId,
            providerThreadId: fixture.providerThread.id,
            requireWriterRetirement: true,
          })
          .pipe(
            Effect.provideService(CurrentTransferSource, [fixtureBinding(fixture)]),
            Effect.exit,
          );
        assert.isTrue(Exit.isFailure(detached));
        assert.equal((yield* Ref.get(state)).interruptCount, 1, "only the original turn");
        assert.equal(retirements, 0);
        assert.isFalse(
          yield* fixture.manager.proveThreadWriterAbsent!({
            startsNewConversation: true,
            threadId: fixture.threadId,
            providerSessionId: fixture.providerSessionId,
            runtimeGeneration: "newer-generation",
          }),
          "the newer agent stays attached",
        );
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            interruptTurn: Ref.get(swap).pipe(Effect.flatten),
            retireThreadForTransfer: () =>
              Effect.sync(() => retirements++).pipe(
                Effect.andThen(Effect.die("the newer agent must not be retired")),
              ),
          }),
        ),
      );
    }),
  );

  it.effect(
    "a captured stop is observed again after one failed observation, without a second stop",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const native = { stops: 0, observations: 0 };
        yield* Effect.gen(function* () {
          const fixture = yield* openTransferFixture("observed-again");
          yield* recordTransferGeneration(fixture, "captured-generation");
          const providerThread = {
            ...fixture.providerThread,
            runtimeIdentity: {
              ...fixture.providerThread.runtimeIdentity,
              runtimeGeneration: "captured-generation",
            },
          };
          yield* fixture.runtime.resumeThread({
            providerThread,
            threadId: fixture.threadId,
          });
          const captured = yield* fixture.manager.captureCurrentThreadRuntimeStop!(
            fixture.threadId,
          );
          if (captured?.retirement === undefined)
            return yield* Effect.die("Missing retirement capture");
          yield* captured.stop;
          for (const events of (yield* Ref.get(state)).eventQueues.values())
            yield* Queue.end(events);
          assert.isTrue(Exit.isFailure(yield* Effect.exit(captured.retirement.awaitRetired)));
          assert.deepEqual(yield* captured.retirement.awaitRetired, {
            binding: captured.binding,
            evidence: "producer_exited",
          });
          yield* captured.retirement.awaitRetired;
          assert.deepEqual(native, { stops: 1, observations: 2 }, "a proved exit is kept");
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              capabilities: ExclusiveCapabilities,
              captureRuntimeStop: (provider) => {
                const identity = provider.runtimeIdentity;
                const binding = runtimeBinding(provider, identity?.runtimeGeneration ?? "");
                if (binding === undefined || identity?.evidenceRevision === undefined)
                  return Effect.succeed(null);
                return Effect.succeed({
                  binding,
                  evidenceRevision: identity.evidenceRevision,
                  isCurrent: Effect.succeed(true),
                  stop: Effect.sync(() => {
                    native.stops++;
                  }),
                  retirement: {
                    binding,
                    started: Effect.sync(() => native.stops > 0),
                    awaitRetired: Effect.suspend(() =>
                      ++native.observations === 1
                        ? Effect.fail(
                            new ProviderAdapter.ProviderAdapterCloseSessionError({
                              driver: binding.driver,
                              providerSessionId: binding.providerSessionId,
                              cause: "synthetic observation failure",
                            }),
                          )
                        : Effect.succeed({ binding, evidence: "producer_exited" as const }),
                    ),
                  },
                });
              },
            }),
          ),
        );
      }),
  );

  it.effect(
    "completed pooled transfer survives a replacement open failure before reservation",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const replacementProviderSessionId = ProviderSessionId.make("pooled-transfer:replacement");
        let failedReplacement = false;
        let retirementCount = 0;
        let replacementLifecycle: ProviderRuntimeLifecycle | undefined;
        const proof: NonNullable<ProviderAdapterSessionRuntime["retireThreadForTransfer"]> = ({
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
      const proof: NonNullable<ProviderAdapterSessionRuntime["retireThreadForTransfer"]> = ({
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
            runtimeIdentity: {
              ...source.runtimeIdentity!,
              runtimeGeneration: "changed-generation",
            },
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
        const proof: NonNullable<ProviderAdapterSessionRuntime["retireThreadForTransfer"]> = ({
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
          Effect.provide(
            layerTest({ state, idleTimeoutMs: 60_000, retireThreadForTransfer: proof }),
          ),
        );
      }),
  );

  it.effect.each(["unsupported", "wrong-generation"] as const)(
    "a %s transfer cannot authorize replacement",
    (mode) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const proof: NonNullable<ProviderAdapterSessionRuntime["retireThreadForTransfer"]> = ({
          providerThread,
        }) =>
          Effect.succeed({
            binding: {
              ...runtimeBinding(
                providerThread,
                providerThread.runtimeIdentity!.runtimeGeneration!,
              )!,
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
          // A source that cannot prove its exit keeps the thread, so only another session is refused.
          const replacement =
            mode === "unsupported"
              ? {
                  ...fixture.input,
                  providerSessionId: ProviderSessionId.make("transfer:replacement"),
                }
              : fixture.input;
          assert.isTrue(Exit.isFailure(yield* Effect.exit(fixture.manager.open(replacement))));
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

  it.effect.each(["missing-generation", "wrong-selector"] as const)(
    "a %s transfer rejects on both attempts and keeps the fence without calling retirement",
    (mode) =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        let retirementCount = 0;
        const proof: NonNullable<ProviderAdapterSessionRuntime["retireThreadForTransfer"]> = ({
          providerThread,
        }) =>
          Effect.sync(() => {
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
          let fixture: {
            readonly manager: ProviderSessionManager.ProviderSessionManagerV2Shape;
            readonly threadId: ThreadId;
            readonly providerSessionId: ProviderSessionId;
            readonly input: Parameters<
              ProviderSessionManager.ProviderSessionManagerV2Shape["open"]
            >[0];
          };
          if (mode === "missing-generation") {
            const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const sink = yield* EventSink.EventSinkV2;
            const idAllocator = yield* IdAllocator.IdAllocatorV2;
            const now = yield* DateTime.now;
            const threadId = ThreadId.make(`transfer-retry-reject-${mode}`);
            const providerSessionId = idAllocator.derive.providerSession({
              providerInstanceId: modelSelection.instanceId,
            });
            const providerThread = makeProviderThread({
              idAllocator,
              threadId,
              providerSessionId,
              now,
            });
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
            yield* manager.open(input);
            fixture = { manager, threadId, providerSessionId, input };
          } else {
            fixture = yield* openTransferFixture(`transfer-retry-reject-${mode}`);
          }
          const firstInput = {
            providerSessionId: fixture.providerSessionId,
            threadId: fixture.threadId,
            requireWriterRetirement: true,
            ...(mode === "wrong-selector"
              ? { providerThreadId: ProviderThreadId.make("provider-thread:wrong-selector") }
              : {}),
          };
          assert.isTrue(Exit.isFailure(yield* Effect.exit(fixture.manager.detach(firstInput))));
          // Even a second attempt (including with a corrected selector) must reject and keep the fence.
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                fixture.manager.detach({
                  providerSessionId: fixture.providerSessionId,
                  threadId: fixture.threadId,
                  requireWriterRetirement: true,
                }),
              ),
            ),
          );
          assert.equal(retirementCount, 0);
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                fixture.manager.open({
                  ...fixture.input,
                  providerSessionId: ProviderSessionId.make(`replacement-${mode}`),
                }),
              ),
            ),
          );
          assert.equal((yield* Ref.get(state)).openCount, 1);
          yield* fixture.manager.close(fixture.providerSessionId);
        }).pipe(
          Effect.provide(
            layerTest({ state, idleTimeoutMs: 60_000, retireThreadForTransfer: proof }),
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
                  Deferred.succeed(reached, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                  ),
                ),
            }),
          ),
        );
      }),
  );

  it.effect(
    "failed partial initialization retains its thread fence beyond scope-close timeout",
    () =>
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
                    Deferred.succeed(reached, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                    ),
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
        const proof: NonNullable<ProviderAdapterSessionRuntime["retireThreadForTransfer"]> = ({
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
            yield* fixture.manager.awaitThreadRetirement!({
              threadId: fixture.threadId,
              instanceId,
            });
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
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              retireThreadForTransfer: proof,
              getMetadata,
            }),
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
        if (mode === "mutated-original-policy")
          originalPolicy.approvalPolicy.mode = "changed-policy";
        const nextPolicy =
          mode === "changed-policy"
            ? { ...originalPolicy, cwd: "/changed-policy" }
            : originalPolicy;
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
                            : {
                                modelSelection: { ...modelSelection, model: "replacement-model" },
                              }),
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
              .pipe(
                Effect.andThen(Effect.scoped(fixture.manager.open(fixture.input))),
                Effect.asVoid,
              );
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
                        NonNullable<ProviderAdapterSessionRuntime["reconcileBindingPublication"]>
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
        const freshSession = ProviderSessionId.make("fresh-session");
        const probes = yield* Queue.unbounded<boolean>();
        const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
        const portDiscoveryLayer = PortScanner.layerTestWith({
          hasAgentServerForThreads: (threadIds, scope) =>
            Ref.get(listeningThreads).pipe(
              Effect.map(
                (active) =>
                  scope?.sessionId !== freshSession && [...threadIds].some((id) => active.has(id)),
              ),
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
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });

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

          // A fresh session for the same conversation can close while the owner keeps listening.
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId: freshSession,
            modelSelection,
            runtimePolicy,
          });
          yield* TestClock.adjust("1 minute");
          assert.isFalse(yield* manager.isLive(freshSession));
          assert.isTrue(yield* manager.isLive(providerSessionId));
          assert.equal(yield* Queue.take(eventStreamsEnded), freshSession);
          yield* Queue.takeAll(probes);

          // Once the dev server stops, the next idle check releases the session.
          yield* Ref.set(listeningThreads, new Set());
          assert.equal(yield* nextIdleCheck, "probed");
          assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
          assert.isFalse(yield* manager.isLive(providerSessionId));
          assert.equal((yield* Ref.get(state)).closeCount, 2);

          // Explicit detach (settle/archive) still releases immediately even while a server listens.
          yield* Ref.set(listeningThreads, new Set([threadId]));
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          assert.isTrue(yield* manager.isLive(providerSessionId));
          yield* manager.detach({ providerSessionId, threadId, detail: "Thread settled." });
          assert.isFalse(yield* manager.isLive(providerSessionId));
          assert.equal((yield* Ref.get(state)).closeCount, 3);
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

  it.effect(
    "ProviderSessionManagerV2 keeps silent process-bound background work past the pin cap",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const pending = yield* Ref.make(true);
        const probes = yield* Queue.unbounded<boolean>();
        const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const threadId = yield* idAllocator.allocate.thread({
            fixtureName: "provider-session-manager-process-bound-pin",
            projectId: yield* idAllocator.allocate.project({
              fixtureName: "provider-session-manager-process-bound-pin",
            }),
          });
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
          // Each idle check probes once; a release ends the event stream instead.
          const nextIdleCheck = TestClock.adjust("1 minute").pipe(
            Effect.andThen(
              Effect.raceFirst(
                Queue.take(probes).pipe(Effect.as("probed" as const)),
                Queue.take(eventStreamsEnded).pipe(Effect.as("released" as const)),
              ),
            ),
          );

          for (let minute = 0; minute < 5 * 60; minute += 1) {
            assert.equal(yield* nextIdleCheck, "probed");
          }
          assert.isTrue(yield* manager.isLive(providerSessionId));
          assert.equal((yield* Ref.get(state)).closeCount, 0);

          yield* Ref.set(pending, false);
          assert.equal(yield* nextIdleCheck, "probed");
          assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
          assert.isFalse(yield* manager.isLive(providerSessionId));
          assert.equal((yield* Ref.get(state)).closeCount, 1);
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 60_000,
              backgroundTasksEndWithProcess: true,
              hasPendingBackgroundWork: Ref.get(pending).pipe(
                Effect.tap((value) => Queue.offer(probes, value)),
              ),
              eventStreamsEnded,
            }),
          ),
          Effect.scoped,
        );
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 defers idle release while a delegated task will still wake the thread",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const probes = yield* Queue.unbounded<void>();
        const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-provider-session-manager-delegate-pin");
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
          const nodeId = idAllocator.derive.rootNode({ runId });
          const writeTask = Effect.fnUntraced(function* (status: "running" | "completed") {
            const done = status === "completed";
            yield* eventSink.write({
              events: [
                {
                  id: yield* idAllocator.allocate.event({ threadId }),
                  type: "subagent.updated",
                  threadId,
                  nodeId,
                  providerInstanceId: modelSelection.instanceId,
                  occurredAt: now,
                  payload: {
                    id: nodeId,
                    threadId,
                    runId,
                    parentNodeId: nodeId,
                    origin: "app_owned",
                    createdBy: "agent",
                    driver: CODEX_DRIVER,
                    providerInstanceId: modelSelection.instanceId,
                    providerThreadId: null,
                    childThreadId: null,
                    nativeTaskRef: null,
                    prompt: "Delegated work",
                    title: null,
                    model: null,
                    ...(done
                      ? { completionDelivery: { state: "delivered", observedByRunId: null } }
                      : {}),
                    status,
                    result: done ? "Done." : null,
                    startedAt: now,
                    completedAt: done ? now : null,
                    updatedAt: now,
                  },
                },
              ],
            });
          });
          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "run.created",
                threadId,
                runId,
                nodeId,
                driver: CODEX_DRIVER,
                occurredAt: now,
                payload: makeRun(threadId, runId, now, { status: "completed" }),
              },
            ],
          });
          yield* writeTask("running");
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });

          const nextIdleCheck = TestClock.adjust("30 minutes").pipe(
            Effect.andThen(
              Effect.raceFirst(
                Queue.take(probes).pipe(Effect.as("probed" as const)),
                Queue.take(eventStreamsEnded).pipe(Effect.as("released" as const)),
              ),
            ),
          );
          assert.equal(yield* nextIdleCheck, "probed");
          assert.equal(yield* nextIdleCheck, "probed");
          assert.isTrue(yield* manager.isLive(providerSessionId));

          yield* writeTask("completed");
          assert.equal(yield* nextIdleCheck, "probed");
          assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
          assert.isFalse(yield* manager.isLive(providerSessionId));
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              capabilities: ExclusiveCapabilities,
              canResumeAfterRestart: true,
              runtimeIdleTimeoutMs: 30 * 60_000,
              backgroundTasksEndWithProcess: false,
              hasPendingBackgroundWork: Queue.offer(probes, undefined).pipe(Effect.as(false)),
              eventStreamsEnded,
            }),
          ),
          Effect.scoped,
        );
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 refreshes a pinned idle session on command_output.delta",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const probes = yield* Queue.unbounded<boolean>();
        const appended = yield* Queue.unbounded<string>();
        const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
        const hasPendingBackgroundWork = Queue.offer(probes, true).pipe(Effect.as(true));
        const commandOutputLayer = Layer.succeed(CommandOutputHub.CommandOutputHub, {
          append: ({ chunk }) => Queue.offer(appended, chunk).pipe(Effect.asVoid),
          finish: () => Effect.void,
          subscribe: () => Stream.empty,
          withLiveOutput: Effect.succeed,
        });

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const projectId = yield* idAllocator.allocate.project({
            fixtureName: "provider-session-manager-delta-pin",
          });
          const threadId = yield* idAllocator.allocate.thread({
            fixtureName: "provider-session-manager-delta-pin",
            projectId,
          });
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          const itemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CODEX_DRIVER,
            nativeItemId: "sh_long",
          });
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          // Jones: opens carry the start admission.
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const events = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
          const emitDelta = (chunk: string) =>
            Queue.offer(events, {
              type: "command_output.delta",
              driver: CODEX_DRIVER,
              threadId,
              itemId,
              chunk,
            }).pipe(Effect.andThen(Queue.take(appended)));
          const nextIdleCheck = TestClock.adjust("1 minute").pipe(
            Effect.andThen(
              Effect.raceFirst(
                Queue.take(probes).pipe(Effect.as("probed" as const)),
                Queue.take(eventStreamsEnded).pipe(Effect.as("released" as const)),
              ),
            ),
          );

          // Delta output refreshes a pinned idle session so active background shells stay live past maxIdlePinMs.
          for (const chunk of ["step 1\n", "step 2\n", "step 3\n"]) {
            assert.equal(yield* nextIdleCheck, "probed");
            assert.equal(yield* emitDelta(chunk), chunk);
          }
          assert.isTrue(yield* manager.isLive(providerSessionId));

          // Once silent for maxIdlePinMs, the pin expires and releases the session.
          assert.equal(yield* nextIdleCheck, "probed");
          assert.equal(yield* nextIdleCheck, "probed");
          assert.equal(yield* nextIdleCheck, "probed");
          assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
          assert.isFalse(yield* manager.isLive(providerSessionId));
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              capabilities: ExclusiveCapabilities,
              idleTimeoutMs: 60_000,
              maxIdlePinMs: 2 * 60_000,
              backgroundTasksEndWithProcess: false,
              hasPendingBackgroundWork,
              eventStreamsEnded,
              commandOutputLayer,
            }),
          ),
          Effect.scoped,
        );
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 archives a delivered delegated child only once across parent detaches",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const unloads = yield* Queue.unbounded<string>();
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const parentThreadId = ThreadId.make(
            "thread-provider-session-manager-archive-once-parent",
          );
          const parentRunId = idAllocator.derive.run({ threadId: parentThreadId, ordinal: 1 });
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          const childThreadId = ThreadId.make("thread-provider-session-manager-archive-once-child");
          const childRunId = idAllocator.derive.run({ threadId: childThreadId, ordinal: 1 });
          const taskId = idAllocator.derive.rootNode({ runId: childRunId });
          const forkThreadId = ThreadId.make("thread-provider-session-manager-archive-once-fork");
          const childProviderThread = makeProviderThread({
            idAllocator,
            threadId: childThreadId,
            providerSessionId,
            now,
            nativeThreadId: "native-archive-once-child",
          });
          const childCreated = yield* makeThreadCreatedEvent({
            idAllocator,
            threadId: childThreadId,
            now,
            delegatedBy: parentThreadId,
          });
          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId: parentThreadId, now }),
              {
                ...childCreated,
                payload: { ...childCreated.payload, forkedFrom: { type: "node", nodeId: taskId } },
              },
              yield* makeThreadCreatedEvent({ idAllocator, threadId: forkThreadId, now }),
              {
                id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
                type: "provider-thread.updated",
                threadId: childThreadId,
                occurredAt: now,
                payload: childProviderThread,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId: parentThreadId }),
                type: "subagent.updated",
                threadId: parentThreadId,
                nodeId: taskId,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  id: taskId,
                  threadId: parentThreadId,
                  runId: parentRunId,
                  parentNodeId: idAllocator.derive.rootNode({ runId: parentRunId }),
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CODEX_DRIVER,
                  providerInstanceId: modelSelection.instanceId,
                  providerThreadId: childProviderThread.id,
                  childThreadId,
                  nativeTaskRef: null,
                  prompt: "Delegated work",
                  title: null,
                  model: null,
                  completionDelivery: { state: "delivered", observedByRunId: null },
                  status: "completed",
                  result: "Done.",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });

          // Each parent detach (settle, release, handoff) walks the parent's delegated children.
          const archivesOfChild = Effect.gen(function* () {
            yield* manager.open({
              ...makeTestAdmission().input,
              threadId: parentThreadId,
              providerSessionId,
              modelSelection,
              runtimePolicy,
            });
            yield* manager.detach({ providerSessionId, threadId: parentThreadId });
            return (yield* Queue.clear(unloads)).filter(
              (unload) => unload === "archive:native-archive-once-child",
            ).length;
          });
          assert.equal(yield* archivesOfChild, 1);
          // Codex already moved the rollout to archived_sessions; a second
          // thread/archive fails with "no rollout found for thread id".
          assert.equal(yield* archivesOfChild, 0);

          // A native fork of the archived child unarchives it; the next detach archives it again.
          const session = yield* manager.open({
            ...makeTestAdmission().input,
            threadId: forkThreadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* session.forkThread({
            sourceProviderThread: childProviderThread,
            targetThreadId: forkThreadId,
          });
          assert.equal(yield* archivesOfChild, 1);
          assert.equal(yield* archivesOfChild, 0);
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000, unloads })), Effect.scoped);
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 archives a settled child delegated from a linked environment",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const unloads = yield* Queue.unbounded<string>();
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-provider-session-manager-linked-child");
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          const created = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });
          yield* eventSink.write({
            events: [
              {
                ...created,
                payload: {
                  ...created.payload,
                  // The parent thread and its task record exist only in the linked environment.
                  delegatedFrom: {
                    environmentId: EnvironmentId.make("linked-environment"),
                    threadId: ThreadId.make("thread-parent-in-linked-environment"),
                    title: "Parent",
                  },
                  settledOverride: "settled",
                  settledAt: now,
                },
              },
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: makeProviderThread({
                  idAllocator,
                  threadId,
                  providerSessionId,
                  now,
                  nativeThreadId: "native-linked-child",
                }),
              },
            ],
          });
          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* manager.detach({ providerSessionId, threadId });
          assert.deepEqual(yield* Queue.clear(unloads), ["archive:native-linked-child"]);
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000, unloads })), Effect.scoped);
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 archives an unsettled child of a linked environment only once its run ends",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const unloads = yield* Queue.unbounded<string>();
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-provider-session-manager-linked-child-run");
          const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          const created = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });
          yield* eventSink.write({
            events: [
              {
                ...created,
                payload: {
                  ...created.payload,
                  delegatedFrom: {
                    environmentId: EnvironmentId.make("linked-environment"),
                    threadId: ThreadId.make("thread-parent-in-linked-environment"),
                    title: "Parent",
                  },
                },
              },
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: makeProviderThread({
                  idAllocator,
                  threadId,
                  providerSessionId,
                  now,
                  nativeThreadId: "native-linked-child",
                }),
              },
            ],
          });
          for (const [status, unload] of [
            ["running", "unload:native-linked-child"],
            ["completed", "archive:native-linked-child"],
          ] as const) {
            yield* eventSink.write({
              events: [
                {
                  id: yield* idAllocator.allocate.event({ threadId }),
                  type: status === "running" ? "run.created" : "run.updated",
                  threadId,
                  runId,
                  occurredAt: now,
                  payload: makeRun(threadId, runId, now, { status }),
                },
              ],
            });
            yield* manager.open({
              ...makeTestAdmission().input,
              threadId,
              providerSessionId,
              modelSelection,
              runtimePolicy,
            });
            yield* manager.detach({ providerSessionId, threadId });
            assert.deepEqual(yield* Queue.clear(unloads), [unload]);
          }
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000, unloads })), Effect.scoped);
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 marks a shared session stopped after its last thread idle-unloads",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        const unloads = yield* Queue.unbounded<string>();
        const deferOnce = yield* Ref.make(true);
        const releaseRecorded = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const eventStore = yield* EventStore.EventStoreV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-provider-session-manager-shared-idle-stop");
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: "native-shared-idle-stop",
          });
          const runtime = yield* manager.open({
            // JONES: managed session use requires the original start admission.
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* runtime.resumeThread({ providerThread });
          yield* manager.holdForTurnStart(
            { providerSessionId, providerThreadId: providerThread.id, runOrdinal: 1 },
            Effect.void,
          );
          const liveStart = yield* projectionStore.getThreadProjection(threadId);
          const liveStartSequence = yield* eventStore.latestSequence({ threadId });
          yield* TestClock.adjust("1 second");
          assert.equal(yield* Queue.take(unloads), "unload:native-shared-idle-stop");
          assert.isTrue(yield* manager.isLive(providerSessionId));
          assert.deepEqual(yield* projectionStore.getRecoveryThreadIds("runtime"), [threadId]);
          yield* TestClock.adjust("1 second");
          assert.equal(yield* Queue.take(unloads), "close");
          assert.isFalse(yield* manager.isLive(providerSessionId));
          yield* Deferred.await(releaseRecorded);
          assert.deepEqual(yield* projectionStore.getRecoveryThreadIds("runtime"), []);
          const liveEvents = yield* eventStore
            .read({ threadId, afterSequence: liveStartSequence })
            .pipe(Stream.runCollect);
          const live = liveEvents
            .filter(isPublicStoredOrchestrationEvent)
            .reduce<typeof liveStart | null>(
              (projection, stored) => applyOrchestrationV2ProjectionEvent(projection, stored.event),
              liveStart,
            );
          assert.deepEqual(
            live?.providerSessions,
            (yield* projectionStore.getThreadProjection(threadId)).providerSessions,
          );
          assert.deepEqual(live?.providerSessions, []);
        }).pipe(
          Effect.provide(
            layerTest({
              state,
              idleTimeoutMs: 1000,
              unloads,
              hasPendingBackgroundWork: Ref.getAndSet(deferOnce, false),
              releaseRecorded,
            }),
          ),
          Effect.scoped,
        );
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 marks a shared session stopped after its last thread detaches",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const eventStore = yield* EventStore.EventStoreV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-provider-session-manager-shared-detach-stop");
          const providerSessionId = idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          });
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          const runtime = yield* manager.open({
            // JONES: managed session use requires the original start admission.
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* runtime.resumeThread({
            providerThread: makeProviderThread({
              idAllocator,
              threadId,
              providerSessionId,
              now,
              nativeThreadId: "native-shared-detach-stop",
            }),
          });
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "provider-session.detached",
                threadId,
                driver: runtime.driver,
                providerInstanceId: runtime.instanceId,
                occurredAt: now,
                payload: { providerSessionId, detachedAt: now, reason: "client-requested" },
              },
            ],
          });
          yield* manager.detach({ providerSessionId, threadId });
          assert.isTrue(yield* manager.isLive(providerSessionId));
          yield* manager.release({ providerSessionId, reason: "manual_shutdown" });
          assert.isFalse(yield* manager.isLive(providerSessionId));
          assert.deepEqual(yield* projectionStore.getRecoveryThreadIds("runtime"), []);
          assert.deepEqual(
            (yield* projectionStore.getThreadProjection(threadId)).providerSessions,
            [],
          );
          const events = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
          assert.notInclude(
            events.flatMap(({ event }) =>
              event.type === "provider-session.detached" ? [event.payload.reason] : [],
            ),
            "Idle thread unloaded from the shared provider session.",
          );
        }).pipe(Effect.provide(layerTest({ state })), Effect.scoped);
      }),
  );

  it.effect("ProviderSessionManagerV2 sends the feedback mode with every turn it submits", () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const feedbackModes: Array<string | undefined> = [];
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-feedback-mode");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const admission = makeTestAdmission();
        const runtime = yield* manager.open({
          ...admission.input,
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const messageId = yield* idAllocator.allocate.message({ threadId, ordinal: 1 });
        const turn = {
          ...admission.input,
          appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
          modelSelection,
          runtimePolicy,
        };
        yield* persistTestTurnTarget(turn);
        const message = {
          createdBy: "user",
          creationSource: "web",
          messageId,
          text: "start",
          attachments: [],
        } as const;
        yield* runtime.startTurn({ ...turn, message });
        yield* runtime.resumeTurn!({ ...turn, messageId });
        yield* runtime.compactThread!({ ...turn, message });
        assert.deepEqual(feedbackModes, ["auto", "auto", "auto"]);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            feedbackModes,
            serverSettingsLayer: ServerSettings.layerTest({ agentFeedback: { mode: "auto" } }),
          }),
        ),
        Effect.scoped,
      );
    }),
  );

  it.effect(
    "observeThreadActivity preserves native_binding_unavailable vs runtime_not_resident with narrowed reads",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-observe-activity-narrow");

          // Missing thread stays native_activity_unavailable.
          assert.deepEqual(yield* manager.observeThreadActivity!(threadId), {
            status: "unknown",
            reason: "native_activity_unavailable",
          });

          // Thread without activeProviderThreadId returns native_binding_unavailable.
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          assert.deepEqual(yield* manager.observeThreadActivity!(threadId), {
            status: "unknown",
            reason: "native_binding_unavailable",
          });

          // Historical + active provider thread with a non-resident session returns runtime_not_resident.
          const historicalProviderThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId: ProviderSessionId.make("session-historical"),
            now,
          });
          const activeSessionId = ProviderSessionId.make("session-non-resident");
          const activeProviderThread = {
            ...makeProviderThread({
              idAllocator,
              threadId,
              providerSessionId: activeSessionId,
              now,
            }),
            id: ProviderThreadId.make("pt-active-non-resident"),
          };
          const thread = yield* projections.getThread(threadId);
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("ev:obs-historical-pt"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: historicalProviderThread,
              },
              {
                id: EventId.make("ev:obs-active-pt"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: activeProviderThread,
              },
              {
                id: EventId.make("ev:obs-active-bind"),
                type: "thread.metadata-updated",
                threadId,
                occurredAt: now,
                payload: { ...thread, activeProviderThreadId: activeProviderThread.id },
              },
            ],
          });
          assert.deepEqual(yield* manager.observeThreadActivity!(threadId), {
            status: "unknown",
            reason: "runtime_not_resident",
          });
        }).pipe(Effect.provide(layerTest({ state })), Effect.scoped);
      }),
  );

  it.effect(
    "ProviderSessionManagerV2 records work in both the roster and a turn item once on runtime_error",
    () =>
      Effect.gen(function* () {
        const state = yield* Ref.make(emptyState);
        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread-release-work-note");
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          const providerThread = {
            ...makeProviderThread({
              idAllocator,
              threadId,
              providerSessionId,
              now,
              nativeThreadId: "native-release-work-note",
            }),
            pendingBackgroundTasks: [
              {
                taskId: "bg-task",
                nativeItemId: "call-bg",
                description: "Background work",
                kind: "command" as const,
                awaited: true as const,
              },
            ],
          };
          const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
          const laterRunId = idAllocator.derive.run({ threadId, ordinal: 2 });
          const itemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CODEX_DRIVER,
            nativeItemId: "call-bg",
          });
          yield* eventSink.write({
            events: [
              yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "run.created",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: runId,
                  threadId,
                  ordinal: 1,
                  providerInstanceId: modelSelection.instanceId,
                  modelSelection,
                  providerThreadId: providerThread.id,
                  userMessageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
                  rootNodeId: null,
                  activeAttemptId: null,
                  status: "completed",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: now,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              // A later run takes the recovery note; the item's run still owns the work.
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "run.created",
                threadId,
                runId: laterRunId,
                occurredAt: now,
                payload: {
                  id: laterRunId,
                  threadId,
                  ordinal: 2,
                  providerInstanceId: modelSelection.instanceId,
                  modelSelection,
                  providerThreadId: providerThread.id,
                  userMessageId: yield* idAllocator.allocate.message({ threadId, ordinal: 2 }),
                  rootNodeId: null,
                  activeAttemptId: null,
                  status: "completed",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: now,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "provider-thread.updated",
                threadId,
                driver: CODEX_DRIVER,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: providerThread,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "turn-item.updated",
                threadId,
                runId,
                driver: CODEX_DRIVER,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  id: itemId,
                  threadId,
                  runId,
                  nodeId: null,
                  providerThreadId: providerThread.id,
                  providerTurnId: null,
                  nativeItemRef: {
                    driver: CODEX_DRIVER,
                    nativeId: "call-bg",
                    strength: "strong",
                  },
                  parentItemId: null,
                  ordinal: 1,
                  type: "command_execution",
                  status: "running",
                  title: "Background work",
                  input: "node verify.mjs",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
            ],
          });

          const workCancelled = yield* eventSink
            .stream({ threadId, eventType: "run.background-work-cancelled" })
            .pipe(Stream.runHead, Effect.forkScoped);

          yield* manager.open({
            ...makeTestAdmission().input,
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
          assert.isDefined(adapterQueue);
          // Ending the event stream without provider_session.updated(stopped) triggers runtime_error release.
          yield* Queue.end(adapterQueue!);

          const event = yield* Fiber.join(workCancelled);
          assert.isTrue(Option.isSome(event));
          const projection = yield* projectionStore.getThreadProjection(threadId);
          assert.deepEqual(projection.runs[1]?.restartCancelledBackgroundWork, [
            { kind: "shell", label: "node verify.mjs", id: itemId, awaited: true, runId },
          ]);
        }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })), Effect.scoped);
      }),
  );
});
