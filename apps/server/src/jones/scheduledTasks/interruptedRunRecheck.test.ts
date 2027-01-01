// A one-time run a restart cut off, when the startup read of its command receipt fails.
import { assert, describe, it } from "@effect/vitest";
import { ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask, ScheduledTaskError } from "@t3tools/contracts/scheduledTask";
import { SqliteReaderAdmissionError } from "@t3tools/shared/jones/sqliteReaders/admissionFailure";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../../testkit/ScheduledTaskHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";

const RUN_AT = Date.parse("2026-09-09T12:00:00.000Z");
const STARTED_AT = RUN_AT + 1_000;
const TASK_ID = ScheduledTaskId.make("once-interrupted");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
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
