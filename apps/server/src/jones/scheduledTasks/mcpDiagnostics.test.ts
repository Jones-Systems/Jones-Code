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
  Layer.mock(Projects.ProjectService)({
    getById: (id) =>
      Effect.succeedSome({
        id,
        workspaceRoot: "/repo",
        defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
      } as never),
  }),
  Layer.mock(Providers.ProviderRegistry)({}),
  Layer.mock(ProviderAdapters.ProviderAdapterRegistryV2)({}),
  Layer.mock(Threads.ThreadManagementService)({}),
  Layer.mock(Launch.ThreadLaunchService)({}),
  Layer.mock(Git.GitVcsDriver)({
    resolvePrimaryRemoteName: () => Effect.succeed("origin"),
    resolveDefaultBranchName: () => Effect.succeed("main"),
    resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
  }),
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

const scheduleInput = {
  projectId: ProjectId.make("project"),
  prompt: "Fix what the check found",
  schedule: { type: "interval", everyMs: 60_000 },
} as const;

it.effect("creates a gated task, then keeps, replaces and clears its gate", () =>
  Effect.gen(function* () {
    const schedules = yield* Schedules.ScheduledTaskService;
    const mcp = yield* Mcp.OrchestratorMcpService;
    const created = yield* mcp.scheduleTask(client, {
      ...scheduleInput,
      enabled: false,
      gateScript: "./check.sh",
    });
    expect(created).toMatchObject({ enabled: false, gateScript: "./check.sh" });
    const { scheduledTaskId } = created;
    const stored = Effect.map(schedules.list(), ({ tasks }) => tasks[0]);

    yield* mcp.updateScheduledTask(client, { scheduledTaskId, title: "Renamed" });
    expect(yield* stored).toMatchObject({ title: "Renamed", gateScript: "./check.sh" });

    // One call, one save: the task is never enabled with the old gate.
    const saves: Array<unknown> = [];
    const watched = yield* Mcp.OrchestratorMcpService.pipe(
      // A local build: the shared one keeps the scheduler it was first given.
      Effect.provide(Mcp.layer, { local: true }),
      Effect.provideService(
        Schedules.ScheduledTaskService,
        Schedules.ScheduledTaskService.of({
          ...schedules,
          upsert: (input) =>
            Effect.suspend(() => {
              saves.push(input);
              return schedules.upsert(input);
            }),
        }),
      ),
    );
    yield* watched.updateScheduledTask(client, {
      scheduledTaskId,
      gateScript: "./other.sh",
      enabled: true,
    });
    expect(saves).toHaveLength(1);
    expect(yield* stored).toMatchObject({ enabled: true, gateScript: "./other.sh" });

    // The list shows the gate and why it last stopped a run.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE scheduled_tasks SET last_run_error = 'Gate script did not pass.'`;
    const { tasks } = yield* mcp.listScheduledTasks(client, {});
    expect(tasks[0]).toMatchObject({
      gateScript: "./other.sh",
      lastRunStatus: "never",
      lastRunAt: null,
      lastRunError: "Gate script did not pass.",
    });

    yield* mcp.updateScheduledTask(client, { scheduledTaskId, gateScript: null });
    expect(yield* stored).not.toHaveProperty("gateScript");
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses a gate from a caller that could not run any command here unattended", () =>
  Effect.gen(function* () {
    const schedules = yield* Schedules.ScheduledTaskService;
    const mcp = yield* Mcp.OrchestratorMcpService;
    const linked = {
      sessionId: "link",
      label: "Laptop",
      access: "full-access",
      linked: true,
    } as const;
    const narrower: ReadonlyArray<McpInvocationScope> = [
      { ...client, client: { sessionId: "client", label: "Test", access: "auto" } },
      // A full-access link carries the calling agent's own narrower modes.
      {
        ...client,
        client: { ...linked, narrowedTo: { runtimeMode: "auto", interactionMode: "default" } },
      },
      {
        ...client,
        client: { ...linked, narrowedTo: { runtimeMode: "full-access", interactionMode: "plan" } },
      },
      { ...client, client: { ...linked, access: "auto" } },
      { ...client, runtimeModeCeiling: "auto" },
    ];
    for (const scope of narrower) {
      const refused = yield* mcp
        .scheduleTask(scope, { ...scheduleInput, gateScript: "./check.sh" })
        .pipe(Effect.flip);
      expect(refused.code).toBe("capability_denied");
    }
    expect((yield* schedules.list()).tasks).toEqual([]);

    const { scheduledTaskId } = yield* mcp.scheduleTask(narrower[0]!, scheduleInput);
    for (const gateScript of ["./check.sh", null]) {
      const refused = yield* mcp
        .updateScheduledTask(narrower[0]!, { scheduledTaskId, gateScript })
        .pipe(Effect.flip);
      expect(refused.code).toBe("capability_denied");
    }

    // An uncapped full-access link may set one.
    const allowed = yield* mcp.updateScheduledTask(
      { ...client, client: linked },
      { scheduledTaskId, gateScript: "./check.sh" },
    );
    expect(allowed.gateScript).toBe("./check.sh");
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses a gate on a webhook task instead of storing one that never runs", () =>
  Effect.gen(function* () {
    const schedules = yield* Schedules.ScheduledTaskService;
    const mcp = yield* Mcp.OrchestratorMcpService;
    const schedule = { type: "webhook" } as const;
    const created = yield* mcp
      .scheduleTask(client, { ...scheduleInput, schedule, gateScript: "./check.sh" })
      .pipe(Effect.flip);
    expect(created).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("webhook"),
    });
    expect((yield* schedules.list()).tasks).toEqual([]);

    const { scheduledTaskId } = yield* mcp.scheduleTask(client, {
      ...scheduleInput,
      gateScript: "./check.sh",
    });
    const converted = yield* mcp
      .updateScheduledTask(client, { scheduledTaskId, schedule })
      .pipe(Effect.flip);
    expect(converted.message).toContain("gateScript: null");
    const cleared = yield* mcp.updateScheduledTask(client, {
      scheduledTaskId,
      schedule,
      gateScript: null,
    });
    expect(cleared.schedule.type).toBe("webhook");
    expect(cleared).not.toHaveProperty("gateScript");
    const gated = yield* mcp
      .updateScheduledTask(client, { scheduledTaskId, gateScript: "./check.sh" })
      .pipe(Effect.flip);
    expect(gated.code).toBe("invalid_request");
  }).pipe(Effect.provide(layer)),
);
