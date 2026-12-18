import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  RecentlySettledTraySnapshot,
  SETTLEMENT_TRAY_CAPABILITY,
  SETTLEMENT_TRAY_MAX_ITEMS,
  type SettlementAttempt,
  SettlementJournalEntry,
} from "@t3tools/contracts/jones/settlementJournal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  SettlementJournal,
  SettlementJournalRequestConflict,
  SettlementJournalStoreError,
  appendedAtMs,
  decodeAttempt,
  isoAt,
  makeEntry,
  requestMismatch,
} from "./SettlementJournal.ts";

/**
 * The journal's `jones_` table, indexes and append-only triggers, with no key to an upstream table.
 * Kept here so the dark slice takes no Jones migration number. Before `layer` serves the server
 * database, this must move unchanged into a migration registered in JonesMigrations.ts.
 */
export const ensureSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS jones_settlement_journal (
      sequence INTEGER PRIMARY KEY CHECK (sequence > 0),
      id TEXT NOT NULL UNIQUE,
      thread_id TEXT NOT NULL CHECK (length(thread_id) > 0),
      path TEXT NOT NULL CHECK (path IN (
        'direct_tool', 'organize_tool', 'ui_action', 'deferred_turn_end', 'bulk_settle'
      )),
      actor_kind TEXT NOT NULL CHECK (actor_kind IN ('owner', 'agent', 'system_recovery')),
      actor_thread_id TEXT CHECK (actor_thread_id IS NULL OR length(actor_thread_id) > 0),
      client_request_id TEXT CHECK (client_request_id IS NULL OR length(client_request_id) > 0),
      outcome TEXT NOT NULL CHECK (outcome IN ('settled', 'refused', 'cancelled', 'reopened')),
      blocker_codes_json TEXT NOT NULL
        CHECK (json_valid(blocker_codes_json) AND json_type(blocker_codes_json) = 'array'),
      reason TEXT CHECK (reason IS NULL OR length(reason) > 0),
      created_at TEXT NOT NULL,
      retention_expires_at TEXT NOT NULL,
      CHECK (retention_expires_at > created_at)
    )`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS jones_settlement_journal_thread_idx
    ON jones_settlement_journal (thread_id, created_at)`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS jones_settlement_journal_retention_idx
    ON jones_settlement_journal (outcome, retention_expires_at)`;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS jones_settlement_journal_request_idx
    ON jones_settlement_journal (thread_id, client_request_id)
    WHERE client_request_id IS NOT NULL`;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS jones_settlement_journal_no_update
    BEFORE UPDATE ON jones_settlement_journal
    BEGIN SELECT RAISE(ABORT, 'jones_settlement_journal is append-only'); END`;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS jones_settlement_journal_no_delete
    BEFORE DELETE ON jones_settlement_journal
    BEGIN SELECT RAISE(ABORT, 'jones_settlement_journal is append-only'); END`;
  // REPLACE deletes a conflicting row without firing delete triggers unless recursive triggers
  // are on, so refuse any insert that would collide with an existing entry.
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS jones_settlement_journal_no_replace
    BEFORE INSERT ON jones_settlement_journal
    WHEN EXISTS (
      SELECT 1 FROM jones_settlement_journal
      WHERE sequence = NEW.sequence OR id = NEW.id
        OR (NEW.client_request_id IS NOT NULL AND thread_id = NEW.thread_id
          AND client_request_id = NEW.client_request_id))
    BEGIN SELECT RAISE(ABORT, 'jones_settlement_journal is append-only'); END`;
});

interface EntryRow {
  readonly sequence: number;
  readonly id: string;
  readonly thread_id: string;
  readonly path: string;
  readonly actor_kind: string;
  readonly actor_thread_id: string | null;
  readonly client_request_id: string | null;
  readonly outcome: string;
  readonly blocker_codes_json: string;
  readonly reason: string | null;
  readonly created_at: string;
  readonly retention_expires_at: string;
}

interface TrayRow extends EntryRow {
  readonly total: number;
}

const decodeEntry = Schema.decodeUnknownEffect(SettlementJournalEntry);
const decodeTray = Schema.decodeUnknownEffect(RecentlySettledTraySnapshot);
// Codes are checked as part of the entry, so the column only has to hold a JSON string array.
const BlockerCodesJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeBlockerCodes = Schema.decodeEffect(BlockerCodesJson);
const encodeBlockerCodes = Schema.encodeSync(BlockerCodesJson);

const actorOf = (row: EntryRow) => ({
  _tag: row.actor_kind,
  ...(row.actor_thread_id === null ? {} : { actorThreadId: row.actor_thread_id }),
  ...(row.client_request_id === null ? {} : { clientRequestId: row.client_request_id }),
});

const storeFailure = (operation: SettlementJournalStoreError["operation"], cause: unknown) =>
  Effect.fail(new SettlementJournalStoreError({ operation, cause }));

// Rows are validated as entries on every read, so a row written around this module fails closed.
const entryFromRow = Effect.fnUntraced(function* (row: EntryRow) {
  const blockerCodes = yield* decodeBlockerCodes(row.blocker_codes_json);
  return yield* decodeEntry({
    id: row.id,
    threadId: row.thread_id,
    path: row.path,
    actor: actorOf(row),
    outcome: row.outcome,
    blockerCodes,
    reason: row.reason,
    createdAt: row.created_at,
    retentionExpiresAt: row.retention_expires_at,
  });
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const append = Effect.fnUntraced(function* (attempt: SettlementAttempt, nowMs: number) {
    if (attempt.actor.clientRequestId !== undefined) {
      const recorded = yield* sql<EntryRow>`SELECT sequence, id, thread_id, path, actor_kind,
          actor_thread_id, client_request_id, outcome, blocker_codes_json, reason, created_at,
          retention_expires_at
        FROM jones_settlement_journal
        WHERE thread_id = ${attempt.threadId}
          AND client_request_id = ${attempt.actor.clientRequestId}`;
      if (recorded[0] !== undefined) {
        const existing = yield* entryFromRow(recorded[0]);
        const mismatch = requestMismatch(existing, attempt);
        return mismatch === null
          ? existing
          : yield* SettlementJournalRequestConflict.fromEntry(existing, mismatch);
      }
    }
    const last = yield* sql<{
      readonly sequence: number;
      readonly created_at: string;
    }>`SELECT sequence, created_at FROM jones_settlement_journal ORDER BY sequence DESC LIMIT 1`;
    const sequence = (last[0]?.sequence ?? 0) + 1;
    const entry = makeEntry(sequence, attempt, appendedAtMs(last[0]?.created_at ?? null, nowMs));
    yield* sql`INSERT INTO jones_settlement_journal (sequence, id, thread_id, path, actor_kind,
        actor_thread_id, client_request_id, outcome, blocker_codes_json, reason, created_at,
        retention_expires_at)
      VALUES (${sequence}, ${entry.id}, ${entry.threadId}, ${entry.path},
      ${entry.actor._tag}, ${entry.actor.actorThreadId ?? null},
      ${entry.actor.clientRequestId ?? null}, ${entry.outcome},
      ${encodeBlockerCodes(entry.blockerCodes)}, ${entry.reason}, ${entry.createdAt},
      ${entry.retentionExpiresAt})`;
    return entry;
  });

  const record: SettlementJournal["Service"]["record"] = Effect.fn(
    "SettlementJournalSqlite.record",
  )(function* (input: SettlementAttempt) {
    const attempt = yield* decodeAttempt(input);
    const nowMs = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(append(attempt, nowMs)).pipe(
      Effect.catchTags({
        SqlError: (cause) => storeFailure("record", cause),
        SchemaError: (cause) => storeFailure("record", cause),
      }),
    );
  });

  const history = Effect.fn("SettlementJournalSqlite.history")(
    function* (threadId: ThreadId) {
      const rows = yield* sql<EntryRow>`SELECT sequence, id, thread_id, path, actor_kind,
          actor_thread_id, client_request_id, outcome, blocker_codes_json, reason, created_at,
          retention_expires_at
        FROM jones_settlement_journal
        WHERE thread_id = ${threadId} ORDER BY created_at, sequence`;
      return yield* Effect.forEach(rows, entryFromRow);
    },
    Effect.catchTags({
      SqlError: (cause) => storeFailure("history", cause),
      SchemaError: (cause) => storeFailure("history", cause),
    }),
  );

  // Settles still inside retention come from the outcome index; the thread index then drops any
  // thread settled or reopened after them. Recording times never decrease in append order, so the
  // time bound only narrows the index range.
  const recentlySettledTray = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const generatedAt = isoAt(nowMs);
    const rows = yield* sql<TrayRow>`SELECT settled.sequence, settled.id, settled.thread_id,
        settled.path, settled.actor_kind, settled.actor_thread_id, settled.client_request_id,
        settled.outcome, settled.blocker_codes_json, settled.reason, settled.created_at,
        settled.retention_expires_at, COUNT(*) OVER () AS total
      FROM jones_settlement_journal AS settled
      WHERE settled.outcome = 'settled' AND settled.retention_expires_at > ${generatedAt}
        AND NOT EXISTS (
          SELECT 1 FROM jones_settlement_journal AS later
          WHERE later.thread_id = settled.thread_id
            AND later.created_at >= settled.created_at
            AND later.sequence > settled.sequence
            AND later.outcome IN ('settled', 'reopened'))
      ORDER BY settled.created_at DESC, settled.id DESC
      LIMIT ${SETTLEMENT_TRAY_MAX_ITEMS}`;
    const entries = yield* Effect.forEach(rows, entryFromRow);
    const total = rows[0]?.total ?? 0;
    return yield* decodeTray({
      schemaVersion: SETTLEMENT_TRAY_CAPABILITY.schemaVersion,
      generatedAt,
      total,
      items: entries.map((entry) => ({
        threadId: entry.threadId,
        entryId: entry.id,
        path: entry.path,
        actor: entry.actor,
        reason: entry.reason,
        settledAt: entry.createdAt,
        retentionExpiresAt: entry.retentionExpiresAt,
      })),
      truncated: total > entries.length,
    });
  }).pipe(
    Effect.catchTags({
      SqlError: (cause) => storeFailure("tray", cause),
      SchemaError: (cause) => storeFailure("tray", cause),
    }),
    Effect.withSpan("SettlementJournalSqlite.recentlySettledTray"),
  );

  return SettlementJournal.of({ record, history, recentlySettledTray });
});

/** Needs the journal table: run `ensureSchema` first until a Jones migration creates it. */
export const layer = Layer.effect(SettlementJournal, make);
