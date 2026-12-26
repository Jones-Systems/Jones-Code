/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// Jones scheduled-task edit, model-selection and restart races. Moved from
// ScheduledTaskService.interval.test.ts so the upstream file stays mock-free.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import { makeScheduledTaskServiceLayer } from "../../../testkit/ScheduledTaskHarness.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { scanAndSettle } from "./dueDispatch.ts";

afterEach(() => vi.unstubAllEnvs());

const dependencies = Layer.mergeAll(
  NodeCrypto.layer,
  Scheduler.layer,
  ManagedPolicy.layerTest(),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({
    launch: () => Effect.die("synthetic dispatch failure"),
    isNonGitProject: () => Effect.succeed(false),
  }),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/projects",
    isScratchProject: () => Effect.succeed(false),
  }),
  Layer.mock(ThreadManagementService.ThreadManagementService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
);
const serviceLayer = ScheduledTaskService.layer.pipe(Layer.provide(dependencies));
const decodeInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const input = {
  commandId: "interval-duration",
  title: "Interval review",
  prompt: "Review the open pull requests.",
  enabled: true,
  projectId: "project-interval-duration",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
};

const ONCE = { type: "once", runAt: "2026-11-01T08:00:00Z" } as const;
/** A next run that only the simulated concurrent write produces. */
const MOVED = "2030-01-01T00:00:00.000Z";

const onceInput = {
  ...input,
  commandId: "once-race",
  schedule: { type: "once", runAt: "2026-11-01T08:00:00Z" },
};

it.effect.each([
  { change: "a run completes", saved: ONCE, edited: ONCE, pause: false, expected: MOVED },
  {
    change: "a run completes during a padded-time edit",
    saved: { type: "fixed_time", timeOfDay: "9:00" },
    edited: { type: "fixed_time", timeOfDay: "09:00" },
    pause: false,
    expected: MOVED,
  },
  {
    change: "another client pauses the task",
    saved: ONCE,
    edited: ONCE,
    pause: true,
    expected: MOVED,
  },
] as const)(
  "a title save keeps the stored next run and pause that landed while it was saving: $change",
  ({ saved, edited, pause, expected }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
      // The project check runs between the save's read and write, so it stands in for
      // a concurrent write in that gap.
      const writeMidSave = Layer.unwrap(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () =>
              sql`UPDATE scheduled_tasks SET next_run_at = ${MOVED}, enabled = ${pause ? 0 : 1}`.pipe(
                Effect.as(false),
                Effect.orDie,
              ),
          });
        }),
      );
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(Layer.merge(dependencies, writeMidSave)),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const worktree = { type: "worktree", baseRef: "main" };
        yield* service.upsert(
          yield* decodeInput({
            ...onceInput,
            schedule: saved,
            workspaceStrategy: { type: "root" },
          }),
        );
        const renamed = yield* service.upsert(
          yield* decodeInput({
            ...onceInput,
            schedule: edited,
            workspaceStrategy: worktree,
            title: "Renamed",
          }),
        );
        expect(renamed.task.enabled).toBe(!pause);
        expect(renamed.task.nextRunAt).toBe(expected);
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provideService(ServerActivation, Effect.never),
      Effect.provide(SqlitePersistence.layerMemory),
    ),
);

