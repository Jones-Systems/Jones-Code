/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// Jones overdue-restart dispatch, stale-save and list-order checks. Moved from
// ScheduledTaskService.schedule.test.ts so the upstream file stays mock-free.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import { ServerActivation } from "../../serverActivation.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

it.effect(
  "dispatches persisted overdue once tasks together after restart and records each delay",
  () =>
    Effect.gen(function* () {
      const base = Date.parse("2026-07-01T09:00:00.000Z");
      const restart = base + (24 * 60 + 34) * 60_000;
      const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
      const launches: string[] = [];
      const dispatches: Array<Record<string, unknown>> = [];
      const deps = Layer.mergeAll(
        NodeCrypto.layer,
        Scheduler.layer,
        ManagedPolicy.layerTest(),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Effect.gen(function* () {
              launches.push(input.title);
              yield* Effect.sleep(input.title === "First" ? "3 seconds" : "2 seconds");
              return {
                threadId: ThreadId.make(`thread-once-${input.title}`),
                resumed: false,
              } as never;
            }),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(null),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      const serviceLayer = ScheduledTaskService.layer.pipe(Layer.provide(deps));
      yield* TestClock.setTime(base);
      const tasks = yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        return yield* Effect.forEach(["First", "Second"], (title, index) =>
          Effect.gen(function* () {
            const { task } = yield* service.upsert(
              yield* decodeUpsertInput({
                title,
                prompt: "Check once after startup.",
                enabled: true,
                schedule: { type: "once", runAt: at(base + (index + 1) * 1_000) },
                projectId: "project-restart-once",
                workspaceStrategy: { type: "root" },
                threadMode: "new_thread",
                modelSelection: { instanceId: "codex", model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
            );
            return task;
          }),
        );
      }).pipe(Effect.provide(serviceLayer), Effect.provideService(ServerActivation, Effect.never));
      expect(launches).toEqual([]);

      yield* TestClock.setTime(restart);
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* TestClock.adjust("15 seconds");
        // Both overdue tasks start at the restart scan; neither waits behind the other.
        expect(launches).toEqual(["First", "Second"]);
        expect(
          (yield* service.list()).tasks.map((task) => [task.runCount, task.nextRunAt]),
        ).toEqual([
          [1, null],
          [1, null],
        ]);
        expect(dispatches).toHaveLength(2);
        expect(tasks.map((task) => dispatches.find((entry) => entry.taskId === task.id))).toEqual(
          tasks.map((task, index) => ({
            taskId: task.id,
            scheduleType: "once",
            dueAt: task.nextRunAt,
            detectedAt: at(restart),
            dispatchStartedAt: at(restart),
            dispatchAcceptedAt: at(restart + (index === 0 ? 3_000 : 2_000)),
            detectionDelayMs: restart - base - (index + 1) * 1_000,
            batchWaitMs: 0,
            dispatchLatencyMs: index === 0 ? 3_000 : 2_000,
            settledAfterMs: index === 0 ? 3_000 : 2_000,
            pollGapMs: null,
            scanTrigger: "startup",
            outcome: "accepted",
            stage: null,
          })),
        );
      }).pipe(
        Effect.provide(
          Layer.fresh(serviceLayer).pipe(
            Layer.provideMerge(
              Logger.layer([
                Logger.make(({ message }) => {
                  if (Array.isArray(message) && message[0] === "scheduled-task.dispatch") {
                    dispatches.push(message[1] as Record<string, unknown>);
                  }
                }),
              ]),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("rejects a stale form save after deletion while preserving creation source", () =>
  Effect.gen(function* () {
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      ManagedPolicy.layerTest(),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = yield* decodeUpsertInput({
        id: "scheduled-task:edit-after-delete",
        title: "Review",
        prompt: "Review the open pull requests.",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: "project-stale-schedule",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const created = yield* service.upsert(input);
      const edit = yield* decodeUpsertInput({
        ...input,
        requireExisting: true,
        title: "Edited",
        createdBy: undefined,
        creationSource: "web",
      });
      const edited = yield* service.upsert(edit);
      expect(edited.task.title).toBe("Edited");
      expect(edited.task.createdBy).toBe("agent");
      expect(edited.task.creationSource).toBe("mcp");
      expect((yield* service.list()).tasks[0]?.creationSource).toBe("mcp");
      yield* service.delete({ id: created.task.id });

      const failure = yield* service.upsert(edit).pipe(Effect.flip);
      expect(failure.message).toBe("Schedule task not found.");
      expect((yield* service.list()).tasks).toEqual([]);

      expect((yield* service.upsert(input)).task.id).toBe(created.task.id);
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("preserves a due run when a save only pads the scheduled hour", () =>
  Effect.gen(function* () {
    const dueAt = DateTime.makeZonedUnsafe(
      { year: 2026, month: 7, day: 1, hour: 9, minute: 0, second: 0, millisecond: 0 },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    );
    yield* TestClock.setTime(DateTime.toEpochMillis(dueAt) - 1_000);

    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      ManagedPolicy.layerTest(),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = yield* decodeUpsertInput({
        commandId: "schedule-time-format",
        title: "Morning review",
        prompt: "Review the open pull requests.",
        enabled: true,
        schedule: { type: "fixed_time", timeOfDay: "9:00" },
        projectId: "project-schedule-time-format",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        creationSource: "mcp",
      });
      const created = yield* service.upsert(input);
      const expectedDueAt = DateTime.formatIso(DateTime.toUtc(dueAt));
      expect(created.task.nextRunAt).toBe(expectedDueAt);

      yield* TestClock.setTime(DateTime.toEpochMillis(dueAt) + 1_000);
      const update = yield* decodeUpsertInput({
        ...input,
        id: created.task.id,
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
      });
      const updated = yield* service.upsert(update);
      expect(updated.task.nextRunAt).toBe(expectedDueAt);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expectedDueAt);

      const rescheduled = yield* service.upsert({
        ...update,
        schedule: { type: "fixed_time", timeOfDay: "09:30" },
      });
      expect(rescheduled.task.nextRunAt).toBe(
        DateTime.formatIso(DateTime.toUtc(DateTime.add(dueAt, { minutes: 30 }))),
      );
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("keeps the task list order when a toggle or edit rewrites updated_at", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      ManagedPolicy.layerTest(),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = (id: string) => ({
        id,
        title: id,
        prompt: "Review the open pull requests.",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: "project-stable-order",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const listedIds = service
        .list()
        .pipe(Effect.map(({ tasks }) => tasks.map((task) => String(task.id))));

      const older = yield* service.upsert(yield* decodeUpsertInput(input("scheduled-task:older")));
      yield* TestClock.adjust("1 second");
      yield* service.upsert(yield* decodeUpsertInput(input("scheduled-task:newer")));
      const order = ["scheduled-task:newer", "scheduled-task:older"];
      expect(yield* listedIds).toEqual(order);

      yield* TestClock.adjust("1 second");
      const toggled = yield* service.setEnabled({ id: older.task.id, enabled: false });
      expect(toggled.task.updatedAt > older.task.updatedAt).toBe(true);
      expect(yield* listedIds).toEqual(order);

      yield* TestClock.adjust("1 second");
      const edit = { ...input(older.task.id), requireExisting: true, title: "Edited" };
      yield* service.upsert(yield* decodeUpsertInput({ ...edit, enabled: false }));
      expect(yield* listedIds).toEqual(order);
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
