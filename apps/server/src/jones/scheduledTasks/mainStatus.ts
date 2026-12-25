import {
  MAIN_STATUS_FAILURE_MAX_LENGTH,
  MAIN_STATUS_REPORT_SCHEMA,
  MainStatusReport,
  ScheduledTaskMainStatus,
} from "@t3tools/contracts/jones/mainStatus";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";

const TABLE = "jones_scheduled_task_main_status";

const decodeReportLine = Schema.decodeUnknownOption(Schema.fromJsonString(MainStatusReport));
const decodeStatus = Schema.decodeUnknownOption(ScheduledTaskMainStatus);

interface MainStatusRow {
  readonly task_id: string;
  readonly gate_script: string;
  readonly repository: string;
  readonly branch: string;
  readonly state: string;
  readonly finished_at: string | null;
  readonly red_since: string | null;
  readonly failure: string | null;
  readonly run_url: string | null;
  readonly checked_at: string;
}

const utcIso = (value: string | null) =>
  value === null
    ? null
    : Option.getOrNull(Option.map(DateTime.make(value), (time) => DateTime.formatIso(time)));

/** One line of plain text: control and formatting characters could disguise what it says. */
function displayFailure(text: string | null): string | null {
  const plain = (text ?? "").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return plain === ""
    ? null
    : Array.from(plain).slice(0, MAIN_STATUS_FAILURE_MAX_LENGTH).join("").trim();
}

/** The first valid report line in a gate's output, normalized for storage. */
export function readMainStatusReport(stdout: string): Option.Option<MainStatusReport> {
  for (const line of stdout.split("\n")) {
    if (!line.includes(MAIN_STATUS_REPORT_SCHEMA)) continue;
    const decoded = decodeReportLine(line);
    if (Option.isNone(decoded)) continue;
    const report = decoded.value;
    return Option.some({
      ...report,
      finishedAt: utcIso(report.finishedAt),
      redSince: report.state === "red" ? utcIso(report.redSince) : null,
      failure: report.state === "green" ? null : displayFailure(report.failure),
    });
  }
  return Option.none();
}

/**
 * Keeps what a task's gate reports about its repository's `main`. Nothing here can fail or change
 * the gate's verdict: a storage problem is logged and the task goes on as before.
 */
export function makeScheduledTaskMainStatus(sql: SqlClient.SqlClient) {
  const hasTable = makeJonesTablePresence(sql);

  /** Pass null when the gate could not finish. */
  const record = Effect.fn("ScheduledTaskMainStatus.record")(
    function* (task: Pick<ScheduledTask, "id" | "gateScript">, stdout: string | null) {
      if (task.gateScript === undefined || !(yield* hasTable(TABLE))) return;
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const report = readMainStatusReport(stdout ?? "");
      if (Option.isNone(report)) {
        if (stdout?.includes(MAIN_STATUS_REPORT_SCHEMA)) {
          yield* Effect.logWarning("Ignored a gate script's invalid main status line", {
            taskId: task.id,
          });
        }
        // This gate reported before and now did not, so its last result says nothing about now.
        yield* sql`
          UPDATE jones_scheduled_task_main_status
          SET state = 'unknown', red_since = NULL, failure = NULL, checked_at = ${checkedAt}
          WHERE task_id = ${task.id}
        `;
        return;
      }
      const { repository, branch, state, finishedAt, redSince, failure, runUrl } = report.value;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT OR REPLACE INTO jones_scheduled_task_main_status ${sql.insert({
              task_id: task.id,
              gate_script: task.gateScript,
              repository,
              branch,
              state,
              finished_at: finishedAt,
              red_since: redSince,
              failure,
              run_url: runUrl,
              checked_at: checkedAt,
            })}
          `;
          // Task deletion is upstream's; this also drops the row if this task went away meanwhile.
          yield* sql`
            DELETE FROM jones_scheduled_task_main_status
            WHERE task_id NOT IN (SELECT task_id FROM scheduled_tasks)
          `;
        }),
      );
    },
    (effect, task) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not record a scheduled task's main status", {
            taskId: task.id,
            cause,
          }),
        ),
      ),
  );

  /** Adds each task's latest status. A status belongs to the gate that reported it. */
  const attach = Effect.fn("ScheduledTaskMainStatus.attach")(
    function* (tasks: ReadonlyArray<ScheduledTask>) {
      if (!tasks.some((task) => task.gateScript !== undefined)) return tasks;
      if (!(yield* hasTable(TABLE))) return tasks;
      const rows = yield* sql<MainStatusRow>`
        SELECT * FROM jones_scheduled_task_main_status
      `.pipe(NodeSqliteClient.readOnly);
      const byTask = new Map(rows.map((row) => [row.task_id, row]));
      return tasks.map((task): ScheduledTask => {
        const row = byTask.get(task.id);
        if (row === undefined || row.gate_script !== task.gateScript) return task;
        const mainStatus = decodeStatus({
          repository: row.repository,
          branch: row.branch,
          state: row.state,
          finishedAt: row.finished_at,
          redSince: row.red_since,
          failure: row.failure,
          runUrl: row.run_url,
          checkedAt: row.checked_at,
        });
        return Option.isSome(mainStatus) ? { ...task, mainStatus: mainStatus.value } : task;
      });
    },
    (effect, tasks) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not read scheduled tasks' main status", { cause }).pipe(
            Effect.as(tasks),
          ),
        ),
      ),
  );

  return { record, attach };
}
