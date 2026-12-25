import { assert, describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";
import { migrationManifest, runMigrations } from "../../../persistence/Migrations.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import { runJonesMigrations } from "../JonesMigrationGuard.ts";
import { jonesMigrationEntries } from "../JonesMigrations.ts";
import clientLaunchRequestsMigration from "./112_JonesClientLaunchRequests.ts";
import threadLinksMigration from "./122_JonesThreadLinks.ts";

// Sparse Jones ledgers keyed by upstream IDs, their upgrade over recorded ledgers and
// their indexes (112, 115, 122, 135, 136, 146).
const memory = () => NodeSqliteClient.layer({ filename: ":memory:" });
const throughJones = (last: number) => jonesMigrationEntries.filter(([id]) => id <= last);
const beforeJones = (first: number) => jonesMigrationEntries.filter(([id]) => id < first);
const runUpstream = runMigrations({ toMigrationInclusive: migrationManifest.at(-1)![0] });

describe("112 client launch requests", () => {
  it.effect("keeps claims immutable, boolean and independent of upstream tables", () =>
    Effect.gen(function* () {
      yield* clientLaunchRequestsMigration;
      const sql = yield* SqlClient.SqlClient;
      const insert = (flag: number) =>
        sql`INSERT INTO jones_mcp_client_launch_requests VALUES ('command', 'thread', 'digest', 1, ${flag}, 'now')`;
      expect(Exit.isFailure(yield* Effect.exit(insert(2)))).toBe(true);
      yield* insert(1);
      for (const statement of [
        sql`UPDATE jones_mcp_client_launch_requests SET message_requested = 0`,
        sql`DELETE FROM jones_mcp_client_launch_requests`,
        sql`INSERT OR REPLACE INTO jones_mcp_client_launch_requests VALUES ('command', 'other', 'changed', 1, 0, 'later')`,
      ])
        expect(Exit.isFailure(yield* Effect.exit(statement))).toBe(true);
      expect(yield* sql`SELECT message_requested FROM jones_mcp_client_launch_requests`).toEqual([
        { message_requested: 1 },
      ]);
      expect(yield* sql`PRAGMA foreign_key_list(jones_mcp_client_launch_requests)`).toEqual([]);
    }).pipe(Effect.provide(memory())),
  );
});

describe("115 scheduled webhook pending runs", () => {
  // Builds released before this migration may already have recorded 114. The guard rejects a
  // pending id below a recorded one, so this table must take an id above every released one.
  it.effect("115 adds the pending webhook run table to a ledger already recorded through 114", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runUpstream;
      yield* runJonesMigrations(beforeJones(115));
      const upstream = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
      const ledgerBefore = yield* sql`SELECT * FROM jones_sql_migrations ORDER BY migration_id`;
      assert.deepStrictEqual(yield* runJonesMigrations(throughJones(115)), [
        [115, "ScheduledWebhookPendingRuns"],
      ]);
      const ledger =
        yield* sql`SELECT migration_id, name FROM jones_sql_migrations ORDER BY migration_id`;
      assert.deepStrictEqual(ledger, [
        ...ledgerBefore.map(({ migration_id, name }) => ({ migration_id, name })),
        { migration_id: 115, name: "ScheduledWebhookPendingRuns" },
      ]);
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM jones_sql_migrations WHERE migration_id < 115 ORDER BY migration_id`,
        ledgerBefore,
      );
      assert.deepStrictEqual(yield* runJonesMigrations(throughJones(115)), []);
      assert.deepStrictEqual(
        yield* sql`SELECT migration_id, name FROM jones_sql_migrations ORDER BY migration_id`,
        ledger,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM pragma_table_info('jones_scheduled_webhook_pending_runs')
        ORDER BY cid`,
        [
          { name: "delivery_id" },
          { name: "task_id" },
          { name: "task_created_at" },
          { name: "received_at" },
          { name: "prompt" },
        ],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
        upstream,
      );
    }).pipe(Effect.provide(memory())),
  );
});

describe("122 thread links", () => {
  it.effect("keeps sparse links independent, identity immutable and acceptance monotone", () =>
    Effect.gen(function* () {
      yield* threadLinksMigration;
      const sql = yield* SqlClient.SqlClient;
      const id = "tl1:" + "a".repeat(64);
      yield* sql`INSERT INTO jones_thread_links
    (link_id, kind, from_environment_id, from_thread_id, to_environment_id, to_thread_id, basis, asserted_by, reverse_state, acceptance, created_at, updated_at)
    VALUES (${id}, 'continuation', 'here', 'a', 'here', 'b', 'manual', 'user', 'local', 'offered', 'now', 'now')`;
      expect(yield* sql`PRAGMA foreign_key_list(jones_thread_links)`).toEqual([]);
      yield* sql`UPDATE jones_thread_links SET acceptance = 'accepted', accepted_at = 'now' WHERE link_id = ${id}`;
      for (const statement of [
        sql`UPDATE jones_thread_links SET acceptance = 'offered'`,
        sql`UPDATE jones_thread_links SET from_thread_id = 'other'`,
        sql`UPDATE jones_thread_links SET asserted_by = 'system'`,
        sql`UPDATE jones_thread_links SET reverse_state = 'unknown'`,
        sql`DELETE FROM jones_thread_links`,
      ])
        expect(Exit.isFailure(yield* Effect.exit(statement))).toBe(true);
      yield* sql`UPDATE jones_thread_links SET removed_at = 'later'`;
      yield* sql`INSERT OR REPLACE INTO jones_thread_links
    (link_id, kind, from_environment_id, from_thread_id, to_environment_id, to_thread_id, basis, asserted_by, reverse_state, created_at, updated_at)
    VALUES (${id}, 'peer', 'here', 'a', 'here', 'c', 'manual', 'user', 'local', 'later', 'later')`;
      expect((yield* sql`SELECT kind, acceptance, removed_at FROM jones_thread_links`)[0]).toEqual({
        kind: "continuation",
        acceptance: "accepted",
        removed_at: "later",
      });
    }).pipe(Effect.provide(memory())),
  );
});

