/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as ThreadMetadataReads from "../orchestration/threadMetadataReads.ts";
import * as InProcessMcp from "../../mcp/McpHttpServer.ts";
import { withOwnerSelectionIngress } from "./ownerIngress.ts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type ProviderSessionId,
  ThreadId,
  ProjectId,
  EnvironmentId,
  type RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { PROVIDER_RESTART_HELD_FAILURE_CODE } from "@t3tools/contracts/jones/restartHoldRelease";
import {
  ThreadConfigurationEvidence,
  ThreadSelfConfigurationResult,
} from "@t3tools/contracts/jones/threadSelfConfiguration";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderCapabilities,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { useReplayWorkspaceCopies } from "../orchestration/replayWorkspace.testkit.ts";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { copyReplayDatabase } from "../orchestration/replayDatabase.testkit.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Ref from "effect/Ref";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as McpServer from "effect/ai/McpServer";
import * as McpSchema from "effect/ai/McpSchema";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Worker from "../../orchestration-v2/EffectWorker.ts";
import * as Outbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Sink from "../../orchestration-v2/EventSink.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { ClaudeProviderCapabilities } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as Registry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Harness from "../../../testkit/ProviderReplayHarness.ts";
import * as Catalog from "../../provider/ProviderRegistry.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as Scheduled from "../../scheduledTasks/ScheduledTaskService.ts";
import * as Peer from "../../peer/PeerForwarding.ts";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import * as Mcp from "../../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as Sessions from "../../orchestration-v2/ProviderSessionManager.ts";
import { continueRestartedRun } from "../../orchestration-v2/RestartContinuation.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Settings from "../../serverSettings.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ControlAdmission from "../orchestration/ControlAdmission.ts";
import * as RestartHoldRelease from "../orchestration/RestartHoldRelease.ts";
import { UNPROVEN_START_NOTICE } from "../orchestration/RestartPreparation.ts";
import * as Service from "./ThreadSelfConfiguration.ts";
import * as ReplayWorkspace from "@t3tools/provider-testing/replayWorkspace";
import {
  driver,
  providerInstanceId,
  initialSelection,
  replacementSelection,
  makeRestartAdapter,
  finishActive,
  type ActiveTurn,
  type RestartAdapterState,
} from "./testkit.ts";

const reuseReplayWorkspace = useReplayWorkspaceCopies();

const databaseLayer = copyReplayDatabase(Sqlite.layerMemory, Sqlite.layerFromPath);

const replacement: ModelSelection = {
  ...replacementSelection,
  options: [
    { id: "reasoningEffort", value: "high" },
    { id: "serviceTier", value: "priority" },
  ],
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "self-configure-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "self-configure-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});
const catalog: ServerProvider = {
  instanceId: providerInstanceId,
  driver,
  enabled: true,
  installed: true,
  version: "synthetic",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-22T00:00:00.000Z",
  models: [initialSelection, replacementSelection].map(({ model }) => ({
    slug: model,
    name: model,
    isCustom: true,
    capabilities: {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Effort",
          type: "select",
          options: [
            { id: "high", label: "High" },
            { id: "default", label: "Default" },
          ],
        },
        {
          id: "serviceTier",
          label: "Tier",
          type: "select",
          options: [
            { id: "priority", label: "Priority" },
            { id: "default", label: "Default" },
          ],
        },
      ],
    },
  })),
  slashCommands: [],
  skills: [],
};
const isThreadSelfConfigurationError = Schema.is(Service.ThreadSelfConfigurationError);
const decodeCommand = Schema.decodeUnknownEffect(OrchestrationV2Command);

const decodeEvidence = Schema.decodeUnknownEffect(ThreadConfigurationEvidence);
const decodeReceipt = Schema.decodeUnknownEffect(ThreadSelfConfigurationResult);
const failure = (result: McpSchema.CallToolResult) =>
  result.content[0]?.type === "text" ? JSON.parse(result.content[0].text) : null;

function toolCalls(server: McpServer.McpServer["Service"], scope: Invocation.McpInvocationScope) {
  const invoke = (name: string, args: Record<string, unknown> = {}, caller = scope) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(Invocation.McpInvocationContext, caller),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  return {
    call: (...args: Parameters<typeof invoke>) => invoke(...args).pipe(Effect.orDie),
    assertToolHidden: (
      name: string,
      args: Record<string, unknown>,
      caller: Invocation.McpInvocationScope,
    ) =>
      invoke(name, args, caller).pipe(
        Effect.flip,
        Effect.tap((error) =>
          Effect.sync(() => assert.equal(error.message, `Tool '${name}' not found`)),
        ),
        Effect.asVoid,
        Effect.orDie,
      ),
  };
}

function scenario<E>(
  name: string,
  restartRequired: boolean,
  body: (
    ctx: {
      threadId: ThreadId;
      scope: Invocation.McpInvocationScope;
      state: Ref.Ref<RestartAdapterState>;
      sql: SqlClient.SqlClient;
    } & ReturnType<typeof toolCalls>,
  ) => Effect.Effect<
    void,
    E,
    | Scope.Scope
    | Sessions.ProviderSessionManagerV2
    | Orchestrator.OrchestratorV2
    | Worker.OrchestrationEffectWorkerV2
    | Sink.EventSinkV2
    | Outbox.EffectOutboxV2
    | Threads.ThreadManagementService
    | Settings.ServerSettingsService
    | RestartHoldRelease.RestartHoldRelease
    | ControlAdmission.ControlAdmission
  >,
  target?: {
    readonly driver: "codex" | "claude-code";
    readonly compatible: boolean;
    readonly enabled?: boolean;
  },
  afterRestart?: typeof body,
  pooled = false,
  source?: {
    readonly driver: "codex" | "claude-code";
    readonly capabilities: OrchestrationV2ProviderCapabilities;
  },
  preparing = false,
  transactionRace?: "configuration_changed" | "execution_changed",
  mcpRegistry?: McpSessionRegistry.McpSessionRegistryShape,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* ReplayWorkspace.checkpointWorkspace(name);
      yield* reuseReplayWorkspace(name, cwd);
      // Crash scenarios use VACUUM INTO a real file, which would inherit a named memory VFS.
      const database = yield* Layer.build(
        afterRestart === undefined ? databaseLayer : Sqlite.layerMemory,
      );
      const sql = Context.get(database, SqlClient.SqlClient);
      const scratch =
        afterRestart === undefined
          ? undefined
          : yield* Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const path = yield* Path.Path;
              return path.join(
                yield* fs.makeTempDirectoryScoped({ prefix: "owner-crash-" }),
                "pre-crash.sqlite",
              );
            }).pipe(Effect.provide(NodeServices.layer));
      let recoverFromSnapshot = false;
      const threadId = ThreadId.make("thread:" + name);
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: true,
      });
      const scope: Invocation.McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-test"),
        requestNamespace: name,
        thread: { threadId, providerSessionId: "mcp-test:" + threadId, providerInstanceId },
        client: undefined,
        issuedAt: 0,
        capabilities: new Set(["orchestration"]),
      };
      const targetId = ProviderInstanceId.make("target-provider");
      const adapters = [
        makeRestartAdapter(
          state,
          source?.capabilities ?? (pooled ? CodexProviderCapabilities : undefined),
          providerInstanceId,
          restartRequired,
          source === undefined ? driver : ProviderDriverKind.make(source.driver),
        ),
        ...(target === undefined
          ? []
          : [
              makeRestartAdapter(
                state,
                undefined,
                targetId,
                false,
                ProviderDriverKind.make(target.driver),
              ),
            ]),
      ];
      const registry = Layer.succeed(Registry.ProviderAdapterRegistryV2, {
        get: (id) => {
          const adapter = adapters.find((a) => a.instanceId === id);
          return adapter
            ? Effect.succeed(adapter)
            : Effect.fail(new Registry.ProviderAdapterRegistryLookupError({ instanceId: id }));
        },
        list: () => Effect.succeed(adapters.map((a) => a.instanceId)),
        getMetadata: Effect.fn("ThreadConfigurationTest.getMetadata")(function* (id) {
          const adapter = adapters.find((a) => a.instanceId === id)!;
          return {
            driver: adapter.driver,
            continuationKey: target?.compatible === false ? "home:" + id : "home:shared",
            enabled: true,
            capabilities: yield* adapter.getCapabilities(),
          };
        }, Effect.orDie),
      });
      const runtime = Harness.layerWithRegistryAndServices(
        { name, runtimePolicyOverride: { cwd } },
        registry,
        {
          configureMcp: true,
          ...(mcpRegistry === undefined
            ? {}
            : {
                mcpSessionRegistryLayer: Layer.succeed(
                  McpSessionRegistry.McpSessionRegistry,
                  mcpRegistry,
                ),
              }),
          databaseLayer: Layer.unwrap(
            Effect.sync(() =>
              recoverFromSnapshot && scratch !== undefined
                ? NodeSqliteClient.layer({ filename: scratch })
                : Layer.succeed(SqlClient.SqlClient, sql),
            ),
          ),
          recoverOnStartup: afterRestart !== undefined,
          onSessionDetached: (input) =>
            Ref.update(state, (current) => ({
              ...current,
              detached: [...(current.detached ?? []), input],
            })),
        },
      );
      const selfConfigurationRuntime =
        transactionRace === undefined
          ? runtime
          : Layer.merge(
              runtime,
              Layer.effect(
                Sink.EventSinkV2,
                Effect.gen(function* () {
                  const sink = yield* Sink.EventSinkV2;
                  return Sink.EventSinkV2.of({
                    ...sink,
                    commitCommand: (input) =>
                      input.threadSelfConfiguration === undefined
                        ? sink.commitCommand(input)
                        : sink.commitCommand({
                            ...input,
                            threadSelfConfiguration: {
                              revalidate: () =>
                                Effect.gen(function* () {
                                  // Inject after optimistic validation, inside the real acceptance transaction.
                                  // The domain callback must detect this changed authority and roll it back.
                                  if (transactionRace === "configuration_changed") {
                                    yield* sql`INSERT INTO jones_owner_selections
                        (thread_id, command_id, result_sequence, model_selection_json, recorded_at)
                        VALUES (${threadId}, 'interleaved-owner', 2147483647,
                          ${JSON.stringify(initialSelection)}, '2026-01-01T00:00:00Z')
                        ON CONFLICT(thread_id) DO UPDATE SET result_sequence = 2147483647`;
                                  } else {
                                    yield* sql`UPDATE orchestration_v2_projection_runs
                        SET status = 'completed', payload_json = json_set(payload_json, '$.status', 'completed')
                        WHERE thread_id = ${threadId} AND status = 'running'`;
                                  }
                                  return yield* input.threadSelfConfiguration!.revalidate();
                                }).pipe(
                                  Effect.mapError((error) =>
                                    isThreadSelfConfigurationError(error)
                                      ? error
                                      : new Service.ThreadSelfConfigurationError({
                                          reason: "state_unavailable",
                                        }),
                                  ),
                                ),
                            },
                          }),
                  });
                }),
              ).pipe(Layer.provide(runtime)),
            );
      const providers = Layer.mock(Catalog.ProviderRegistry)({
        getProviders: Effect.succeed([
          {
            ...catalog,
            driver: source === undefined ? driver : ProviderDriverKind.make(source.driver),
          },
          ...(target === undefined
            ? []
            : [
                {
                  ...catalog,
                  instanceId: targetId,
                  driver: ProviderDriverKind.make(target.driver),
                  enabled: target.enabled ?? true,
                },
              ]),
        ]),
      });
      const service = Service.layer.pipe(Layer.provide(selfConfigurationRuntime));
      const holdRelease = RestartHoldRelease.layer.pipe(Layer.provide(runtime));
      const tools = Layer.mergeAll(
        Mcp.layerThreadToolkit,
        Mcp.layerThreadSelfConfigurationToolkit,
      ).pipe(
        Layer.provide(service),
        Layer.provide(ThreadMetadataReads.layer),
        Layer.provideMerge(InProcessMcp.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(runtime),
        Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
        Layer.provide(Layer.mock(Scheduled.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(Peer.PeerForwarding)({})),
        Layer.provide(providers),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* Worker.OrchestrationEffectWorkerV2;
        const sink = yield* Sink.EventSinkV2;
        const server = yield* McpServer.McpServer;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(name + ":create"),
          threadId,
          projectId: ProjectId.make("self-configure-project"),
          title: name,
          modelSelection: initialSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const running = preparing
          ? undefined
          : yield* sink.stream({ threadId }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "provider-turn.updated" && event.payload.status === "running",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(name + ":start"),
          threadId,
          messageId: MessageId.make(name + ":start"),
          text: "hold at barrier",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: preparing ? { type: "defer_start" } : { type: "start_immediately" },
        });
        if (running !== undefined) yield* Fiber.join(running);
        yield* worker.drain();
        yield* body({ threadId, scope, state, sql, ...toolCalls(server, scope) });
        if (scratch !== undefined) {
          // Capture committed crash state before scoped shutdown can persist stopped sessions.
          yield* sql`VACUUM INTO ${scratch}`;
        }
      }).pipe(Effect.provide(Layer.fresh(Layer.mergeAll(runtime, tools, holdRelease))));
      if (afterRestart !== undefined) {
        recoverFromSnapshot = true;
        yield* Effect.gen(function* () {
          const recoveredSql = yield* SqlClient.SqlClient;
          const server = yield* McpServer.McpServer;
          yield* afterRestart({
            threadId,
            scope,
            state,
            sql: recoveredSql,
            ...toolCalls(server, scope),
          });
        }).pipe(Effect.provide(Layer.fresh(Layer.mergeAll(runtime, tools, holdRelease))));
      }
    }),
  );
}

it.live(
  "reports provider thread-settings effort separately from requested and executed effort",
  () =>
    scenario("self-configure-native-settings", false, ({ threadId, call }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* Sink.EventSinkV2;
        const provider = (yield* orchestrator.getThreadProjection(threadId)).providerThreads[0]!;
        const baseline = yield* decodeEvidence(
          (yield* call("t3_thread_configure")).structuredContent,
        );
        assert.isUndefined(baseline.currentExecution?.providerObservation?.observed.threadSettings);
        const threadSettings = {
          sourceEvent: "thread/settings/updated",
          model: "native-model",
          effort: "low",
        } as const;
        const identity = provider.runtimeIdentity!;
        yield* sink.write({
          events: [
            {
              id: EventId.make("self-configure-reported-settings"),
              type: "provider-thread.updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...provider,
                runtimeIdentity: {
                  ...identity,
                  observed: { ...identity.observed, threadSettings },
                },
              },
            },
          ],
        });
        const evidence = yield* decodeEvidence(
          (yield* call("t3_thread_configure")).structuredContent,
        );
        assert.deepEqual(
          evidence.currentExecution?.providerObservation?.observed.threadSettings,
          threadSettings,
        );
        assert.deepEqual(evidence.currentExecution?.requestedSelection, initialSelection);
        assert.equal(evidence.currentExecution?.reasoningEffortObservation, "unavailable");
      }),
    ),
);

