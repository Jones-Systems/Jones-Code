import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

interface InterruptedRunRow {
  readonly task_id: string;
  readonly last_run_at: string | null;
}

interface HeldRun {
  /** The start of the interrupted run, so a newer run of the task is left alone. */
  readonly startedAt: string | null;
  /** The error to record once the run is settled. */
  readonly message: string;
}

/**
 * Interrupted runs that could not be settled yet: the read of their command receipts failed,
 * or the task was edited while they were being read. Such a row stays `running` with its
 * `next_run_at`, so its occurrence is neither spent nor sent, and the next scan looks again.
 * Kept in memory only, because a restart recovers every `running` row anyway.
 */
export const makeInterruptedRunRecheck = <Row extends InterruptedRunRow>(
  sql: SqlClient.SqlClient,
) => {
  let held = new Map<string, HeldRun>();
  // The runs the current pass took out of `held`; holding one of them again is not news.
  let retrying: ReadonlyMap<string, HeldRun> = held;

  const hold = (row: Row, message: string) =>
    Effect.suspend(() => {
      held.set(row.task_id, { startedAt: row.last_run_at, message });
      return retrying.get(row.task_id)?.startedAt === row.last_run_at
        ? Effect.void
        : Effect.logWarning("Could not settle an interrupted schedule task run; checking again", {
            taskId: row.task_id,
            lastRunAt: row.last_run_at,
          });
    });

  /**
   * Reads each held row again and recovers it from what is stored now, so a pause, edit, delete
   * or newer run made in between decides. `recover` holds the row again if it still cannot
   * tell. Returns whether any run was settled. Never fails: other schedules must still be scanned.
   */
  const recheckHeld = Effect.fn("JonesScheduledTasks.recheckInterruptedRuns")(
    function* <E, R>(recover: (row: Row, message: string) => Effect.Effect<void, E, R>) {
      const rows = yield* sql<Row>`
        SELECT * FROM scheduled_tasks
        WHERE last_run_status = 'running' AND task_id IN ${sql.in([...held.keys()])}
      `.pipe(NodeSqliteClient.readOnly);
      const tried = held;
      retrying = tried;
      held = new Map();
      let settled = false;
      for (const row of rows) {
        const run = tried.get(row.task_id);
        if (run === undefined || run.startedAt !== row.last_run_at) continue;
        yield* recover(row, run.message).pipe(Effect.catch(() => hold(row, run.message)));
        if (!held.has(row.task_id)) settled = true;
      }
      return settled;
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not recheck interrupted schedule task runs", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  return {
    hold,
    recheck: <E, R>(recover: (row: Row, message: string) => Effect.Effect<void, E, R>) =>
      Effect.suspend(() => (held.size === 0 ? Effect.succeed(false) : recheckHeld(recover))),
  };
};
