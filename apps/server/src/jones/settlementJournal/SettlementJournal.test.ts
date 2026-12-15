import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  RecentlySettledTraySnapshot,
  SETTLEMENT_JOURNAL_RETENTION_MS,
  SETTLEMENT_TRAY_MAX_ITEMS,
  type SettlementAttempt,
  SettlementJournalEntry,
  SettlementOutcome,
  SettlementPath,
} from "@t3tools/contracts/jones/settlementJournal";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { SettlementJournal, SettlementJournalInvalidAttempt, isoAt } from "./SettlementJournal.ts";
import * as SettlementJournalSqlite from "./SettlementJournalSqlite.ts";
import { JOURNAL_IMPLEMENTATIONS, sqliteJournalLayer } from "./testkit.ts";

const decodeEntry = Schema.decodeUnknownSync(SettlementJournalEntry);
const decodeTray = Schema.decodeUnknownSync(RecentlySettledTraySnapshot);
const isInvalidAttempt = Schema.is(SettlementJournalInvalidAttempt);

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const iso = isoAt;
const A = ThreadId.make("thread-a");
const B = ThreadId.make("thread-b");

const settle = (
  threadId: ThreadId,
  overrides: Partial<SettlementAttempt> = {},
): SettlementAttempt => ({
  threadId,
  path: "direct_tool",
  actor: { _tag: "agent", actorThreadId: threadId },
  outcome: "settled",
  blockerCodes: [],
  reason: null,
  ...overrides,
});
const withRequest = (attempt: SettlementAttempt, clientRequestId: string): SettlementAttempt => ({
  ...attempt,
  actor: { ...attempt.actor, clientRequestId },
});
const refuse = (threadId: ThreadId) =>
  settle(threadId, { outcome: "refused", blockerCodes: ["active_run"], reason: "A run is live" });

const trayThreads = Effect.gen(function* () {
  const journal = yield* SettlementJournal;
  return (yield* journal.recentlySettledTray).items.map((item) => item.threadId);
});