it.live.each([false, true])(
  "registered tool protects same run and applies next admission; restart=%s",
  (restartRequired) =>
    scenario(
      "self-configure-" + restartRequired,
      restartRequired,
      ({ threadId, state, call, scope }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* Worker.OrchestrationEffectWorkerV2;
          const sink = yield* Sink.EventSinkV2;
          const before = yield* decodeEvidence(
            (yield* call("t3_thread_configure")).structuredContent,
          );
          assert.isNotNull(before.executionPrecondition);
          const request = {
            clientRequestId: "save",
            modelSelection: replacement,
            expectedConfigurationRevision: before.configurationRevision,
            executionPrecondition: before.executionPrecondition,
          };
          const saved = yield* decodeReceipt(
            (yield* call("t3_thread_self_configure", request)).structuredContent,
          );
          assert.deepEqual(saved.acceptance.committedSelection, replacement);
          assert.deepEqual(
            saved.freshObservation.currentExecution?.requestedSelection,
            initialSelection,
          );
          assert.equal(
            saved.freshObservation.currentExecution?.providerObservation?.observed.model.status,
            "unknown",
          );
          assert.equal(
            saved.freshObservation.currentExecution?.reasoningEffortObservation,
            "unavailable",
          );
          assert.equal((yield* Ref.get(state)).closedSessionCount, 0);
          assert.lengthOf((yield* Ref.get(state)).opened, 1);
          assert.notEqual((yield* call("t3_thread_organize", { action: "pin" })).isError, true);
          const legacy = yield* call("t3_thread_configure", { modelSelection: initialSelection });
          assert.include(failure(legacy).message, "t3_thread_self_configure");
          const duplicate = yield* decodeReceipt(
            (yield* call("t3_thread_self_configure", request)).structuredContent,
          );
          assert.deepEqual(duplicate.acceptance, saved.acceptance);
          assert.equal(duplicate.freshObservation.configurationRevision, saved.acceptance.sequence);
          const conflict = yield* call("t3_thread_self_configure", {
            ...request,
            modelSelection: initialSelection,
          });
          assert.include(failure(conflict).message, "request_conflict");
          const complete = yield* sink.stream({ threadId }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.id === before.executionPrecondition!.runId &&
                event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* finishActive(state);
          yield* Fiber.join(complete);
          yield* worker.drain();
          const sameRun = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(sameRun.runs, 1);
          assert.lengthOf(sameRun.attempts, 1);
          assert.equal(sameRun.runs[0]?.id, before.executionPrecondition!.runId);
          assert.equal(sameRun.attempts[0]?.id, before.executionPrecondition!.attemptId);
          assert.equal(sameRun.attempts[0]?.status, "completed");
          assert.isTrue(
            sameRun.turnItems.some(
              (item) =>
                item.type === "assistant_message" &&
                item.text === "continued-after-self-configuration",
            ),
          );
          const afterCompletion = yield* decodeReceipt(
            (yield* call("t3_thread_self_configure", request)).structuredContent,
          );
          assert.deepEqual(afterCompletion.acceptance, saved.acceptance);
          const freshCredential = yield* decodeReceipt(
            (yield* call("t3_thread_self_configure", request, {
              ...scope,
              thread: { ...scope.thread!, providerSessionId: "replacement-credential" },
            })).structuredContent,
          );
          assert.deepEqual(freshCredential.acceptance, saved.acceptance);
          assert.isNull(freshCredential.freshObservation.executionPrecondition);
          const nextDone = yield* sink.stream({ threadId }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.ordinal === 2 &&
                event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("next:" + threadId),
            threadId,
            messageId: MessageId.make("next:" + threadId),
            text: "inherit saved choice",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          yield* Fiber.join(nextDone);
          yield* worker.drain();
          const captured = yield* Ref.get(state);
          assert.deepEqual(captured.started[1]?.selection, replacement);
          assert.lengthOf(captured.opened, restartRequired ? 2 : 1);
          assert.equal(captured.closedSessionCount, restartRequired ? 1 : 0);
          if (restartRequired) assert.equal(captured.opened[1]?.closedBeforeOpen, 1);
        }),
    ),
);

it.live(
  "rejects stale execution/revision, invalid catalog values and non-thread callers without effects",
  () =>
    scenario("self-configure-refusals", false, ({ call, assertToolHidden, scope, state }) =>
      Effect.gen(function* () {
        const evidence = yield* decodeEvidence(
          (yield* call("t3_thread_configure")).structuredContent,
        );
        const request = {
          clientRequestId: "invalid",
          modelSelection: replacement,
          expectedConfigurationRevision: evidence.configurationRevision,
          executionPrecondition: evidence.executionPrecondition,
        };
        for (const modelSelection of [
          { ...replacement, instanceId: "unknown-provider" },
          { ...replacement, model: "unknown-model" },
          { ...replacement, options: [{ id: "unknown", value: true }] },
          { ...replacement, options: [{ id: "serviceTier", value: "nope" }] },
          {
            ...replacement,
            options: [
              { id: "serviceTier", value: "priority" },
              { id: "serviceTier", value: "default" },
            ],
          },
        ])
          assert.equal(
            (yield* call("t3_thread_self_configure", { ...request, modelSelection })).isError,
            true,
          );
        assert.include(
          failure(
            yield* call("t3_thread_self_configure", {
              ...request,
              expectedConfigurationRevision: 0,
            }),
          ).message,
          "configuration_changed",
        );
        assert.include(
          failure(
            yield* call("t3_thread_self_configure", {
              ...request,
              executionPrecondition: {
                ...evidence.executionPrecondition,
                runtimeGeneration: "stale",
              },
            }),
          ).message,
          "execution_changed",
        );
        assert.include(
          failure(
            yield* call("t3_thread_self_configure", {
              ...request,
              executionPrecondition: {
                ...evidence.executionPrecondition,
                attemptId: "stale-attempt",
              },
            }),
          ).message,
          "execution_changed",
        );
        for (const linked of [false, true]) {
          yield* assertToolHidden("t3_thread_self_configure", request, {
            ...scope,
            thread: undefined,
            client: { sessionId: "client", label: "test", access: "full-access", linked },
          });
        }
        for (const caller of [
          { ...scope, capabilities: new Set<Invocation.McpCapability>() },
          {
            ...scope,
            client: { sessionId: "read-only", label: "test", access: "read-only" as const },
          },
          {
            ...scope,
            thread: { ...scope.thread!, providerSessionId: "foreign-credential" },
          },
          {
            ...scope,
            thread: { ...scope.thread!, providerInstanceId: ProviderInstanceId.make("foreign") },
          },
        ])
          assert.equal((yield* call("t3_thread_self_configure", request, caller)).isError, true);
        assert.notEqual((yield* call("t3_thread_organize", { action: "pin" })).isError, true);
        assert.equal(
          (yield* decodeEvidence((yield* call("t3_thread_configure")).structuredContent))
            .configurationRevision,
          evidence.configurationRevision,
        );
        const explicitDefaults = {
          ...replacement,
          options: [
            { id: "reasoningEffort", value: "default" },
            { id: "serviceTier", value: "default" },
          ],
        };
        const accepted = yield* decodeReceipt(
          (yield* call("t3_thread_self_configure", {
            ...request,
            clientRequestId: "defaults",
            modelSelection: explicitDefaults,
          })).structuredContent,
        );
        const cleared = yield* decodeReceipt(
          (yield* call("t3_thread_self_configure", {
            ...request,
            clientRequestId: "clear",
            modelSelection: replacementSelection,
            expectedConfigurationRevision: accepted.freshObservation.configurationRevision,
          })).structuredContent,
        );
        assert.isUndefined(cleared.acceptance.committedSelection.options);
        assert.equal((yield* Ref.get(state)).closedSessionCount, 0);
      }),
    ),
);

it.live.each(["implicit", "notification"] as const)(
  "old captured queue delivery and %s steering preserve newer saved defaults",
  (steeringSource) =>
    scenario("self-configure-queue-" + steeringSource, false, ({ threadId, call, state }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* Worker.OrchestrationEffectWorkerV2;
        const sink = yield* Sink.EventSinkV2;
        const dispatch = (
          id: string,
          dispatchMode:
            | { type: "queue_after_active" }
            | { type: "steer_active"; targetRunId: import("@t3tools/contracts/baseSchemas").RunId },
        ) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            messageId: MessageId.make(id),
            text: id,
            attachments: [],
            createdBy: "system",
            creationSource: "server",
            ...(dispatchMode.type === "steer_active" && steeringSource === "notification"
              ? {
                  modelSelection: replacement,
                  createdBy: "agent" as const,
                  modelSelectionExplicit: true,
                  notification: {
                    source: { kind: "monitor" as const },
                    outcome: "updated" as const,
                    summary: "Synthetic notification after saved selection changed",
                  },
                }
              : {}),
            dispatchMode:
              dispatchMode.type === "steer_active" && steeringSource === "notification"
                ? { type: "queue_after_active" }
                : dispatchMode,
          });
        yield* dispatch("old-system-completion", { type: "queue_after_active" });
        const before = yield* decodeEvidence(
          (yield* call("t3_thread_configure")).structuredContent,
        );
        yield* call("t3_thread_self_configure", {
          clientRequestId: "queue-save",
          modelSelection: replacement,
          expectedConfigurationRevision: before.configurationRevision,
          executionPrecondition: before.executionPrecondition,
        });
        if (steeringSource === "notification") {
          const active = yield* orchestrator.getThreadProjection(threadId);
          const providerThread = active.providerThreads[0]!;
          yield* sink.write({
            events: [
              {
                id: EventId.make("self-configure-active-goal"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: {
                  ...providerThread,
                  goal: { objective: "Synthetic goal", status: "active", tokensUsed: 0 },
                },
              },
            ],
          });
        }
        yield* dispatch("implicit-steer", {
          type: "steer_active",
          targetRunId: before.executionPrecondition!.runId,
        });
        yield* worker.drain();
        let projection = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(projection.runs, 2);
        assert.equal(projection.runs[0]?.activeAttemptId, before.executionPrecondition!.attemptId);
        assert.lengthOf(
          projection.attempts.filter(
            (attempt) => attempt.runId === before.executionPrecondition!.runId,
          ),
          1,
        );
        assert.equal((yield* Ref.get(state)).closedSessionCount, 0);
        assert.equal(
          projection.messages.find((message) => message.id === "implicit-steer")?.notification
            ?.summary,
          steeringSource === "notification"
            ? "Synthetic notification after saved selection changed"
            : undefined,
        );
        assert.deepEqual(projection.runs[0]?.modelSelection, initialSelection);
        assert.deepEqual(projection.runs[1]?.modelSelection, initialSelection);
        assert.deepEqual(projection.thread.modelSelection, replacement);
        yield* dispatch("new-system-completion", { type: "queue_after_active" });
        const oldStarted = yield* sink.stream({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" &&
              event.payload.runAttemptId === projection.runs[1]?.activeAttemptId &&
              event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* finishActive(state);
        yield* Fiber.join(oldStarted);
        yield* worker.drain();
        projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.modelSelection, replacement);
        assert.deepEqual((yield* Ref.get(state)).started[1]?.selection, initialSelection);
        const finalDone = yield* sink.stream({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.ordinal === 3 &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* finishActive(state);
        yield* Fiber.join(finalDone);
        yield* worker.drain();
        projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.modelSelection, replacement);
        assert.deepEqual((yield* Ref.get(state)).started[2]?.selection, replacement);
        assert.isTrue(projection.runs.every((run) => run.status === "completed"));
      }),
    ),
);

it.live("owner provider selection can leave an active Claude run on the next send", () =>
  scenario(
    "self-configure-owner-leaves-claude",
    false,
    ({ threadId, state }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* Worker.OrchestrationEffectWorkerV2;
        const sink = yield* Sink.EventSinkV2;
        const active = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const ownerSelection: ModelSelection = {
          ...replacement,
          instanceId: ProviderInstanceId.make("target-provider"),
        };
        const replacementDone = yield* sink.stream({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === active.id &&
              event.providerInstanceId === ownerSelection.instanceId &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("owner-leaves-active-claude"),
            threadId,
            messageId: MessageId.make("owner-leaves-active-claude"),
            text: "Continue with the provider I selected",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            modelSelection: ownerSelection,
            modelSelectionExplicit: true,
            dispatchMode: { type: "steer_active", targetRunId: active.id },
          })
          .pipe(withOwnerSelectionIngress);
        yield* Fiber.join(replacementDone);
        yield* worker.drain();
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(after.thread.modelSelection, ownerSelection);
        assert.deepEqual((yield* Ref.get(state)).started[1]?.selection, ownerSelection);
        assert.equal(after.messages.filter((m) => m.id === "owner-leaves-active-claude").length, 1);
        assert.equal(after.attempts.filter((attempt) => attempt.status === "running").length, 0);
        assert.equal(after.runs[0]?.status, "completed");
        assert.equal(
          after.attempts.find((attempt) => attempt.id === after.runs[0]?.activeAttemptId)?.status,
          "completed",
        );
      }),
    { driver: "codex", compatible: false },
    undefined,
    false,
    { driver: "claude-code", capabilities: ClaudeProviderCapabilities },
  ),
);

it.live("owner selection supersedes an older agent queue selection at execution", () =>
  scenario("self-configure-owner-queue-override", false, ({ threadId, call, state }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* Sink.EventSinkV2;
      const worker = yield* Worker.OrchestrationEffectWorkerV2;
      const before = yield* decodeEvidence((yield* call("t3_thread_configure")).structuredContent);
      yield* call("t3_thread_self_configure", {
        clientRequestId: "agent-save-before-owner",
        modelSelection: replacement,
        expectedConfigurationRevision: before.configurationRevision,
        executionPrecondition: before.executionPrecondition,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("agent-queue-before-owner"),
        threadId,
        messageId: MessageId.make("agent-queue-before-owner"),
        text: "Older agent work must use the subsequent owner selection",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        modelSelection: replacement,
        modelSelectionExplicit: true,
        dispatchMode: { type: "queue_after_active" },
      });
      const ownerSelection: ModelSelection = {
        ...initialSelection,
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "serviceTier", value: "default" },
        ],
      };
      yield* orchestrator
        .dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("owner-overrides-agent-queue"),
          threadId,
          modelSelection: ownerSelection,
        })
        .pipe(withOwnerSelectionIngress);
      const queued = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
      const started = yield* sink.stream({ threadId }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "provider-turn.updated" &&
            event.payload.runAttemptId === queued.activeAttemptId &&
            (event.payload.status === "running" || event.payload.status === "completed"),
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* finishActive(state);
      yield* Fiber.join(started);
      yield* worker.drain();
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(after.thread.modelSelection, ownerSelection);
      assert.deepEqual((yield* Ref.get(state)).started[1]?.selection, ownerSelection);
      assert.deepEqual(after.runs[1]?.modelSelection, ownerSelection);
    }),
  ),
);

it.live("owner edit wins over retry; detached runtime cannot authorize a new save", () =>
  scenario("self-configure-owner", false, ({ threadId, call, state }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sessions = yield* Sessions.ProviderSessionManagerV2;
      const before = yield* decodeEvidence((yield* call("t3_thread_configure")).structuredContent);
      const request = {
        clientRequestId: "owner-save",
        modelSelection: replacement,
        expectedConfigurationRevision: before.configurationRevision,
        executionPrecondition: before.executionPrecondition,
      };
      const accepted = yield* decodeReceipt(
        (yield* call("t3_thread_self_configure", request)).structuredContent,
      );
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("owner-choice"),
        threadId,
        modelSelection: initialSelection,
      });
      const retry = yield* decodeReceipt(
        (yield* call("t3_thread_self_configure", request)).structuredContent,
      );
      assert.deepEqual(retry.acceptance, accepted.acceptance);
      assert.deepEqual(retry.freshObservation.savedSelection, initialSelection);
      const opened = (yield* Ref.get(state)).opened.length;
      const sink = yield* Sink.EventSinkV2;
      const worker = yield* Worker.OrchestrationEffectWorkerV2;
      yield* sessions.detach({
        providerSessionId: before.executionPrecondition!.providerSessionId,
        threadId,
        revokeMcpCredential: true,
      });
      yield* worker.drain();
      const stranded = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      yield* sink.write({
        events: [
          {
            id: EventId.make("synthetic-runtime-not-resident"),
            type: "run.updated",
            threadId,
            runId: stranded.id,
            occurredAt: yield* DateTime.now,
            payload: { ...stranded, status: "starting" },
          },
        ],
      });
      const unavailable = yield* decodeEvidence(
        (yield* call("t3_thread_configure")).structuredContent,
      );
      assert.isNull(unavailable.executionPrecondition);
      const stale = yield* call("t3_thread_self_configure", {
        ...request,
        clientRequestId: "detached-save",
        expectedConfigurationRevision: retry.freshObservation.configurationRevision,
      });
      assert.include(failure(stale).message, "execution_changed");
      assert.equal((yield* Ref.get(state)).opened.length, opened);
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
        initialSelection,
      );
    }),
  ),
);

