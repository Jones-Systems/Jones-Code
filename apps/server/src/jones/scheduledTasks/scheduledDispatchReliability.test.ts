/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Only the test-owned checkout alias is changed.
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { TimerPeerInput, type TimerInput } from "@t3tools/contracts/jones/bulletproofTimer";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ScheduledTaskUpsertInput,
  type ScheduledTask,
  type ScheduledTaskError,
} from "@t3tools/contracts/scheduledTask";
import { SqliteReaderAdmissionError } from "@t3tools/shared/jones/sqliteReaders/admissionFailure";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../../testkit/ScheduledTaskHarness.ts";
import * as Environment from "../../environment/ServerEnvironment.ts";
import * as Peers from "../../peer/PeerMcpClient.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as Fence from "../updates/UpdateAdmissionFence.ts";
import { exactIntent, ownedFixture } from "../workspaceRetirement/Conformance.testkit.ts";
import { nativeWorkloads } from "../workspaceRetirement/NativeConsumers.ts";
import * as Receipts from "../workspaceRetirement/Receipts.ts";
import { DueDispatchProbe, scanAndSettle } from "./dueDispatch.ts";
import * as Timers from "./timers/BulletproofTimers.ts";
import * as Delivery from "./timers/TimerDelivery.ts";
import { invalid, occurrenceKey } from "./timers/policy.ts";

type LaunchInput = ThreadLaunchService.ThreadLaunchInput;
type TaskService = ScheduledTaskService.ScheduledTaskService["Service"];

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const BASE = Date.parse("2026-07-01T09:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const launched = (title: string) => ({ threadId: `thread-${title}`, resumed: false }) as never;

interface ThreadRecordRequest {
  readonly fields: ReadonlyArray<string>;
  readonly options: unknown;
}

interface Harness {
  readonly service: TaskService;
  readonly launches: Ref.Ref<ReadonlyArray<LaunchInput>>;
  readonly sends: Ref.Ref<
    ReadonlyArray<{ readonly commandId: string; readonly messageId: string }>
  >;
  readonly recordRequests: Ref.Ref<ReadonlyArray<ThreadRecordRequest>>;
  readonly queueLookupFails: Ref.Ref<boolean>;
  /** One poll pass. It returns once the due work is claimed, not once that work finishes. */
  readonly scan: Effect.Effect<{
    readonly claimed: ReadonlyArray<string>;
    readonly settled: Queue.Queue<string>;
  }>;
}

const withService = <A, E>(
  config: {
    readonly launch: (
      input: LaunchInput,
    ) => Effect.Effect<never, ThreadLaunchService.ThreadLaunchError>;
    /** Runs when a scan has claimed its due work and before that work starts. */
    readonly onClaimed?: Effect.Effect<void>;
  },
  body: (harness: Harness) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const work = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const launches = yield* Ref.make<ReadonlyArray<LaunchInput>>([]);
    const sends = yield* Ref.make<ReadonlyArray<{ commandId: string; messageId: string }>>([]);
    const recordRequests = yield* Ref.make<ReadonlyArray<ThreadRecordRequest>>([]);
    const queueLookupFails = yield* Ref.make(false);
    const dependencies = Layer.mergeAll(
      NodeCrypto.layer,
      ManagedPolicy.layerTest(),
      // Capture the poll pass so the test drives each scan directly.
      Layer.mock(Scheduler.Scheduler)({
        register: (name, runDueWork) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof runDueWork>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(work, runDueWork.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
      }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: (input) =>
          Ref.update(launches, (all) => [...all, input]).pipe(Effect.andThen(config.launch(input))),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: (input) =>
          Ref.update(sends, (all) => [
            ...all,
            { commandId: input.commandId, messageId: input.messageId ?? "" },
          ]).pipe(Effect.as({} as never)),
        getThreadRecords: (_threadId, fields, options) =>
          Ref.update(recordRequests, (all) => [...all, { fields, options }]).pipe(
            Effect.andThen(Ref.get(queueLookupFails)),
            Effect.flatMap((fails) =>
              fails
                ? Effect.fail(new Error("The thread store is unavailable.") as never)
                : Effect.succeed({ runs: [], messages: [] } as never),
            ),
          ),
        getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
        getThreadShell: () =>
          Effect.succeed({
            projectId: "project-reliability",
            deletedAt: null,
            archivedAt: null,
          } as never),
      }),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    const scan = Effect.gen(function* () {
      const settled = yield* Queue.unbounded<string>();
      const claimed = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.flatten(Ref.get(work)).pipe(
        Effect.provideService(DueDispatchProbe, {
          claimed: (keys) =>
            Ref.update(claimed, (all) => [...all, ...keys]).pipe(
              Effect.andThen(config.onClaimed ?? Effect.void),
            ),
          settled: (key) => Queue.offer(settled, key).pipe(Effect.asVoid),
        }),
      );
      return { claimed: yield* Ref.get(claimed), settled };
    });
    return yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      return yield* body({ service, launches, sends, recordRequests, queueLookupFails, scan });
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(dependencies))));
  });

const upsert = (
  service: TaskService,
  title: string,
  schedule: ScheduledTask["schedule"],
  extra: Record<string, unknown> = {},
) =>
  Effect.gen(function* () {
    const { task } = yield* service.upsert(
      yield* decodeUpsertInput({
        title,
        prompt: `Run ${title}.`,
        enabled: true,
        schedule,
        projectId: "project-reliability",
        workspaceStrategy: { type: "root" },
        threadMode: "new_thread",
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        ...extra,
      }),
    );
    return task;
  });

const find = (service: TaskService, id: ScheduledTask["id"]) =>
  Effect.map(service.list(), ({ tasks }) => tasks.find((task) => task.id === id));

