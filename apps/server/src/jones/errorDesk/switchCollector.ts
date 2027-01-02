import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import { isDeskThread } from "./provenance.ts";
import { classifyRefusal, COLLECTED_COMMANDS, type Refusal } from "./refusals.ts";
import { beganRun } from "./startEvidence.ts";
import type { ErrorDeskStore, Installed } from "./store.ts";

/** A switch or launch that works within this long of failing was not a fault. */
const RETRY_WAIT = Duration.minutes(10);
/** Receipts read in one query, and the most queries in one pass. */
const WINDOW_RECEIPTS = 2_000;
const MAX_WINDOWS = 25;

interface Cursor {
  readonly receipt_command_id: string | null;
  readonly steps_through: string;
}

interface RefusedReceipt {
  readonly position: number;
  readonly command_id: string;
  readonly thread_id: string;
  readonly command_type: string;
  readonly refused_at: string;
  readonly error: string | null;
}

interface UnfinishedStep {
  readonly switch_command_id: string;
  readonly thread_id: string;
  readonly origin_run_id: string;
  readonly status: string;
  readonly updated_at: string;
  readonly refused: number;
}

/** Exported so a test can check that judging one refusal uses indexes only. */
export const REFUSAL_CONTEXT_SQL = `
  SELECT
    EXISTS (
      SELECT 1 FROM jones_codex_failover_steps step WHERE step.continue_command_id = ?1
    ) AS failover,
    EXISTS (
      SELECT 1 FROM orchestration_command_receipts later
      WHERE later.aggregate_kind = 'thread' AND later.aggregate_id = ?2
        AND later.command_type = ?3 AND later.status = 'accepted'
        AND later.accepted_at >= ?4 AND later.accepted_at <= ?5
    ) AS recovered
`;

// A failover leaves the thread alone when a person stopped it, closed it or carried on there.
const UNFINISHED_STEPS_SQL = `
  SELECT step.switch_command_id, step.thread_id, step.origin_run_id, step.status, step.updated_at,
    EXISTS (
      SELECT 1 FROM orchestration_command_receipts receipt
      WHERE receipt.command_id = step.continue_command_id AND receipt.status = 'rejected'
    ) AS refused
  FROM jones_codex_failover_steps step
  JOIN orchestration_v2_projection_threads thread ON thread.thread_id = step.thread_id
  WHERE step.status IN ('switched', 'abandoned')
    AND step.updated_at > ?1 AND step.updated_at <= ?2
    AND thread.deleted_at IS NULL AND thread.archived_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items stop
      WHERE stop.thread_id = step.thread_id AND stop.run_id = step.origin_run_id
        AND stop.type = 'run_interrupt_request'
    )
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs later
      WHERE later.thread_id = step.thread_id AND later.run_id <> step.origin_run_id
        AND json_extract(later.payload_json, '$.startedAt') >= step.created_at
        AND (+later.status IN ('running', 'waiting') OR ${beganRun("later")})
    )
  ORDER BY step.updated_at
`;

/**
 * Reads refused switches, refused launches and unfinished Codex failovers from records the app
 * already keeps. A switch that worked leaves nothing here, with or without a message after it.
 */