it.live.each([
  { driver: "codex", compatible: true },
  { driver: "codex", compatible: true, explicit: true },
  { driver: "codex", compatible: true, explicit: undefined },
  { driver: "codex", compatible: false },
  { driver: "claude-code", compatible: false },
  { driver: "claude-code", compatible: false, enabled: false },
] as const)("safe save respects account/handoff eligibility %j", (target) =>
  scenario(
    "self-configure-target-" +
      target.driver +
      "-" +
      target.compatible +
      "-" +
      ("enabled" in target ? target.enabled : true),
    false,
    ({ threadId, call, state }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* Sink.EventSinkV2;
        const worker = yield* Worker.OrchestrationEffectWorkerV2;
        const before = yield* decodeEvidence(
          (yield* call("t3_thread_configure")).structuredContent,
        );
        const selection = {
          ...replacement,
          instanceId: ProviderInstanceId.make("target-provider"),
        };
        const response = yield* call("t3_thread_self_configure", {
          clientRequestId: "target-save",
          modelSelection: selection,
          expectedConfigurationRevision: before.configurationRevision,
          executionPrecondition: before.executionPrecondition,
        });
        if (
          (target.driver === "codex" && !target.compatible) ||
          ("enabled" in target && !target.enabled)
        ) {
          assert.equal(response.isError, true);
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
            initialSelection,
          );
          assert.lengthOf((yield* Ref.get(state)).opened, 1);
          return;
        }
        const receipt = yield* decodeReceipt(response.structuredContent);
        assert.deepEqual(receipt.acceptance.committedSelection, selection);
        assert.notEqual((yield* call("t3_thread_organize", { action: "pin" })).isError, true);
        assert.equal((yield* Ref.get(state)).closedSessionCount, 0);
        if (target.driver === "codex" && target.compatible) {
          // The web composer includes its inherited selection even without a picker change.
          const explicit = "explicit" in target ? target.explicit : false;
          yield* orchestrator.dispatch(
            yield* decodeCommand({
              type: "message.dispatch",
              commandId: CommandId.make("ordinary-follow-up:" + threadId),
              threadId,
              messageId: MessageId.make("ordinary-follow-up:" + threadId),
              text: "ordinary web follow-up",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              modelSelection: selection,
              ...(explicit === undefined ? {} : { modelSelectionExplicit: explicit }),
              deliveryIntent: "auto",
              dispatchMode: { type: "start_immediately" },
            }),
          );
          yield* worker.drain();
          const afterFollowUp = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(afterFollowUp.runs[0]?.id, before.executionPrecondition!.runId);
          if (explicit !== false) {
            assert.notEqual(
              afterFollowUp.runs[0]?.activeAttemptId,
              before.executionPrecondition!.attemptId,
            );
            assert.lengthOf(afterFollowUp.attempts, 2);
            assert.deepEqual(afterFollowUp.runs[0]?.modelSelection, selection);
            assert.deepEqual((yield* Ref.get(state)).started[1]?.selection, selection);
            return;
          }
          assert.equal(
            afterFollowUp.runs[0]?.activeAttemptId,
            before.executionPrecondition!.attemptId,
          );
          assert.lengthOf(afterFollowUp.attempts, 1);
          assert.equal(afterFollowUp.runs[0]?.status, "running");
          assert.equal((yield* Ref.get(state)).closedSessionCount, 0);
          assert.lengthOf((yield* Ref.get(state)).opened, 1);
          assert.notEqual((yield* call("t3_thread_organize", { action: "pin" })).isError, true);
        }
        const firstDone = yield* sink.stream({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.ordinal === 1 &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* finishActive(state);
        yield* Fiber.join(firstDone);
        yield* worker.drain();
        const completed = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(completed.runs[0]?.id, before.executionPrecondition!.runId);
        assert.equal(completed.runs[0]?.activeAttemptId, before.executionPrecondition!.attemptId);
        assert.equal(completed.attempts[0]?.status, "completed");
        assert.isTrue(
          completed.turnItems.some(
            (item) =>
              item.type === "assistant_message" &&
              item.text === "continued-after-self-configuration",
          ),
        );
        const nextDone = yield* sink.stream({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.ordinal === 2 &&
              ["completed", "failed"].includes(event.payload.status),
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("target-next:" + threadId),
          threadId,
          messageId: MessageId.make("target-next:" + threadId),
          text: "inherit target",
          attachments: [],
          modelSelection: initialSelection,
          modelSelectionExplicit: false,
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* Fiber.join(nextDone);
        yield* worker.drain();
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(projection.runs[1]?.status, "completed");
        assert.deepEqual((yield* Ref.get(state)).started[1]?.selection, selection);
        assert.equal((yield* Ref.get(state)).closedSessionCount, 1);
        assert.deepEqual(projection.thread.modelSelection, selection);
        assert.equal(projection.contextHandoffs.length > 0, target.driver !== "codex");
      }),
    target,
  ),
);

it.live(
  "Stop and server reconstruction preserve saved defaults and receipts without an apply job",
  () => {
    let request: Record<string, unknown>;
    let acceptance: ThreadSelfConfigurationResult["acceptance"];
    return scenario(
      "self-configure-restart",
      false,
      ({ threadId, call, state }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* Sink.EventSinkV2;
          const worker = yield* Worker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("recovery-old-queue"),
            threadId,
            messageId: MessageId.make("recovery-old-queue"),
            text: "old captured recovery work",
            attachments: [],
            createdBy: "system",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
          });
          const before = yield* decodeEvidence(
            (yield* call("t3_thread_configure")).structuredContent,
          );
          request = {
            clientRequestId: "restart-save",
            modelSelection: replacement,
            expectedConfigurationRevision: before.configurationRevision,
            executionPrecondition: before.executionPrecondition,
          };
          acceptance = (yield* decodeReceipt(
            (yield* call("t3_thread_self_configure", request)).structuredContent,
          )).acceptance;
          const stopped = yield* sink.stream({ threadId }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.ordinal === 1 &&
                event.payload.status === "interrupted",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("owner-stop"),
            threadId,
            runId: before.executionPrecondition!.runId,
            holdQueue: true,
          });
          yield* Fiber.join(stopped);
          yield* worker.drain();
          assert.lengthOf((yield* Ref.get(state)).started, 1);
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
            replacement,
          );
        }),
      undefined,
      ({ threadId, call, state }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* Worker.OrchestrationEffectWorkerV2;
          yield* worker.drain();
          const retry = yield* decodeReceipt(
            (yield* call("t3_thread_self_configure", request)).structuredContent,
          );
          assert.deepEqual(retry.acceptance, acceptance);
          assert.deepEqual(retry.freshObservation.savedSelection, replacement);
          assert.isNull(retry.freshObservation.executionPrecondition);
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(projection.runs, 2);
          assert.equal(projection.runs[0]?.status, "interrupted");
          assert.deepEqual(projection.runs[1]?.modelSelection, initialSelection);
          assert.lengthOf((yield* Ref.get(state)).started, 1);
          const stale = yield* call("t3_thread_self_configure", {
            ...request,
            clientRequestId: "after-restart",
          });
          assert.include(failure(stale).message, "execution_changed");
        }),
    );
  },
);

it.live("restart-required selection retires only the caller attachment in a pooled runtime", () =>
  scenario(
    "self-configure-pooled",
    true,
    ({ threadId, call, state }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* Worker.OrchestrationEffectWorkerV2;
        const sink = yield* Sink.EventSinkV2;
        const sessions = yield* Sessions.ProviderSessionManagerV2;
        const before = yield* decodeEvidence(
          (yield* call("t3_thread_configure")).structuredContent,
        );
        const source = yield* orchestrator.getThreadProjection(threadId);
        const sibling = ThreadId.make("self-configure-pooled-sibling");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("pooled-sibling-create"),
          threadId: sibling,
          projectId: source.thread.projectId,
          title: "Sibling",
          modelSelection: replacementSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: source.thread.worktreePath,
          createdBy: "user",
          creationSource: "web",
        });
        const siblingDone = yield* sink.stream({ threadId: sibling }).pipe(
          Stream.filter(
            ({ event }) => event.type === "run.updated" && event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("pooled-sibling-start"),
          threadId: sibling,
          messageId: MessageId.make("pooled-sibling-start"),
          text: "sibling",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* Fiber.join(siblingDone);
        yield* worker.drain();
        const siblingProjection = yield* orchestrator.getThreadProjection(sibling);
        const siblingSession = siblingProjection.providerThreads[0]!.providerSessionId!;
        assert.equal(siblingSession, before.executionPrecondition!.providerSessionId);
        assert.lengthOf((yield* Ref.get(state)).opened, 1);
        yield* decodeReceipt(
          (yield* call("t3_thread_self_configure", {
            clientRequestId: "pooled-save",
            modelSelection: replacement,
            expectedConfigurationRevision: before.configurationRevision,
            executionPrecondition: before.executionPrecondition,
          })).structuredContent,
        );
        const firstDone = yield* sink.stream({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.ordinal === 1 &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* finishActive(state);
        yield* Fiber.join(firstDone);
        yield* worker.drain();
        const nextDone = yield* sink.stream({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.ordinal === 2 &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("pooled-next"),
          threadId,
          messageId: MessageId.make("pooled-next"),
          text: "next",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* Fiber.join(nextDone);
        yield* worker.drain();
        assert.lengthOf((yield* Ref.get(state)).opened, 2);
        assert.equal((yield* Ref.get(state)).closedSessionCount, 0);
        assert.isTrue(
          yield* sessions.isMcpCallerAttached({
            threadId: sibling,
            providerSessionId: siblingSession,
            providerInstanceId,
            mcpCredentialId: "mcp-test:" + sibling,
          }),
        );
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.notEqual(after.providerThreads[0]?.providerSessionId, siblingSession);
        assert.isFalse(after.providerSessions.some((session) => session.id === siblingSession));
        assert.isTrue(
          (yield* orchestrator.getThreadProjection(sibling)).providerSessions.some(
            (session) => session.id === siblingSession,
          ),
        );
      }),
    undefined,
    undefined,
    true,
  ),
);

it.live("explicit owner queue choices save at acceptance; automatic captured choices do not", () =>
  scenario("self-configure-explicit-queue", false, ({ threadId, call }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const before = yield* decodeEvidence((yield* call("t3_thread_configure")).structuredContent);
      yield* decodeReceipt(
        (yield* call("t3_thread_self_configure", {
          clientRequestId: "explicit-save",
          modelSelection: replacement,
          expectedConfigurationRevision: before.configurationRevision,
          executionPrecondition: before.executionPrecondition,
        })).structuredContent,
      );
      const dispatch = (
        id: string,
        modelSelection: ModelSelection,
        creationSource: "server" | "web",
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: id,
          attachments: [],
          modelSelection,
          createdBy: creationSource === "server" ? "system" : "user",
          creationSource,
          dispatchMode: { type: "queue_after_active" },
        });
      yield* dispatch("automatic-old-capture", initialSelection, "server");
      let projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(projection.thread.modelSelection, replacement);
      assert.deepEqual(projection.runs[1]?.modelSelection, initialSelection);
      const ownerChoice = {
        ...replacementSelection,
        options: [{ id: "serviceTier", value: "default" }],
      };
      yield* dispatch("explicit-owner-choice", ownerChoice, "web");
      projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(projection.thread.modelSelection, ownerChoice);
      assert.deepEqual(projection.runs[2]?.modelSelection, ownerChoice);
      assert.deepEqual(projection.runs[0]?.modelSelection, initialSelection);
    }),
  ),
);

// These barriers observe durable lifecycle facts; no test depends on a sleep.
const observeRun = (
  threadId: ThreadId,
  ordinal: number,
  status: "running" | "completed" | "failed",
) =>
  Effect.gen(function* () {
    const sink = yield* Sink.EventSinkV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* sink.stream({ threadId }).pipe(
      Stream.filterEffect(({ event }) => {
        if (status !== "running")
          return Effect.succeed(
            event.type === "run.updated" &&
              event.payload.ordinal === ordinal &&
              event.payload.status === status,
          );
        if (event.type !== "provider-turn.updated" || event.payload.status !== "running")
          return Effect.succeed(false);
        const attemptId = event.payload.runAttemptId;
        return orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              projection.runs.some(
                (run) => run.ordinal === ordinal && run.activeAttemptId === attemptId,
              ),
            ),
          );
      }),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
  });
const ownerRows = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<{ command_id: string; result_sequence: number; model_selection_json: string }>`
    SELECT command_id, result_sequence, model_selection_json FROM jones_owner_selections WHERE thread_id = ${threadId}`;
const countEffects = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<{
    count: number;
  }>`SELECT COUNT(*) AS count FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}`.pipe(
    Effect.map((rows) => rows[0]!.count),
  );
const messageCommand = (threadId: ThreadId, id: string) => ({
  type: "message.dispatch" as const,
  commandId: CommandId.make(id),
  threadId,
  messageId: MessageId.make(id),
  text: id,
  attachments: [],
  createdBy: "user" as const,
  creationSource: "web" as const,
  dispatchMode: { type: "queue_after_active" as const },
});

it.live.each(["codex", "claude-code"] as const)(
  "A2 owner setter keeps the admitted %s session and the implicit send transitions the full tuple",
  (sourceDriver) =>
    scenario(
      "owner-implicit-" + sourceDriver,
      true,
      ({ threadId, state, sql }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* Worker.OrchestrationEffectWorkerV2;
          const initial = yield* orchestrator.getThreadProjection(threadId);
          yield* orchestrator
            .dispatch({
              type: "thread.model-selection.set",
              commandId: CommandId.make("owner:C"),
              threadId,
              modelSelection: replacement,
            })
            .pipe(withOwnerSelectionIngress);
          yield* worker.drain();
          assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).runs, initial.runs);
          assert.equal((yield* Ref.get(state)).closedSessionCount, 0);
          const done = yield* observeRun(threadId, 1, "completed");
          yield* orchestrator
            .dispatch({
              ...messageCommand(threadId, "implicit-owner:C"),
              deliveryIntent: "auto",
              modelSelection: initialSelection,
              modelSelectionExplicit: false,
            })
            .pipe(withOwnerSelectionIngress);
          yield* Fiber.join(done);
          yield* worker.drain();
          const invoked = yield* Ref.get(state);
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(invoked.started[0]?.selection, initialSelection);
          assert.deepEqual(invoked.started[1]?.selection, replacement);
          assert.lengthOf(invoked.started, 2);
          assert.lengthOf(invoked.interrupted ?? [], 1);
          assert.equal(
            invoked.interrupted?.[0]?.providerThread.id,
            initial.runs[0]!.providerThreadId,
          );
          assert.notEqual(invoked.started[1]?.sessionId, invoked.started[0]?.sessionId);
          assert.lengthOf(invoked.detached ?? [], 1);
          assert.equal(invoked.detached?.[0]?.threadId, threadId);
          assert.equal(invoked.detached?.[0]?.providerSessionId, invoked.started[0]?.sessionId);
          assert.equal(invoked.closedSessionCount, sourceDriver === "codex" ? 0 : 1);
          assert.lengthOf(after.runs, 1);
          assert.lengthOf(after.attempts, 2);
          assert.equal((yield* ownerRows(sql, threadId))[0]?.command_id, "owner:C");
        }),
      undefined,
      undefined,
      false,
      {
        driver: sourceDriver,
        capabilities:
          sourceDriver === "codex" ? CodexProviderCapabilities : ClaudeProviderCapabilities,
      },
    ),
);

