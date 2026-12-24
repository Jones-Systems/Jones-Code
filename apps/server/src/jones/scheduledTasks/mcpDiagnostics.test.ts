/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as Mcp from "../../mcp/OrchestratorMcpService.ts";
import * as ProviderAdapters from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Launch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as Projects from "../../project/ProjectService.ts";
import * as Providers from "../../provider/ProviderRegistry.ts";
import * as Schedules from "../../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as Secrets from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Git from "../../vcs/GitVcsDriver.ts";
import { layerMcpServerConfig } from "../mcp/mcpServerConfig.testkit.ts";

const dependencies = Layer.mergeAll(
  NodeCrypto.layer,
  NodeServices.layer,
  layerMcpServerConfig,
  Sqlite.layerMemory,
  ServerSettings.layerTest(),
  ManagedPolicy.layerTest(),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/projects",
    isScratchProject: () => Effect.succeed(false),
  }),
  Layer.mock(Projects.ProjectService)({}),
  Layer.mock(Providers.ProviderRegistry)({}),
  Layer.mock(ProviderAdapters.ProviderAdapterRegistryV2)({}),
  Layer.mock(Threads.ThreadManagementService)({}),
  Layer.mock(Launch.ThreadLaunchService)({}),
  Layer.mock(Git.GitVcsDriver)({}),
  Layer.mock(Secrets.SecretRequests)({}),
  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
  Layer.mock(Scheduler.Scheduler)({ register: () => Effect.void }),
);

const client: McpInvocationScope = {
  environmentId: EnvironmentId.make("schedule-diagnostics-test"),
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const layer = Mcp.layer.pipe(
  Layer.provideMerge(Schedules.layer.pipe(Layer.provideMerge(dependencies))),
);

it.effect("lists when a task last ran, why it failed, how often it ran and how late it is", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const schedules = yield* Schedules.ScheduledTaskService;
    const { task } = yield* schedules.upsert({
      title: "Scheduled review",
      prompt: "Review",
      projectId: ProjectId.make("project"),
      schedule: { type: "interval", everyMs: 60_000 },
      enabled: true,
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    const mcp = yield* Mcp.OrchestratorMcpService;
    const listOne = Effect.map(
      mcp.listScheduledTasks(client, { scheduledTaskId: task.id }),
      ({ tasks }) => tasks[0],
    );

    // A task that has not run yet reports no run history and is not overdue.
    const fresh = yield* listOne;
    expect(fresh).toMatchObject({ lastRunAt: null, lastRunError: null, runCount: 0 });
    expect(fresh).not.toHaveProperty("overdueMs");

    // It failed once, and its next run has been waiting for 90 seconds.
    yield* sql`UPDATE scheduled_tasks SET last_run_at = '2026-07-01T09:00:30.000Z',
      last_run_status = 'failed', last_run_error = 'The thread store is unavailable.',
      run_count = 3, next_run_at = '2026-07-01T09:01:00.000Z' WHERE task_id = ${task.id}`;
    yield* TestClock.adjust("150 seconds");
    expect(yield* listOne).toMatchObject({
      lastRunStatus: "failed",
      lastRunAt: "2026-07-01T09:00:30.000Z",
      lastRunError: "The thread store is unavailable.",
      runCount: 3,
      overdueMs: 90_000,
    });

    // A paused task is not late, whatever its recorded next run.
    yield* sql`UPDATE scheduled_tasks SET enabled = 0 WHERE task_id = ${task.id}`;
    expect(yield* listOne).not.toHaveProperty("overdueMs");
  }).pipe(Effect.provide(layer)),
);