const every60s = { type: "interval", everyMs: 60_000 } as const;

describe("scheduled dispatch reliability", () => {
  it.effect("excludes a root-strategy schedule by its bound thread in both admission orders", () =>
    Effect.gen(function* () {
      const f = yield* Effect.acquireRelease(Effect.promise(ownedFixture), (fixture) =>
        Effect.promise(fixture.release),
      );
      const alias = f.base + "/scheduled";
      yield* Effect.promise(() => NodeFSP.symlink(f.worktree, alias));
      const sql = yield* SqlClient.SqlClient;
      for (const [id, worktreePath] of [
        ["bound", alias],
        ["other", f.repo],
      ] as const) {
        yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
          VALUES (${id},'project-reliability',${id},'codex','full-access','default',${iso(BASE)},${iso(BASE)},${JSON.stringify({ worktreePath })})`;
      }
      yield* withService(
        { launch: () => Effect.die("a saved task must not launch") },
        ({ service }) =>
          Effect.gen(function* () {
            const bound = { threadId: "bound", threadMode: "continue", creationSource: "mcp" };
            const task = yield* upsert(service, "First", every60s, bound);
            assert.deepEqual(task.workspaceStrategy, { type: "root" });
            assert.deepEqual((yield* nativeWorkloads(sql, f.worktree)).paths, [f.worktree]);
            yield* service.setEnabled({ id: task.id, enabled: false });
            yield* sql`INSERT INTO scheduled_task_webhook_pending
              (delivery_id,task_id,coalesce_key,due_at,task_json,request_json,delivery_ids_json)
              VALUES ('queued',${task.id},'queued',0,${JSON.stringify(task)},'{}','[]')`;
            assert.deepEqual((yield* nativeWorkloads(sql, f.worktree)).paths, [f.worktree]);
            yield* sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id='queued'`;
            const store = yield* Receipts.Receipts.pipe(Effect.provide(Receipts.layer));
            const intent = yield* Effect.promise(() => exactIntent(f.input));
            yield* store.begin(intent);
            assert.deepEqual((yield* nativeWorkloads(sql, f.worktree)).paths, []);
            const create = yield* upsert(service, "Conflict", every60s, bound).pipe(Effect.result);
            const enable = yield* service
              .setEnabled({ id: task.id, enabled: true })
              .pipe(Effect.result);
            assert.equal(create._tag, "Failure");
            assert.equal(enable._tag, "Failure");
            const missing = yield* upsert(service, "Unknown", every60s, {
              ...bound,
              threadId: "unresolved",
            }).pipe(Effect.result);
            assert.equal(missing._tag, "Failure");
            assert.equal((yield* find(service, task.id))?.enabled, false);
            const other = yield* upsert(service, "Other", every60s, {
              ...bound,
              threadId: "other",
            });
            assert.equal(other.enabled, true);
            assert.deepEqual((yield* nativeWorkloads(sql, f.worktree)).paths, []);
            assert.deepEqual((yield* nativeWorkloads(sql, f.repo)).paths, [f.repo]);
            yield* store.finish({ ...intent, state: "not_retired" });
            yield* service.setEnabled({ id: task.id, enabled: true });
            assert.deepEqual((yield* nativeWorkloads(sql, f.worktree)).paths, [f.worktree]);
          }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect.each(["gate first", "retirement first", "saved target"] as const)(
    "excludes a new-thread gate using an existing checkout alias (%s)",
    (order) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(BASE);
        const f = yield* Effect.acquireRelease(Effect.promise(ownedFixture), (fixture) =>
          Effect.promise(fixture.release),
        );
        const alias = f.base + "/scheduled";
        yield* Effect.promise(() => NodeFSP.symlink(f.worktree, alias));
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Receipts.Receipts.pipe(Effect.provide(Receipts.layer));
        const begin = store.begin(
          yield* Effect.promise(() => exactIntent(f.input, "retirement:test")),
        );
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const gates: Array<string | undefined> = [];
        const runner = ProcessRunner.ProcessRunner.of({
          run: ({ cwd }) =>
            Effect.gen(function* () {
              gates.push(cwd);
              yield* Deferred.succeed(started, undefined);
              if (order === "gate first") yield* Deferred.await(finish);
              return {
                code: ChildProcessSpawner.ExitCode(1),
                timedOut: false,
                stdout: "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        });
        yield* withService(
          { launch: () => Effect.die("a skipped gate must not launch") },
          ({ service, scan, launches }) =>
            Effect.gen(function* () {
              const binding = {
                workspaceStrategy: { type: "existing_worktree", worktreePath: alias + "/" },
                gateScript: "synthetic-only",
              };
              const task = yield* upsert(service, "Gate", every60s, binding);
              if (order === "saved target") {
                assert.deepEqual((yield* nativeWorkloads(sql, f.worktree)).paths, [f.worktree]);
                assert.deepEqual((yield* nativeWorkloads(sql, f.repo)).paths, []);
                yield* begin;
                assert.equal(
                  (yield* upsert(service, "Conflict", every60s, binding).pipe(Effect.result))._tag,
                  "Failure",
                );
                return;
              }
              yield* TestClock.adjust("61 seconds");
              if (order === "retirement first") yield* begin;
              const { claimed, settled } = yield* scan;
              assert.deepEqual(claimed, [task.id]);
              if (order === "gate first") {
                yield* Deferred.await(started);
                // A running gate outlives its schedule and the spelling used to launch it.
                yield* service.delete({ id: task.id });
                yield* Effect.promise(() => NodeFSP.unlink(alias));
                const result = yield* begin.pipe(Effect.result);
                yield* Deferred.succeed(finish, undefined);
                assert.equal(yield* Queue.take(settled), task.id);
                assert.equal(result._tag, "Failure");
                if (result._tag === "Failure") assert.equal(result.failure.reason, "live_duty");
                assert.deepEqual(gates, [f.worktree]);
                yield* begin;
              } else {
                assert.equal(yield* Queue.take(settled), task.id);
                assert.deepEqual(gates, []);
              }
              assert.deepEqual(yield* Ref.get(launches), []);
            }),
        ).pipe(Effect.provideService(ProcessRunner.ProcessRunner, runner));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("a stalled dispatch does not keep another due task from firing on time", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE);
      const stalledStarted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* withService(
        {
          launch: (input) =>
            input.title === "Stalled"
              ? Deferred.succeed(stalledStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(launched(input.title)),
                )
              : Effect.succeed(launched(input.title)),
        },
        ({ service, scan, launches }) =>
          Effect.gen(function* () {
            const stalled = yield* upsert(service, "Stalled", every60s);
            const ready = yield* upsert(service, "Ready", every60s);
            yield* TestClock.adjust("61 seconds");

            // The scan returns while "Stalled" is still in flight, so it holds no permit.
            const first = yield* scan;
            assert.deepEqual(first.claimed.toSorted(), [stalled.id, ready.id].toSorted());
            yield* Deferred.await(stalledStarted);

            // "Ready" finishes and is recorded without waiting for "Stalled".
            assert.equal(yield* Queue.take(first.settled), ready.id);
            assert.deepEqual((yield* Ref.get(launches)).map(({ title }) => title).toSorted(), [
              "Ready",
              "Stalled",
            ]);
            const readyRow = yield* find(service, ready.id);
            assert.equal(readyRow?.lastRunStatus, "succeeded");
            assert.equal(readyRow?.runCount, 1);
            assert.equal((yield* find(service, stalled.id))?.lastRunStatus, "running");

            // A later scan does not start the stalled task a second time.
            yield* TestClock.adjust("5 seconds");
            assert.deepEqual((yield* scan).claimed, []);
            assert.equal((yield* Ref.get(launches)).length, 2);

            yield* Deferred.succeed(release, undefined);
            assert.equal(yield* Queue.take(first.settled), stalled.id);
            const stalledRow = yield* find(service, stalled.id);
            assert.equal(stalledRow?.lastRunStatus, "succeeded");
            assert.equal(stalledRow?.runCount, 1);
          }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("abandons a dispatch that never returns after 90 seconds and names its stage", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE);
      const hung = yield* Ref.make(true);
      const hungStarted = yield* Deferred.make<void>();
      yield* withService(
        {
          launch: (input) =>
            Ref.get(hung).pipe(
              Effect.flatMap((isHung) =>
                isHung && input.title === "Hung"
                  ? Deferred.succeed(hungStarted, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.succeed(launched(input.title)),
              ),
            ),
        },
        ({ service, scan }) =>
          Effect.gen(function* () {
            const task = yield* upsert(service, "Hung", every60s);
            const other = yield* upsert(service, "Other", every60s);
            yield* TestClock.adjust("61 seconds");
            const { settled } = yield* scan;
            yield* Deferred.await(hungStarted);
            assert.equal(yield* Queue.take(settled), other.id);

            yield* TestClock.adjust("89 seconds");
            assert.equal((yield* find(service, task.id))?.lastRunStatus, "running");
            yield* TestClock.adjust("1 second");
            assert.equal(yield* Queue.take(settled), task.id);

            const row = yield* find(service, task.id);
            assert.equal(row?.lastRunStatus, "failed");
            assert.equal(
              row?.lastRunError,
              "The scheduled run was not dispatched within 90 seconds (stopped at thread-launch).",
            );
            // The occurrence was spent: the schedule moved on instead of staying `running`.
            assert.equal(row?.runCount, 1);
            assert.isTrue(Date.parse(row?.nextRunAt ?? "") > BASE + 61_000 + 90_000);

            // Its in-process reservation is gone, so the task can run again.
            yield* Ref.set(hung, false);
            const rerun = yield* service.runNow({ id: task.id });
            assert.equal(rerun.task.lastRunStatus, "succeeded");
          }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("recovers a row stuck running with no run behind it, and leaves a live run alone", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE);
      const busyStarted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* withService(
        {
          launch: (input) =>
            input.title === "Busy"
              ? Deferred.succeed(busyStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(launched(input.title)),
                )
              : Effect.succeed(launched(input.title)),
        },
        ({ service, scan }) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const orphan = yield* upsert(service, "Orphan", every60s);
            const busy = yield* upsert(service, "Busy", every60s);
            // A lost write left this row running with nothing in this process behind it.
            yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = ${iso(BASE)}
              WHERE task_id = ${orphan.id}`;
            // A manual run is not time-bounded, so it is a live run that is old enough to look stale.
            const manual = yield* service.runNow({ id: busy.id }).pipe(Effect.forkChild);
            yield* Deferred.await(busyStarted);

            yield* TestClock.adjust("4 minutes");
            yield* scan;
            assert.equal((yield* find(service, orphan.id))?.lastRunStatus, "running");

            yield* TestClock.adjust("1 minute");
            yield* scan;
            const recovered = yield* find(service, orphan.id);
            assert.equal(recovered?.lastRunStatus, "failed");
            assert.equal(
              recovered?.lastRunError,
              "The run did not finish and was released after being stuck in running.",
            );
            assert.equal(recovered?.runCount, 1);
            assert.isTrue(Date.parse(recovered?.nextRunAt ?? "") > BASE + 5 * 60_000);
            // The live run is reserved in this process, so it was not touched.
            assert.equal((yield* find(service, busy.id))?.lastRunStatus, "running");

            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(manual);
            assert.equal((yield* find(service, busy.id))?.lastRunStatus, "succeeded");
          }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("persists a failure before dispatch and backs off instead of failing every scan", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE);
      yield* withService(
        { launch: (input) => Effect.succeed(launched(input.title)) },
        ({ service, scan, sends, recordRequests, queueLookupFails }) =>
          Effect.gen(function* () {
            const bound = { threadId: "thread:bound", threadMode: "continue" };
            const recurring = yield* upsert(service, "Recurring", every60s, bound);
            const once = yield* upsert(
              service,
              "Once",
              { type: "once", runAt: iso(BASE + 30_000) },
              bound,
            );
            yield* Ref.set(queueLookupFails, true);
            yield* TestClock.adjust("61 seconds");

            const first = yield* scan;
            assert.deepEqual(first.claimed.toSorted(), [recurring.id, once.id].toSorted());
            yield* Queue.take(first.settled);
            yield* Queue.take(first.settled);
            const now = BASE + 61_000;

            const recurringRow = yield* find(service, recurring.id);
            assert.equal(recurringRow?.lastRunStatus, "failed");
            assert.include(
              recurringRow?.lastRunError ?? "",
              "Could not check queued schedule task runs.",
            );
            // No run happened, and the recurring task waits for its normal next run.
            assert.equal(recurringRow?.runCount, 0);
            assert.isTrue(Date.parse(recurringRow?.nextRunAt ?? "") > now);

            const onceRow = yield* find(service, once.id);
            assert.equal(onceRow?.lastRunStatus, "failed");
            assert.equal(onceRow?.runCount, 0);
            assert.equal(onceRow?.nextRunAt, iso(now + 60_000));

            // The next scans no longer find either task due, so nothing fails over and over.
            assert.deepEqual((yield* scan).claimed, []);
            assert.equal((yield* Ref.get(sends)).length, 0);

            // The queue lookup asks only for queued runs.
            const lookups = yield* Ref.get(recordRequests);
            assert.isAbove(lookups.length, 0);
            for (const lookup of lookups) {
              assert.deepEqual((lookup.options as { runStatuses?: unknown }).runStatuses, [
                "queued",
              ]);
            }

            // Once the store answers, the one-time task is retried after its 60 seconds and the
            // recurring task runs at its next interval.
            yield* Ref.set(queueLookupFails, false);
            yield* TestClock.adjust("59 seconds");
            assert.deepEqual((yield* scan).claimed, []);
            yield* TestClock.adjust("1 second");
            const retry = yield* scan;
            assert.deepEqual(retry.claimed.toSorted(), [once.id, recurring.id].toSorted());
            yield* Queue.take(retry.settled);
            yield* Queue.take(retry.settled);
            const retried = yield* find(service, once.id);
            assert.equal(retried?.lastRunStatus, "succeeded");
            assert.equal(retried?.runCount, 1);
            assert.equal(retried?.nextRunAt, null);
            assert.equal((yield* find(service, recurring.id))?.runCount, 1);
            assert.equal((yield* Ref.get(sends)).length, 2);
          }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "restores a timed run the update fence refuses and replays the same occurrence once admission reopens",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(BASE);
        const fence = yield* Fence.make;
        const ticket = yield* fence.raise("automatic");
        assert.isTrue(yield* ticket.handOff);
        const attempts = yield* Queue.unbounded<LaunchInput>();
        yield* withService(
          {
            launch: (input) =>
              Queue.offer(attempts, input).pipe(
                Effect.andThen(
                  Fence.holdScheduledDispatch(
                    Option.some(fence),
                    fence.admit([{ request: { type: "provider-turn.start" } }]).pipe(
                      Effect.mapError(
                        (cause) =>
                          new ThreadLaunchService.ThreadLaunchError({
                            operation: "dispatch-message",
                            commandId: input.commandId,
                            projectId: input.projectId,
                            cause,
                          }),
                      ),
                    ),
                  ),
                ),
                Effect.as(launched(input.title)),
              ),
          },
          ({ service, scan }) =>
            Effect.gen(function* () {
              const task = yield* upsert(service, "Fenced", every60s);
              yield* TestClock.adjust("61 seconds");
              const before = yield* find(service, task.id);
              const dueMs = Date.parse(before?.nextRunAt ?? "");

              // The scan settles at once: a timed run is refused, not parked until the update ends.
              const refused = yield* scan;
              assert.deepEqual(refused.claimed, [task.id]);
              yield* Queue.take(refused.settled);
              const first = yield* Queue.take(attempts);
              assert.equal(first.commandId, `scheduled-task:${task.id}:due:${dueMs}`);
              assert.equal(
                first.initialMessage?.messageId,
                `scheduled-task-message:${task.id}:due:${dueMs}`,
              );

              // Nothing was recorded: the occurrence is still pending, exactly as before.
              const after = yield* find(service, task.id);
              assert.deepEqual(
                {
                  status: after?.lastRunStatus,
                  at: after?.lastRunAt,
                  error: after?.lastRunError,
                  next: after?.nextRunAt,
                  count: after?.runCount,
                  updatedAt: after?.updatedAt,
                },
                {
                  status: before?.lastRunStatus,
                  at: before?.lastRunAt,
                  error: before?.lastRunError,
                  next: before?.nextRunAt,
                  count: before?.runCount,
                  updatedAt: before?.updatedAt,
                },
              );
              assert.equal(yield* Queue.size(attempts), 0);

              // Admission reopens; the next scan replays the occurrence under the same ids.
              yield* TestClock.adjust("5 seconds");
              assert.isTrue(yield* ticket.release);
              const retry = yield* scan;
              assert.deepEqual(retry.claimed, [task.id]);
              yield* Queue.take(retry.settled);
              const second = yield* Queue.take(attempts);
              assert.equal(second.commandId, first.commandId);
              assert.equal(second.initialMessage?.messageId, first.initialMessage?.messageId);
              const done = yield* find(service, task.id);
              assert.equal(done?.lastRunStatus, "succeeded");
              assert.equal(done?.runCount, 1);
              assert.isTrue(Date.parse(done?.nextRunAt ?? "") > dueMs);

              // A manual run keeps its own unique id.
              yield* service.runNow({ id: task.id });
              const manual = yield* Queue.take(attempts);
              assert.notInclude(manual.commandId, ":due:");
              assert.include(manual.commandId, ":manual");
            }),
        );
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("judges a fixed-time run by when its dispatch starts, not when it was listed", () =>
    Effect.gen(function* () {
      const at = (hour: number, minute = 0, day = 1) =>
        DateTime.makeZonedUnsafe(
          { year: 2026, month: 7, day, hour, minute, second: 0, millisecond: 0 },
          { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
        );
      yield* TestClock.setTime(DateTime.toEpochMillis(at(8)));
      yield* withService(
        {
          launch: (input) => Effect.succeed(launched(input.title)),
          // The dispatch waits long enough that the slot is past its grace when it starts.
          onClaimed: TestClock.adjust("11 minutes"),
        },
        ({ service, scan, launches }) =>
          Effect.gen(function* () {
            const task = yield* upsert(service, "Morning", {
              type: "fixed_time",
              timeOfDay: "09:00",
            });
            // Five minutes late is inside the grace when the scan lists it.
            yield* TestClock.setTime(DateTime.toEpochMillis(at(9, 5)));
            const { claimed, settled } = yield* scan;
            assert.deepEqual(claimed, [task.id]);
            yield* Queue.take(settled);

            assert.equal((yield* Ref.get(launches)).length, 0);
            const row = yield* find(service, task.id);
            assert.equal(row?.lastRunStatus, "failed");
            assert.equal(row?.runCount, 0);
            assert.equal(
              row?.lastRunError,
              `Missed a scheduled run: it was 16 minutes past its ${DateTime.formatIso(
                DateTime.toUtc(at(9, 0)),
              )} start time when it was due to be dispatched, beyond the 10 minutes allowed.`,
            );
            assert.notInclude(row?.lastRunError ?? "", "not running");
            assert.equal(row?.nextRunAt, DateTime.formatIso(DateTime.toUtc(at(9, 0, 2))));
          }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});

describe("bulletproof timer dispatch across linked environments", () => {
  const decodePeer = Schema.decodeUnknownEffect(TimerPeerInput);
  const hosts = [
    EnvironmentId.make("A"),
    EnvironmentId.make("B"),
    EnvironmentId.make("C"),
  ] as const;
  const owner = ThreadId.make("origin-thread");
  const jobKey = "test-bulletproof-watch";
  const due = 100_000;
  const schedule = {
    runAt: iso(due),
    prompt: "Report once",
    members: hosts.map((environmentId) => ({
      environmentId,
      projectId: ProjectId.make("project-" + environmentId),
      instanceId: ProviderInstanceId.make("provider-" + environmentId),
      model: "test",
    })),
  };
  const arm = { action: "arm", jobKey, revision: 1, schedule } satisfies TimerInput;

  // Three independent service scopes and migrated databases. Only the network and providers
  // are synthetic. Rebuild the timer layer over the same database to model a process restart.
  const fleet = Effect.gen(function* () {
    const nodes = new Map<EnvironmentId, Timers.BulletproofTimers["Service"]>();
    const dbs = new Map<EnvironmentId, SqlClient.SqlClient>();
    const offline = new Set<EnvironmentId>();
    const noAgent = new Set<EnvironmentId>();
    const onInspect = new Map<EnvironmentId, Effect.Effect<void>>();
    const fired: string[] = [];
    const notices: string[] = [];
    const restart = Effect.fn("test.restart")(function* (id: EnvironmentId) {
      const sql =
        dbs.get(id) ??
        Context.get(yield* Layer.build(SqlitePersistence.layerMemory), SqlClient.SqlClient);
      dbs.set(id, sql);
      const deps = Layer.mergeAll(
        Layer.succeed(SqlClient.SqlClient, sql),
        Layer.succeed(Environment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(id),
        }),
        Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        Layer.succeed(Peers.PeerMcpClient, {
          call: (input) =>
            Effect.gen(function* () {
              const other = nodes.get(input.environmentId);
              if (offline.has(input.environmentId) || offline.has(id) || !other)
                return yield* invalid("Disconnected.");
              const request = yield* decodePeer(input.arguments).pipe(Effect.orDie);
              if (request.action === "inspect")
                yield* onInspect.get(input.environmentId) ?? Effect.void;
              return (yield* other.peer(request)) as never;
            }),
        }),
        Layer.succeed(Delivery.TimerDelivery, {
          lineage: () => Effect.undefined,
          validate: () => Effect.void,
          notify: (_job, _due, text) =>
            Effect.sync(() => {
              notices.push(text);
            }),
          dispatch: (job, here, slot) =>
            Effect.gen(function* () {
              const key = occurrenceKey(job, slot);
              const at = iso(yield* Clock.currentTimeMillis);
              const thread = job.schedule.target?.threadId ?? "launched-" + key;
              const instance = "provider-" + id;
              const state = noAgent.has(id) ? "failed" : "completed";
              yield* sql`INSERT INTO orchestration_v2_projection_messages
            (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
            VALUES (${key},${thread},${key},'user',0,${at},${at},'{}')`;
              yield* sql`INSERT INTO orchestration_v2_projection_runs
            (run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
            VALUES (${key},${thread},1,'test',${instance},${state},${at},'{}')`;
              yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
            (attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_instance_id,provider_thread_id,status,payload_json)
            VALUES (${key},${thread},${key},1,${key},'test',${instance},${key},${state},'{}')`;
              yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
            (provider_turn_id,thread_id,provider_thread_id,node_id,run_attempt_id,ordinal,status,started_at,payload_json)
            VALUES (${key},${thread},${key},${key},${key},1,${state},${at},'{}')`;
              if (noAgent.has(id))
                yield* sql`INSERT INTO orchestration_v2_projection_turn_items
              (turn_item_id, thread_id, run_id, provider_turn_id, ordinal, type, status, updated_at, payload_json)
              VALUES (${key},${thread},${key},${key},1,'assistant_message','failed',${at},'{"text":""}')`;
              fired.push(here);
            }),
        }),
      );
      const services = yield* Layer.build(Timers.layer.pipe(Layer.provide(deps)));
      nodes.set(id, Context.get(services, Timers.BulletproofTimers));
    });
    for (const id of hosts) yield* restart(id);
    const node = (i: number) => nodes.get(hosts[i]!)!;
    const tick = (i: number, at: number) =>
      TestClock.setTime(at).pipe(Effect.andThen(scanAndSettle(node(i).scan)));
    const request = (input: TimerInput) => node(0).request(owner, input);
    return { restart, node, tick, request, offline, noAgent, fired, notices, onInspect };
  });

  it.effect("retains a slot when the clock rolls back during a peer check", () =>
    Effect.gen(function* () {
      const f = yield* fleet;
      yield* f.request(arm);
      f.onInspect.set(hosts[1], TestClock.setTime(due - 1));
      yield* f.tick(0, due);
      assert.deepEqual(f.fired, []);
      f.onInspect.clear();
      yield* f.tick(0, due);
      assert.deepEqual(f.fired, ["A"]);
    }),
  );

  it.effect(
    "reads back UTC offsets, recovers before due and suppresses repeat scans and reachable backups",
    () =>
      Effect.gen(function* () {
        const f = yield* fleet;
        const armed = yield* f.request(arm);
        assert.equal(armed.armed, 3);
        assert.deepEqual(
          armed.replicas.map((r) => r.nextRunAt),
          [iso(due), iso(due + 20000), iso(due + 40000)],
        );
        yield* f.tick(0, due - 1);
        yield* f.restart(hosts[0]);
        assert.deepEqual(f.fired, []);
        yield* f.tick(0, due);
        yield* f.tick(0, due + 1);
        yield* f.tick(1, due + 20000);
        yield* f.tick(2, due + 40000);
        assert.deepEqual(f.fired, ["A"]);
        const status = yield* f.request({ action: "status", jobKey });
        assert.equal(status.replicas[0]?.evidence?.startedAt, iso(due));
        assert.equal(status.replicas[0]?.evidence?.instanceId, "provider-A");
        assert.equal((yield* f.request(arm)).armed, 0);
      }),
  );

  it.effect.each([1, 2] as const)("the first surviving host fires with %i down", (down) =>
    Effect.gen(function* () {
      const f = yield* fleet;
      yield* f.request(arm);
      for (const host of hosts.slice(0, down)) f.offline.add(host);
      for (let i = down; i < 3; i++) yield* f.tick(i, due + i * 20000);
      assert.deepEqual(f.fired, [hosts[down]!]);
    }),
  );

  it.effect(
    "fails over a provider failure even with an accepted message and a turn timestamp",
    () =>
      Effect.gen(function* () {
        const f = yield* fleet;
        yield* f.request(arm);
        f.noAgent.add(hosts[0]);
        yield* f.tick(0, due);
        yield* f.tick(1, due + 20000);
        yield* f.tick(2, due + 40000);
        assert.deepEqual(f.fired, ["A", "B"]);
        const { replicas } = yield* f.request({ action: "status", jobKey });
        assert.isNull(replicas[0]?.evidence?.startedAt);
        assert.equal(replicas[1]?.evidence?.instanceId, "provider-B");
      }),
  );

  it.effect("favors a duplicate across a partition and suppresses a third after reconnection", () =>
    Effect.gen(function* () {
      const f = yield* fleet;
      yield* f.request(arm);
      yield* f.tick(0, due);
      f.offline.add(hosts[0]);
      yield* f.tick(1, due + 20000);
      f.offline.clear();
      yield* f.tick(2, due + 40000);
      assert.deepEqual(f.fired, ["A", "B"]);
    }),
  );

  it.effect("deduplicates concurrent delivery at the existing thread's host", () =>
    Effect.gen(function* () {
      const f = yield* fleet;
      yield* f.request({
        ...arm,
        schedule: {
          ...schedule,
          target: { environmentId: hosts[2], threadId: ThreadId.make("destination") },
        },
      });
      yield* TestClock.setTime(due);
      const deliver = f
        .node(2)
        .peer({ action: "deliver", revision: 1, jobKey, occurrence: iso(due) });
      const reports = yield* Effect.all([deliver, deliver], { concurrency: 2 });
      assert.deepEqual(f.fired, ["C"]);
      assert.equal(reports[1].evidence?.threadId, "destination");
    }),
  );

  it.effect(
    "reconciles a partial arm, revision change and cancellation missed offline, even after restart",
    () =>
      Effect.gen(function* () {
        const f = yield* fleet;
        f.offline.add(hosts[2]);
        assert.equal((yield* f.request(arm)).armed, 2);
        f.offline.clear();
        yield* f.tick(0, 61000);
        assert.equal((yield* f.request({ action: "status", jobKey })).armed, 3);
        const old = (yield* f.node(2).peer({ action: "inspect", jobKey })).definition!;
        yield* f.request({ ...arm, revision: 2, schedule: { ...schedule, runAt: iso(200000) } });
        f.offline.add(hosts[2]);
        const cancel = yield* f.request({ action: "cancel", jobKey, revision: 3 });
        assert.equal(cancel.replicas[2]?.state, "unreachable");
        f.offline.clear();
        yield* f.restart(hosts[2]);
        yield* f.tick(2, 240000);
        assert.isTrue((yield* f.node(2).peer({ action: "inspect", jobKey })).definition?.cancelled);
        assert.isTrue(
          yield* Effect.isFailure(f.node(2).peer({ action: "replicate", jobKey, definition: old })),
        );
        assert.deepEqual(f.fired, []);
      }),
  );

  it.effect(
    "skips expired work, notifies once, preserves interval phase and resists backward jumps",
    () =>
      Effect.gen(function* () {
        const f = yield* fleet;
        yield* f.request({ ...arm, schedule: { ...schedule, everyMs: 120000 } });
        yield* f.tick(0, due + 91000);
        yield* f.tick(0, due + 95000);
        assert.equal(f.notices.length, 1);
        assert.deepEqual(f.fired, []);
        yield* f.tick(0, due + 120000);
        yield* f.tick(0, due);
        assert.deepEqual(f.fired, ["A"]);
        assert.equal(
          (yield* f.node(0).peer({ action: "inspect", jobKey })).nextRunAt,
          iso(due + 240000),
        );
      }),
  );
});

// A one-time run a restart cut off, when the startup read of its command receipt fails.
const RUN_AT = Date.parse("2026-09-09T12:00:00.000Z");
const STARTED_AT = RUN_AT + 1_000;
const TASK_ID = ScheduledTaskId.make("once-interrupted");
const once = (ms: number) => ({ type: "once", runAt: iso(ms) }) as const;

type BeforeRead = Effect.Effect<void, SqlError.SqlError | ScheduledTaskError>;

const failedRead = new SqlError.SqlError({
  reason: SqlError.classifySqliteError(
    new SqliteReaderAdmissionError({ reason: "queue-timeout" }),
    {
      message: "SQLite reader admission failed",
      operation: "acquire",
    },
  ),
});

const insertTask = (
  sql: SqlClient.SqlClient,
  row: { id: string; schedule: ScheduledTask["schedule"]; status: string; startedAt?: number },
) =>
  sql`INSERT INTO scheduled_tasks ${sql.insert({
    task_id: row.id,
    title: row.id,
    prompt: `Run ${row.id}`,
    enabled: 1,
    schedule_json: JSON.stringify(row.schedule),
    project_id: "project:test",
    thread_id: null,
    workspace_strategy_json: '{"type":"root"}',
    model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_by: "user",
    creation_source: "web",
    created_at: iso(RUN_AT - 60_000),
    updated_at: iso(row.startedAt ?? RUN_AT - 60_000),
    next_run_at: iso(RUN_AT),
    last_run_at: row.startedAt === undefined ? null : iso(row.startedAt),
    last_run_status: row.status,
    last_run_error: null,
    run_count: 0,
  })}`;

/** The same database, running `before` ahead of each read of the interrupted run's receipt. */
const interceptReceiptRead = (sql: SqlClient.SqlClient, before: BeforeRead): SqlClient.SqlClient =>
  new Proxy(sql, {
    apply: (target, self, args: [TemplateStringsArray, ...Array<unknown>]) => {
      const statement: Effect.Effect<unknown, SqlError.SqlError> = Reflect.apply(
        target,
        self,
        args,
      );
      return args[0].raw?.[0]?.includes("SELECT command_id FROM orchestration_command_receipts")
        ? Effect.andThen(before, statement)
        : statement;
    },
  });

/** Restarts into a failing receipt read, and hands over once two scans have gone by. */
const withUnreadReceipt = <A, E>(
  options: { readonly accepted: boolean },
  body: (harness: {
    readonly sql: SqlClient.SqlClient;
    readonly service: ScheduledTaskService.ScheduledTaskService["Service"];
    readonly launches: Effect.Effect<ReadonlyArray<string>>;
    readonly find: Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    /** What the next receipt reads do first; a failure fails the read. */
    readonly beforeRead: (effect: BeforeRead) => Effect.Effect<void>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* insertTask(sql, {
      id: TASK_ID,
      schedule: once(RUN_AT),
      status: "running",
      startedAt: STARTED_AT,
    });
    yield* insertTask(sql, { id: "healthy", schedule: once(RUN_AT), status: "never" });
    if (options.accepted) {
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
        VALUES (${`scheduled-task:${TASK_ID}:due:${RUN_AT}`}, 'thread', 'thread:once',
          'thread.launch', ${iso(STARTED_AT)}, 1, 'accepted', NULL)
      `;
    }
    yield* TestClock.setTime(STARTED_AT + 60_000);
    const launched = yield* Ref.make<ReadonlyArray<string>>([]);
    const before = yield* Ref.make<BeforeRead>(Effect.fail(failedRead));
    const context = yield* Layer.build(
      makeScheduledTaskServiceLayer({
        sql: interceptReceiptRead(sql, Effect.flatten(Ref.get(before))),
        decorateLaunch: (real) => ({
          ...real,
          launch: (input) =>
            Ref.update(launched, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
              Effect.as(makeStubLaunchResult(ThreadId.make(`thread:${input.title}`), input)),
            ),
        }),
      }),
    );
    const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);
    const find = service.find(TASK_ID);
    yield* TestClock.adjust("6 seconds");

    // Nothing is known yet: not sent, not spent, and no other schedule is kept waiting.
    assert.deepEqual(yield* Ref.get(launched), ["Run healthy"]);
    const pending = yield* find;
    assert.equal(pending?.lastRunStatus, "running");
    assert.equal(pending?.nextRunAt, iso(RUN_AT));
    assert.equal(pending?.runCount, 0);

    return yield* body({
      sql,
      service,
      launches: Ref.get(launched).pipe(
        Effect.map((all) => all.filter((prompt) => prompt !== "Run healthy")),
      ),
      find,
      beforeRead: (effect) => Ref.set(before, effect),
    });
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory));

describe("a one-time run whose receipt could not be read after a restart", () => {
  it.effect("runs once when the receipt turns out to be absent", () =>
    withUnreadReceipt({ accepted: false }, ({ launches, find, beforeRead }) =>
      Effect.gen(function* () {
        yield* beforeRead(Effect.void);
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* launches, [`Run ${TASK_ID}`]);
        yield* TestClock.adjust("10 minutes");
        assert.deepEqual(yield* launches, [`Run ${TASK_ID}`]);
        const task = yield* find;
        assert.equal(task?.nextRunAt, null);
        assert.equal(task?.runCount, 1);
      }),
    ),
  );

  it.effect("is not sent again when the receipt turns out to be accepted", () =>
    withUnreadReceipt({ accepted: true }, ({ launches, find, beforeRead }) =>
      Effect.gen(function* () {
        yield* beforeRead(Effect.void);
        yield* TestClock.adjust("5 seconds");
        const task = yield* find;
        assert.notEqual(task?.lastRunStatus, "running");
        assert.equal(task?.nextRunAt, null);
        assert.equal(task?.runCount, 1);
        yield* TestClock.adjust("10 minutes");
        assert.deepEqual(yield* launches, []);
      }),
    ),
  );

  it.effect("stays pending for as long as the read fails", () =>
    withUnreadReceipt({ accepted: false }, ({ launches, find, beforeRead }) =>
      Effect.gen(function* () {
        // Long enough for the sweep of stale running rows to look at it too.
        yield* TestClock.adjust("10 minutes");
        assert.deepEqual(yield* launches, []);
        assert.equal((yield* find)?.nextRunAt, iso(RUN_AT));
        yield* beforeRead(Effect.void);
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* launches, [`Run ${TASK_ID}`]);
      }),
    ),
  );

  it.effect.each(["pause", "delete", "reschedule"] as const)(
    "respects a %s made before the next check",
    (change) =>
      withUnreadReceipt({ accepted: false }, ({ service, launches, find, beforeRead }) =>
        Effect.gen(function* () {
          const later = STARTED_AT + 60 * 60_000;
          if (change === "pause") yield* service.setEnabled({ id: TASK_ID, enabled: false });
          else if (change === "delete") yield* service.delete({ id: TASK_ID });
          else yield* reschedule(service, later);
          yield* beforeRead(Effect.void);
          yield* TestClock.adjust("10 minutes");
          assert.deepEqual(yield* launches, []);
          const task = yield* find;
          if (change === "delete") return assert.isNull(task);
          assert.equal(task?.lastRunStatus, "failed");
          assert.equal(task?.nextRunAt, change === "pause" ? null : iso(later));
          // The moved occurrence is a new one and still runs.
          yield* TestClock.adjust("1 hour");
          assert.deepEqual(yield* launches, change === "pause" ? [] : [`Run ${TASK_ID}`]);
        }),
      ),
  );

  it.effect.each(["pause", "reschedule"] as const)(
    "respects a %s that lands while the receipt is being read",
    (change) =>
      withUnreadReceipt({ accepted: false }, ({ service, launches, find, beforeRead }) =>
        Effect.gen(function* () {
          const later = STARTED_AT + 60 * 60_000;
          yield* beforeRead(
            beforeRead(Effect.void).pipe(
              Effect.andThen(
                change === "pause"
                  ? service.setEnabled({ id: TASK_ID, enabled: false })
                  : reschedule(service, later),
              ),
            ),
          );
          yield* TestClock.adjust("10 minutes");
          assert.deepEqual(yield* launches, []);
          const task = yield* find;
          assert.equal(task?.lastRunStatus, "failed");
          assert.equal(task?.nextRunAt, change === "pause" ? null : iso(later));
        }),
      ),
  );

  it.effect("sends the prompt as edited before the next check", () =>
    withUnreadReceipt({ accepted: false }, ({ service, launches, beforeRead }) =>
      Effect.gen(function* () {
        yield* reschedule(service, RUN_AT, "Edited prompt");
        yield* beforeRead(Effect.void);
        yield* TestClock.adjust("10 minutes");
        assert.deepEqual(yield* launches, ["Edited prompt"]);
      }),
    ),
  );

  it.effect("leaves a Run now made before the next check as the only send", () =>
    withUnreadReceipt({ accepted: false }, ({ service, launches, find, beforeRead }) =>
      Effect.gen(function* () {
        yield* service.runNow({ id: TASK_ID });
        yield* beforeRead(Effect.void);
        yield* TestClock.adjust("10 minutes");
        assert.deepEqual(yield* launches, [`Run ${TASK_ID}`]);
        assert.equal((yield* find)?.nextRunAt, null);
      }),
    ),
  );
});

const reschedule = (
  service: ScheduledTaskService.ScheduledTaskService["Service"],
  runAt: number,
  prompt = `Run ${TASK_ID}`,
) =>
  Effect.gen(function* () {
    const task = yield* service.find(TASK_ID);
    if (task === null) return yield* Effect.die("the task is missing");
    yield* service.upsert({
      id: task.id,
      requireExisting: true,
      title: task.title,
      prompt,
      enabled: true,
      schedule: once(runAt),
      projectId: task.projectId,
      threadId: task.threadId,
      workspaceStrategy: task.workspaceStrategy,
      modelSelection: task.modelSelection,
      runtimeMode: task.runtimeMode,
      interactionMode: task.interactionMode,
    });
  });