it.live("A3 agent-only save remains prospective for an implicit owner send", () =>
  scenario("agent-save-owner-implicit", true, ({ threadId, call, state, sql }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* Worker.OrchestrationEffectWorkerV2;
      const before = yield* decodeEvidence((yield* call("t3_thread_configure")).structuredContent);
      yield* decodeReceipt(
        (yield* call("t3_thread_self_configure", {
          clientRequestId: "agent:B",
          modelSelection: replacement,
          expectedConfigurationRevision: before.configurationRevision,
          executionPrecondition: before.executionPrecondition,
        })).structuredContent,
      );
      yield* orchestrator
        .dispatch({
          ...messageCommand(threadId, "owner:implicit-no-pending"),
          deliveryIntent: "auto",
          modelSelection: replacement,
          modelSelectionExplicit: false,
        })
        .pipe(withOwnerSelectionIngress);
      yield* worker.drain();
      const after = yield* orchestrator.getThreadProjection(threadId);
      const invoked = yield* Ref.get(state);
      assert.lengthOf(after.attempts, 1);
      assert.lengthOf(invoked.started, 1);
      assert.lengthOf(invoked.steered ?? [], 1);
      assert.equal(
        invoked.steered?.[0]?.providerThread.id,
        before.executionPrecondition!.providerThreadId,
      );
      assert.equal(invoked.steered?.[0]?.runId, before.executionPrecondition!.runId);
      assert.lengthOf(invoked.interrupted ?? [], 0);
      assert.equal(invoked.closedSessionCount, 0);
      assert.deepEqual(after.thread.modelSelection, replacement);
      assert.lengthOf(yield* ownerRows(sql, threadId), 0);
    }),
  ),
);

it.live.each(["internal", "peer"] as const)(
  "A1 an unattributed %s setter cannot supersede agent-captured queued work",
  (setter) =>
    scenario("non-owner-setter-" + setter, false, ({ threadId, call, state, sql, scope }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* Worker.OrchestrationEffectWorkerV2;
        const before = yield* decodeEvidence(
          (yield* call("t3_thread_configure")).structuredContent,
        );
        yield* decodeReceipt(
          (yield* call("t3_thread_self_configure", {
            clientRequestId: "agent:B",
            modelSelection: replacement,
            expectedConfigurationRevision: before.configurationRevision,
            executionPrecondition: before.executionPrecondition,
          })).structuredContent,
        );
        yield* orchestrator.dispatch({
          ...messageCommand(threadId, "agent:queued:B"),
          createdBy: "agent",
          creationSource: "mcp",
          modelSelection: replacement,
        });
        if (setter === "peer") {
          const mainActive = (yield* Ref.get(state)).activeTurn;
          const sibling = ThreadId.make(threadId + ":peer");
          const projection = yield* orchestrator.getThreadProjection(threadId);
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("peer:create"),
            threadId: sibling,
            projectId: projection.thread.projectId,
            title: "Peer",
            modelSelection: initialSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: projection.thread.worktreePath,
            createdBy: "agent",
            creationSource: "mcp",
          });
          const running = yield* observeRun(sibling, 1, "running");
          yield* orchestrator.dispatch({
            ...messageCommand(sibling, "peer:start"),
            dispatchMode: { type: "start_immediately" },
          });
          yield* Fiber.join(running);
          yield* worker.drain();
          yield* Ref.update(state, (s) => ({ ...s, activeTurn: mainActive }));
          const result = yield* call(
            "t3_thread_configure",
            { threadId, modelSelection: initialSelection },
            {
              ...scope,
              thread: {
                ...scope.thread!,
                threadId: sibling,
                providerSessionId: "mcp-test:" + sibling,
              },
            },
          );
          assert.notEqual(result.isError, true);
        } else
          yield* orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("internal:A"),
            threadId,
            modelSelection: initialSelection,
          });
        const queued = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
        assert.deepEqual(queued.modelSelection, replacement);
        assert.lengthOf(yield* ownerRows(sql, threadId), 0);
        const done = yield* observeRun(threadId, 2, "completed");
        yield* finishActive(state);
        yield* Fiber.join(done);
        yield* worker.drain();
        assert.deepEqual((yield* Ref.get(state)).started.at(-1)?.selection, replacement);
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
          initialSelection,
        );
      }),
    ),
);

it.live.each(["setter", "message"] as const)(
  "A4/A10/A12 equal owner %s fences stale CAS, supersedes failover overrides, preserves rebound work after fresh D, and monitors follow D",
  (selectionKind) =>
    scenario("equal-owner-" + selectionKind, false, ({ threadId, call, state, sql }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* Worker.OrchestrationEffectWorkerV2;
        const read = () =>
          call("t3_thread_configure").pipe(
            Effect.flatMap((r) => decodeEvidence(r.structuredContent)),
          );
        const save = (
          id: string,
          selection: ModelSelection,
          evidence: ThreadConfigurationEvidence,
        ) =>
          call("t3_thread_self_configure", {
            clientRequestId: id,
            modelSelection: selection,
            expectedConfigurationRevision: evidence.configurationRevision,
            executionPrecondition: evidence.executionPrecondition,
          });
        yield* decodeReceipt(
          (yield* save("agent:B", replacement, yield* read())).structuredContent,
        );
        yield* orchestrator.dispatch({
          ...messageCommand(threadId, "queued:B"),
          modelSelection: replacement,
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* decodeReceipt(
          (yield* save("agent:restore:A", initialSelection, yield* read())).structuredContent,
        );
        const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
        const inheritedAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`INSERT INTO jones_codex_failover_queued_runs
          (run_id, thread_id, inherited_at, override_selection_json,
            override_switch_command_id, updated_at)
          VALUES (${queuedRun.id}, ${threadId}, ${inheritedAt}, ${JSON.stringify(replacement)},
            'earlier-failover-switch', ${inheritedAt})`;
        const stale = yield* read();
        const command =
          selectionKind === "setter"
            ? {
                type: "thread.model-selection.set" as const,
                commandId: CommandId.make("equal-owner:A"),
                threadId,
                modelSelection: initialSelection,
              }
            : {
                ...messageCommand(threadId, "equal-owner:A"),
                modelSelection: initialSelection,
                modelSelectionExplicit: true,
              };
        const accepted = yield* orchestrator.dispatch(command).pipe(withOwnerSelectionIngress);
        const owner = yield* ownerRows(sql, threadId);
        assert.lengthOf(owner, 1);
        assert.equal(owner[0]!.result_sequence, accepted.sequence);
        assert.isAbove((yield* read()).configurationRevision, stale.configurationRevision);
        const rebound = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
        assert.deepEqual(rebound.modelSelection, initialSelection);
        assert.deepEqual(
          yield* sql`SELECT inherited_at, override_selection_json, override_switch_command_id
            FROM jones_codex_failover_queued_runs WHERE run_id = ${queuedRun.id}`,
          [
            {
              inherited_at: inheritedAt,
              override_selection_json: null,
              override_switch_command_id: null,
            },
          ],
        );
        const replay = yield* orchestrator.dispatch(command).pipe(withOwnerSelectionIngress);
        assert.isTrue(replay.replayed);
        assert.equal(replay.sequence, accepted.sequence);
        assert.deepEqual(yield* ownerRows(sql, threadId), owner);
        const sink = yield* Sink.EventSinkV2;
        const duplicateCommit = yield* sink.commitCommand({
          commandId: command.commandId,
          commandType: command.type,
          threadId,
          acceptedAt: yield* DateTime.now,
          events: accepted.storedEvents.map(({ event }) => event),
          effects: [],
          ownerSelection: replacement,
        });
        assert.isFalse(duplicateCommit.committed);
        assert.deepEqual(yield* ownerRows(sql, threadId), owner);
        assert.include(
          failure(yield* save("stale:D", replacementSelection, stale)).message,
          "configuration_changed",
        );
        yield* orchestrator.dispatch({
          ...messageCommand(threadId, "monitor:before-D"),
          createdBy: "agent",
          creationSource: "server",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Monitor follows current selection",
          },
        });
        yield* decodeReceipt(
          (yield* save("fresh:D", replacementSelection, yield* read())).structuredContent,
        );
        assert.lengthOf(yield* ownerRows(sql, threadId), 0);
        let projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(projection.runs[1]?.modelSelection, initialSelection);
        yield* orchestrator
          .dispatch({
            ...messageCommand(threadId, "owner:new-inherited-D"),
            modelSelectionExplicit: false,
            modelSelection: initialSelection,
          })
          .pipe(withOwnerSelectionIngress);
        const finalOrdinal = projection.runs.length + 1;
        // The old source and each rebound A run deliberately remain active until this test finishes them.
        const aRunCount = selectionKind === "message" ? 3 : 2;
        for (let ordinal = 1; ordinal < aRunCount; ordinal++) {
          const running = yield* observeRun(threadId, ordinal + 1, "running");
          yield* finishActive(state);
          yield* Fiber.join(running);
          yield* worker.drain();
          assert.deepEqual((yield* Ref.get(state)).started[ordinal]?.selection, initialSelection);
        }
        const done = yield* observeRun(threadId, finalOrdinal, "completed");
        yield* finishActive(state);
        yield* Fiber.join(done);
        yield* worker.drain();
        projection = yield* orchestrator.getThreadProjection(threadId);
        const invoked = yield* Ref.get(state);
        const monitor = projection.messages.find((m) => m.id === "monitor:before-D")!;
        assert.deepEqual(
          invoked.started.find((s) => s.input.runId === monitor.runId)?.selection,
          replacementSelection,
        );
        assert.deepEqual(invoked.started.at(-1)?.selection, replacementSelection);
        assert.deepEqual(projection.thread.modelSelection, replacementSelection);
      }),
    ),
);

it.live.each([false, true])("A5 single promote respects owner pending=%s", (ownerPending) =>
  scenario("single-promote-" + ownerPending, true, ({ threadId, call, state }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* Worker.OrchestrationEffectWorkerV2;
      const before = yield* decodeEvidence((yield* call("t3_thread_configure")).structuredContent);
      yield* decodeReceipt(
        (yield* call("t3_thread_self_configure", {
          clientRequestId: "agent:B",
          modelSelection: replacement,
          expectedConfigurationRevision: before.configurationRevision,
          executionPrecondition: before.executionPrecondition,
        })).structuredContent,
      );
      yield* orchestrator.dispatch(messageCommand(threadId, "queue:promote"));
      if (ownerPending)
        yield* orchestrator
          .dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("owner:promote:C"),
            threadId,
            modelSelection: replacement,
          })
          .pipe(withOwnerSelectionIngress);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const done = ownerPending ? yield* observeRun(threadId, 1, "completed") : undefined;
      yield* orchestrator
        .dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote:one"),
          threadId,
          queuedRunId: projection.runs[1]!.id,
          targetRunId: projection.runs[0]!.id,
        })
        .pipe(withOwnerSelectionIngress);
      if (done !== undefined) yield* Fiber.join(done);
      yield* worker.drain();
      const invoked = yield* Ref.get(state);
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs[1]?.status,
        "cancelled",
      );
      if (ownerPending) {
        assert.deepEqual(invoked.started[1]?.selection, replacement);
        assert.lengthOf(invoked.interrupted ?? [], 1);
      } else {
        assert.lengthOf(invoked.started, 1);
        assert.lengthOf(invoked.steered ?? [], 1);
        assert.equal(
          invoked.steered?.[0]?.providerThread.id,
          before.executionPrecondition!.providerThreadId,
        );
        assert.lengthOf(invoked.interrupted ?? [], 0);
      }
    }),
  ),
);

it.live(
  "A7 cross-account queue rebinding reconciles run, attempt, node and checkpoint identity",
  () =>
    scenario(
      "owner-queue-cross-account",
      true,
      ({ threadId, state }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* Worker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            ...messageCommand(threadId, "queued:older-account"),
            modelSelection: replacement,
          });
          const queuedBefore = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
          const selection = {
            ...replacement,
            instanceId: ProviderInstanceId.make("target-provider"),
          };
          yield* orchestrator
            .dispatch({
              type: "provider.switch",
              commandId: CommandId.make("owner:new-account"),
              threadId,
              modelSelection: selection,
            })
            .pipe(withOwnerSelectionIngress);
          const rebound = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
          assert.equal(rebound.id, queuedBefore.id);
          assert.equal(rebound.activeAttemptId, queuedBefore.activeAttemptId);
          assert.equal(rebound.queuePosition, queuedBefore.queuePosition);
          assert.equal(rebound.userMessageId, queuedBefore.userMessageId);
          const done = yield* observeRun(threadId, 2, "completed");
          yield* finishActive(state);
          yield* Fiber.join(done);
          yield* worker.drain();
          const after = yield* orchestrator.getThreadProjection(threadId);
          const run = after.runs[1]!;
          const attempt = after.attempts.find((a) => a.id === run.activeAttemptId)!;
          const node = after.nodes.find((n) => n.id === run.rootNodeId)!;
          const checkpoint = after.checkpointScopes.find((c) => c.id === node.checkpointScopeId)!;
          const invoked = (yield* Ref.get(state)).started[1]!;
          assert.deepEqual(invoked.selection, selection);
          assert.equal(invoked.instanceId, selection.instanceId);
          assert.equal(invoked.input.providerThread.providerInstanceId, selection.instanceId);
          assert.equal(run.providerInstanceId, selection.instanceId);
          assert.equal(attempt.providerInstanceId, selection.instanceId);
          assert.equal(run.providerThreadId, invoked.input.providerThread.id);
          assert.equal(attempt.providerThreadId, invoked.input.providerThread.id);
          assert.equal(node.providerThreadId, invoked.input.providerThread.id);
          assert.equal(checkpoint.providerThreadId, invoked.input.providerThread.id);
        }),
      { driver: "codex", compatible: true },
    ),
);

