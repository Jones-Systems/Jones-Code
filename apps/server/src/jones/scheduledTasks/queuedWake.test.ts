/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import { scanAndSettle } from "./dueDispatch.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2PendingBackgroundTask,
} from "@t3tools/contracts/orchestrationV2";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { workModeFixture } from "../workMode/Fixtures.testkit.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

it.effect("coalesces timer wakes by task and thread until the queued run clears", () =>
  Effect.gen(function* () {
    let tick = Effect.void;
    const deliveries: Array<{ threadId: string; scheduledTaskId?: string; messageId: string }> = [];
    const runs: Array<{ id: string; threadId: string; userMessageId: string; status: string }> = [];
    const dependencies = Layer.mergeAll(
      ManagedPolicy.layerTest(),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/unused",
        isScratchProject: () => Effect.succeed(false),
      }),
      NodeCrypto.layer,
      Layer.mock(Scheduler.Scheduler)({
        register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
          Effect.gen(function* () {
            if (name !== "scheduled-tasks") return;
            const context = yield* Effect.context<R>();
            tick = work.pipe(Effect.provideContext(context), Effect.orDie);
          }),
      }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        // Upstream requires a live destination thread in the task's project.
        getThreadShell: () =>
          Effect.succeed({ projectId: "project:test", archivedAt: null, deletedAt: null } as never),
        getThreadRecords: (threadId, _fields, filter) =>
          Effect.sync(
            () =>
              ({
                runs: runs.filter((run) => run.threadId === threadId),
                messages: deliveries
                  .filter(
                    (message) =>
                      message.threadId === threadId &&
                      (filter?.messageIds === undefined ||
                        filter.messageIds.some((id) => id === message.messageId)),
                  )
                  .map((message) => ({
                    id: message.messageId,
                    scheduledTaskId: message.scheduledTaskId,
                  })),
              }) as never,
          ),
        sendToThread: (input) =>
          Effect.sync(() => {
            deliveries.push(input);
            runs.push({
              id: input.messageId,
              threadId: input.threadId,
              userMessageId: input.messageId,
              status: "queued",
            });
            return {} as never;
          }),
      }),
    );
    yield* TestClock.setTime(0);
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const create = (id: string, threadId = "thread:a") =>
        decodeUpsertInput({
          id,
          threadId,
          title: "Wake",
          prompt: "Review progress",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: "project:test",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }).pipe(Effect.flatMap(service.upsert));
      yield* create("task:a");
      const fire = (time: number) =>
        TestClock.setTime(time).pipe(Effect.andThen(Effect.suspend(() => scanAndSettle(tick))));
      yield* fire(60_000);
      yield* fire(120_000);
      expect(deliveries).toHaveLength(1);
      const skipped = (yield* service.list()).tasks[0]!;
      expect(skipped.nextRunAt).toBe("1970-01-01T00:03:00.000Z");
      expect(skipped.lastRunError).toBe(
        "Skipped scheduled wake: this task already has a queued run in the target thread.",
      );
      expect(skipped.runCount).toBe(1);
      yield* create("task:b");
      yield* fire(180_000);
      expect(deliveries.map((message) => message.scheduledTaskId)).toEqual(["task:a", "task:b"]);
      for (const status of ["running", "waiting", "completed", "failed", "cancelled"]) {
        for (const run of runs) run.status = status;
        yield* fire(
          240_000 +
            ["running", "waiting", "completed", "failed", "cancelled"].indexOf(status) * 60_000,
        );
      }
      expect(deliveries).toHaveLength(12);
      const taskA = (yield* service.list()).tasks.find((task) => task.id === "task:a")!;
      expect(taskA.lastRunError).toBeNull();
      yield* service.upsert({ ...taskA, threadId: ThreadId.make("thread:b") });
      yield* fire(540_000);
      expect(deliveries.filter((message) => message.threadId === "thread:b")).toHaveLength(1);
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(dependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const projectionStores = EventSink.layer.pipe(
  Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect("holds a fresh-session wake in SQLite projections until the awaited command clears", () =>
  Effect.gen(function* () {
    const fixture = workModeFixture();
    const threadId = fixture.thread.id;
    const at = fixture.thread.createdAt;
    const taskId = ScheduledTaskId.make("task:awaiting");
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    // The previous occurrence completed its turn after it registered a wait on a running command.
    const previous = {
      ...fixture.runs[0]!,
      userMessageId: MessageId.make("scheduled-task-message:task:awaiting:previous"),
    };
    const providerThread = (
      name: string,
      pendingBackgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
    ): OrchestrationV2DomainEvent => ({
      id: EventId.make(`queued-wake:provider:${name}`),
      type: "provider-thread.updated",
      threadId,
      occurredAt: at,
      payload: { ...fixture.providerThreads[0]!, pendingBackgroundTasks },
    });
    yield* sink.write({
      events: [
        {
          id: EventId.make("queued-wake:thread"),
          type: "thread.created",
          threadId,
          occurredAt: at,
          payload: fixture.thread,
        },
        providerThread("awaited", [
          { kind: "command", taskId: "bg-1", runId: previous.id, awaited: true },
        ]),
        {
          id: EventId.make("queued-wake:run"),
          type: "run.created",
          threadId,
          occurredAt: at,
          payload: previous,
        },
        {
          id: EventId.make("queued-wake:message"),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            ...fixture.messages[0]!,
            id: previous.userMessageId,
            runId: previous.id,
            scheduledTaskId: taskId,
          },
        },
      ],
    });
    // A queued-only read never returns the completed run that holds the background work.
    expect(
      (yield* projections.getThreadRecords(threadId, ["runs"], { runStatuses: ["queued"] })).runs,
    ).toEqual([]);

    let tick = Effect.void;
    const sends: string[] = [];
    const dependencies = Layer.mergeAll(
      ManagedPolicy.layerTest(),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/unused",
        isScratchProject: () => Effect.succeed(false),
      }),
      NodeCrypto.layer,
      Layer.mock(Scheduler.Scheduler)({
        register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
          Effect.gen(function* () {
            if (name !== "scheduled-tasks") return;
            const context = yield* Effect.context<R>();
            tick = work.pipe(Effect.provideContext(context), Effect.orDie);
          }),
      }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () =>
          Effect.succeed({
            projectId: fixture.thread.projectId,
            archivedAt: null,
            deletedAt: null,
          } as never),
        // Production reads these records from the same projection store through the orchestrator.
        getThreadRecords: (id, fields, filter) =>
          projections.getThreadRecords(id, fields, filter).pipe(Effect.orDie),
        sendToThread: (input) =>
          Effect.sync(() => {
            sends.push(input.messageId);
            return {
              delivery: "started",
              run: { id: RunId.make(`run:${input.messageId}`), status: "running" },
            } as never;
          }),
      }),
    );
    yield* TestClock.setTime(0);
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(
        yield* decodeUpsertInput({
          id: taskId,
          threadId,
          threadMode: "fresh_session",
          title: "Wake",
          prompt: "Review progress",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: fixture.thread.projectId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      );
      const fire = (time: number) =>
        TestClock.setTime(time).pipe(Effect.andThen(Effect.suspend(() => scanAndSettle(tick))));

      yield* fire(60_000);
      expect(sends).toEqual([]);
      expect((yield* service.list()).tasks[0]?.lastRunError).toBe(
        "Skipped scheduled wake: the previous occurrence is still awaiting background work.",
      );

      yield* sink.write({ events: [providerThread("cleared", [])] });
      yield* fire(120_000);
      expect(sends).toHaveLength(1);
      expect((yield* service.list()).tasks[0]?.lastRunError).toBeNull();
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(dependencies))));
  }).pipe(Effect.provide(projectionStores)),
);