export const makeSwitchCollector = (
  sql: SqlClient.SqlClient,
  store: Pick<ErrorDeskStore, "record">,
  installed: Installed,
) => {
  const cursor = sql<Cursor>`SELECT receipt_command_id, steps_through
    FROM jones_error_desk_switch_cursor WHERE id = 1`.pipe(Effect.map((rows) => rows[0]));
  // Compacting the database can renumber rows, so the saved place is a command and not a number.
  const newest = (through: number) =>
    sql<{ readonly position: number; readonly command_id: string }>`
      SELECT rowid AS position, command_id FROM orchestration_command_receipts
      WHERE rowid <= ${through} ORDER BY rowid DESC LIMIT 1`.pipe(Effect.map((rows) => rows[0]));

  const record = Effect.fn("ErrorDesk.recordSwitch")(function* (
    fault: Omit<Refusal, "passing">,
    from: {
      readonly operationId: string;
      readonly threadId: string;
      readonly runId: string | null;
      readonly occurredAt: string;
    },
  ) {
    if (yield* isDeskThread(sql, from.threadId)) return;
    yield* store.record({
      ...installed,
      source: fault.source,
      subsystem: fault.subsystem,
      stage: fault.stage,
      code: fault.code,
      driverOrPlatform: fault.driverOrPlatform,
      verdict: fault.verdict,
      // A refused send never reached a provider. The other failures carried no prompt.
      deliveryCertainty: fault.source === "thread_start" ? "confirmed_unsent" : null,
      summary: null,
      ...from,
    });
  });

  const judge = Effect.fn("ErrorDesk.judgeRefusal")(function* (
    receipt: RefusedReceipt,
    refusal: Refusal,
  ) {
    const retryUntil = DateTime.formatIso(
      DateTime.addDuration(DateTime.makeUnsafe(receipt.refused_at), RETRY_WAIT),
    );
    const [context] = yield* sql
      .unsafe<{ readonly failover: number; readonly recovered: number }>(REFUSAL_CONTEXT_SQL, [
        receipt.command_id,
        receipt.thread_id,
        receipt.command_type,
        receipt.refused_at,
        retryUntil,
      ])
      .pipe(NodeSqliteClient.readOnly);
    // A refused failover is counted once, from its own record.
    if (context!.failover === 1 || (refusal.passing && context!.recovered === 1)) return;
    yield* record(refusal, {
      operationId: receipt.command_id,
      threadId: receipt.thread_id,
      runId: null,
      occurredAt: receipt.refused_at,
    });
  });

  /** Reads one window after `after`. Returns where it ended, or undefined when caught up. */
  const collectWindow = Effect.fn("ErrorDesk.collectRefusals")(function* (after: number) {
    const head = (yield* newest(Number.MAX_SAFE_INTEGER))?.position ?? 0;
    const through = Math.min(after + WINDOW_RECEIPTS, head);
    if (through <= after) return undefined;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const judgeable = DateTime.formatIso(DateTime.subtractDuration(now, RETRY_WAIT));
    const receipts = yield* sql<RefusedReceipt>`
      SELECT rowid AS position, command_id, aggregate_id AS thread_id, command_type,
        accepted_at AS refused_at, error
      FROM orchestration_command_receipts
      WHERE rowid > ${after} AND rowid <= ${through}
        AND status = 'rejected' AND aggregate_kind = 'thread'
        AND command_type IN ${sql.in(COLLECTED_COMMANDS)}
      ORDER BY rowid`.pipe(NodeSqliteClient.readOnly);
    let reached = through;
    for (const receipt of receipts) {
      const refusal = classifyRefusal(receipt.command_type, receipt.error);
      if (refusal === null || Option.isNone(DateTime.make(receipt.refused_at))) continue;
      // A time ahead of the clock cannot be waited for.
      if (receipt.refused_at > judgeable && receipt.refused_at <= nowIso) {
        reached = receipt.position - 1;
        break;
      }
      yield* judge(receipt, refusal);
    }
    const last = reached > after ? yield* newest(reached) : undefined;
    if (last !== undefined)
      yield* sql`UPDATE jones_error_desk_switch_cursor SET receipt_command_id = ${last.command_id}
        WHERE id = 1`;
    return reached === through ? through : undefined;
  });

  const collectFailovers = Effect.fn("ErrorDesk.collectFailovers")(function* (since: string) {
    const judgeable = DateTime.formatIso(
      DateTime.subtractDuration(yield* DateTime.now, RETRY_WAIT),
    );
    if (judgeable <= since) return;
    const steps = yield* sql
      .unsafe<UnfinishedStep>(UNFINISHED_STEPS_SQL, [since, judgeable])
      .pipe(NodeSqliteClient.readOnly);
    for (const step of steps)
      yield* record(
        {
          source: "provider_switch",
          subsystem: "codex_failover",
          stage: "continue_after_switch",
          driverOrPlatform: "codex",
          ...(step.status === "switched"
            ? { code: "switch_never_continued", verdict: "fault" }
            : step.refused === 1
              ? { code: "continuation_refused", verdict: "fault" }
              : // A restart also abandons a step whose thread has moved on since.
                { code: "continuation_abandoned", verdict: "unknown" }),
        },
        {
          // One failover counts once, even when a stuck step is abandoned later.
          operationId: step.switch_command_id,
          threadId: step.thread_id,
          runId: step.origin_run_id,
          occurredAt: step.updated_at,
        },
      );
    yield* sql`UPDATE jones_error_desk_switch_cursor SET steps_through = ${judgeable} WHERE id = 1`;
  });

  return {
    collect: Effect.fn("ErrorDesk.collectSwitches")(function* () {
      const saved = yield* cursor;
      const head = yield* newest(Number.MAX_SAFE_INTEGER);
      if (saved === undefined) {
        // The first pass only marks the present: earlier history is never read.
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`INSERT INTO jones_error_desk_switch_cursor ${sql.insert({
          id: 1,
          receipt_command_id: head?.command_id ?? null,
          steps_through: now,
        })}`;
        return;
      }
      yield* collectFailovers(saved.steps_through);
      const [place] = yield* sql<{ readonly position: number }>`
        SELECT rowid AS position FROM orchestration_command_receipts
        WHERE command_id = ${saved.receipt_command_id}`;
      // Nothing had been refused or accepted yet, or the receipt read last is gone.
      let after: number | undefined =
        place?.position ?? (saved.receipt_command_id === null ? 0 : (head?.position ?? 0));
      if (place === undefined && saved.receipt_command_id !== null)
        yield* sql`UPDATE jones_error_desk_switch_cursor
          SET receipt_command_id = ${head?.command_id ?? null} WHERE id = 1`;
      for (let window = 0; window < MAX_WINDOWS && after !== undefined; window++) {
        after = yield* collectWindow(after);
        yield* Effect.yieldNow;
      }
    }),
    /** Forgets the place, so nothing from the time off is read later. */
    stop: sql`DELETE FROM jones_error_desk_switch_cursor`.pipe(Effect.asVoid),
  };
};