it.live.each(["interrupt", "plan"] as const)(
  "F1/F2 implicit pending owner transition refuses at %s without committing or invoking old B",
  (refusal) =>
    scenario(
      "implicit-refusal-" + refusal,
      true,
      ({ threadId, state, sql }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* Worker.OrchestrationEffectWorkerV2;
          const sink = yield* Sink.EventSinkV2;
          yield* orchestrator
            .dispatch({
              type: "thread.model-selection.set",
              commandId: CommandId.make("owner:pending:C"),
              threadId,
              modelSelection: replacement,
            })
            .pipe(withOwnerSelectionIngress);
          yield* worker.drain();
          if (refusal === "plan")
            yield* Ref.update(state, (s) => ({ ...s, rejectSelection: true }));
          const before = yield* sink.latestSequence({ threadId });
          const effects = yield* countEffects(sql, threadId);
          const owner = yield* ownerRows(sql, threadId);
          const error = yield* orchestrator
            .dispatch({ ...messageCommand(threadId, "implicit:refused"), deliveryIntent: "auto" })
            .pipe(withOwnerSelectionIngress, Effect.flip);
          assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
          if (error._tag === "OrchestratorDispatchError") {
            if (refusal === "plan") assert.equal(error.cause, "Synthetic selection refusal");
            else assert.nestedPropertyVal(error, "cause.capability", "interrupt_restart_steering");
          }
          yield* worker.drain();
          assert.equal(yield* sink.latestSequence({ threadId }), before);
          assert.equal(yield* countEffects(sql, threadId), effects);
          assert.deepEqual(yield* ownerRows(sql, threadId), owner);
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(after.thread.modelSelection, replacement);
          assert.lengthOf(after.runs, 1);
          assert.lengthOf(after.attempts, 1);
          const invoked = yield* Ref.get(state);
          assert.lengthOf(invoked.started, 1);
          assert.deepEqual(invoked.started[0]?.selection, initialSelection);
          assert.lengthOf(invoked.steered ?? [], 0);
          assert.lengthOf(invoked.interrupted ?? [], 0);
        }),
      undefined,
      undefined,
      false,
      {
        driver: "codex",
        capabilities: {
          ...CodexProviderCapabilities,
          turns: {
            ...CodexProviderCapabilities.turns,
            supportsInterrupt: refusal !== "interrupt",
          },
        },
      },
    ),
);

it.live.each([
  { after: "closed with proof", reopened: false, proved: true },
  { after: "closed, then reopened by a sibling", reopened: true, proved: true },
  { after: "closed without proof its turn ended", reopened: false, proved: false },
] as const)(
  "A8 failed owner interrupt prevents a second execution until the old session has $after",
  ({ reopened, proved }) =>
    scenario(
      `owner-interrupt-failure-${reopened}-${proved}`,
      true,
      ({ threadId, state, sql }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* Worker.OrchestrationEffectWorkerV2;
          const effects = yield* Outbox.EffectOutboxV2;
          yield* Ref.update(state, (s) => ({ ...s, failInterrupt: true }));
          const failed = yield* observeRun(threadId, 1, "failed");
          const command = {
            ...messageCommand(threadId, "owner:interrupt-fails"),
            modelSelection: replacement,
            modelSelectionExplicit: true,
            deliveryIntent: "auto" as const,
          };
          yield* orchestrator.dispatch(command).pipe(withOwnerSelectionIngress);
          yield* Fiber.join(failed);
          yield* worker.drain();
          const restarts = (yield* effects.listByCommandId(command.commandId)).filter(
            (effect) => effect.request.type === "provider-turn.restart",
          );
          assert.lengthOf(restarts, 1);
          yield* effects.awaitSettled(restarts[0]!.id);
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(after.runs, 1);
          assert.lengthOf(after.attempts, 2);
          assert.equal(after.attempts.find((a) => a.reason === "initial")?.status, "superseded");
          assert.equal(
            after.attempts.find((a) => a.reason === "steering_restart")?.status,
            "failed",
          );
          assert.isTrue(
            after.turnItems.some(
              (item) =>
                item.type === "error" &&
                item.failure.message.includes("replacement was not started"),
            ),
          );
          const outbox = yield* sql<{
            status: string;
            attempt_count: number;
          }>`SELECT status, attempt_count FROM orchestration_v2_effect_outbox WHERE command_id = ${command.commandId}`;
          assert.isTrue(
            outbox.some((effect) => effect.status === "failed" && effect.attempt_count === 1),
          );
          yield* orchestrator.dispatch(command).pipe(withOwnerSelectionIngress);
          yield* worker.drain();
          assert.lengthOf((yield* Ref.get(state)).started, 1);
          assert.lengthOf((yield* Ref.get(state)).interrupted ?? [], 1);
          assert.equal((yield* Ref.get(state)).closedSessionCount, 0);
          const second = yield* observeRun(threadId, 2, "failed");
          yield* orchestrator
            .dispatch({
              ...messageCommand(threadId, "owner:held-after-failure"),
              dispatchMode: { type: "start_immediately" },
            })
            .pipe(withOwnerSelectionIngress);
          yield* Fiber.join(second);
          yield* worker.drain();
          assert.lengthOf((yield* Ref.get(state)).started, 1);
          const held = yield* orchestrator.getThreadProjection(threadId);
          assert.isTrue(
            held.turnItems.some(
              (item) =>
                item.type === "error" &&
                item.title === "Provider restart is held" &&
                item.failure.message.includes("unresolved restart interrupt"),
            ),
          );

          // An ordinary close reports no teardown to the hold; the next start must look for its proof.
          const sessions = yield* Sessions.ProviderSessionManagerV2;
          const sessionId = (yield* Ref.get(state)).started[0]!.sessionId;
          yield* Ref.update(state, (s) => ({ ...s, closeWithoutProof: !proved }));
          yield* sessions.close(sessionId);
          assert.equal((yield* Ref.get(state)).closedSessionCount, 1);
          if (reopened) {
            const source = held.thread;
            const sibling = ThreadId.make("owner-interrupt-failure-sibling");
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("held-sibling-create"),
              threadId: sibling,
              projectId: source.projectId,
              title: "Sibling",
              modelSelection: replacementSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: source.worktreePath,
              createdBy: "user",
              creationSource: "web",
            });
            const siblingDone = yield* observeRun(sibling, 1, "completed");
            yield* orchestrator.dispatch({
              ...messageCommand(sibling, "held-sibling-start"),
              dispatchMode: { type: "start_immediately" },
            });
            yield* Fiber.join(siblingDone);
            yield* worker.drain();
            assert.equal((yield* Ref.get(state)).started.at(-1)?.sessionId, sessionId);
          }
          const startedBefore = (yield* Ref.get(state)).started.length;
          const third = yield* observeRun(threadId, 3, proved ? "completed" : "failed");
          yield* orchestrator
            .dispatch({
              ...messageCommand(threadId, "owner:sent-after-close"),
              // Without proof the old turn may still run, so another provider must not start either.
              modelSelection: proved
                ? replacement
                : { ...initialSelection, instanceId: ProviderInstanceId.make("target-provider") },
              modelSelectionExplicit: true,
              dispatchMode: { type: "start_immediately" },
            })
            .pipe(withOwnerSelectionIngress);
          yield* Fiber.join(third);
          yield* worker.drain();
          assert.lengthOf((yield* Ref.get(state)).started, startedBefore + (proved ? 1 : 0));
          if (!proved) {
            const refused = (yield* orchestrator.getThreadProjection(threadId)).turnItems.filter(
              (item) => item.type === "error" && item.title === "Provider restart is held",
            );
            assert.lengthOf(refused, 2);
          }
        }),
      proved ? undefined : { driver: "claude-code", compatible: false },
      undefined,
      reopened,
    ),
);

it.live.each([
  { stopped: "by its stop signal", signalled: true, saved: 0 },
  { stopped: "without one", signalled: false, saved: 1 },
])("a server stopped $stopped in the middle of a restart saves $saved holds", (server) =>
  Effect.suspend(() => {
    const before = new Set(process.listeners("SIGTERM"));
    return scenario(`restart-cut-short-${server.saved}`, true, ({ threadId, state, sql }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        // This outlives the server's worker and sessions, but not its database.
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const holds = yield* sql`SELECT * FROM jones_restart_holds`;
            const failed = yield* sql`SELECT * FROM orchestration_v2_projection_runs
                WHERE thread_id = ${threadId} AND status = 'failed'`;
            assert.lengthOf(failed, 1);
            assert.lengthOf(holds, server.saved);
          }).pipe(Effect.orDie),
        );
        const interruptHangs = yield* Deferred.make<void>();
        yield* Ref.update(state, (current) => ({ ...current, interruptHangs }));
        yield* orchestrator
          .dispatch({
            ...messageCommand(threadId, "owner:switch-then-shutdown"),
            modelSelection: replacement,
            modelSelectionExplicit: true,
            deliveryIntent: "auto" as const,
          })
          .pipe(withOwnerSelectionIngress);
        yield* Deferred.await(interruptHangs);
        // Only this server hears it. A real signal would also reach the test runner.
        if (server.signalled)
          for (const listener of process.listeners("SIGTERM"))
            if (!before.has(listener)) listener("SIGTERM");
      }),
    );
  }),
);

it.live("a failed owner interrupt still prevents a second execution after a server restart", () =>
  scenario(
    "owner-interrupt-failure-server-restart",
    true,
    ({ threadId, state }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* Worker.OrchestrationEffectWorkerV2;
        yield* Ref.update(state, (s) => ({ ...s, failInterrupt: true }));
        const failed = yield* observeRun(threadId, 1, "failed");
        yield* orchestrator
          .dispatch({
            ...messageCommand(threadId, "owner:interrupt-fails"),
            modelSelection: replacement,
            modelSelectionExplicit: true,
            deliveryIntent: "auto" as const,
          })
          .pipe(withOwnerSelectionIngress);
        yield* Fiber.join(failed);
        yield* worker.drain();
        assert.lengthOf((yield* Ref.get(state)).started, 1);
      }),
    { driver: "claude-code", compatible: false },
    ({ threadId, state }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* Worker.OrchestrationEffectWorkerV2;
        // The old turn never reported an ending, and the new server cannot observe its process.
        const refused = yield* observeRun(threadId, 2, "failed");
        const started = yield* observeRun(threadId, 2, "running");
        yield* orchestrator
          .dispatch({
            ...messageCommand(threadId, "owner:sent-after-server-restart"),
            modelSelection: {
              ...initialSelection,
              instanceId: ProviderInstanceId.make("target-provider"),
            },
            modelSelectionExplicit: true,
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(withOwnerSelectionIngress);
        yield* Effect.raceFirst(Fiber.join(refused), Fiber.join(started));
        yield* worker.drain();
        assert.lengthOf((yield* Ref.get(state)).started, 1);
        assert.isTrue(
          (yield* orchestrator.getThreadProjection(threadId)).turnItems.some(
            (item) => item.type === "error" && item.title === "Provider restart is held",
          ),
        );
      }),
  ),
);

const owner = {
  sessionId: "session-owner",
  subject: "desktop-bootstrap",
  method: "browser-session-cookie",
  scopes: [AuthOrchestrationOperateScope],
};
const targetProvider = ProviderInstanceId.make("target-provider");

/** Leaves the first turn running behind a failed interrupt, then has the next message refused. */
const refuseMessageBehindHold = Effect.fn("ThreadConfigurationTest.refuseMessageBehindHold")(
  function* (
    threadId: ThreadId,
    state: Ref.Ref<RestartAdapterState>,
    instanceId: ProviderInstanceId,
  ) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* Worker.OrchestrationEffectWorkerV2;
    yield* Ref.update(state, (s) => ({ ...s, failInterrupt: true }));
    const failed = yield* observeRun(threadId, 1, "failed");
    yield* orchestrator
      .dispatch({
        ...messageCommand(threadId, "owner:interrupt-fails"),
        modelSelection: replacement,
        modelSelectionExplicit: true,
        deliveryIntent: "auto" as const,
      })
      .pipe(withOwnerSelectionIngress);
    yield* Fiber.join(failed);
    yield* worker.drain();
    const refused = yield* observeRun(threadId, 2, "failed");
    yield* orchestrator
      .dispatch({
        ...messageCommand(threadId, "owner:waiting"),
        // This model's turn keeps running, so a late report can meet it.
        modelSelection: { ...initialSelection, instanceId },
        modelSelectionExplicit: true,
        dispatchMode: { type: "start_immediately" as const },
      })
      .pipe(withOwnerSelectionIngress);
    yield* Fiber.join(refused);
    yield* worker.drain();
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const run = projection.runs.find((candidate) => candidate.ordinal === 2)!;
    assert.isTrue(
      projection.turnItems.some(
        (item) =>
          item.runId === run.id &&
          item.type === "error" &&
          item.failure.code === PROVIDER_RESTART_HELD_FAILURE_CODE,
      ),
    );
    return { threadId, runId: run.id };
  },
);

const startAnyway = Effect.fn("ThreadConfigurationTest.startAnyway")(function* (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
}) {
  const release = yield* RestartHoldRelease.RestartHoldRelease;
  const asked = yield* release.start(owner, { ...input, holdId: null });
  assert.equal(asked.status, "held");
  const holdId = asked.status === "held" ? asked.holdId : null;
  const running = yield* observeRun(input.threadId, 3, "running");
  assert.deepEqual(yield* release.start(owner, { ...input, holdId }), { status: "started" });
  yield* Fiber.join(running);
  return holdId;
});

const assertStartedOnce = Effect.fn("ThreadConfigurationTest.assertStartedOnce")(function* (
  threadId: ThreadId,
  state: Ref.Ref<RestartAdapterState>,
  sql: SqlClient.SqlClient,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { started } = yield* Ref.get(state);
  const projection = yield* orchestrator.getThreadProjection(threadId);
  assert.lengthOf(projection.runs, 3);
  assert.lengthOf(started, 2);
  assert.include(started[1]!.input.message.text, "owner:waiting");
  // Its own session and conversation, so the previous agent shares nothing with it but files.
  assert.notEqual(started[1]!.sessionId, started[0]!.sessionId);
  assert.notEqual(
    started[1]!.input.providerThread.nativeThreadRef?.nativeId,
    started[0]!.input.providerThread.nativeThreadRef?.nativeId,
  );
  assert.lengthOf(
    projection.turnItems.filter(
      (item) => item.type === "system_notice" && item.message === UNPROVEN_START_NOTICE,
    ),
    1,
  );
  const releases = yield* sql<Record<string, unknown>>`SELECT thread_id, provider_turn_id,
    refused_run_id, released_by_session, released_by_subject, released_by_method
    FROM jones_restart_hold_releases`;
  assert.deepEqual(
    releases.map((row) => ({ ...row })),
    [
      {
        thread_id: threadId,
        provider_turn_id: `provider-turn:${started[0]!.attemptId}`,
        refused_run_id: projection.runs[1]!.id,
        released_by_session: owner.sessionId,
        released_by_subject: owner.subject,
        released_by_method: owner.method,
      },
    ],
  );
  assert.lengthOf(yield* sql`SELECT effect_id FROM jones_restart_holds`, 0);
  return { projection, latest: projection.runs[2]! };
});

