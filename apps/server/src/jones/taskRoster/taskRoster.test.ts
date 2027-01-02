/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpTaskListItem } from "@t3tools/contracts/jones/taskRoster";
import type {
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as ServerConfig from "../../config.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import * as OrchestratorHandlers from "../../mcp/toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import { OrchestratorProjectionError } from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { deriveLocalTaskLiveness, deriveRemoteTaskLiveness } from "./liveness.ts";
import { buildTaskListResult, countTaskRoster, matchesTaskListStatusFilter } from "./roster.ts";
import { TaskListTool, taskListHandler } from "./tool.ts";

const parentId = ThreadId.make("thread:roster-parent");
const localEnvId = EnvironmentId.make("environment:roster-local");
const remoteEnvId = EnvironmentId.make("environment:roster-remote");
const providerInstanceId = ProviderInstanceId.make("codex");
const t0 = DateTime.makeUnsafe("2026-11-01T10:00:00.000Z");
const t1 = DateTime.makeUnsafe("2026-11-01T10:05:00.000Z");
const t2 = DateTime.makeUnsafe("2026-11-01T10:10:00.000Z");

const scope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId: localEnvId,
  requestNamespace: "roster-test",
  thread: { threadId: parentId, providerSessionId: "roster-session", providerInstanceId },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const makeSubagent = (
  id: string,
  overrides: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent => ({
  id: NodeId.make(id),
  threadId: parentId,
  runId: null,
  parentNodeId: NodeId.make("node:parent-root"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId,
  providerThreadId: null,
  childThreadId: null,
  nativeTaskRef: null,
  prompt: `Task ${id}`,
  title: `Title ${id}`,
  model: "gpt-5.4",
  status: "running",
  result: null,
  startedAt: t0,
  completedAt: null,
  updatedAt: t0,
  ...overrides,
});

const makeRun = (
  id: string,
  threadId: ThreadId,
  status: OrchestrationV2Run["status"],
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run =>
  ({
    id: RunId.make(id),
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    providerThreadId: null,
    userMessageId: "message:1" as OrchestrationV2Run["userMessageId"],
    rootNodeId: NodeId.make(`root:${id}`),
    activeAttemptId: null,
    status,
    requestedAt: t0,
    startedAt: status === "queued" ? null : t1,
    completedAt:
      status === "completed" ||
      status === "failed" ||
      status === "cancelled" ||
      status === "interrupted"
        ? t2
        : null,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  }) as OrchestrationV2Run;

const makeServiceLayer = (
  management: Partial<ThreadManagementService.ThreadManagementService["Service"]>,
  remote: Partial<RemoteDelegation.RemoteDelegation["Service"]> = {},
) =>
  OrchestratorMcpService.layer.pipe(
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-task-roster-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          recoveredQuestionPending: () => Effect.succeed(false),
          readRemoteTaskObservation: () => Effect.undefined,
          delegatedTaskResultPending: () => Effect.succeed(false),
          delegatedWaitState: (_thread, { subagents }) =>
            Effect.succeed({ subagents, limitedRunIds: new Set<RunId>() }),
          ...management,
        }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({
          runStatus: () => Effect.succeed(null),
          unboundWaitReason: () => Effect.undefined,
          ...remote,
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      ),
    ),
  );

describe("task liveness derivation", () => {
  it("reports unknown when local run evidence is missing instead of defaulting to active", () => {
    const task = makeSubagent("task:missing-run", {
      childThreadId: ThreadId.make("thread:missing-run"),
    });
    const evidence = deriveLocalTaskLiveness({
      task,
      childLoaded: true,
      childRun: undefined,
      effectiveRun: undefined,
      status: "running",
      workState: "working",
      hasPendingQuestion: false,
      pendingApproval: null,
    });
    assert.deepEqual(evidence, { liveness: "unknown", lastEvidenceAt: null });
  });

  it("reports unknown when local child thread could not be loaded", () => {
    const task = makeSubagent("task:deleted-child", {
      childThreadId: ThreadId.make("thread:deleted-child"),
    });
    const evidence = deriveLocalTaskLiveness({
      task,
      childLoaded: false,
      childRun: undefined,
      effectiveRun: undefined,
      status: "running",
      workState: "working",
      hasPendingQuestion: false,
      pendingApproval: null,
    });
    assert.deepEqual(evidence, { liveness: "unknown", lastEvidenceAt: null });
  });

  it("classifies local needs_input ahead of active/starting", () => {
    const childId = ThreadId.make("thread:needs-input");
    const run = makeRun("run:needs-input", childId, "running");
    const task = makeSubagent("task:needs-input", { childThreadId: childId });
    const evidence = deriveLocalTaskLiveness({
      task,
      childLoaded: true,
      childRun: run,
      effectiveRun: run,
      status: "running",
      workState: "working",
      hasPendingQuestion: true,
      pendingApproval: null,
    });
    assert.equal(evidence.liveness, "needs_input");
    assert.equal(evidence.lastEvidenceAt, DateTime.formatIso(t1));
  });

  it("reports unknown for unverified remote tasks and starting for admission holds", () => {
    const remoteTask = makeSubagent("task:remote-unverified", {
      remoteChild: {
        environmentId: remoteEnvId,
        threadId: ThreadId.make("thread:remote-1"),
        runId: RunId.make("run:remote-1"),
        label: "Mini",
      },
      updatedAt: t1,
    });
    assert.deepEqual(
      deriveRemoteTaskLiveness({
        task: remoteTask,
        status: "running",
        remoteRunStatus: null,
        awaitingAdmission: false,
        hasPendingQuestion: false,
        waitReason: undefined,
      }),
      { liveness: "unknown", lastEvidenceAt: DateTime.formatIso(t1) },
    );

    const admissionTask = makeSubagent("task:remote-admission", {
      status: "waiting",
      driver: ProviderDriverKind.make("remote"),
      updatedAt: t1,
    });
    assert.deepEqual(
      deriveRemoteTaskLiveness({
        task: admissionTask,
        status: "running",
        remoteRunStatus: null,
        awaitingAdmission: true,
        hasPendingQuestion: false,
        waitReason: { kind: "admission", environmentId: remoteEnvId },
      }),
      { liveness: "starting", lastEvidenceAt: DateTime.formatIso(t1) },
    );

    assert.deepEqual(
      deriveRemoteTaskLiveness({
        task: admissionTask,
        status: "running",
        remoteRunStatus: null,
        awaitingAdmission: true,
        hasPendingQuestion: false,
        waitReason: { kind: "reconciliation", environmentId: remoteEnvId },
      }),
      { liveness: "unknown", lastEvidenceAt: DateTime.formatIso(t1) },
    );
  });
});

describe("task roster counts and filtering", () => {
  const sampleItem = (
    id: string,
    status: OrchestratorMcpTaskListItem["status"],
    liveness: OrchestratorMcpTaskListItem["liveness"],
    lastEvidenceAt: string | null = DateTime.formatIso(t1),
  ): OrchestratorMcpTaskListItem => ({
    taskId: NodeId.make(id),
    title: id,
    status,
    workState: liveness === "terminal" ? "result_available" : "working",
    liveness,
    childThreadId: ThreadId.make(`thread:${id}`),
    providerInstanceId,
    model: "gpt-5.4",
    lastEvidenceAt: lastEvidenceAt as OrchestratorMcpTaskListItem["lastEvidenceAt"],
    hasPendingQuestion: liveness === "needs_input",
    pendingApproval: null,
  });

  it("classifies all tasks into mutually exclusive counts summing to totalLaunches", () => {
    const items = [
      sampleItem("t-active", "running", "active"),
      sampleItem("t-starting", "starting", "starting"),
      sampleItem("t-queued", "queued", "starting"),
      sampleItem("t-needs-input", "running", "needs_input"),
      sampleItem("t-unknown", "running", "unknown", null),
      sampleItem("t-completed", "completed", "terminal"),
      sampleItem("t-failed", "failed", "terminal"),
      sampleItem("t-cancelled", "cancelled", "terminal"),
      sampleItem("t-interrupted", "interrupted", "terminal"),
    ];
    const counts = countTaskRoster(items);
    assert.deepEqual(counts, {
      active: 1,
      starting: 2,
      needsInput: 1,
      unknown: 1,
      completed: 1,
      failed: 1,
      cancelled: 2,
      totalLaunches: 9,
    });
    assert.equal(
      counts.active +
        counts.starting +
        counts.needsInput +
        counts.unknown +
        counts.completed +
        counts.failed +
        counts.cancelled,
      counts.totalLaunches,
    );
  });

  it("filters and caps returned rows while keeping full summary counts", () => {
    const items = [
      sampleItem("t-completed", "completed", "terminal", DateTime.formatIso(t2)),
      sampleItem("t-active", "running", "active", DateTime.formatIso(t1)),
      sampleItem("t-unknown", "running", "unknown", null),
      sampleItem("t-needs-input", "running", "needs_input", DateTime.formatIso(t0)),
    ];
    const openOnly = buildTaskListResult({
      parentThreadId: parentId,
      items,
      query: { status: "open", limit: 2 },
    });
    assert.equal(openOnly.truncated, true);
    assert.deepEqual(
      openOnly.tasks.map((task) => task.taskId),
      [NodeId.make("t-needs-input"), NodeId.make("t-unknown")],
    );
    assert.equal(openOnly.counts.totalLaunches, 4);
    assert.equal(openOnly.counts.completed, 1);

    assert.isTrue(matchesTaskListStatusFilter(items[2]!, "unknown"));
    assert.isFalse(matchesTaskListStatusFilter(items[1]!, "unknown"));
  });
});

describe("OrchestratorMcpService task_list and unknown liveness", () => {
  it.effect(
    "task_list returns accurate counts, reports unknown when evidence is missing, and never mutates deliveries",
    () =>
      Effect.gen(function* () {
        const activeChildId = ThreadId.make("thread:child-active");
        const startingChildId = ThreadId.make("thread:child-starting");
        const questionChildId = ThreadId.make("thread:child-question");
        const missingRunChildId = ThreadId.make("thread:child-missing-run");
        const deletedChildId = ThreadId.make("thread:child-deleted");
        const unackedCompletedChildId = ThreadId.make("thread:child-unacked-completed");
        const failedChildId = ThreadId.make("thread:child-failed");
        const cancelledChildId = ThreadId.make("thread:child-cancelled");

        const activeTask = makeSubagent("task:active", { childThreadId: activeChildId });
        const startingTask = makeSubagent("task:starting", { childThreadId: startingChildId });
        const questionTask = makeSubagent("task:question", { childThreadId: questionChildId });
        const missingRunTask = makeSubagent("task:missing-run", {
          childThreadId: missingRunChildId,
        });
        const deletedChildTask = makeSubagent("task:deleted-child", {
          childThreadId: deletedChildId,
        });
        const remoteOnlineTask = makeSubagent("task:remote-online", {
          remoteChild: {
            environmentId: remoteEnvId,
            threadId: ThreadId.make("thread:remote-online"),
            runId: RunId.make("run:remote-online"),
            label: "Mini",
          },
          updatedAt: t1,
        });
        const remoteOfflineTask = makeSubagent("task:remote-offline", {
          remoteChild: {
            environmentId: remoteEnvId,
            threadId: ThreadId.make("thread:remote-offline"),
            runId: RunId.make("run:remote-offline"),
            label: "Offline Box",
          },
          updatedAt: t0,
        });
        // Completed child whose result has not yet been acknowledged on the parent.
        const unackedCompletedTask = makeSubagent("task:unacked-completed", {
          childThreadId: unackedCompletedChildId,
          status: "completed",
          result: "Done but unacknowledged",
          completedAt: t2,
          updatedAt: t2,
          completionDelivery: { state: "pending", observedByRunId: null },
        });
        const failedTask = makeSubagent("task:failed", {
          childThreadId: failedChildId,
          status: "failed",
          result: "Boom",
          completedAt: t2,
          updatedAt: t2,
        });
        const cancelledTask = makeSubagent("task:cancelled", {
          childThreadId: cancelledChildId,
          status: "interrupted",
          result: "Stopped",
          completedAt: t2,
          updatedAt: t2,
        });
        // Provider-native subagents must not be included in app-owned delegated task_list.
        const nativeSubagent = makeSubagent("task:native-ignored", {
          origin: "provider_native",
          childThreadId: ThreadId.make("thread:native"),
        });

        const parentProjection: OrchestrationV2ThreadProjection = {
          ...idleThreadProjection(liveThreadShell(parentId)),
          subagents: [
            activeTask,
            startingTask,
            questionTask,
            missingRunTask,
            deletedChildTask,
            remoteOnlineTask,
            remoteOfflineTask,
            unackedCompletedTask,
            failedTask,
            cancelledTask,
            nativeSubagent,
          ],
        };

        const childProjections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
          [
            activeChildId,
            {
              ...idleThreadProjection(liveThreadShell(activeChildId)),
              runs: [makeRun("run:active", activeChildId, "running")],
            },
          ],
          [
            startingChildId,
            {
              ...idleThreadProjection(liveThreadShell(startingChildId)),
              runs: [makeRun("run:starting", startingChildId, "starting")],
            },
          ],
          [
            questionChildId,
            {
              ...idleThreadProjection(liveThreadShell(questionChildId)),
              runs: [makeRun("run:question", questionChildId, "running")],
              runtimeRequests: [
                {
                  id: RuntimeRequestId.make("req:question"),
                  nodeId: NodeId.make("node:question"),
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "live", providerSessionId: "sess-1" },
                  createdAt: t2,
                  resolvedAt: null,
                } as unknown as OrchestrationV2RuntimeRequest,
              ],
            },
          ],
          [
            missingRunChildId,
            {
              ...idleThreadProjection(liveThreadShell(missingRunChildId)),
              runs: [],
            },
          ],
        ]);

        let dispatchCalls = 0;
        let observeCalls = 0;
        const layer = makeServiceLayer(
          {
            getThreadRecords: (threadId) => {
              if (threadId === parentId) return Effect.succeed(parentProjection);
              if (threadId === deletedChildId) {
                return Effect.fail(new OrchestratorProjectionError({ threadId }));
              }
              const projection = childProjections.get(threadId);
              if (projection === undefined) {
                return Effect.fail(new OrchestratorProjectionError({ threadId }));
              }
              return Effect.succeed(projection);
            },
            dispatch: () => {
              dispatchCalls += 1;
              return Effect.succeed({ sequence: 1, storedEvents: [] });
            },
          },
          {
            runStatus: (_caller, task) =>
              Effect.succeed(task.id === remoteOnlineTask.id ? ("running" as const) : null),
            observe: () => {
              observeCalls += 1;
              return Effect.die("task_list must not call remoteDelegation.observe");
            },
          },
        );

        const roster = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.listTasks(scope, {});
        }).pipe(Effect.provide(layer));

        // Zero side effects: no dispatch / acknowledgement, no remote observe.
        assert.equal(dispatchCalls, 0);
        assert.equal(observeCalls, 0);
        assert.equal(roster.parentThreadId, parentId);
        assert.equal(roster.truncated, false);
        assert.deepEqual(roster.counts, {
          active: 2, // local active + remote online
          starting: 1,
          needsInput: 1,
          unknown: 3, // missing run + deleted child + remote offline
          completed: 1,
          failed: 1,
          cancelled: 1, // interrupted
          totalLaunches: 10,
        });

        const byId = new Map(roster.tasks.map((task) => [task.taskId, task]));
        // Default unfiltered call omits terminal rows and reports how many were left out.
        assert.equal(roster.terminalOmitted, 3);
        assert.equal(roster.tasks.length, 7);
        assert.isFalse(byId.has(nativeSubagent.id));
        assert.isFalse(byId.has(unackedCompletedTask.id));
        assert.isFalse(byId.has(failedTask.id));
        assert.isFalse(byId.has(cancelledTask.id));
        assert.equal(byId.get(missingRunTask.id)?.liveness, "unknown");
        assert.isNull(byId.get(missingRunTask.id)?.lastEvidenceAt);
        assert.isUndefined(byId.get(missingRunTask.id)?.hasPendingQuestion);
        assert.isUndefined(byId.get(missingRunTask.id)?.pendingApproval);
        assert.equal(byId.get(deletedChildTask.id)?.liveness, "unknown");
        assert.isNull(byId.get(deletedChildTask.id)?.lastEvidenceAt);
        assert.equal(byId.get(remoteOfflineTask.id)?.liveness, "unknown");
        assert.equal(byId.get(remoteOfflineTask.id)?.lastEvidenceAt, DateTime.formatIso(t0));
        assert.isUndefined(byId.get(remoteOfflineTask.id)?.childThreadId);
        assert.equal(byId.get(remoteOnlineTask.id)?.liveness, "active");
        assert.isUndefined(byId.get(remoteOnlineTask.id)?.childThreadId);
        assert.equal(byId.get(questionTask.id)?.liveness, "needs_input");
        assert.isTrue(byId.get(questionTask.id)?.hasPendingQuestion);

        // Explicit terminal filter returns all terminal tasks without terminalOmitted and still mutates nothing.
        const terminalOnly = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.listTasks(scope, { status: "terminal" });
        }).pipe(Effect.provide(layer));
        assert.isUndefined(terminalOnly.terminalOmitted);
        assert.equal(terminalOnly.tasks.length, 3);
        assert.equal(terminalOnly.counts.totalLaunches, 10);
        const terminalById = new Map(terminalOnly.tasks.map((task) => [task.taskId, task]));
        assert.equal(terminalById.get(unackedCompletedTask.id)?.liveness, "terminal");
        assert.equal(terminalById.get(unackedCompletedTask.id)?.status, "completed");
        assert.isUndefined(terminalById.get(unackedCompletedTask.id)?.hasPendingQuestion);
        assert.isUndefined(terminalById.get(unackedCompletedTask.id)?.pendingApproval);
        assert.equal(terminalById.get(failedTask.id)?.status, "failed");
        assert.equal(terminalById.get(cancelledTask.id)?.status, "interrupted");

        // Explicit status="open" returns open rows without terminalOmitted.
        const openOnly = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.listTasks(scope, { status: "open" });
        }).pipe(Effect.provide(layer));
        assert.isUndefined(openOnly.terminalOmitted);
        assert.equal(openOnly.tasks.length, 7);

        // Also verify filtering by status="unknown" keeps full counts.
        const unknownOnly = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.listTasks(scope, { status: "unknown" });
        }).pipe(Effect.provide(layer));
        assert.isUndefined(unknownOnly.terminalOmitted);
        assert.equal(unknownOnly.tasks.length, 3);
        assert.equal(unknownOnly.counts.totalLaunches, 10);
        assert.equal(dispatchCalls, 0);
      }),
  );

  it("slims default task_list payloads for a realistic 50-task campaign roster and preserves opt-in terminal rows", () => {
    const realisticTaskId = (slug: string) =>
      NodeId.make(
        `command:mcp:thread%3Amcp%3Alaunch%3A6691856cd6dfef023b97a2b2b065e34d378861633b990709f93229e6fbeab73c:delegate-task:${slug}`,
      );
    const realisticChildId = (slug: string) =>
      ThreadId.make(
        `thread:delegated-task:command%3Amcp%3Athread%253Amcp%253Alaunch%253A6691856cd6dfef023b97a2b2b065e34d378861633b990709f93229e6fbeab73c%3Adelegate-task%3A${slug}`,
      );
    const realisticLink = (title: string, childThreadId: ThreadId) =>
      `[${title}](t3-thread://v1/${encodeURIComponent(localEnvId)}/${encodeURIComponent(childThreadId)})`;
    const approval = {
      requestId: RuntimeRequestId.make("req:approval-1"),
      kind: "command" as const,
      runId: RunId.make("run:approval-1"),
    };

    const openItems: ReadonlyArray<OrchestratorMcpTaskListItem> = [
      {
        taskId: realisticTaskId("open-question-01"),
        title: "Investigate flaky shard 3",
        status: "running",
        workState: "working",
        liveness: "needs_input",
        childThreadId: realisticChildId("open-question-01"),
        link: realisticLink("Investigate flaky shard 3", realisticChildId("open-question-01")),
        providerInstanceId,
        model: "gemini-4-neon",
        lastEvidenceAt: DateTime.formatIso(t2),
        hasPendingQuestion: true,
        pendingApproval: null,
      },
      {
        taskId: realisticTaskId("open-approval-02"),
        title: "Apply schema migration fix",
        status: "running",
        workState: "working",
        liveness: "needs_input",
        childThreadId: realisticChildId("open-approval-02"),
        link: realisticLink("Apply schema migration fix", realisticChildId("open-approval-02")),
        providerInstanceId,
        model: "gemini-4-neon",
        lastEvidenceAt: DateTime.formatIso(t2),
        hasPendingQuestion: false,
        pendingApproval: approval,
      },
      {
        taskId: realisticTaskId("open-unknown-03"),
        title: null,
        status: "running",
        workState: "working",
        liveness: "unknown",
        childThreadId: realisticChildId("open-unknown-03"),
        providerInstanceId,
        model: null,
        lastEvidenceAt: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      },
      {
        taskId: realisticTaskId("open-active-04"),
        title: "Slim MCP roster payloads",
        status: "running",
        workState: "working",
        liveness: "active",
        childThreadId: realisticChildId("open-active-04"),
        link: realisticLink("Slim MCP roster payloads", realisticChildId("open-active-04")),
        providerInstanceId,
        model: "gemini-4-neon",
        lastEvidenceAt: DateTime.formatIso(t1),
        hasPendingQuestion: false,
        pendingApproval: null,
      },
      {
        taskId: realisticTaskId("open-remote-05"),
        title: "Remote macOS verification",
        status: "starting",
        workState: "working",
        liveness: "starting",
        childThreadId: null,
        remoteChild: {
          environmentId: remoteEnvId,
          threadId: ThreadId.make("thread:remote-verify-05"),
          label: "Mac Mini",
        },
        link: `[Remote macOS verification](t3-thread://v1/${encodeURIComponent(remoteEnvId)}/thread%3Aremote-verify-05)`,
        providerInstanceId,
        model: "gemini-4-neon",
        lastEvidenceAt: DateTime.formatIso(t1),
        hasPendingQuestion: false,
        pendingApproval: null,
      },
    ];

    const terminalItems: ReadonlyArray<OrchestratorMcpTaskListItem> = Array.from(
      { length: 45 },
      (_, index) => {
        const num = String(index + 1).padStart(2, "0");
        const slug = `settled-lane-${num}`;
        const childThreadId = realisticChildId(slug);
        const title = `Completed burn-down lane ${num}`;
        const status = index < 40 ? "completed" : index < 43 ? "failed" : "cancelled";
        return {
          taskId: realisticTaskId(slug),
          title,
          status,
          workState: "result_available" as const,
          liveness: "terminal" as const,
          childThreadId,
          link: realisticLink(title, childThreadId),
          providerInstanceId,
          model: "gemini-4-neon",
          lastEvidenceAt: DateTime.formatIso(t0),
          hasPendingQuestion: false,
          pendingApproval: null,
        };
      },
    );

    const allItems = [...openItems, ...terminalItems];
    // Legacy unfiltered response included all 50 rows with every default null/false field.
    const legacyFullPayload = {
      parentThreadId: parentId,
      tasks: allItems,
      counts: countTaskRoster(allItems),
      truncated: false,
    };
    const slimDefault = buildTaskListResult({
      parentThreadId: parentId,
      items: allItems,
      query: {},
    });
    const terminalOptIn = buildTaskListResult({
      parentThreadId: parentId,
      items: allItems,
      query: { status: "terminal" },
    });
    const noTerminalRoster = buildTaskListResult({
      parentThreadId: parentId,
      items: openItems,
      query: {},
    });

    assert.equal(slimDefault.tasks.length, 5);
    assert.equal(slimDefault.terminalOmitted, 45);
    assert.equal(slimDefault.truncated, false);
    assert.deepEqual(slimDefault.counts, {
      active: 1,
      starting: 1,
      needsInput: 2,
      unknown: 1,
      completed: 40,
      failed: 3,
      cancelled: 2,
      totalLaunches: 50,
    });

    // Verify exact field slimming on open rows (preserves active signals and explicit null lastEvidenceAt).
    const slimById = new Map(slimDefault.tasks.map((task) => [task.taskId, task]));
    const questionRow = slimById.get(realisticTaskId("open-question-01"))!;
    assert.isTrue(questionRow.hasPendingQuestion);
    assert.isFalse("pendingApproval" in questionRow);
    const approvalRow = slimById.get(realisticTaskId("open-approval-02"))!;
    assert.deepEqual(approvalRow.pendingApproval, approval);
    assert.isFalse("hasPendingQuestion" in approvalRow);
    const unknownRow = slimById.get(realisticTaskId("open-unknown-03"))!;
    assert.isNull(unknownRow.lastEvidenceAt);
    assert.isFalse("title" in unknownRow);
    assert.isFalse("model" in unknownRow);
    assert.isFalse("hasPendingQuestion" in unknownRow);
    assert.isFalse("pendingApproval" in unknownRow);
    const remoteRow = slimById.get(realisticTaskId("open-remote-05"))!;
    assert.isFalse("childThreadId" in remoteRow);
    assert.equal(remoteRow.remoteChild?.label, "Mac Mini");

    // Opt-in terminal queries return requested terminal rows (also row-slimmed) with no terminalOmitted.
    assert.equal(terminalOptIn.tasks.length, 45);
    assert.isFalse("terminalOmitted" in terminalOptIn);
    assert.isFalse("hasPendingQuestion" in terminalOptIn.tasks[0]!);
    assert.isFalse("pendingApproval" in terminalOptIn.tasks[0]!);

    const completedOptIn = buildTaskListResult({
      parentThreadId: parentId,
      items: allItems,
      query: { status: "completed" },
    });
    assert.equal(completedOptIn.tasks.length, 40);
    assert.isFalse("terminalOmitted" in completedOptIn);

    // Default limit applies to kept open rows while terminalOmitted still reports omitted terminal rows.
    const limitedDefault = buildTaskListResult({
      parentThreadId: parentId,
      items: allItems,
      query: { limit: 2 },
    });
    assert.equal(limitedDefault.tasks.length, 2);
    assert.equal(limitedDefault.truncated, true);
    assert.equal(limitedDefault.terminalOmitted, 45);
    assert.equal(limitedDefault.counts.totalLaunches, 50);

    // When no terminal tasks exist, terminalOmitted is omitted.
    assert.isFalse("terminalOmitted" in noTerminalRoster);

    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
    const legacyOpenOnlyPayload = {
      parentThreadId: parentId,
      tasks: openItems,
      counts: countTaskRoster(openItems),
      truncated: false,
    };
    const beforeBytes = bytes(legacyFullPayload);
    const afterBytes = bytes(slimDefault);
    // Exact byte reduction for the 50-task campaign roster (5 open + 45 settled): 91.3% smaller.
    assert.deepEqual({ before: beforeBytes, after: afterBytes }, { before: 42_402, after: 3_710 });
    // Even with zero terminal tasks, row-level slimming still reduces payload size.
    assert.isBelow(bytes(noTerminalRoster), bytes(legacyOpenOnlyPayload));
  });

  it.effect(
    "task_status surfaces liveness: 'unknown' for missing local runs and unverified remote tasks without breaking status",
    () =>
      Effect.gen(function* () {
        const missingRunChildId = ThreadId.make("thread:status-missing-run");
        const localMissingTask = makeSubagent("task:status-missing-run", {
          childThreadId: missingRunChildId,
        });
        const remoteOfflineTask = makeSubagent("task:status-remote-offline", {
          remoteChild: {
            environmentId: remoteEnvId,
            threadId: ThreadId.make("thread:status-remote-offline"),
            runId: RunId.make("run:status-remote-offline"),
            label: "Offline Mini",
          },
          updatedAt: t1,
        });
        const parentProjection: OrchestrationV2ThreadProjection = {
          ...idleThreadProjection(liveThreadShell(parentId)),
          subagents: [localMissingTask, remoteOfflineTask],
        };
        const childProjection: OrchestrationV2ThreadProjection = {
          ...idleThreadProjection(liveThreadShell(missingRunChildId)),
          runs: [],
        };

        const layer = makeServiceLayer(
          {
            getThreadRecords: (threadId) =>
              Effect.succeed(threadId === parentId ? parentProjection : childProjection),
          },
          {
            runStatus: () => Effect.succeed(null),
            observe: () =>
              Effect.fail({
                _tag: "OrchestratorMcpFailure",
                code: "orchestration_error",
                message: "Offline",
              } as never),
          },
        );

        const [localStatus, remoteStatus] = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return [
            yield* service.taskStatus(scope, localMissingTask.id),
            yield* service.taskStatus(scope, remoteOfflineTask.id),
          ] as const;
        }).pipe(Effect.provide(layer));

        // Existing callers still receive status: "running", while liveness explicitly says "unknown".
        assert.equal(localStatus.status, "running");
        assert.equal(localStatus.liveness, "unknown");
        assert.isNull(localStatus.lastEvidenceAt);

        assert.equal(remoteStatus.status, "running");
        assert.equal(remoteStatus.liveness, "unknown");
        assert.equal(remoteStatus.lastEvidenceAt, DateTime.formatIso(t1));
      }),
  );

  it.effect("registers task_list as a read-only tool in OrchestratorToolkit", () =>
    Effect.gen(function* () {
      const tool = OrchestratorToolkit.tools.task_list;
      assert.strictEqual(tool, TaskListTool);
      assert.strictEqual(OrchestratorHandlers.handlers.task_list, taskListHandler);
      assert.equal(tool.name, "task_list");
      assert.isTrue(Context.get(tool.annotations, Tool.Readonly));
      assert.isFalse(Context.get(tool.annotations, Tool.Destructive));

      const parentProjection = idleThreadProjection(liveThreadShell(parentId));
      const serviceLayer = makeServiceLayer({
        getThreadRecords: () => Effect.succeed(parentProjection),
      });
      const TaskListOnlyToolkit = Toolkit.make(TaskListTool);
      const taskListLayer = McpToolAccess.toLayer(TaskListOnlyToolkit, {
        task_list: taskListHandler,
      });
      const mcpLayer = McpHttpServer.toolkitRegistration(TaskListOnlyToolkit, taskListLayer).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(serviceLayer),
        Layer.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            recoveredQuestionPending: () => Effect.succeed(false),
            getThreadRecords: () => Effect.succeed(parentProjection),
          }),
        ),
      );
      const client = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "roster-test", version: "1" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "roster-test", version: "1" },
        },
        getClient: Effect.die("unused"),
      });

      const response = yield* McpServer.McpServer.pipe(
        Effect.flatMap((server) => server.callTool({ name: "task_list", arguments: {} })),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.provide(mcpLayer),
      );
      assert.isFalse(response.isError);
      assert.deepEqual(response.structuredContent, {
        parentThreadId: parentId,
        tasks: [],
        counts: {
          active: 0,
          starting: 0,
          needsInput: 0,
          unknown: 0,
          completed: 0,
          failed: 0,
          cancelled: 0,
          totalLaunches: 0,
        },
        truncated: false,
      });

      // Also verify real MCP wire serialization omits default false/null fields and terminal rows.
      const populatedActiveChildId = ThreadId.make("thread:mcp-wire-active");
      const populatedParentProjection: OrchestrationV2ThreadProjection = {
        ...idleThreadProjection(liveThreadShell(parentId)),
        subagents: [
          makeSubagent("task:mcp-wire-active", {
            childThreadId: populatedActiveChildId,
          }),
          makeSubagent("task:mcp-wire-remote", {
            title: null,
            model: null,
            remoteChild: {
              environmentId: remoteEnvId,
              threadId: ThreadId.make("thread:mcp-wire-remote"),
              runId: RunId.make("run:mcp-wire-remote"),
              label: "Mac Mini",
            },
            updatedAt: t1,
          }),
          makeSubagent("task:mcp-wire-done", {
            childThreadId: ThreadId.make("thread:mcp-wire-done"),
            status: "completed",
            result: "Done",
            completedAt: t2,
            updatedAt: t2,
          }),
        ],
      };
      const populatedChildProjection: OrchestrationV2ThreadProjection = {
        ...idleThreadProjection(liveThreadShell(populatedActiveChildId)),
        runs: [makeRun("run:mcp-wire-active", populatedActiveChildId, "running")],
      };
      const populatedMcpLayer = McpHttpServer.toolkitRegistration(
        TaskListOnlyToolkit,
        taskListLayer,
      ).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          makeServiceLayer({
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentId ? populatedParentProjection : populatedChildProjection,
              ),
          }),
        ),
        Layer.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            recoveredQuestionPending: () => Effect.succeed(false),
            getThreadRecords: () => Effect.succeed(populatedParentProjection),
          }),
        ),
      );
      const wireResponse = yield* McpServer.McpServer.pipe(
        Effect.flatMap((server) => server.callTool({ name: "task_list", arguments: {} })),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.provide(populatedMcpLayer),
      );
      assert.isFalse(wireResponse.isError);
      const wireResult = wireResponse.structuredContent as Record<string, unknown>;
      assert.equal(wireResult.terminalOmitted, 1);
      const wireTasks = wireResult.tasks as ReadonlyArray<Record<string, unknown>>;
      assert.equal(wireTasks.length, 2);
      const wireById = new Map(wireTasks.map((task) => [task.taskId, task]));
      const wireActive = wireById.get("task:mcp-wire-active")!;
      assert.isFalse("hasPendingQuestion" in wireActive);
      assert.isFalse("pendingApproval" in wireActive);
      const wireRemote = wireById.get("task:mcp-wire-remote")!;
      assert.isFalse("childThreadId" in wireRemote);
      assert.isFalse("title" in wireRemote);
      assert.isFalse("model" in wireRemote);
      assert.isFalse("hasPendingQuestion" in wireRemote);
      assert.isFalse("pendingApproval" in wireRemote);
      const wireText = wireResponse.content[0];
      assert.equal(wireText?.type, "text");
      if (wireText?.type === "text") {
        assert.deepEqual(JSON.parse(wireText.text), wireResult);
      }
    }),
  );
});
