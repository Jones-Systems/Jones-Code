/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { GuardHoldService } from "../../destructiveGuardHold/GuardHoldService.ts";
import { DestructiveGuardHoldId } from "@t3tools/contracts/jones/destructiveGuardHold";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpTarget,
  type OrchestratorMcpDelegateTaskInput,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import { emptyProjection } from "../../../orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import { v2PullRequestThread } from "../../../../testkit/PullRequestFixtures.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "../../../mcp/McpInvocationContext.ts";
import * as ServerConfig from "../../../config.ts";
import * as OrchestratorMcpService from "../../../mcp/OrchestratorMcpService.ts";
import {
  selectionWithBooleanOptionValues,
  withBooleanOptionValues,
} from "../../mcp/booleanOptionValues.ts";

const decodeTarget = Schema.decodeEffect(OrchestratorMcpTarget);

const layerOrchestratorService = OrchestratorMcpService.layer.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
  Layer.provide(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-provider-compat-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  ),
);

describe("Jones MCP provider compatibility", () => {
  const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
  const childThreadId = ThreadId.make("thread:mcp-providers-child");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const taskId = NodeId.make("node:mcp-providers-task");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const antigravityInstanceId = ProviderInstanceId.make("antigravity");
  const layerProjectService = Layer.mock(ProjectService.ProjectService)({
    getById: () => Effect.succeedNone,
  });

  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-providers"),
    requestNamespace: "provider-session:mcp-providers",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:mcp-providers",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const providerSnapshot = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model?: string;
    readonly enabled?: boolean;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: input.enabled !== false,
    version: input.enabled === false ? null : "test",
    status: input.enabled === false ? "disabled" : "ready",
    auth: { status: input.enabled === false ? "unknown" : "authenticated" },
    ...(input.enabled === false ? { message: "Provider is disabled in T3 Code settings." } : {}),
    checkedAt: "2026-09-13T00:00:00.000Z",
    models:
      input.model === undefined
        ? []
        : [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });

  const providerRegistryLayer = (providers: ReadonlyArray<ServerProvider>) =>
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(providers),
      refreshInstance: () => Effect.succeed(providers),
    });

  const adapterRegistryLayer = (instanceIds: ReadonlyArray<ProviderInstanceId>) =>
    Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        list: () => Effect.succeed(instanceIds),
        get: (instanceId) =>
          instanceIds.includes(instanceId)
            ? Effect.succeed({
                instanceId,
              } as unknown as ProviderAdapter.ProviderAdapter["Service"])
            : Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
              ),
      }),
    );

  const parentProjection = (
    subagents: ReadonlyArray<unknown>,
    modelSelection: {
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
    } = { instanceId: codexInstanceId, model: "gpt-5.4" },
  ): OrchestrationV2ThreadProjection =>
    ({
      thread: {
        id: parentThreadId,
        projectId,
        deletedAt: null,
        title: "MCP parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      runs: [
        {
          id: parentRunId,
          threadId: parentThreadId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection,
        },
      ],
      contextTransfers: [],
      subagents,
    }) as unknown as OrchestrationV2ThreadProjection;

  const childProjection = {
    thread: { id: childThreadId, title: "MCP child" },
    runs: [],
    contextTransfers: [],
    messages: [],
    subagents: [],
    providerThreads: [],
    runtimeRequests: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;

  it.effect("leaves models the user hid out of the capability catalog", () =>
    Effect.gen(function* () {
      const codex = providerSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        model: "gpt-5.4",
      });
      const layerDependencies = Layer.mergeAll(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          recoveredQuestionPending: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest({
          providerModelPreferences: {
            [codexInstanceId]: { hiddenModels: ["gpt-5.4-mini", "my-model"], modelOrder: [] },
          },
        }),
        providerRegistryLayer([
          {
            ...codex,
            models: [
              ...codex.models,
              { slug: "gpt-5.4-mini", name: "Mini", isCustom: false, capabilities: null },
              { slug: "my-model", name: "Mine", isCustom: true, capabilities: null },
            ],
          },
        ]),
        adapterRegistryLayer([codexInstanceId]),
        layerProjectService,
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const capabilities = yield* service.capabilities(scope);
        assert.deepEqual(
          capabilities.providers[0]?.models.map((model) => model.id),
          ["gpt-5.4", "my-model"],
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect(
    "delegates to an Antigravity instance whose adapter resolves through the registry",
    () =>
      Effect.gen(function* () {
        let delegated = false;
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("antigravity"),
          providerInstanceId: antigravityInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "ant-model",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const layerDependencies = Layer.mergeAll(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            recoveredQuestionPending: () => Effect.succeed(false),
            delegatedWaitState: (_, { subagents }) =>
              Effect.succeed({ limitedRunIds: new Set<RunId>(), subagents }),
            getCommandReceipt: () => Effect.succeedNone,
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(delegated ? [task] : [])
                  : childProjection,
              ),
            dispatch: (command) =>
              Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    delegated = true;
                  }),
                ),
                Effect.as({
                  sequence: 1,
                  storedEvents: [
                    {
                      sequence: 1,
                      commandId: null,
                      event: { type: "subagent.updated", payload: task },
                    },
                  ],
                } as never),
              ),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
              providerSnapshot({
                instanceId: antigravityInstanceId,
                driver: ProviderDriverKind.make("antigravity"),
                model: "ant-model",
              }),
            ]),
          }),
          adapterRegistryLayer([codexInstanceId, antigravityInstanceId]),
          layerProjectService,
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Summarize the diff.",
            target: { providerInstanceId: antigravityInstanceId, model: "ant-model" },
            mode: "async",
            clientRequestId: "delegate-antigravity-1",
          });
          assert.equal(result.status, "running");
          assert.equal(result.providerInstanceId, antigravityInstanceId);
          const commands = yield* Ref.get(dispatched);
          assert.equal(commands.length, 1);
          const request = commands[0] as {
            type: string;
            modelSelection: { instanceId: string; model: string };
          };
          assert.equal(request.type, "delegated_task.request");
          assert.equal(request.modelSelection.instanceId, antigravityInstanceId);
          assert.equal(request.modelSelection.model, "ant-model");
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  describe("boolean model options an agent's tool call sends as text", () => {
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const claude: ServerProvider = {
      ...providerSnapshot({
        instanceId: claudeInstanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
      }),
      models: [
        {
          slug: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              { id: "fastMode", label: "Fast", type: "boolean" },
              { id: "ultracode", label: "Ultracode", type: "boolean" },
            ],
          },
        },
      ],
    };
    const claudeTask = {
      id: taskId,
      threadId: parentThreadId,
      runId: parentRunId,
      parentNodeId,
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: claudeInstanceId,
      providerThreadId: null,
      childThreadId,
      nativeTaskRef: null,
      prompt: "Summarize the diff.",
      title: null,
      model: "claude-opus-5-5",
      status: "running",
      result: null,
      startedAt: null,
      completedAt: null,
    };
    /** delegate_task as the MCP tool decodes it, with `options` as the caller sent the map. */
    const delegate = (options: Record<string, string | boolean>) =>
      Effect.gen(function* () {
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const dependencies = Layer.mergeAll(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            recoveredQuestionPending: () => Effect.succeed(false),
            delegatedWaitState: (_, { subagents }) =>
              Effect.succeed({ limitedRunIds: new Set<RunId>(), subagents }),
            getCommandReceipt: () => Effect.succeedNone,
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Ref.get(dispatched).pipe(
                Effect.map((commands) =>
                  threadId === parentThreadId
                    ? parentProjection(commands.length > 0 ? [claudeTask] : [])
                    : childProjection,
                ),
              ),
            dispatch: (command) =>
              Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                Effect.as({
                  sequence: 1,
                  storedEvents: [
                    {
                      sequence: 1,
                      commandId: null,
                      event: { type: "subagent.updated", payload: claudeTask },
                    },
                  ],
                } as never),
              ),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            claude,
          ]),
          adapterRegistryLayer([codexInstanceId, claudeInstanceId]),
          layerProjectService,
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        return yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const target = yield* decodeTarget({
            providerInstanceId: claudeInstanceId,
            model: "claude-opus-5-5",
            options,
          });
          const result = yield* service
            .delegateTask(scope, {
              task: "Summarize the diff.",
              target,
              mode: "async",
              clientRequestId: "delegate-boolean-options",
            })
            .pipe(Effect.result);
          return { result, commands: yield* Ref.get(dispatched) };
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      });

    it.effect.each([
      { label: "JSON booleans", sent: { fastMode: false, ultracode: true } },
      { label: "true and false text", sent: { fastMode: "false", ultracode: "true" } },
    ])("delegates with real booleans for $label", ({ sent }) =>
      Effect.gen(function* () {
        const { result, commands } = yield* delegate(sent);
        assert.equal(result._tag, "Success");
        assert.equal(commands.length, 1);
        const command = commands[0];
        assert.equal(command?.type, "delegated_task.request");
        if (command?.type === "delegated_task.request")
          assert.deepEqual(command.modelSelection, {
            instanceId: claudeInstanceId,
            model: "claude-opus-5-5",
            options: [
              { id: "fastMode", value: false },
              { id: "ultracode", value: true },
            ],
          });
      }),
    );

    it.effect("refuses other text before dispatching a task", () =>
      Effect.gen(function* () {
        const { result, commands } = yield* delegate({ fastMode: "maybe" });
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.equal(result.failure.code, "invalid_request");
          assert.include(result.failure.message, "Option fastMode expects a boolean value.");
        }
        assert.deepEqual(commands, []);
      }),
    );
  });

  it.effect("resolves a driverKind target to a capable Antigravity instance", () =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("antigravity"),
        providerInstanceId: antigravityInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Summarize the diff.",
        title: null,
        model: "ant-model",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      let delegated = false;
      const layerDependencies = Layer.mergeAll(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          recoveredQuestionPending: () => Effect.succeed(false),
          delegatedWaitState: (_, { subagents }) =>
            Effect.succeed({ limitedRunIds: new Set<RunId>(), subagents }),
          getCommandReceipt: () => Effect.succeedNone,
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(delegated ? [task] : [])
                : childProjection,
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  delegated = true;
                }),
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            providerSnapshot({
              instanceId: antigravityInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              model: "ant-model",
            }),
          ]),
        }),
        adapterRegistryLayer([codexInstanceId, antigravityInstanceId]),
        layerProjectService,
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.delegateTask(scope, {
          task: "Summarize the diff.",
          target: { driverKind: ProviderDriverKind.make("antigravity") },
          mode: "async",
          clientRequestId: "delegate-antigravity-driver-1",
        });
        assert.equal(result.status, "running");
        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 1);
        const request = commands[0] as {
          modelSelection: { instanceId: string; model: string };
        };
        assert.equal(request.modelSelection.instanceId, antigravityInstanceId);
        assert.equal(request.modelSelection.model, "ant-model");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );
  it.effect.each([
    "corrected opt-in",
    "broader opt-in",
    "provider step-down",
    "accepted legacy retry",
    "mismatched receipt node",
  ] as const)("delegated supervision: %s", (scenario) =>
    Effect.gen(function* () {
      const accepted =
        scenario === "accepted legacy retry" || scenario === "mismatched receipt node";
      const clientRequestId = "supervision-retry-key";
      const key = {
        commandId: CommandId.make(
          `command:mcp:${encodeURIComponent(scope.requestNamespace)}:delegate-task:${clientRequestId}`,
        ),
      };
      const expectedTaskId = derive.delegatedTaskNode(key);
      const expectedChildId = derive.delegatedTaskThread(key);
      const child = {
        ...childProjection,
        thread: {
          ...childProjection.thread,
          id: expectedChildId,
          projectId,
          deletedAt: null,
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
          runtimeMode: "approval-required" as const,
          interactionMode: "default" as const,
          lineage: {
            ...childProjection.thread.lineage,
            parentThreadId,
            relationshipToParent: "subagent" as const,
          },
          forkedFrom: { type: "node" as const, nodeId: expectedTaskId },
        },
      };
      const parentMode: RuntimeMode =
        scenario === "broader opt-in" ? "approval-required" : "full-access";
      let ready = scenario !== "corrected opt-in";
      let refreshes = 0;
      let delegated = accepted;
      const commands: Array<OrchestrationV2ServerCommand> = [];
      const task = {
        id: expectedTaskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        providerThreadId: null,
        childThreadId: expectedChildId,
        nativeTaskRef: null,
        prompt: "Inspect the diff.",
        title: null,
        model: "gpt-5.4",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      const parent = () => {
        const projection = parentProjection(delegated ? [task] : []);
        return { ...projection, thread: { ...projection.thread, runtimeMode: parentMode } };
      };
      const providers = () =>
        ready
          ? [
              {
                ...providerSnapshot({
                  instanceId: codexInstanceId,
                  driver: ProviderDriverKind.make("codex"),
                  model: "gpt-5.4",
                }),
                ...(scenario === "provider step-down"
                  ? { supportedRuntimeModes: ["approval-required" as const] }
                  : {}),
              },
            ]
          : [];
      const dependencies = Layer.mergeAll(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
        ServerSettings.layerTest(),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          recoveredQuestionPending: () => Effect.succeed(false),
          delegatedWaitState: (_, { subagents }) =>
            Effect.succeed({ limitedRunIds: new Set<RunId>(), subagents }),
          getCommandReceipt: (commandId) =>
            accepted
              ? Effect.map(DateTime.now, (acceptedAt) =>
                  Option.some({
                    commandId,
                    threadId: parentThreadId,
                    commandType: "delegated_task.request",
                    acceptedAt,
                    resultSequence: 1,
                    status: "accepted" as const,
                    error: null,
                  }),
                )
              : Effect.succeedNone,
          getThreadShell: () =>
            Effect.succeed({
              id: expectedChildId,
              projectId,
              deletedAt: null,
            } as OrchestrationV2ThreadShell),
          getProjectThreadRecords: () => Effect.succeed(child),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parent() : child),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              delegated = true;
              return {
                sequence: 1,
                replayed: accepted,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: command.commandId,
                    event: {
                      type: "subagent.updated",
                      threadId: parentThreadId,
                      nodeId: scenario === "mismatched receipt node" ? parentNodeId : task.id,
                      runId: parentRunId,
                      payload: task,
                    },
                  },
                  {
                    sequence: 1,
                    commandId: command.commandId,
                    event: {
                      type: "thread.created",
                      threadId: expectedChildId,
                      payload: child.thread,
                    },
                  },
                ],
              } as never;
            }),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.sync(providers),
          refreshInstance: () =>
            Effect.sync(() => {
              refreshes++;
              return providers();
            }),
        }),
        adapterRegistryLayer([codexInstanceId]),
        layerProjectService,
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const request: OrchestratorMcpDelegateTaskInput = {
          task: "Inspect the diff.",
          mode: "async",
          clientRequestId,
          ...(scenario === "provider step-down"
            ? {}
            : {
                runtimeMode:
                  scenario === "broader opt-in"
                    ? ("full-access" as const)
                    : ("approval-required" as const),
              }),
          ...(scenario === "broader opt-in" ? { supervisionRequestedByUser: true } : {}),
        };
        if (scenario === "corrected opt-in") {
          const refused = yield* service.delegateTask(scope, request).pipe(Effect.result);
          assert.equal(refused._tag, "Failure");
          if (refused._tag === "Failure") assert.equal(refused.failure.code, "invalid_request");
          assert.equal(commands.length, 0);
          assert.equal(refreshes, 0);
          ready = true;
        }
        const result = yield* service
          .delegateTask(scope, {
            ...request,
            ...(scenario === "corrected opt-in" ? { supervisionRequestedByUser: true } : {}),
          })
          .pipe(Effect.result);
        if (scenario === "mismatched receipt node") {
          assert.equal(result._tag, "Failure");
          if (result._tag === "Failure") assert.equal(result.failure.code, "orchestration_error");
          assert.equal(commands.length, 1);
        } else if (scenario === "broader opt-in") {
          assert.equal(result._tag, "Failure");
          if (result._tag === "Failure")
            assert.equal(result.failure.code, "runtime_mode_escalation_denied");
          assert.equal(commands.length, 0);
        } else {
          assert.equal(result._tag, "Success");
          if (result._tag === "Success") assert.equal(result.success.taskId, expectedTaskId);
          assert.equal(commands.length, 1);
          const command = commands[0];
          assert.equal(command?.type, "delegated_task.request");
          if (command?.type === "delegated_task.request") {
            assert.equal(command.runtimeMode, "approval-required");
            assert.equal(command.interactionMode, "default");
          }
        }
        assert.equal(refreshes, 0);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );
});