it.live.each([
  { provider: "the same provider", instanceId: providerInstanceId, pooled: false },
  { provider: "the same provider's shared process", instanceId: providerInstanceId, pooled: true },
  { provider: "another provider", instanceId: targetProvider, pooled: true },
] as const)(
  "a person can start a held thread once on $provider, and the old agent's late report changes nothing",
  ({ instanceId, pooled, provider }) =>
    scenario(
      `restart-release-${provider}`.replaceAll(/[^a-z]+/g, "-"),
      true,
      ({ threadId, state, sql }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* Worker.OrchestrationEffectWorkerV2;
          const sink = yield* Sink.EventSinkV2;
          const release = yield* RestartHoldRelease.RestartHoldRelease;
          const previousAgent = yield* Ref.get(state);
          const held = yield* refuseMessageBehindHold(threadId, state, instanceId);

          for (const stranger of [
            { ...owner, subject: "mcp-client" },
            { ...owner, subject: "mcp-approval:peer" },
            { ...owner, subject: "cli-issued-session" },
            { ...owner, subject: "voice-panel" },
            { ...owner, subject: "scheduled-task" },
            // `t3 auth session issue` can name any subject, but its token is always a plain one.
            { ...owner, subject: "administrative-bootstrap", method: "bearer-access-token" },
            { ...owner, scopes: [] },
            { ...owner, subject: "administrative-bootstrap", scopes: [] },
          ])
            assert.equal(
              (yield* Effect.flip(release.start(stranger, { ...held, holdId: null }))).code,
              "owner_only",
            );
          assert.equal(
            (yield* Effect.flip(release.start(owner, { ...held, holdId: "another-hold" }))).code,
            "hold_changed",
          );
          // A person whose browser opened the link a headless server printed at startup.
          assert.equal(
            (yield* release.start(
              { ...owner, subject: "administrative-bootstrap" },
              { ...held, holdId: null },
            )).status,
            "held",
          );
          assert.lengthOf((yield* Ref.get(state)).started, 1);

          const holdId = yield* startAnyway(held);
          // A double click or a retry after a lost reply.
          assert.deepEqual(yield* release.start(owner, { ...held, holdId }), {
            status: "started",
          });
          yield* worker.drain();
          const before = yield* assertStartedOnce(threadId, state, sql);
          assert.equal(before.latest.status, "running");
          const binding = previousAgent.started[0]!.input.providerThread;
          assert.isFalse(
            yield* sink.hasStoppedRuntime(
              ProviderAdapter.runtimeBinding(binding, binding.runtimeIdentity!.runtimeGeneration!)!,
            ),
          );

          // The old agent was alive after all: it writes a reply, then ends its turn.
          yield* finishActive(yield* Ref.make(previousAgent));
          yield* worker.drain();
          const after = yield* assertStartedOnce(threadId, state, sql);
          assert.equal(after.latest.status, "running");
          assert.equal(
            after.projection.thread.activeProviderThreadId,
            before.projection.thread.activeProviderThreadId,
          );
          assert.isFalse(
            after.projection.turnItems.some(
              (item) => item.runId === after.latest.id && item.type === "assistant_message",
            ),
          );

          const completed = yield* observeRun(threadId, 3, "completed");
          yield* finishActive(state);
          yield* Fiber.join(completed);
          yield* worker.drain();
          const settled = yield* assertStartedOnce(threadId, state, sql);
          assert.deepEqual(settled.projection.runs[0], before.projection.runs[0]);
          // Whatever the old agent could still say stays in its own failed turn.
          const replies = settled.projection.turnItems.flatMap((item) =>
            item.type === "assistant_message" ? [item.runId] : [],
          );
          assert.lengthOf(
            replies.filter((runId) => runId !== before.projection.runs[0]!.id),
            1,
          );
          assert.include(replies, settled.latest.id);

          // The next ordinary message stays in the new conversation.
          const next = yield* observeRun(threadId, 4, "running");
          yield* orchestrator
            .dispatch({
              ...messageCommand(threadId, "owner:next"),
              modelSelection: { ...initialSelection, instanceId },
              modelSelectionExplicit: true,
              dispatchMode: { type: "start_immediately" as const },
            })
            .pipe(withOwnerSelectionIngress);
          yield* Fiber.join(next);
          const { started } = yield* Ref.get(state);
          assert.lengthOf(started, 3);
          assert.equal(
            started[2]!.input.providerThread.nativeThreadRef?.nativeId,
            started[1]!.input.providerThread.nativeThreadRef?.nativeId,
          );
        }),
      { driver: "claude-code", compatible: false },
      undefined,
      pooled,
    ),
);

/** The registry the server uses, keeping each credential it issued as the agent would hold it. */
const recordingMcpRegistry = Effect.gen(function* () {
  const registry = yield* McpSessionRegistry.__testing.make();
  const issued: Array<string> = [];
  return {
    issued,
    registry: {
      ...registry,
      issue: (request) =>
        registry.issue(request).pipe(
          Effect.tap(({ config }) =>
            Effect.sync(() => {
              issued.push(config.authorizationHeader.replace("Bearer ", ""));
            }),
          ),
        ),
    } satisfies McpSessionRegistry.McpSessionRegistryShape,
  };
}).pipe(
  Effect.provide(
    Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(HttpServer.HttpServer)({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:mcp-test")),
      }),
    ),
  ),
);

it.live.each([
  { process: "a process other threads share", pooled: true },
  { process: "its own process that is slow to close", pooled: false },
] as const)("a released agent on $process keeps no Jones Code tools", ({ pooled }) =>
  Effect.gen(function* () {
    const { issued, registry } = yield* recordingMcpRegistry;
    yield* scenario(
      `restart-release-tools-${pooled ? "shared" : "own"}`,
      true,
      ({ threadId, state, call }) =>
        Effect.gen(function* () {
          const closeGate = yield* Deferred.make<void>();
          yield* Effect.addFinalizer(() => Deferred.succeed(closeGate, undefined));
          yield* Ref.update(state, (current) => ({ ...current, closeGate }));
          /** As the HTTP endpoint does it: an unknown credential never reaches a tool. */
          const pin = Effect.fn("ThreadConfigurationTest.pin")(function* (token: string) {
            const scope = yield* registry.resolve(token);
            if (scope === undefined) return "unauthorized";
            const result = yield* call("t3_thread_organize", { action: "pin" }, scope);
            return result.isError === true ? (failure(result)?.code ?? "failed") : "accepted";
          });
          const [oldAgent] = issued;
          assert.equal(yield* pin(oldAgent!), "accepted");
          const held = yield* refuseMessageBehindHold(threadId, state, providerInstanceId);
          assert.equal(yield* pin(oldAgent!), "parent_not_active");
          yield* startAnyway(held);
          assert.equal((yield* Ref.get(state)).closedSessionCount, 0);
          assert.equal(yield* pin(oldAgent!), "unauthorized");
          const newAgent = issued.at(-1)!;
          assert.notEqual(newAgent, oldAgent);
          assert.equal(yield* pin(newAgent), "accepted");
          // The old process ending later takes nothing from the agent that replaced it.
          yield* Deferred.succeed(closeGate, undefined);
          assert.equal(yield* pin(newAgent), "accepted");
        }),
      { driver: "claude-code", compatible: false },
      undefined,
      pooled,
      undefined,
      false,
      undefined,
      registry,
    );
  }).pipe(Effect.scoped),
);

/** An approval request as an adapter reports it, filed under the turn that asked. */
const askApproval = Effect.fn("ThreadConfigurationTest.askApproval")(function* (
  active: ActiveTurn,
  providerSessionId: ProviderSessionId,
  name: string,
) {
  const { driver } = active.input.providerThread;
  const now = yield* DateTime.now;
  const requestId = RuntimeRequestId.make(`request:${name}`);
  const nodeId = NodeId.make(`node:${name}`);
  const shared = {
    threadId: active.input.threadId,
    runId: active.input.runId,
    providerThreadId: active.input.providerThread.id,
    providerTurnId: active.providerTurnId,
    nativeItemRef: null,
    status: "waiting" as const,
    startedAt: now,
    completedAt: null,
  };
  yield* Queue.offerAll(active.events, [
    {
      type: "node.updated",
      driver,
      node: {
        ...shared,
        id: nodeId,
        parentNodeId: active.input.rootNodeId,
        rootNodeId: active.input.rootNodeId,
        kind: "approval_request",
        countsForRun: false,
        runtimeRequestId: requestId,
        checkpointScopeId: null,
      },
    },
    {
      type: "runtime_request.updated",
      driver,
      runtimeRequest: {
        id: requestId,
        nodeId,
        providerTurnId: active.providerTurnId,
        nativeRequestRef: { driver, nativeId: name, strength: "strong" },
        kind: "command",
        status: "pending",
        responseCapability: { type: "live", providerSessionId },
        createdAt: now,
        resolvedAt: null,
      },
    },
    {
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...shared,
        id: TurnItemId.make(`item:${name}`),
        nodeId,
        parentItemId: null,
        ordinal: 50,
        title: null,
        updatedAt: now,
        type: "approval_request",
        requestId,
        requestKind: "command",
        prompt: name,
      },
    },
    // Something the turn may still say, so a test can tell when the request was dealt with.
    {
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...shared,
        id: TurnItemId.make(`after:${name}`),
        nodeId: active.input.rootNodeId,
        parentItemId: null,
        ordinal: 51,
        status: "completed",
        title: null,
        completedAt: now,
        updatedAt: now,
        messageId: MessageId.make(`after:${name}`),
        type: "assistant_message",
        streaming: false,
        text: name,
      },
    },
  ]);
  return requestId;
});

it.live("no approval a released agent asks for is left for a person to answer", () =>
  scenario(
    "restart-release-approvals",
    true,
    ({ threadId, state }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* Sink.EventSinkV2;
        const ask = Effect.fn("ThreadConfigurationTest.ask")(function* (
          active: ActiveTurn,
          sessionId: ProviderSessionId,
          name: string,
        ) {
          const said = yield* sink.stream({ threadId }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "turn-item.updated" && event.payload.id === `after:${name}`,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const requestId = yield* askApproval(active, sessionId, name);
          yield* Fiber.join(said);
          return requestId;
        });
        const pending = Effect.gen(function* () {
          const { runtimeRequests, turnItems, nodes } =
            yield* orchestrator.getThreadProjection(threadId);
          return {
            requests: runtimeRequests.flatMap(({ id, status }) =>
              status === "pending" ? [id] : [],
            ),
            waiting: [
              ...turnItems.filter((item) => item.type === "approval_request"),
              ...nodes.filter((node) => node.kind === "approval_request"),
            ].flatMap(({ id, status }) => (status === "waiting" ? [id] : [])),
          };
        });

        const { activeTurn, started } = yield* Ref.get(state);
        const oldSession = started[0]!.sessionId;
        const before = yield* ask(activeTurn!, oldSession, "before");
        assert.deepEqual((yield* pending).requests, [before]);
        const held = yield* refuseMessageBehindHold(threadId, state, providerInstanceId);
        assert.deepEqual((yield* pending).requests, [before]);
        yield* startAnyway(held);
        assert.deepEqual(yield* pending, { requests: [], waiting: [] });

        yield* ask(activeTurn!, oldSession, "late");
        assert.deepEqual(yield* pending, { requests: [], waiting: [] });

        const current = yield* Ref.get(state);
        const asked = yield* ask(current.activeTurn!, current.started.at(-1)!.sessionId, "current");
        assert.deepEqual((yield* pending).requests, [asked]);
      }),
    { driver: "claude-code", compatible: false },
    undefined,
    true,
  ),
);

it.live("a request a released agent never answered does not block the agent after it", () =>
  scenario(
    "restart-release-unanswered-request",
    true,
    ({ threadId, state, sql }) =>
      Effect.gen(function* () {
        const control = yield* ControlAdmission.ControlAdmission;
        const before = yield* Ref.get(state);
        const { input, sessionId } = before.started[0]!;
        const nativeThreadId = input.providerThread.nativeThreadRef!.nativeId!;
        const instanceId = input.providerThread.providerInstanceId;
        const held = yield* refuseMessageBehindHold(threadId, state, providerInstanceId);
        // The old process was sent something for its turn, and no reply says whether it took it.
        const unanswered = yield* control.begin({
          instanceId,
          providerSessionId: sessionId,
          runtimeGeneration: input.providerThread.runtimeIdentity!.runtimeGeneration!,
          threadId,
          providerThreadId: input.providerThread.id,
          providerTurnId: before.activeTurn!.providerTurnId,
          nativeThreadId,
          nativeTurnId: "unanswered",
        });
        yield* control.markUnknown(unanswered);
        const nextAgent = { instanceId, threadId, nativeThreadId: null, producer: null };
        yield* control.assertOpen(nextAgent).pipe(Effect.flip);

        yield* startAnyway(held);
        yield* assertStartedOnce(threadId, state, sql);
        yield* control.assertOpen(nextAgent);
        // The old conversation itself stays closed to everyone.
        yield* control.assertOpen({ ...nextAgent, nativeThreadId }).pipe(Effect.flip);
      }),
    { driver: "claude-code", compatible: false },
  ),
);

const encodeMessage = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2ConversationMessage));

it.live("only a message that a person typed can be started again", () =>
  scenario(
    "restart-release-message-origin",
    true,
    ({ threadId, state, sql }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const release = yield* RestartHoldRelease.RestartHoldRelease;
        const held = yield* refuseMessageBehindHold(threadId, state, providerInstanceId);
        const ask = release.start(owner, { ...held, holdId: null });
        const asked = yield* ask;
        const holdId = asked.status === "held" ? asked.holdId : "not held";
        const { runs, messages } = yield* orchestrator.getThreadProjection(threadId);
        const messageId = runs.find((run) => run.id === held.runId)!.userMessageId;
        const typed = messages.find((message) => message.id === messageId)!;
        const store = (message: OrchestrationV2ConversationMessage) =>
          sql`UPDATE orchestration_v2_projection_messages
            SET payload_json = ${encodeMessage(message)} WHERE message_id = ${messageId}`;
        const elsewhere = ThreadId.make("thread:elsewhere");

        for (const other of [
          { role: "assistant" },
          { createdBy: "agent" },
          { createdBy: "system" },
          { senderThreadId: elsewhere },
          {
            linkedSender: {
              environmentId: EnvironmentId.make("environment:elsewhere"),
              threadId: elsewhere,
              title: "Another computer",
            },
          },
          { scheduledTaskId: ScheduledTaskId.make("scheduled-task") },
          {
            notification: {
              source: { kind: "delegated_task", taskIds: [] },
              outcome: "completed",
              summary: "A delegated task finished",
            },
          },
          { delegatedCompletion: { parentRunId: held.runId, generation: 1, taskIds: [] } },
          { idleCompaction: "onReturn" },
          { workflowScript: true },
        ] satisfies ReadonlyArray<Partial<OrchestrationV2ConversationMessage>>) {
          yield* store({ ...typed, ...other });
          for (const answer of [null, holdId])
            assert.equal(
              (yield* release.start(owner, { ...held, holdId: answer }).pipe(
                Effect.flip,
                Effect.orElseSucceed(() => ({ code: "accepted" })),
              )).code,
              "message_not_resendable",
              Object.entries(other).flat().join(" "),
            );
        }
        // No refusal released the hold or sent anything.
        assert.lengthOf((yield* Ref.get(state)).started, 1);
        yield* store(typed);
        assert.deepEqual(yield* ask, { status: "held", holdId });
        yield* startAnyway(held);
        yield* assertStartedOnce(threadId, state, sql);
      }).pipe(Effect.orDie),
    { driver: "claude-code", compatible: false },
  ),
);

it.live("a person can start a thread that a server restart left held", () =>
  scenario(
    "restart-release-after-server-restart",
    true,
    ({ threadId, state }) =>
      refuseMessageBehindHold(threadId, state, providerInstanceId).pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
    { driver: "claude-code", compatible: false },
    ({ threadId, state, sql }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        yield* startAnyway({ threadId, runId: runs[1]!.id });
        assert.equal((yield* assertStartedOnce(threadId, state, sql)).latest.status, "running");
      }).pipe(Effect.orDie),
  ),
);