it.effect("a concurrent title-only edit keeps the newer saved launch selection", () =>
  Effect.gen(function* () {
    const editRead = yield* Deferred.make<void>();
    const finishEdit = yield* Deferred.make<void>();
    const checkProject = vi
      .fn()
      .mockReturnValueOnce(Effect.succeed(false))
      .mockReturnValue(
        Deferred.succeed(editRead, undefined).pipe(
          Effect.andThen(Deferred.await(finishEdit)),
          Effect.as(false),
        ),
      );
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.merge(
          dependencies,
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: checkProject,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({
        ...input,
        threadMode: "new_thread",
        workspaceStrategy: { type: "worktree", baseRef: "main" },
        schedule: { type: "interval", everyMs: 60_000 },
      });
      const { task } = yield* service.upsert(decoded);
      const rename = yield* service
        .upsert({
          ...decoded,
          id: task.id,
          title: "Renamed",
          requireExisting: true,
        })
        .pipe(Effect.forkChild);

      // The workspace check runs after the edit reads the row and before it writes.
      yield* Deferred.await(editRead);
      const selection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-5-5",
        options: [{ id: "effort", value: "max" }],
      };
      const saved = yield* service.setModelSelection(task, selection);
      expect(saved.updatedAt).toBe(task.updatedAt);
      yield* Deferred.succeed(finishEdit, undefined);

      const { task: renamed } = yield* Fiber.join(rename);
      expect(renamed.title).toBe("Renamed");
      expect(renamed.modelSelection).toEqual(selection);
      expect((yield* service.list()).tasks).toEqual([renamed]);
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("honors the model intent of an editor opened before a newer save", () =>
  Effect.gen(function* () {
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    const formOpenedWith = yield* decodeInput({
      ...input,
      threadMode: "new_thread",
      schedule: { type: "interval", everyMs: 60_000 },
    });
    const { task } = yield* service.upsert(formOpenedWith);
    const newerSelection = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-5-5",
      options: [{ id: "effort", value: "max" }],
    };
    yield* service.setModelSelection(task, newerSelection);
    const edit = {
      ...formOpenedWith,
      id: task.id,
      requireExisting: true,
      title: "Renamed",
      modelSelection: {
        ...formOpenedWith.modelSelection,
        options: [{ id: "fastMode", value: false }],
      },
    };
    const { task: renamed } = yield* service.upsert(
      yield* decodeInput({ ...edit, modelSelectionChanged: false }),
    );
    expect(renamed.title).toBe(edit.title);
    expect(renamed.modelSelection).toEqual(newerSelection);
    expect((yield* service.list()).tasks).toEqual([renamed]);

    const { task: changed } = yield* service.upsert(
      yield* decodeInput({ ...edit, modelSelectionChanged: true }),
    );
    expect(changed.modelSelection).toEqual(edit.modelSelection);
    expect((yield* service.list()).tasks).toEqual([changed]);
  }).pipe(
    Effect.provide(serviceLayer),
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("a legacy edit preserves the requested order of repeated model options", () =>
  Effect.gen(function* () {
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    const options = [
      { id: "effort", value: "low" },
      { id: "effort", value: "high" },
    ];
    const inputWithOptions = yield* decodeInput({
      ...input,
      modelSelection: { ...input.modelSelection, options },
      schedule: { type: "interval", everyMs: 60_000 },
    });
    const { task } = yield* service.upsert(inputWithOptions);
    const modelSelection = { ...task.modelSelection, options: options.toReversed() };
    const { task: changed } = yield* service.upsert({
      ...inputWithOptions,
      id: task.id,
      requireExisting: true,
      modelSelection,
    });
    expect(changed.modelSelection).toEqual(modelSelection);
  }).pipe(
    Effect.provide(serviceLayer),
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("keeps a one-time run after a restart interrupts an earlier manual run", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:59:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    const created = yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      return yield* service.upsert(yield* decodeInput(onceInput));
    }).pipe(Effect.provide(serviceLayer));
    yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = '2026-11-01T07:59:00.000Z'`;

    yield* TestClock.setTime(Date.parse("2026-11-01T08:05:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const [task] = (yield* service.list()).tasks;
      expect(task?.id).toBe(created.task.id);
      expect(task?.lastRunStatus).toBe("failed");
      expect(task?.nextRunAt).toBe("2026-11-01T08:00:00.000Z");
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("reports the stored task when the row was replaced during the run", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    // The launch stands in for a delete and same-id recreate while the run is out.
    const replaceRowDuringLaunch = Layer.unwrap(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: () =>
            sql`UPDATE scheduled_tasks SET last_run_status = 'never', last_run_at = NULL, run_count = 0`.pipe(
              Effect.orDie,
              Effect.andThen(Effect.die("synthetic dispatch failure")),
            ),
        });
      }),
    );
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(Layer.merge(dependencies, replaceRowDuringLaunch)),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const created = yield* service.upsert(yield* decodeInput(onceInput));
      const ran = yield* service.runNow({ id: created.task.id });
      expect(ran.task.runCount).toBe(0);
      expect(ran.task.lastRunStatus).toBe("never");
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect(
  "changes a saved launch model without changing the schedule or recreating a stale task",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-18T14:00:00Z"));
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({
        ...input,
        threadMode: "new_thread",
        schedule: { type: "interval", everyMs: 604_800_000 },
      });
      const { task } = yield* service.upsert(decoded);
      const selection = {
        ...task.modelSelection,
        model: "gpt-6.2-sol",
        options: [
          { id: "reasoningEffort", value: "xhigh" },
          { id: "serviceTier", value: "default" },
        ],
      };
      yield* TestClock.adjust("1 second");
      const saved = yield* service.setModelSelection(task, selection);
      expect(saved).toEqual({ ...task, modelSelection: selection, updatedAt: saved.updatedAt });
      expect((yield* service.list()).tasks).toEqual([saved]);
      yield* service.setModelSelection(task, task.modelSelection).pipe(Effect.flip);
      expect((yield* service.list()).tasks).toEqual([saved]);

      yield* service.delete({ id: task.id });
      yield* service.setModelSelection(saved, task.modelSelection).pipe(Effect.flip);
      expect((yield* service.list()).tasks).toEqual([]);
    }).pipe(
      Effect.provide(serviceLayer),
      Effect.provideService(ServerActivation, Effect.never),
      Effect.provide(SqlitePersistence.layerMemory),
    ),
);

it.effect.each(["current", "legacy"] as const)(
  "a timer launches the saved Claude selection after a stale edit to a %s row",
  (rowFormat) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-18T14:00:00Z"));
      const sql = yield* SqlClient.SqlClient;
      const launches = yield* Ref.make<ThreadLaunchService.ThreadLaunchInput[]>([]);
      const tick = yield* Ref.make(Effect.void);
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            dependencies,
            Layer.succeed(Scheduler.Scheduler, {
              register: <E, R>(name: string, run: Effect.Effect<void, E, R>) =>
                name === "scheduled-tasks"
                  ? Effect.context<R>().pipe(
                      Effect.flatMap((context) =>
                        Ref.set(tick, run.pipe(Effect.provideContext(context), Effect.orDie)),
                      ),
                    )
                  : Effect.void,
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: (request) =>
                Ref.update(launches, (all) => [...all, request]).pipe(
                  Effect.andThen(Effect.die("synthetic dispatch failure")),
                ),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* decodeInput({
            ...input,
            createdBy: "agent",
            creationSource: "mcp",
            schedule: { type: "interval", everyMs: 60_000 },
          }),
        );
        if (rowFormat === "legacy") {
          yield* sql`UPDATE scheduled_tasks
            SET model_selection_json = ${JSON.stringify({ provider: "codex", model: "gpt-5.4" })}
            WHERE task_id = ${task.id}`;
        }
        const selection = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-5-5",
          options: [{ id: "effort", value: "max" }],
        };
        const saved = yield* service.setModelSelection(task, selection);
        expect(saved.updatedAt).toBe(task.updatedAt);
        expect(saved.nextRunAt).toBe(task.nextRunAt);
        const staleEdit = yield* Effect.exit(service.setModelSelection(task, task.modelSelection));

        yield* TestClock.adjust("1 minute");
        yield* scanAndSettle(Ref.get(tick).pipe(Effect.flatten));
        expect((yield* Ref.get(launches)).map((request) => request.modelSelection)).toEqual([
          selection,
        ]);
        expect(Exit.isFailure(staleEdit)).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provideService(ServerActivation, Effect.never),
      Effect.provide(SqlitePersistence.layerMemory),
    ),
);

const gateOutput = (stdout: string, code = 1): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});
const mainReport = (fields: Record<string, unknown>) =>
  JSON.stringify({
    schema: "jones.main-status/v1",
    repository: "acme/atlas",
    branch: "main",
    state: "green",
    finishedAt: "2026-11-01T08:50:00+01:00",
    redSince: null,
    failure: null,
    runUrl: "https://github.com/acme/atlas/actions/runs/42",
    ...fields,
  });
const red = { state: "red", redSince: "2026-11-01T07:40:00Z" };
const greenStatus = {
  repository: "acme/atlas",
  branch: "main",
  state: "green",
  finishedAt: "2026-11-01T07:50:00.000Z",
  redSince: null,
  failure: null,
  runUrl: "https://github.com/acme/atlas/actions/runs/42",
};
const unknownStatus = { ...greenStatus, state: "unknown" };
const spawnError = new ProcessRunner.ProcessSpawnError({
  command: "/bin/sh",
  argumentCount: 1,
  cwd: "/repo",
  cause: "ENOENT",
});

it.effect("keeps what a gate reports about main without changing whether the agent starts", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    const gate = yield* Ref.make<
      Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessSpawnError>
    >(Effect.succeed(gateOutput("nothing to report")));
    const launched = yield* Deferred.make<void>();
    const layer = makeScheduledTaskServiceLayer({
      decorateLaunch: (real) => ({
        ...real,
        launch: () =>
          Deferred.succeed(launched, undefined).pipe(Effect.andThen(Effect.die("synthetic"))),
        isNonGitProject: () => Effect.succeed(false),
      }),
      processRunner: { run: () => Effect.flatten(Ref.get(gate)) },
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const gated = {
        ...input,
        gateScript: "main-status",
        workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
        schedule: { type: "interval", everyMs: 60_000 },
      };
      const { task } = yield* service.upsert(yield* decodeInput(gated));
      const current = service.list().pipe(Effect.map(({ tasks }) => tasks[0]!));
      /** The task as subscribers see it once a gate with this result has kept the agent asleep. */
      const afterGate = Effect.fn(function* (
        result: Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessSpawnError>,
      ) {
        const { nextRunAt } = yield* current;
        yield* Ref.set(gate, result);
        yield* TestClock.adjust("66 seconds");
        yield* service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks[0]?.nextRunAt !== nextRunAt),
          Stream.runHead,
        );
        expect(yield* Deferred.isDone(launched)).toBe(false);
        const next = yield* current;
        expect(next.runCount).toBe(0);
        return next;
      });
      const report = (fields: Record<string, unknown>) =>
        Effect.succeed(gateOutput(`checking\n${mainReport(fields)}\n`));

      // A gate that has never reported is an ordinary gate.
      expect((yield* afterGate(yield* Ref.get(gate))).mainStatus).toBeUndefined();
      expect((yield* afterGate(report({ runUrl: "https://example.com/1" }))).mainStatus).toBe(
        undefined,
      );

      const green = yield* afterGate(report({}));
      expect(green.lastRunError).toBe("Gate script did not pass.");
      expect(green.mainStatus).toMatchObject(greenStatus);

      expect(
        (yield* afterGate(report({ ...red, failure: ` Server\u202e tests\n${"x".repeat(300)}` })))
          .mainStatus,
      ).toMatchObject({
        state: "red",
        redSince: "2026-11-01T07:40:00.000Z",
        failure: `Server tests ${"x".repeat(187)}`,
      });

      // Every way a gate can stop reporting retires the last result instead of leaving it current.
      for (const failed of [
        Effect.succeed(gateOutput("")),
        report({ state: "yellow" }),
        Effect.succeed({ ...gateOutput(mainReport({})), code: null, timedOut: true }),
        Effect.fail(spawnError),
      ]) {
        const before = (yield* afterGate(report({}))).mainStatus;
        expect(before).toMatchObject(greenStatus);
        const after = (yield* afterGate(failed)).mainStatus;
        expect(after).toMatchObject(unknownStatus);
        expect(after!.checkedAt > before!.checkedAt).toBe(true);
      }

      // Another script's result says nothing about this one.
      yield* afterGate(report({}));
      const edited = yield* service.upsert(
        yield* decodeInput({
          ...gated,
          id: task.id,
          commandId: "replace-gate",
          gateScript: "test -f ready",
        }),
      );
      expect(edited.task.mainStatus).toBeUndefined();
      expect((yield* current).mainStatus).toBeUndefined();

      yield* Ref.set(gate, Effect.succeed(gateOutput(mainReport(red), 0)));
      yield* TestClock.adjust("66 seconds");
      yield* Deferred.await(launched);
      expect((yield* current).mainStatus).toMatchObject({ state: "red" });
    }).pipe(Effect.provide(layer));
  }),
);