describe.each(JOURNAL_IMPLEMENTATIONS)("$name settlement journal", (implementation) => {
  const run = <A, E>(body: Effect.Effect<A, E, SettlementJournal>) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      return yield* body;
    }).pipe(Effect.provide(implementation.layer));

  it.effect("records an attributed entry for every dispatch path and outcome", () =>
    run(
      Effect.gen(function* () {
        const journal = yield* SettlementJournal;
        const recorded: Array<SettlementJournalEntry> = [];
        const actors = [
          { _tag: "owner" },
          { _tag: "agent", actorThreadId: A },
          { _tag: "system_recovery", clientRequestId: "recovery-1" },
        ] as const;
        for (const path of SettlementPath.literals) {
          for (const outcome of SettlementOutcome.literals) {
            const actor = actors[recorded.length % actors.length]!;
            recorded.push(
              yield* journal.record({
                threadId: ThreadId.make(`thread-${path}-${outcome}`),
                path,
                actor:
                  actor._tag === "system_recovery"
                    ? { ...actor, clientRequestId: `recovery-${recorded.length}` }
                    : actor,
                outcome,
                blockerCodes: outcome === "refused" ? ["pending_request"] : [],
                reason: outcome === "cancelled" ? "Turn interrupted" : null,
              }),
            );
            yield* TestClock.adjust(1);
          }
        }
        assert.strictEqual(recorded.length, 20);
        recorded.forEach((entry, index) => {
          assert.deepStrictEqual(decodeEntry(entry), entry);
          assert.strictEqual(entry.id, `sje_${String(index + 1).padStart(12, "0")}`);
          assert.strictEqual(entry.createdAt, iso(T0 + index));
          assert.strictEqual(
            entry.retentionExpiresAt,
            iso(T0 + index + SETTLEMENT_JOURNAL_RETENTION_MS),
          );
        });
        for (const entry of recorded) {
          assert.deepStrictEqual(yield* journal.history(entry.threadId), [entry]);
        }
        assert.deepStrictEqual(
          (yield* journal.recentlySettledTray).items.map((item) => item.entryId),
          recorded
            .filter((entry) => entry.outcome === "settled")
            .map((entry) => entry.id)
            .reverse(),
        );
      }),
    ),
  );

  it.effect("fails closed on an unattributed attempt and writes nothing", () =>
    run(
      Effect.gen(function* () {
        const journal = yield* SettlementJournal;
        const { path: _path, ...noPath } = settle(A);
        const { actor: _actor, ...noActor } = settle(A);
        const { outcome: _outcome, ...noOutcome } = settle(A);
        for (const invalid of [
          noPath,
          noActor,
          noOutcome,
          { ...settle(A), path: "" },
          { ...settle(A), actor: {} },
          { ...settle(A), actor: { _tag: "anonymous" } },
          { ...settle(A), outcome: "refused" },
          { ...settle(A), threadId: " " },
        ]) {
          const error = yield* journal.record(invalid as never).pipe(Effect.flip);
          assert.isTrue(isInvalidAttempt(error), error._tag);
        }
        assert.deepStrictEqual(yield* journal.history(A), []);
        assert.deepStrictEqual(yield* trayThreads, []);
        // Refusals consume no sequence number.
        assert.strictEqual((yield* journal.record(settle(A))).id, "sje_000000000001");
      }),
    ),
  );

  it.effect("keeps refused and cancelled attempts in history and out of the tray", () =>
    run(
      Effect.gen(function* () {
        const journal = yield* SettlementJournal;
        const refused = yield* journal.record(refuse(A));
        const cancelled = yield* journal.record(
          settle(A, { path: "deferred_turn_end", outcome: "cancelled" }),
        );
        assert.deepStrictEqual(yield* journal.history(A), [refused, cancelled]);
        assert.deepStrictEqual(yield* trayThreads, []);

        const settled = yield* journal.record(settle(B));
        yield* journal.record(refuse(B));
        yield* journal.record(settle(B, { outcome: "cancelled" }));
        const tray = yield* journal.recentlySettledTray;
        assert.deepStrictEqual(
          tray.items.map((item) => [item.threadId, item.entryId]),
          [[B, settled.id]],
        );
        assert.strictEqual((yield* journal.history(B)).length, 3);
      }),
    ),
  );

  it.effect("drops a reopened thread at once and keeps both rows", () =>
    run(
      Effect.gen(function* () {
        const journal = yield* SettlementJournal;
        const settled = yield* journal.record(settle(A, { path: "ui_action" }));
        yield* journal.record(settle(B));
        assert.deepStrictEqual(yield* trayThreads, [B, A]);

        // Same millisecond: the reopen still wins because it was appended later.
        const reopened = yield* journal.record(
          settle(A, { path: "ui_action", actor: { _tag: "owner" }, outcome: "reopened" }),
        );
        assert.deepStrictEqual(yield* trayThreads, [B]);
        assert.deepStrictEqual(yield* journal.history(A), [settled, reopened]);
        assert.strictEqual(settled.outcome, "settled");

        yield* TestClock.adjust(5);
        const again = yield* journal.record(settle(A, { path: "organize_tool" }));
        const tray = yield* journal.recentlySettledTray;
        assert.deepStrictEqual(
          tray.items.map((item) => item.entryId),
          [again.id, (yield* journal.history(B))[0]!.id],
        );
        assert.deepStrictEqual(yield* journal.history(A), [settled, reopened, again]);
      }),
    ),
  );

  it.effect("removes a thread exactly when its thirty-day retention ends", () =>
    run(
      Effect.gen(function* () {
        const journal = yield* SettlementJournal;
        yield* journal.record(settle(A));
        for (const [offsetMs, expected] of [
          [SETTLEMENT_JOURNAL_RETENTION_MS - 1, [A]],
          [SETTLEMENT_JOURNAL_RETENTION_MS, []],
          [SETTLEMENT_JOURNAL_RETENTION_MS + 1, []],
        ] as const) {
          yield* TestClock.setTime(T0 + offsetMs);
          assert.deepStrictEqual(yield* trayThreads, [...expected], `at +${offsetMs}ms`);
        }
        assert.strictEqual((yield* journal.history(A)).length, 1);
        yield* journal.record(settle(A));
        assert.deepStrictEqual(yield* trayThreads, [A]);
      }),
    ),
  );

  it.effect("replays a repeated client request and refuses a conflicting one", () =>
    run(
      Effect.gen(function* () {
        const journal = yield* SettlementJournal;
        const first = yield* journal.record(withRequest(settle(A), "req-1"));
        yield* TestClock.adjust(1_000);
        assert.deepStrictEqual(yield* journal.record(withRequest(settle(A), "req-1")), first);
        // Retries may describe the attempt differently; the first entry stands.
        assert.deepStrictEqual(
          yield* journal.record(
            withRequest(settle(A, { blockerCodes: ["pr_watch"], reason: "retry" }), "req-1"),
          ),
          first,
        );
        for (const [attempt, mismatch] of [
          [withRequest(refuse(A), "req-1"), "outcome"],
          [withRequest(settle(A, { outcome: "reopened" }), "req-1"), "outcome"],
          [withRequest(settle(A, { path: "bulk_settle" }), "req-1"), "path"],
          [withRequest(settle(A, { actor: { _tag: "owner" } }), "req-1"), "actor"],
          [
            withRequest(settle(A, { actor: { _tag: "agent", actorThreadId: B } }), "req-1"),
            "actor",
          ],
          [withRequest(settle(A, { actor: { _tag: "agent" } }), "req-1"), "actor"],
        ] as const) {
          const conflict = yield* journal.record(attempt).pipe(Effect.flip);
          assert.strictEqual(conflict._tag, "SettlementJournalRequestConflict");
          if (conflict._tag === "SettlementJournalRequestConflict") {
            assert.strictEqual(conflict.mismatch, mismatch);
            assert.strictEqual(conflict.existingEntryId, first.id);
            assert.strictEqual(conflict.threadId, A);
          }
        }
        assert.deepStrictEqual(yield* journal.history(A), [first]);

        // The key is scoped to its thread, and attempts without a key always append.
        const other = yield* journal.record(withRequest(settle(B), "req-1"));
        assert.notStrictEqual(other.id, first.id);
        yield* journal.record(settle(A));
        yield* journal.record(settle(A));
        assert.strictEqual((yield* journal.history(A)).length, 3);
      }),
    ),
  );

  it.effect("never records an entry before the previous one when the clock steps back", () =>
    run(
      Effect.gen(function* () {
        const journal = yield* SettlementJournal;
        yield* TestClock.setTime(T0 + 1_000);
        const later = yield* journal.record(settle(A));
        yield* TestClock.setTime(T0);
        const earlierClock = yield* journal.record(settle(B));
        assert.strictEqual(earlierClock.createdAt, later.createdAt);
        assert.deepStrictEqual(yield* trayThreads, [B, A]);
        yield* TestClock.setTime(T0 + 2_000);
        assert.strictEqual((yield* journal.record(refuse(A))).createdAt, iso(T0 + 2_000));
      }),
    ),
  );

  it.effect("orders the tray newest first, breaks ties by descending id and caps it", () =>
    run(
      Effect.gen(function* () {
        const journal = yield* SettlementJournal;
        const count = SETTLEMENT_TRAY_MAX_ITEMS + 2;
        for (let index = 0; index < count; index++) {
          yield* journal.record(settle(ThreadId.make(`thread-${index}`)));
          if (index % 3 === 2) yield* TestClock.adjust(1);
        }
        const tray = yield* journal.recentlySettledTray;
        assert.deepStrictEqual(decodeTray(tray), tray);
        assert.strictEqual(tray.total, count);
        assert.strictEqual(tray.items.length, SETTLEMENT_TRAY_MAX_ITEMS);
        assert.isTrue(tray.truncated);
        assert.deepStrictEqual(
          tray.items.map((item) => item.threadId),
          Array.from({ length: SETTLEMENT_TRAY_MAX_ITEMS }, (_, index) =>
            ThreadId.make(`thread-${count - 1 - index}`),
          ),
        );
      }),
    ),
  );

  it.effect("keeps recorded entries intact when a caller changes a returned copy", () =>
    run(
      Effect.gen(function* () {
        const journal = yield* SettlementJournal;
        const entry = yield* journal.record(settle(A, { blockerCodes: ["pr_watch"] }));
        // A fresh entry is frozen, so Reflect.set reports the refused write instead of throwing.
        // Either way the stored entry, and every copy read back later, stays as recorded.
        Reflect.set(entry, "outcome", "reopened");
        Reflect.set(entry.blockerCodes, entry.blockerCodes.length, "forged");
        const [stored] = yield* journal.history(A);
        assert.strictEqual(stored?.outcome, "settled");
        assert.deepStrictEqual(stored?.blockerCodes, ["pr_watch"]);
        assert.deepStrictEqual(yield* trayThreads, [A]);
      }),
    ),
  );
});