it.live("a released thread stays released after a server restart", () =>
  scenario(
    "restart-release-survives-server-restart",
    true,
    ({ threadId, state, sql }) =>
      Effect.gen(function* () {
        const held = yield* refuseMessageBehindHold(threadId, state, providerInstanceId);
        yield* startAnyway(held);
        const completed = yield* observeRun(threadId, 3, "completed");
        yield* finishActive(state);
        yield* Fiber.join(completed);
        yield* assertStartedOnce(threadId, state, sql);
      }),
    { driver: "claude-code", compatible: false },
    ({ threadId, state, sql }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const release = yield* RestartHoldRelease.RestartHoldRelease;
        const { projection } = yield* assertStartedOnce(threadId, state, sql);
        // A client that never saw the reply asks again.
        assert.deepEqual(
          yield* release.start(owner, {
            threadId,
            runId: projection.runs[1]!.id,
            holdId: null,
          }),
          { status: "started" },
        );
        const next = yield* observeRun(threadId, 4, "running");
        yield* orchestrator
          .dispatch({
            ...messageCommand(threadId, "owner:after-restart"),
            modelSelection: initialSelection,
            modelSelectionExplicit: true,
            dispatchMode: { type: "start_immediately" as const },
          })
          .pipe(withOwnerSelectionIngress);
        yield* Fiber.join(next);
        const { started } = yield* Ref.get(state);
        assert.lengthOf(started, 3);
        assert.equal(
          started[2]!.input.providerThread.nativeThreadRef?.nativeId,
          started[1]!.input.providerThread.nativeThreadRef?.nativeId,
        );
      }),
  ),
);

it.live("P1 preparing same-instance owner selection reaches the first adapter invocation", () =>
  scenario(
    "owner-preparing-model",
    true,
    ({ threadId, state }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* Worker.OrchestrationEffectWorkerV2;
        const before = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(before.runs[0]?.status, "preparing");
        yield* orchestrator
          .dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("preparing:C"),
            threadId,
            modelSelection: replacement,
          })
          .pipe(withOwnerSelectionIngress);
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.modelSelection,
          replacement,
        );
        const done = yield* observeRun(threadId, 1, "completed");
        yield* orchestrator.dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make("preparing:release"),
          threadId,
          runId: before.runs[0]!.id,
        });
        yield* Fiber.join(done);
        yield* worker.drain();
        assert.lengthOf((yield* Ref.get(state)).started, 1);
        assert.deepEqual((yield* Ref.get(state)).started[0]?.selection, replacement);
      }),
    undefined,
    undefined,
    false,
    undefined,
    true,
  ),
);

it.live.each(["codex", "claude-code"] as const)(
  "OWNER-REVIEW-1 preparing %s owner account and mode change reaches saved state and adapter input",
  (preparingDriver) =>
    scenario(
      "owner-preparing-account-modes-" + preparingDriver,
      true,
      ({ threadId, state }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* Worker.OrchestrationEffectWorkerV2;
          const before = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(before.runs[0]?.status, "preparing");
          assert.equal(before.thread.runtimeMode, "full-access");
          assert.equal(before.thread.interactionMode, "default");
          assert.lengthOf((yield* Ref.get(state)).started, 0);
          const selection = {
            ...replacement,
            instanceId: ProviderInstanceId.make("target-provider"),
          };
          yield* orchestrator
            .dispatch({
              ...messageCommand(threadId, "preparing:owner-account-modes"),
              modelSelection: selection,
              runtimeMode: "approval-required",
              interactionMode: "plan",
            })
            .pipe(withOwnerSelectionIngress);
          const saved = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(saved.thread.modelSelection, selection);
          assert.equal(saved.thread.activeProviderThreadId, before.thread.activeProviderThreadId);
          assert.lengthOf(saved.runs, 2);
          assert.equal(saved.runs[0]?.id, before.runs[0]?.id);
          assert.equal(saved.runs[0]?.status, "preparing");
          assert.equal(saved.runs[1]?.status, "queued");
          const done = yield* observeRun(threadId, 2, "completed");
          yield* orchestrator.dispatch({
            type: "prepared-run.release",
            commandId: CommandId.make("preparing:release-account-modes"),
            threadId,
            runId: before.runs[0]!.id,
          });
          yield* Fiber.join(done);
          yield* worker.drain();
          const after = yield* orchestrator.getThreadProjection(threadId);
          const invoked = (yield* Ref.get(state)).started;
          assert.lengthOf(invoked, 2);
          for (const start of invoked) {
            assert.deepEqual(start.selection, selection);
            assert.equal(start.instanceId, selection.instanceId);
            assert.equal(start.input.providerThread.id, before.thread.activeProviderThreadId);
          }
          const modes = { runtimeMode: "approval-required", interactionMode: "plan" };
          assert.deepEqual(
            {
              saved: {
                runtimeMode: saved.thread.runtimeMode,
                interactionMode: saved.thread.interactionMode,
              },
              after: {
                runtimeMode: after.thread.runtimeMode,
                interactionMode: after.thread.interactionMode,
              },
              invoked: invoked.map(({ input }) => ({
                runtimeMode: input.runtimePolicy.runtimeMode,
                interactionMode: input.runtimePolicy.interactionMode,
              })),
            },
            { saved: modes, after: modes, invoked: [modes, modes] },
          );
        }),
      { driver: preparingDriver, compatible: true },
      undefined,
      false,
      {
        driver: preparingDriver,
        capabilities:
          preparingDriver === "codex" ? CodexProviderCapabilities : ClaudeProviderCapabilities,
      },
      true,
    ),
);

it.live.each(["codex", "claude-code"] as const)(
  "P2 pristine preparing %s account rebind preserves the provider-thread ID and queued identity",
  (preparingDriver) =>
    scenario(
      "owner-preparing-account-" + preparingDriver,
      true,
      ({ threadId, state }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* Worker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch(messageCommand(threadId, "preparing:queued-behind"));
          const before = yield* orchestrator.getThreadProjection(threadId);
          const selection = {
            ...replacement,
            instanceId: ProviderInstanceId.make("target-provider"),
          };
          yield* orchestrator
            .dispatch({
              type: "provider.switch",
              commandId: CommandId.make("preparing:new-account"),
              threadId,
              modelSelection: selection,
            })
            .pipe(withOwnerSelectionIngress);
          const rebound = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(rebound.thread.activeProviderThreadId, before.thread.activeProviderThreadId);
          assert.equal(rebound.providerThreads[0]?.id, before.providerThreads[0]?.id);
          assert.equal(rebound.providerThreads[0]?.providerInstanceId, selection.instanceId);
          for (const [i, run] of rebound.runs.entries()) {
            assert.deepEqual(run.modelSelection, selection);
            assert.equal(run.providerInstanceId, selection.instanceId);
            assert.equal(run.id, before.runs[i]!.id);
            assert.equal(run.userMessageId, before.runs[i]!.userMessageId);
            assert.equal(run.activeAttemptId, before.runs[i]!.activeAttemptId);
            assert.equal(run.queuePosition, before.runs[i]!.queuePosition);
            assert.equal(
              rebound.attempts.find((a) => a.id === run.activeAttemptId)?.providerInstanceId,
              selection.instanceId,
            );
          }
          const done = yield* observeRun(threadId, 2, "completed");
          yield* orchestrator.dispatch({
            type: "prepared-run.release",
            commandId: CommandId.make("preparing:release-account"),
            threadId,
            runId: before.runs[0]!.id,
          });
          yield* Fiber.join(done);
          yield* worker.drain();
          const after = yield* orchestrator.getThreadProjection(threadId);
          const invoked = (yield* Ref.get(state)).started;
          assert.lengthOf(invoked, 2);
          for (const start of invoked) {
            assert.deepEqual(start.selection, selection);
            assert.equal(start.instanceId, selection.instanceId);
            const run = after.runs.find((r) => r.id === start.input.runId)!;
            const attempt = after.attempts.find((a) => a.id === run.activeAttemptId)!;
            const node = after.nodes.find((n) => n.id === run.rootNodeId)!;
            const checkpoint = after.checkpointScopes.find((c) => c.id === node.checkpointScopeId)!;
            assert.equal(run.providerThreadId, before.thread.activeProviderThreadId);
            assert.equal(run.providerInstanceId, selection.instanceId);
            assert.equal(attempt.providerInstanceId, selection.instanceId);
            assert.equal(attempt.providerThreadId, start.input.providerThread.id);
            assert.equal(node.providerThreadId, start.input.providerThread.id);
            assert.equal(checkpoint.providerThreadId, start.input.providerThread.id);
          }
        }),
      { driver: preparingDriver, compatible: false },
      undefined,
      false,
      {
        driver: preparingDriver,
        capabilities:
          preparingDriver === "codex" ? CodexProviderCapabilities : ClaudeProviderCapabilities,
      },
      true,
    ),
);

it.live(
  "P3 preparing cross-driver owner selection refuses before events; unattributed setter keeps legacy behavior",
  () =>
    scenario(
      "owner-preparing-driver-refusal",
      false,
      ({ threadId, state, sql }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* Sink.EventSinkV2;
          const worker = yield* Worker.OrchestrationEffectWorkerV2;
          const before = yield* orchestrator.getThreadProjection(threadId);
          const sequence = yield* sink.latestSequence({ threadId });
          const selection = {
            ...replacement,
            instanceId: ProviderInstanceId.make("target-provider"),
          };
          const command = {
            type: "provider.switch" as const,
            commandId: CommandId.make("preparing:driver-refusal"),
            threadId,
            modelSelection: selection,
          };
          const error = yield* orchestrator
            .dispatch(command)
            .pipe(withOwnerSelectionIngress, Effect.flip);
          assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
          if (error._tag === "OrchestratorDispatchError")
            assert.include(String(error.cause), "Workspace preparation is still running");
          assert.equal(yield* sink.latestSequence({ threadId }), sequence);
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
            initialSelection,
          );
          assert.lengthOf(yield* ownerRows(sql, threadId), 0);
          assert.lengthOf((yield* Ref.get(state)).started, 0);
          const done = yield* observeRun(threadId, 1, "running");
          yield* orchestrator.dispatch({
            ...command,
            commandId: CommandId.make("preparing:legacy-switch"),
          });
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
            selection,
          );
          const legacySequence = yield* sink.latestSequence({ threadId });
          const equalOwnerError = yield* orchestrator
            .dispatch({
              ...command,
              commandId: CommandId.make("preparing:equal-owner-after-legacy"),
            })
            .pipe(withOwnerSelectionIngress, Effect.flip);
          assert.instanceOf(equalOwnerError, Orchestrator.OrchestratorDispatchError);
          if (equalOwnerError._tag === "OrchestratorDispatchError")
            assert.include(String(equalOwnerError.cause), "Workspace preparation is still running");
          assert.equal(yield* sink.latestSequence({ threadId }), legacySequence);
          assert.lengthOf(yield* ownerRows(sql, threadId), 0);
          assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).runs, before.runs);
          yield* orchestrator.dispatch({
            type: "prepared-run.release",
            commandId: CommandId.make("preparing:release-legacy"),
            threadId,
            runId: before.runs[0]!.id,
          });
          yield* Fiber.join(done);
          yield* worker.drain();
          assert.lengthOf((yield* Ref.get(state)).started, 1);
          assert.deepEqual((yield* Ref.get(state)).started[0]?.selection, initialSelection);
          assert.equal((yield* Ref.get(state)).started[0]?.instanceId, initialSelection.instanceId);
        }),
      { driver: "claude-code", compatible: false },
      undefined,
      false,
      undefined,
      true,
    ),
);

it.live.each(["starting", "running"] as const)(
  "P4 committed B is never rebound; owner sends during %s transition once",
  (sendAt) =>
    scenario(
      "owner-starting-admission-" + sendAt,
      false,
      ({ threadId, state }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* Worker.OrchestrationEffectWorkerV2;
          const before = yield* orchestrator.getThreadProjection(threadId);
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          yield* Ref.update(state, (s) => ({ ...s, openGate: { entered, release } }));
          yield* orchestrator.dispatch({
            type: "prepared-run.release",
            commandId: CommandId.make("starting:release-first"),
            threadId,
            runId: before.runs[0]!.id,
          });
          yield* Deferred.await(entered);
          const admitted = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          assert.equal(admitted.status, "starting");
          const selection = {
            ...replacement,
            instanceId: ProviderInstanceId.make("target-provider"),
          };
          yield* orchestrator
            .dispatch({
              type: "provider.switch",
              commandId: CommandId.make("starting:owner:C"),
              threadId,
              modelSelection: selection,
            })
            .pipe(withOwnerSelectionIngress);
          assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).runs[0], admitted);
          assert.equal((yield* Ref.get(state)).closedSessionCount, 0);
          // Owner sends during the committed start capture C without changing B's admitted binding.
          if (sendAt === "starting") {
            yield* orchestrator
              .dispatch({
                ...messageCommand(threadId, "starting:owner-queued-C"),
                deliveryIntent: "auto",
              })
              .pipe(withOwnerSelectionIngress);
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(threadId)).runs[1]?.modelSelection,
              selection,
            );
          }
          const running = yield* observeRun(threadId, 1, "running");
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(running);
          yield* worker.drain();
          assert.deepEqual((yield* Ref.get(state)).started[0]?.selection, initialSelection);
          assert.equal((yield* Ref.get(state)).closedSessionCount, 0);
          const projection = yield* orchestrator.getThreadProjection(threadId);
          // A single promotion consumes the already queued message instead of sending it twice.
          const done = yield* observeRun(threadId, 1, "completed");
          yield* orchestrator
            .dispatch(
              sendAt === "starting"
                ? {
                    type: "queued-message.promote-to-steer",
                    commandId: CommandId.make("starting:owner-promote-C"),
                    threadId,
                    queuedRunId: projection.runs[1]!.id,
                    targetRunId: projection.runs[0]!.id,
                  }
                : {
                    ...messageCommand(threadId, "running:implicit-owner-C"),
                    deliveryIntent: "auto",
                  },
            )
            .pipe(withOwnerSelectionIngress);
          yield* Fiber.join(done);
          yield* worker.drain();
          const invoked = yield* Ref.get(state);
          assert.lengthOf(invoked.started, 2);
          assert.deepEqual(invoked.started[1]?.selection, selection);
          assert.lengthOf(
            invoked.started.filter((s) => s.instanceId === initialSelection.instanceId),
            1,
          );
          assert.lengthOf(invoked.interrupted ?? [], 1);
          assert.equal(
            invoked.interrupted?.[0]?.providerThread.providerInstanceId,
            initialSelection.instanceId,
          );
          assert.equal(invoked.closedSessionCount, 1);
          const after = yield* orchestrator.getThreadProjection(threadId);
          if (sendAt === "starting") assert.equal(after.runs[1]?.status, "cancelled");
          else assert.lengthOf(after.runs, 1);
          assert.lengthOf(
            after.attempts.filter((a) => a.reason === "steering_restart"),
            1,
          );
        }),
      { driver: "codex", compatible: false },
      undefined,
      false,
      { driver: "claude-code", capabilities: ClaudeProviderCapabilities },
      true,
    ),
);