it.effect(
  "serializes thread flags, requested and executed models, and attachments within the MCP timeline page budget",
  () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("codex");
      const threadId = ThreadId.make("thread:mcp-block-serializer");
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-block-serializer"),
        requestNamespace: "session:mcp-block-serializer",
        thread: { threadId, providerSessionId: "session:mcp-block-serializer", providerInstanceId },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      for (const blocked of [undefined, false, true]) {
        const shell = {
          ...v2PullRequestThread({
            id: threadId,
            projectId: ProjectId.make("project:mcp-block-serializer"),
            title: "Serializer fixture",
            modelSelection: { instanceId: providerInstanceId, model: "test-model" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            pullRequests: [],
            latestUserMessageAt: null,
            createdAt: "2026-10-04T00:00:00Z",
            updatedAt: "2026-10-04T00:00:00Z",
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
          }),
          ...(blocked === undefined ? {} : { threadMessagesBlocked: blocked }),
        };
        const empty = emptyProjection({
          type: "thread.created",
          id: EventId.make("fixture:mcp-block-serializer"),
          threadId,
          occurredAt: shell.createdAt,
          payload: { ...shell, lastVisitedAt: null },
        });
        const sourceThreadId = ThreadId.make("thread:attachment-source");
        const image = {
          id: "image",
          type: "image",
          name: "snapshot.png",
          mimeType: "image/png",
          sizeBytes: 101,
        } as const;
        const file = {
          id: "file",
          type: "file",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 202,
        } as const;
        const snapshot = {
          ...image,
          source: {
            kind: "snap-shot",
            capturedAt: "2026-10-04T00:00:00Z",
            appName: "Test",
            windowTitle: "Test",
            accessibleText: "Private window contents",
            appIconDataUrl: "data:image/png;base64,AA==",
          },
          dataUrl: "data:image/png;base64,AQ==",
        } as const;
        const enrichedFile = {
          ...file,
          name: "C:\\private\\notes.txt",
          path: "/private/file",
          url: "https://example.invalid/upload",
          bytes: [0, 1],
        };
        const many = Array.from({ length: 100 }, (_, i) => ({
          ...file,
          id: `file-${i}`,
          name: `${"界".repeat(240)}.txt`,
        }));
        const messageAttachments: ReadonlyArray<
          readonly [ThreadId, ReadonlyArray<ChatAttachment>]
        > = [
          [sourceThreadId, [enrichedFile]],
          [threadId, [snapshot]],
          [threadId, []],
          ...Array.from({ length: 5 }, () => [threadId, many] as const),
        ];
        const messages = messageAttachments.map(
          ([owner, attachments], position): OrchestrationV2ConversationMessage => ({
            id: MessageId.make(`message:attachment:${position}`),
            threadId: owner,
            runId: null,
            nodeId: null,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            attachments,
            text: "message",
            streaming: false,
            createdAt: shell.createdAt,
            updatedAt: shell.updatedAt,
          }),
        );
        const timeline = messages.map((message, position): OrchestrationV2ProjectedTurnItem => {
          const id = TurnItemId.make(`item:attachment:${position}`);
          return {
            position,
            visibility: message.threadId === threadId ? "local" : "inherited",
            sourceThreadId: message.threadId,
            sourceItemId: id,
            item: {
              type: "user_message",
              id,
              messageId: message.id,
              threadId: message.threadId,
              runId: null,
              nodeId: null,
              status: "completed",
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              text: message.text,
              inputIntent: "turn_start",
              createdBy: "user",
              creationSource: "web",
              attachments: [],
              ordinal: position,
              title: null,
              startedAt: null,
              completedAt: null,
              updatedAt: shell.updatedAt,
            },
          };
        });
        const timestamp = DateTime.makeUnsafe(shell.createdAt);
        const providerThreadId = ProviderThreadId.make("provider-thread:mcp-model-evidence");
        const runs: OrchestrationV2ThreadProjection["runs"] = [1, 2].map((ordinal) => ({
          id: RunId.make(`run:mcp-model-evidence-${ordinal}`),
          threadId,
          ordinal,
          providerInstanceId,
          modelSelection: shell.modelSelection,
          providerThreadId,
          userMessageId: MessageId.make(`message:mcp-model-evidence-${ordinal}`),
          rootNodeId: NodeId.make(`node:mcp-model-evidence-${ordinal}`),
          activeAttemptId: RunAttemptId.make(`attempt:mcp-model-evidence-${ordinal}`),
          status: "completed",
          requestedAt: timestamp,
          startedAt: timestamp,
          completedAt: timestamp,
          checkpointId: null,
          contextHandoffId: null,
        }));
        const projection: OrchestrationV2ThreadProjection = {
          ...empty,
          runs,
          providerTurns: runs.map((run) => ({
            id: ProviderTurnId.make(`turn:mcp-model-evidence-${run.ordinal}`),
            providerThreadId,
            nodeId: run.rootNodeId!,
            runAttemptId: run.activeAttemptId,
            nativeTurnRef: null,
            ordinal: run.ordinal,
            status: "completed",
            startedAt: timestamp,
            completedAt: timestamp,
            ...(run.ordinal === 1 ? { model: "native-model" } : {}),
          })),
        };
        const pending = ["one", "two", "three", "four"].map((id) =>
          DestructiveGuardHoldId.make(id),
        );
        const dependencies = Layer.mergeAll(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          ServerSettings.layerTest(),
          Layer.mock(GuardHoldService)({
            pendingIds: (id) => Effect.succeed(id === threadId ? pending : []),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            recoveredQuestionPending: () => Effect.succeed(false),
            getThreadRecords: (source, _fields, filter) =>
              Effect.succeed({
                ...projection,
                messages: messages.filter(
                  (message) =>
                    message.threadId === source && filter?.messageIds?.includes(message.id),
                ),
              }),
            getThreadShell: () => Effect.succeed(shell),
            getProjectThreadRecords: () => Effect.succeed(projection),
            getRunCount: () => Effect.succeed(projection.runs.length),
            listActiveThreadPage: () => Effect.succeed({ threads: [shell], total: 1 }),
            readShellSnapshot: (options) =>
              Effect.succeed(
                Effect.succeed({
                  schemaVersion: 1,
                  snapshotSequence: 0,
                  threads: options?.threadIds?.includes(shell.id) ? [shell] : [],
                  archivedThreads: [],
                }),
              ),
            ...(blocked === undefined
              ? {}
              : {
                  observeThreadActivity: () =>
                    Effect.succeed({
                      foreground: null,
                      background: "monitoring" as const,
                      backgroundStatus: "known" as const,
                    }),
                }),
            getTimelinePage: (_id, options) =>
              Effect.succeed({
                items: timeline.filter(
                  (row) =>
                    options.beforePosition === undefined || row.position < options.beforePosition,
                ),
                totalItems: timeline.length,
                hasMore: false,
                hasEarlier: false,
              }),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const listed = yield* service.listThreads(scope, {});
          // Upstream lists runs only on the first page by default; ask for them here.
          const detail = yield* service.readThread(scope, {
            threadId,
            beforePosition: 3,
            runLimit: 2,
          });
          assert.equal(listed.threads[0]?.threadMessagesBlocked, blocked ?? false);
          assert.equal(listed.threads[0]?.status, shell.activityRunStatus ?? shell.status);
          assert.equal(
            listed.threads[0]?.activityObservation?.background,
            blocked === undefined ? undefined : "monitoring",
          );
          assert.equal(listed.threads[0]?.threadId, threadId);
          assert.equal(detail.thread.threadId, threadId);
          assert.equal(listed.threads[0]?.title, "Serializer fixture");
          assert.equal(detail.thread.title, "Serializer fixture");
          // Upstream shortens agent reads of older pages (`beforePosition < itemCount`) to threadId/title/link.
          assert.isUndefined(detail.thread.threadMessagesBlocked);
          assert.deepEqual(
            detail.recentRuns.map(({ model, executedModel }) => [model, executedModel]),
            [
              ["test-model", undefined],
              ["test-model", "native-model"],
            ],
          );
          // Upstream omits an unknown executed model from the wire shape.
          assert.isFalse(Object.hasOwn(detail.recentRuns[0]!, "executedModel"));
          assert.equal(detail.items[0]?.visibility, "inherited");
          assert.deepEqual(detail.items[0]?.attachments, [file]);
          assert.deepEqual(detail.items[1]?.attachments, [image]);
          assert.isUndefined(detail.items[2]?.attachments);
          const bounded = yield* service.readThread(scope, { threadId });
          // The first page carries full thread header flags and guard holds.
          assert.equal(bounded.thread.threadMessagesBlocked, blocked ?? false);
          assert.equal(bounded.thread.pendingRequestCount, 0);
          assert.equal(bounded.thread.pendingGuardHoldCount, 4);
          assert.deepStrictEqual(bounded.thread.pendingGuardHoldIds, pending);
          // The default first page lists only the newest run.
          assert.deepEqual(bounded.recentRuns, detail.recentRuns.slice(0, 1));
          assert.isNotNull(bounded.earlierPosition);
          assert.isBelow(Buffer.byteLength(JSON.stringify(bounded), "utf8"), 30_000);
          assert.isTrue(bounded.items.at(-1)?.attachmentsTruncated);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }
    }),
);

describe("Jones boolean model option values", () => {
  const descriptors: ReadonlyArray<ProviderOptionDescriptor> = [
    { id: "fastMode", label: "Fast", type: "boolean" },
    { id: "ultracode", label: "Ultracode", type: "boolean" },
    {
      id: "effort",
      label: "Effort",
      type: "select",
      options: [
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra high" },
      ],
    },
    // A select whose choices happen to read as booleans keeps its text.
    {
      id: "verbose",
      label: "Verbose",
      type: "select",
      options: [
        { id: "true", label: "On" },
        { id: "false", label: "Off" },
      ],
    },
  ];

  const instanceId = ProviderInstanceId.make("claudeAgent");
  const model = "claude-opus-5-5";
  const provider: ServerProvider = {
    instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-15T00:00:00.000Z",
    models: [
      {
        slug: model,
        name: "Claude Opus",
        isCustom: false,
        capabilities: { optionDescriptors: descriptors },
      },
    ],
    slashCommands: [],
    skills: [],
  };

  describe("withBooleanOptionValues", () => {
    it("reads exactly true and false text as booleans for boolean options", () => {
      assert.deepEqual(
        withBooleanOptionValues(descriptors, [
          { id: "fastMode", value: "false" },
          { id: "ultracode", value: "true" },
          { id: "effort", value: "high" },
        ]),
        [
          { id: "fastMode", value: false },
          { id: "ultracode", value: true },
          { id: "effort", value: "high" },
        ],
      );
    });

    it("returns selections it has nothing to read as they came", () => {
      const booleans = [
        { id: "fastMode", value: true },
        { id: "ultracode", value: false },
      ];
      assert.strictEqual(withBooleanOptionValues(descriptors, booleans), booleans);
      for (const value of ["maybe", "yes", "1", "True", "FALSE"]) {
        const selections = [{ id: "fastMode", value }];
        assert.strictEqual(withBooleanOptionValues(descriptors, selections), selections, value);
      }
      const selectText = [{ id: "verbose", value: "true" }];
      assert.strictEqual(withBooleanOptionValues(descriptors, selectText), selectText);
      const undeclared = [{ id: "fastMode", value: "true" }];
      assert.strictEqual(withBooleanOptionValues(undefined, undeclared), undeclared);
      assert.strictEqual(withBooleanOptionValues([], undeclared), undeclared);
      assert.strictEqual(withBooleanOptionValues(descriptors, undefined), undefined);
      assert.strictEqual(withBooleanOptionValues(descriptors, null), null);
    });

    it("reads a whole selection by its provider's declared options", () => {
      const selection = { instanceId, model, options: [{ id: "fastMode", value: "true" }] };
      assert.deepEqual(selectionWithBooleanOptionValues(provider, selection), {
        instanceId,
        model,
        options: [{ id: "fastMode", value: true }],
      });
      assert.strictEqual(selectionWithBooleanOptionValues(undefined, selection), selection);
      const unchanged = { instanceId, model, options: [{ id: "fastMode", value: false }] };
      assert.strictEqual(selectionWithBooleanOptionValues(provider, unchanged), unchanged);
    });
  });

  describe("validateModelOptions with boolean options", () => {
    const validate = (options: ReadonlyArray<{ id: string; value: string | boolean }>) =>
      OrchestratorMcpService.validateModelOptions(provider, model, options);

    it.effect("accepts JSON booleans as they came", () =>
      Effect.gen(function* () {
        for (const [fastMode, ultracode] of [
          [true, false],
          [false, true],
        ] as const) {
          assert.deepEqual(
            yield* validate([
              { id: "fastMode", value: fastMode },
              { id: "ultracode", value: ultracode },
            ]),
            [
              { id: "fastMode", value: fastMode },
              { id: "ultracode", value: ultracode },
            ],
          );
        }
      }),
    );

    it.effect("normalizes true and false text to booleans instead of refusing it", () =>
      Effect.gen(function* () {
        assert.deepEqual(
          yield* validate([
            { id: "fastMode", value: "false" },
            { id: "ultracode", value: "true" },
          ]),
          [
            { id: "fastMode", value: false },
            { id: "ultracode", value: true },
          ],
        );
        // The legacy ultracode effort still maps when the toggle arrives as text.
        assert.deepEqual(
          yield* validate([
            { id: "effort", value: "ultracode" },
            { id: "ultracode", value: "false" },
          ]),
          [
            { id: "effort", value: "xhigh" },
            { id: "ultracode", value: false },
          ],
        );
      }),
    );

    it.effect("still refuses any other text for a boolean option", () =>
      Effect.gen(function* () {
        for (const value of ["maybe", "yes", "1", "True"]) {
          const error = yield* validate([{ id: "fastMode", value }]).pipe(Effect.flip);
          assert.equal(error.code, "invalid_request", value);
          assert.equal(
            error.message,
            `Model ${model} on provider ${instanceId} rejected options: Option fastMode expects a boolean value.`,
          );
        }
      }),
    );
  });
});

it.effect(
  "listThreads batches waitingOn once, passes preloadedShell, and preserves exact ordering with concurrent activity hydration",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project-list-batch");
      const instanceId = ProviderInstanceId.make("codex");
      const now = DateTime.makeUnsafe("2026-10-18T00:00:00.000Z");
      const threadIds = Array.from({ length: 6 }, (_, i) => ThreadId.make(`thread-list-${i}`));
      const shells = threadIds.map((id, index): OrchestrationV2ThreadShell => ({
        id,
        projectId,
        title: `Thread ${index}`,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5.4" },
        createdBy: "user",
        creationSource: "web",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
        forkedFrom: null,
        status: "completed",
        activeRunId: null,
        activityRunStatus: null,
        latestRunId: null,
        latestRunRequestedAt: null,
        latestRunStartedAt: null,
        latestRunCompletedAt: now,
        latestRunQuiet: false,
        latestUserMessageAt: null,
        latestVisibleMessage: null,
        pendingRuntimeRequest: null,
        hasActionableProposedPlan: false,
        itemCount: 0,
        visibleItemCount: 0,
        pendingBackgroundTasks: [],
        runningSubagentCount: 0,
        blockedOnThreadWait: false,
        lastErrorClass: null,
        usageLimitResetAt: null,
        pinnedAt: null,
        autoSettleDisabledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
      }));
      const stamp = DateTime.formatIso(now);
      for (const shell of shells) {
        yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES (${shell.id}, ${projectId}, ${shell.title}, ${instanceId}, ${shell.runtimeMode}, ${shell.interactionMode}, ${stamp}, ${stamp}, ${JSON.stringify({ id: shell.id })})`;
      }
      // Seed 22 active dependencies on thread 0 (exceeding THREAD_LIST_ROSTER_LIMIT=20),
      // 1 active + 1 released on thread 2, and 0 on the rest.
      for (let i = 0; i < 22; i++) {
        yield* sql`INSERT INTO jones_thread_result_dependencies
          (dependency_id, waiter_thread_id, target_thread_id, target_label, operation_id, state, observation_json, changed_sequence, created_at, updated_at)
          VALUES (${`dep:0:${i}`}, ${threadIds[0]!}, ${threadIds[1]!}, 'Target', ${`op:0:${i}`}, 'awaiting', '"receiver_working"', 1, ${stamp}, ${stamp})`;
      }
      yield* sql`INSERT INTO jones_thread_result_dependencies
        (dependency_id, waiter_thread_id, target_thread_id, target_label, operation_id, state, observation_json, changed_sequence, created_at, updated_at)
        VALUES ('dep:2:active', ${threadIds[2]!}, ${threadIds[1]!}, 'Target', 'op:2:active', 'awaiting', '"receiver_working"', 1, ${stamp}, ${stamp}),
               ('dep:2:released', ${threadIds[2]!}, ${threadIds[1]!}, 'Target', 'op:2:released', 'released', '"receiver_working"', 1, ${stamp}, ${stamp})`;

      const preloadedIds: Array<ThreadId | undefined> = [];
      let inFlight = 0;
      let peakInFlight = 0;
      const reachedFour = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const parentShell = shells[0]!;
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("env-list-batch"),
        requestNamespace: "session-list-batch",
        thread: {
          threadId: parentShell.id,
          providerSessionId: "session-list-batch",
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const layer = OrchestratorMcpService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-list-batch-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            NodeServices.layer,
            NodeCrypto.layer,
            ServerSettings.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({}),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) =>
                Effect.succeed(shells.find((candidate) => candidate.id === id) ?? null),
              getThreadRecords: () =>
                Effect.succeed(
                  emptyProjection({
                    type: "thread.created",
                    id: EventId.make("fixture:list-batch"),
                    threadId: parentShell.id,
                    occurredAt: now,
                    payload: { ...parentShell, forkedFrom: null, lastVisitedAt: null },
                  }),
                ),
              listActiveThreadPage: () =>
                Effect.succeed({
                  threads: shells.map((shell) => ({ id: shell.id })),
                  total: shells.length,
                } as never),
              readShellSnapshot: () =>
                Effect.succeed(
                  Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: 1,
                    threads: shells,
                    archivedThreads: [],
                  }),
                ),
              observeThreadActivity: (threadId, options) =>
                Effect.gen(function* () {
                  preloadedIds.push(options?.preloadedShell?.id);
                  assert.strictEqual(options?.preloadedShell?.id, threadId);
                  inFlight++;
                  peakInFlight = Math.max(peakInFlight, inFlight);
                  if (inFlight === 4) {
                    yield* Deferred.succeed(reachedFour, undefined);
                    yield* Deferred.succeed(gate, undefined);
                  } else if (peakInFlight < 4) {
                    yield* Deferred.await(gate);
                  }
                  inFlight--;
                  return {
                    foreground: null,
                    background: null,
                    backgroundStatus: "known" as const,
                    reason: `observed:${threadId}`,
                  };
                }),
            }),
          ),
        ),
      );
      const depQueries: Array<string> = [];
      const capture: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        if (query.includes("FROM jones_thread_result_dependencies")) depQueries.push(query);
        return Effect.succeed(statement);
      };
      const listed = yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.listThreads(scope, {});
      }).pipe(Effect.provide(layer), Effect.provideService(Statement.CurrentTransformer, capture));
      assert.equal(depQueries.length, 1, "listThreads must batch waitingOn in a single SQL query");
      assert.include(depQueries[0]!, "json_each");
      assert.equal(peakInFlight, 4, "observeThreadActivity should run with concurrency 4");
      assert.deepEqual(
        listed.threads.map((item) => item.threadId),
        threadIds,
        "concurrent hydration must preserve exact page order",
      );
      assert.deepEqual(
        listed.threads.map((item) => item.activityObservation?.reason),
        threadIds.map((id) => `observed:${id}`),
      );
      assert.lengthOf(listed.threads[0]?.waitingOn ?? [], 20);
      assert.deepEqual(
        (listed.threads[2]?.waitingOn ?? []).map((dep) => dep.dependencyId),
        ["dep:2:active"],
      );
      assert.deepEqual(listed.threads[1]?.waitingOn, []);
      assert.lengthOf(preloadedIds, 6);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);