describe("135 idle worktree admission", () => {
  it.effect(
    "135 adds only sparse Jones storage and leaves upstream objects and its ledger unchanged",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runUpstream;
        yield* runJonesMigrations(beforeJones(135));
        const ledger = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
        const objects = yield* sql`SELECT type, name, tbl_name, sql FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`;
        assert.deepEqual(yield* runJonesMigrations(throughJones(135)), [
          [135, "IdleWorktreeAdmission"],
        ]);
        assert.deepEqual(
          yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
          ledger,
        );
        assert.deepEqual(yield* sql`SELECT * FROM jones_idle_worktree_admission`, []);
        assert.deepEqual(
          yield* sql`SELECT * FROM pragma_foreign_key_list('jones_idle_worktree_admission')`,
          [],
        );
        const after = yield* sql<{
          readonly name: string;
        }>`SELECT type, name, tbl_name, sql FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`;
        assert.deepEqual(
          after.filter(({ name }) => !name.includes("jones_idle_worktree_admission")),
          objects,
        );
        assert.deepEqual(yield* runJonesMigrations(throughJones(135)), []);
      }).pipe(Effect.provide(memory())),
  );
});

describe("136 workspace provenance", () => {
  it.effect(
    "136 adds provenance facts without altering upstream schema, rows, ledgers or lifecycle generations",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runUpstream;
        yield* runJonesMigrations(beforeJones(136));
        const before =
          yield* sql`SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name`;
        const ledger = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
        const transitions = yield* sql`SELECT * FROM jones_workspace_lifecycle_transitions`;
        const bindings = yield* sql`SELECT * FROM jones_workspace_lifecycle_bindings`;
        assert.deepEqual(yield* runJonesMigrations(throughJones(136)), [
          [136, "WorkspaceProvenance"],
        ]);
        const after = yield* sql<{
          name: string;
        }>`SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name`;
        assert.deepEqual(
          after.filter((r) => !r.name.startsWith("jones_workspace_provenance")),
          before,
        );
        assert.deepEqual(
          yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
          ledger,
        );
        assert.deepEqual(
          yield* sql`SELECT * FROM jones_workspace_lifecycle_transitions`,
          transitions,
        );
        assert.deepEqual(yield* sql`SELECT * FROM jones_workspace_lifecycle_bindings`, bindings);
        for (const table of [
          "jones_workspace_provenance",
          "jones_workspace_provenance_threads",
          "jones_workspace_provenance_runs",
          "jones_workspace_provenance_facts",
        ])
          assert.deepEqual(yield* sql`SELECT * FROM pragma_foreign_key_list(${table})`, [], table);
        assert.deepEqual(yield* runJonesMigrations(throughJones(136)), []);
      }).pipe(Effect.provide(memory())),
  );
});

describe("206 self settlement answers", () => {
  it.effect("the age sweep over answers uses its index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        "EXPLAIN QUERY PLAN SELECT command_id FROM jones_self_settlement_answers WHERE recorded_at < ? ORDER BY recorded_at LIMIT 200",
        ["2026-01-01T00:00:00.000Z"],
      );
      assert.isTrue(
        plan.some((row) => row.detail.includes("jones_self_settlement_answers_by_recorded_at")),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});

describe("146 settlement origin retention", () => {
  const indexes = [
    ["jones_client_settlement_commands", "jones_client_settlement_commands_by_recorded_at"],
    ["jones_self_settlement_project_items", "jones_self_settlement_project_items_by_recorded_at"],
  ] as const;

  it.effect("146 indexes the age column of both origin tables, and the age sweep uses it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ledger = yield* sql<{
        readonly name: string;
      }>`SELECT name FROM jones_sql_migrations WHERE migration_id = 146`;
      assert.strictEqual(ledger[0]?.name, "SettlementOriginRetention");
      for (const [table, index] of indexes) {
        const found = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ${table} AND name = ${index}`;
        assert.lengthOf(found, 1);
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN SELECT command_id FROM ${table} WHERE recorded_at < ? ORDER BY recorded_at LIMIT 200`,
          ["2026-01-01T00:00:00.000Z"],
        );
        assert.isTrue(
          plan.some((row) => row.detail.includes(index)),
          `the sweep over ${table} must use ${index}`,
        );
      }
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