it.live.each(["restart", "next_turn", "handoff", "reject"] as const)(
  "A9/A9b crash continuation with pending C respects execution authority: %s",
  (transition) =>
    scenario(
      "owner-crash-continuation-" + transition,
      transition !== "next_turn",
      ({ threadId, state }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* Worker.OrchestrationEffectWorkerV2;
          yield* orchestrator
            .dispatch({
              type: "thread.model-selection.set",
              commandId: CommandId.make("crash:owner:C"),
              threadId,
              modelSelection: replacement,
            })
            .pipe(withOwnerSelectionIngress);
          yield* worker.drain();
          assert.lengthOf((yield* Ref.get(state)).started, 1);
          yield* Ref.update(state, (s) => ({
            ...s,
            rejectSelection: transition === "reject",
            handoffSelection: transition === "handoff",
          }));
        }),
      undefined,
      ({ threadId, state, sql }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* Worker.OrchestrationEffectWorkerV2;
          const sink = yield* Sink.EventSinkV2;
          const sourceId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
          const outbox = yield* Outbox.EffectOutboxV2;
          const scheduled = (yield* outbox.listByThreadId(threadId)).filter(
            (effect) =>
              effect.request.type === "provider-runtime.continue" &&
              effect.request.sourceRunId === sourceId,
          );
          assert.lengthOf(
            scheduled,
            1,
            "Crash recovery must persist continuation intent before its outcome is observed",
          );
          const barrier =
            transition === "reject"
              ? undefined
              : yield* observeRun(threadId, 2, transition === "restart" ? "failed" : "completed");
          yield* worker.drain();
          yield* outbox.awaitSettled(scheduled[0]!.id);
          const continuation = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(
            continuation.runs,
            transition === "reject" ? 1 : 2,
            "Settled recovery intent must admit C or record its typed decline",
          );
          if (transition === "next_turn" || transition === "handoff") {
            assert.notEqual(
              continuation.runs[1]?.status,
              "failed",
              "Recovery must reach the provider without a pre-admission failure",
            );
          }
          if (barrier !== undefined) yield* Fiber.join(barrier);
          yield* worker.drain();
          const after = yield* orchestrator.getThreadProjection(threadId);
          const invoked = yield* Ref.get(state);
          assert.deepEqual(after.thread.modelSelection, replacement);
          assert.equal(after.runs[0]?.status, "cancelled");
          assert.equal((yield* ownerRows(sql, threadId))[0]?.command_id, "crash:owner:C");
          if (transition === "reject") {
            assert.lengthOf(after.runs, 1);
            assert.lengthOf(invoked.started, 1);
            assert.lengthOf(invoked.resumed ?? [], 0);
            const commandId = CommandId.make("command:restart-continuation:" + sourceId);
            const declined = yield* sink.readByCommandId({ commandId }).pipe(Stream.runCollect);
            assert.isEmpty(declined);
            const [receipt] = yield* sql<{
              readonly status: string;
            }>`SELECT status FROM orchestration_command_receipts WHERE command_id = ${commandId} AND aggregate_id = ${threadId}`;
            assert.equal(receipt?.status, "accepted");
            yield* outbox.awaitSettled(scheduled[0]!.id);
            const sequence = yield* sink.latestSequence({ threadId });
            yield* continueRestartedRun({ threadId, sourceRunId: sourceId });
            assert.equal(yield* sink.latestSequence({ threadId }), sequence);
            assert.lengthOf((yield* Ref.get(state)).started, 1);
            assert.lengthOf((yield* Ref.get(state)).resumed ?? [], 0);
          } else if (transition === "restart") {
            // The snapshot excludes shutdown and carries no completed native retirement receipt.
            assert.equal(after.runs[1]?.restartContinuationOfRunId, after.runs[0]?.id);
            assert.equal(after.runs[1]?.status, "failed");
            assert.isTrue(
              after.turnItems.some(
                (item) =>
                  item.runId === after.runs[1]?.id &&
                  item.title === "Previous provider writer could not retire",
              ),
            );
            assert.lengthOf(invoked.started, 1);
            assert.lengthOf(invoked.opened, 1);
            assert.lengthOf(invoked.resumed ?? [], 0);
          } else {
            assert.lengthOf(after.runs, 2);
            assert.equal(after.runs[1]?.restartContinuationOfRunId, after.runs[0]?.id);
            assert.lengthOf(invoked.started, 2);
            assert.deepEqual(invoked.started[1]?.selection, replacement);
            assert.notEqual(invoked.started[1]?.sessionId, invoked.started[0]?.sessionId);
            if (transition === "handoff") {
              assert.notEqual(
                invoked.started[1]?.input.providerThread.id,
                invoked.started[0]?.input.providerThread.id,
              );
              assert.notEqual(
                invoked.started[1]?.input.providerThread.nativeThreadRef?.nativeId,
                invoked.started[0]?.input.providerThread.nativeThreadRef?.nativeId,
              );
              assert.lengthOf(after.contextHandoffs, 1);
            } else {
              assert.deepEqual(invoked.resumed?.at(-1)?.selection, replacement);
              assert.equal(invoked.resumed?.at(-1)?.sessionId, invoked.started[1]?.sessionId);
            }
            assert.isTrue(
              invoked.started
                .slice(1)
                .every((start) => start.selection.model === replacement.model),
            );
          }
        }),
    ),
);

it.live("owner next-turn selection steers without interrupting the admitted run", () =>
  scenario("owner-next-turn-steer", false, ({ threadId, state }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* Worker.OrchestrationEffectWorkerV2;
      const before = yield* orchestrator.getThreadProjection(threadId);
      yield* orchestrator
        .dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("next-turn:owner:C"),
          threadId,
          modelSelection: replacement,
        })
        .pipe(withOwnerSelectionIngress);
      yield* orchestrator
        .dispatch({
          ...messageCommand(threadId, "next-turn:implicit-owner"),
          deliveryIntent: "auto",
        })
        .pipe(withOwnerSelectionIngress);
      yield* worker.drain();
      const invoked = yield* Ref.get(state);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(invoked.started, 1);
      assert.lengthOf(invoked.steered ?? [], 1);
      assert.equal(invoked.steered?.[0]?.providerThread.id, before.runs[0]?.providerThreadId);
      assert.lengthOf(invoked.interrupted ?? [], 0);
      assert.equal(invoked.closedSessionCount, 0);
      assert.deepEqual(after.runs[0], before.runs[0]);
      assert.deepEqual(after.thread.modelSelection, replacement);
      const done = yield* observeRun(threadId, 2, "completed");
      yield* orchestrator
        .dispatch({ ...messageCommand(threadId, "next-turn:queued-owner") })
        .pipe(withOwnerSelectionIngress);
      yield* finishActive(state);
      yield* Fiber.join(done);
      yield* worker.drain();
      assert.deepEqual((yield* Ref.get(state)).started[1]?.selection, replacement);
    }),
  ),
);

it.live(
  "A9 an owner-rebound held continuation applies the queued handoff plan in a fresh session",
  () =>
    scenario(
      "owner-queued-continuation-handoff",
      true,
      ({ threadId, state }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* Worker.OrchestrationEffectWorkerV2;
          const sink = yield* Sink.EventSinkV2;
          const sessions = yield* Sessions.ProviderSessionManagerV2;
          yield* orchestrator.dispatch(messageCommand(threadId, "queued:old-continuation"));
          const before = yield* orchestrator.getThreadProjection(threadId);
          const source = before.runs[0]!;
          const queued = before.runs[1]!;
          const provider = before.providerThreads.find(
            (row) => row.id === source.providerThreadId,
          )!;
          const now = yield* DateTime.now;
          // Model the persisted recovery boundary: its native session ended and queued work is held.
          yield* sink.write({
            events: [
              {
                id: EventId.make("queued-recovery:source"),
                type: "run.updated",
                threadId,
                runId: source.id,
                occurredAt: now,
                payload: { ...source, status: "cancelled", completedAt: now },
              },
              {
                id: EventId.make("queued-recovery:queue"),
                type: "run.updated",
                threadId,
                runId: queued.id,
                occurredAt: now,
                payload: { ...queued, queueHeld: true, restartContinuationOfRunId: source.id },
              },
              ...before.attempts
                .filter((attempt) => attempt.runId === source.id)
                .map((attempt) => ({
                  id: EventId.make("queued-recovery:" + attempt.id),
                  type: "run-attempt.updated" as const,
                  threadId,
                  runId: source.id,
                  occurredAt: now,
                  payload: { ...attempt, status: "cancelled" as const, completedAt: now },
                })),
              ...before.nodes
                .filter((node) => node.runId === source.id)
                .map((node) => ({
                  id: EventId.make("queued-recovery:" + node.id),
                  type: "node.updated" as const,
                  threadId,
                  runId: source.id,
                  occurredAt: now,
                  payload: { ...node, status: "cancelled" as const, completedAt: now },
                })),
              ...before.providerTurns.map((turn) => ({
                id: EventId.make("queued-recovery:" + turn.id),
                type: "provider-turn.updated" as const,
                threadId,
                occurredAt: now,
                payload: { ...turn, status: "cancelled" as const, completedAt: now },
              })),
              {
                id: EventId.make("queued-recovery:session"),
                type: "provider-session.detached",
                threadId,
                occurredAt: now,
                payload: {
                  providerSessionId: provider.providerSessionId!,
                  detachedAt: now,
                  reason: "Synthetic process restart",
                },
              },
            ],
          });
          // Retire the live fixture only after its crash boundary holds queued work and terminalizes B.
          yield* sessions.detach({ providerSessionId: provider.providerSessionId!, threadId });
          yield* Ref.update(state, (s) => ({ ...s, activeTurn: null }));
          yield* worker.drain();
          assert.lengthOf((yield* Ref.get(state)).started, 1);
          yield* Ref.update(state, (s) => ({ ...s, handoffSelection: true }));
          yield* orchestrator
            .dispatch({
              type: "thread.model-selection.set",
              commandId: CommandId.make("queued-recovery:owner:C"),
              threadId,
              modelSelection: replacement,
            })
            .pipe(withOwnerSelectionIngress);
          const rebound = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
          assert.equal(rebound.id, queued.id);
          assert.equal(rebound.activeAttemptId, queued.activeAttemptId);
          assert.equal(rebound.queuePosition, queued.queuePosition);
          assert.isTrue(rebound.queueHeld);
          assert.equal(rebound.restartContinuationOfRunId, source.id);
          assert.deepEqual(rebound.modelSelection, replacement);
          const done = yield* observeRun(threadId, 2, "completed");
          yield* orchestrator.dispatch({
            type: "queued-run.start",
            commandId: CommandId.make("queued-recovery:release"),
            threadId,
            runId: queued.id,
          });
          yield* worker.drain();
          const effects = yield* Outbox.EffectOutboxV2;
          const starts = (yield* effects.listByThreadId(threadId)).filter(
            (effect) =>
              effect.request.type === "provider-turn.start" && effect.request.runId === queued.id,
          );
          assert.lengthOf(starts, 1);
          yield* effects.awaitSettled(starts[0]!.id);
          const admitted = yield* orchestrator.getThreadProjection(threadId);
          assert.notEqual(
            admitted.runs.find((run) => run.id === queued.id)?.status,
            "failed",
            "Held continuation must pass its provider-admission guards",
          );
          assert.deepEqual((yield* Ref.get(state)).started[1]?.selection, replacement);
          yield* Fiber.join(done);
          yield* worker.drain();
          const after = yield* orchestrator.getThreadProjection(threadId);
          const invoked = yield* Ref.get(state);
          assert.lengthOf(invoked.started, 2);
          assert.deepEqual(invoked.started[1]?.selection, replacement);
          assert.notEqual(invoked.started[1]?.sessionId, invoked.started[0]?.sessionId);
          assert.notEqual(invoked.started[1]?.input.providerThread.id, provider.id);
          assert.notEqual(
            invoked.started[1]?.input.providerThread.nativeThreadRef?.nativeId,
            provider.nativeThreadRef?.nativeId,
          );
          assert.lengthOf(after.contextHandoffs, 1);
          const run = after.runs[1]!;
          const attempt = after.attempts.find((row) => row.id === run.activeAttemptId)!;
          const node = after.nodes.find((row) => row.id === run.rootNodeId)!;
          const checkpoint = after.checkpointScopes.find(
            (row) => row.id === node.checkpointScopeId,
          )!;
          assert.equal(attempt.providerThreadId, run.providerThreadId);
          assert.equal(node.providerThreadId, run.providerThreadId);
          assert.equal(checkpoint.providerThreadId, run.providerThreadId);
          assert.equal(run.providerThreadId, invoked.started[1]?.input.providerThread.id);
        }),
      undefined,
      undefined,
      true,
    ),
);

it.live("owner unchanged Claude restart intent stops the old turn and queues a new one", () =>
  scenario(
    "owner-claude-unchanged-restart",
    false,
    ({ threadId, state }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* Worker.OrchestrationEffectWorkerV2;
        yield* orchestrator
          .dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("claude:equal-owner"),
            threadId,
            modelSelection: initialSelection,
          })
          .pipe(withOwnerSelectionIngress);
        const before = yield* orchestrator.getThreadProjection(threadId);
        const started = yield* observeRun(threadId, 2, "running");
        yield* orchestrator
          .dispatch({
            ...messageCommand(threadId, "claude:unchanged-restart"),
            deliveryIntent: "restart",
          })
          .pipe(withOwnerSelectionIngress);
        yield* Fiber.join(started);
        yield* worker.drain();
        const after = yield* orchestrator.getThreadProjection(threadId);
        const invoked = yield* Ref.get(state);
        assert.deepEqual(after.thread.modelSelection, initialSelection);
        assert.equal(after.runs[0]?.id, before.runs[0]?.id);
        assert.equal(after.runs[0]?.activeAttemptId, before.runs[0]?.activeAttemptId);
        assert.equal(after.runs[0]?.status, "interrupted");
        assert.equal(after.runs[1]?.status, "running");
        assert.lengthOf(after.attempts, 2);
        assert.lengthOf(invoked.started, 2);
        assert.lengthOf(invoked.interrupted ?? [], 1);
        assert.lengthOf((yield* Ref.get(state)).steered ?? [], 0);
      }),
    undefined,
    undefined,
    false,
    { driver: "claude-code", capabilities: ClaudeProviderCapabilities },
  ),
);

it.live.each(["configuration_changed", "execution_changed"] as const)(
  "registered self-configuration rolls back a %s interleaving at EventSink acceptance",
  (reason) =>
    scenario(
      "self-configure-transaction-race-" + reason,
      false,
      ({ threadId, call, sql, state }) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* Sink.EventSinkV2;
          const before = yield* orchestrator.getThreadProjection(threadId);
          const evidence = yield* decodeEvidence(
            (yield* call("t3_thread_configure")).structuredContent,
          );
          const sequence = yield* sink.latestSequence({ threadId });
          const receipts =
            yield* sql`SELECT * FROM orchestration_command_receipts WHERE aggregate_id = ${threadId} ORDER BY command_id`;
          const effects =
            yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId} ORDER BY effect_id`;
          const owner =
            yield* sql`SELECT * FROM jones_owner_selections WHERE thread_id = ${threadId}`;
          const response = yield* call("t3_thread_self_configure", {
            clientRequestId: "interleaved-save",
            modelSelection: replacement,
            expectedConfigurationRevision: evidence.configurationRevision,
            executionPrecondition: evidence.executionPrecondition,
          });
          assert.include(failure(response).message, reason);
          assert.equal(yield* sink.latestSequence({ threadId }), sequence);
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(after.thread, before.thread);
          assert.deepEqual(after.runs, before.runs);
          assert.deepEqual(
            yield* sql`SELECT * FROM orchestration_command_receipts WHERE aggregate_id = ${threadId} ORDER BY command_id`,
            receipts,
          );
          assert.deepEqual(
            yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId} ORDER BY effect_id`,
            effects,
          );
          assert.deepEqual(
            yield* sql`SELECT * FROM jones_owner_selections WHERE thread_id = ${threadId}`,
            owner,
          );
          assert.equal((yield* Ref.get(state)).closedSessionCount, 0);
          assert.lengthOf((yield* Ref.get(state)).started, 1);
        }),
      undefined,
      undefined,
      false,
      undefined,
      false,
      reason,
    ),
);