describe("sqlite settlement journal storage", () => {
  const run = <A, E>(body: Effect.Effect<A, E, SettlementJournal | SqlClient.SqlClient>) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      return yield* body;
    }).pipe(Effect.provide(sqliteJournalLayer));

  it.effect("creates its jones_ table idempotently with the indexed columns", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* SettlementJournalSqlite.ensureSchema;
        const columnsOf = (index: string) =>
          sql<{
            readonly name: string;
          }>`SELECT name FROM pragma_index_info(${index}) ORDER BY seqno`.pipe(
            Effect.map((rows) => rows.map((row) => row.name)),
          );
        assert.deepStrictEqual(yield* columnsOf("jones_settlement_journal_thread_idx"), [
          "thread_id",
          "created_at",
        ]);
        assert.deepStrictEqual(yield* columnsOf("jones_settlement_journal_retention_idx"), [
          "outcome",
          "retention_expires_at",
        ]);
        assert.deepStrictEqual(yield* columnsOf("jones_settlement_journal_request_idx"), [
          "thread_id",
          "client_request_id",
        ]);
        const objects = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master
          WHERE tbl_name = 'jones_settlement_journal' AND name NOT LIKE 'sqlite_%' ORDER BY name`;
        assert.isTrue(objects.every((object) => object.name.startsWith("jones_")));
        const foreignKeys =
          yield* sql`SELECT * FROM pragma_foreign_key_list('jones_settlement_journal')`;
        assert.strictEqual(foreignKeys.length, 0);
        const plan = yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN
          SELECT id FROM jones_settlement_journal
          WHERE outcome = 'settled' AND retention_expires_at > ${iso(T0)}`;
        assert.isTrue(
          plan.some((step) => step.detail.includes("jones_settlement_journal_retention_idx")),
        );
        const historyPlan = yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN
          SELECT id FROM jones_settlement_journal WHERE thread_id = ${A}
          ORDER BY created_at, sequence`;
        assert.isTrue(
          historyPlan.some((step) => step.detail.includes("jones_settlement_journal_thread_idx")),
        );
      }),
    ),
  );

  it.effect("refuses updates and deletes, so entries stay append-only", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const journal = yield* SettlementJournal;
        const entry = yield* journal.record(settle(A));
        for (const statement of [
          sql`UPDATE jones_settlement_journal SET outcome = 'reopened'`,
          sql`DELETE FROM jones_settlement_journal`,
          sql`INSERT OR REPLACE INTO jones_settlement_journal (sequence, id, thread_id, path,
              actor_kind, outcome, blocker_codes_json, created_at, retention_expires_at)
            VALUES (1, ${entry.id}, ${A}, 'ui_action', 'owner', 'reopened', '[]',
              ${entry.createdAt}, ${entry.retentionExpiresAt})`,
        ]) {
          const error = yield* Effect.flip(statement);
          assert.strictEqual(error._tag, "SqlError");
        }
        assert.deepStrictEqual(yield* journal.history(A), [entry]);
      }),
    ),
  );

  it.effect("refuses a duplicate request row written around the journal", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const journal = yield* SettlementJournal;
        const entry = yield* journal.record(withRequest(settle(A), "req-1"));
        const error = yield* Effect.flip(
          sql`INSERT INTO jones_settlement_journal (sequence, id, thread_id, path, actor_kind,
              client_request_id, outcome, blocker_codes_json, created_at, retention_expires_at)
            VALUES (2, 'sje_forged', ${A}, 'direct_tool', 'agent', 'req-1', 'settled', '[]',
              ${entry.createdAt}, ${entry.retentionExpiresAt})`,
        );
        assert.strictEqual(error._tag, "SqlError");
        assert.deepStrictEqual(yield* journal.history(A), [entry]);
      }),
    ),
  );

  it.effect("fails closed when a row written around the journal does not decode", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const journal = yield* SettlementJournal;
        // Passes the table's checks, but a refusal must say why and retention must be 30 days.
        yield* sql`INSERT INTO jones_settlement_journal (sequence, id, thread_id, path, actor_kind,
            outcome, blocker_codes_json, created_at, retention_expires_at)
          VALUES (1, 'sje_000000000001', ${A}, 'ui_action', 'owner', 'refused', '[]',
            ${iso(T0)}, ${iso(T0 + SETTLEMENT_JOURNAL_RETENTION_MS)})`;
        yield* sql`INSERT INTO jones_settlement_journal (sequence, id, thread_id, path, actor_kind,
            outcome, blocker_codes_json, created_at, retention_expires_at)
          VALUES (2, 'sje_000000000002', ${B}, 'ui_action', 'owner', 'settled', '[]',
            ${iso(T0)}, ${iso(T0 + 1_000)})`;
        const history = yield* Effect.flip(journal.history(A));
        assert.strictEqual(history._tag, "SettlementJournalStoreError");
        if (history._tag === "SettlementJournalStoreError") {
          assert.strictEqual(history.operation, "history");
        }
        const tray = yield* Effect.flip(journal.recentlySettledTray);
        assert.strictEqual(tray._tag, "SettlementJournalStoreError");
        assert.strictEqual(tray.operation, "tray");
      }),
    ),
  );
});
