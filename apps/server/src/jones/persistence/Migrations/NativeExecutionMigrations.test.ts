import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import migrateClaims from "./003_JonesNativeCreationIntents.ts";
import migrateExecution from "./100_JonesNativeCreationExecution.ts";
import migrateWorkspace from "./101_JonesNativeWorkspacePreparation.ts";
import migrateDeletion from "./104_JonesDeletionAdmission.ts";

// Native creation, workspace preparation, runtime stop and deletion custody (100-104).
const memory = NodeSqliteClient.layer({ filename: ":memory:" });

describe("100 native creation execution", () => {
  it.effect("creates only owned execution schema and preserves foreign history and facts", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE jones_sql_migrations(migration_id INTEGER PRIMARY KEY,name TEXT NOT NULL)`;
      yield* sql`INSERT INTO jones_sql_migrations VALUES(7,'V2NativeAcceptance')`;
      yield* sql`CREATE TABLE orchestration_v2_provider_runtime_evidence(thread_id TEXT PRIMARY KEY, generation TEXT NOT NULL)`;
      yield* sql`INSERT INTO orchestration_v2_provider_runtime_evidence VALUES('foreign-thread','foreign-generation')`;
      const ledger = yield* sql`SELECT * FROM jones_sql_migrations`;
      const facts = yield* sql`SELECT * FROM orchestration_v2_provider_runtime_evidence`;
      const foreignSchema =
        yield* sql`SELECT sql FROM sqlite_master WHERE name='orchestration_v2_provider_runtime_evidence'`;
      yield* migrateExecution;
      assert.deepEqual(yield* sql`SELECT * FROM jones_sql_migrations`, ledger);
      assert.deepEqual(yield* sql`SELECT * FROM orchestration_v2_provider_runtime_evidence`, facts);
      assert.deepEqual(
        yield* sql`SELECT sql FROM sqlite_master WHERE name='orchestration_v2_provider_runtime_evidence'`,
        foreignSchema,
      );
      assert.deepEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'jones_native_creation_execution_%' ORDER BY name`,
        [
          { name: "jones_native_creation_execution_acceptances" },
          { name: "jones_native_creation_execution_confirmations" },
          { name: "jones_native_creation_execution_holds" },
          { name: "jones_native_creation_execution_starts" },
        ],
      );
    }).pipe(Effect.provide(memory)),
  );
});

describe("101 native workspace preparation", () => {
  it.effect(
    "workspace migration creates only new Jones storage and leaves foreign history and data untouched",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* migrateClaims;
        yield* sql`CREATE TABLE foreign_native_acceptance (value TEXT NOT NULL)`;
        yield* sql`INSERT INTO foreign_native_acceptance VALUES ('untouched')`;
        yield* sql`CREATE TABLE jones_sql_migrations (migration_id INTEGER PRIMARY KEY,name TEXT NOT NULL)`;
        yield* sql`INSERT INTO jones_sql_migrations VALUES (7,'V2NativeAcceptance')`;
        const before = yield* sql`SELECT * FROM jones_sql_migrations`;
        const foreignBefore = yield* sql`SELECT * FROM foreign_native_acceptance`;
        yield* migrateWorkspace;
        assert.deepEqual(yield* sql`SELECT * FROM jones_sql_migrations`, before);
        assert.deepEqual(yield* sql`SELECT * FROM foreign_native_acceptance`, foreignBefore);
        assert.deepEqual(
          (yield* sql<{
            name: string;
          }>`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'jones_native_workspace_%' ORDER BY name`).map(
            (row) => row.name,
          ),
          ["jones_native_workspace_admissions", "jones_native_workspace_verified"],
        );
      }).pipe(Effect.provide(memory)),
  );

  it.effect("admitted path and verification cannot be updated, deleted or replaced", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* migrateClaims;
      yield* migrateWorkspace;
      yield* sql`INSERT INTO native_creation_intents (claim_id, operation_id, preparation_id, command_id, thread_id, message_id, project_cwd, branch, worktree_path, canonical_preparation,intent_json) VALUES ('claim','operation','prep','command','thread','message','/project','branch','/worktree','{}','{}')`;
      yield* sql`INSERT INTO jones_native_workspace_admissions VALUES ('claim','/worktree','{}')`;
      yield* sql`INSERT INTO jones_native_workspace_verified VALUES ('claim','{}')`;
      for (const operation of [
        sql`UPDATE jones_native_workspace_admissions SET basis_json='{"changed":true}'`,
        sql`DELETE FROM jones_native_workspace_admissions`,
        sql`INSERT OR REPLACE INTO jones_native_workspace_admissions VALUES ('claim','/replacement','{}')`,
        sql`UPDATE jones_native_workspace_verified SET receipt_json='{"changed":true}'`,
        sql`DELETE FROM jones_native_workspace_verified`,
        sql`INSERT OR REPLACE INTO jones_native_workspace_verified VALUES ('claim','{}')`,
      ])
        assert.strictEqual((yield* operation.pipe(Effect.result))._tag, "Failure");
      assert.deepEqual(yield* sql`SELECT * FROM jones_native_workspace_admissions`, [
        { claim_id: "claim", worktree_path: "/worktree", basis_json: "{}" },
      ]);
    }).pipe(Effect.provide(memory)),
  );
});

describe("103 runtime stop", () => {
  it.effect(
    "runtime stop migration owns new tables without altering foreign rows and retained identities cannot be replaced",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE foreign_runtime_history (value TEXT NOT NULL)`;
        yield* sql`INSERT INTO foreign_runtime_history VALUES ('untouched')`;
        yield* sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,command_type,accepted_at,result_sequence,status,error) VALUES ('fixture-stop','thread','fixture-thread','provider-session.detach','2026-10-07T12:00:00Z',1,'accepted',NULL)`;
        yield* sql`INSERT INTO jones_runtime_stop_intents VALUES ('fixture-stop','fixture-thread','{}')`;
        yield* sql`INSERT INTO jones_runtime_stop_fences VALUES ('fixture-stop','fixture-thread','fixture-run','fixture-provider-thread','fixture-generation')`;
        yield* sql`INSERT INTO jones_runtime_stop_observations VALUES ('fixture-stop','started','unknown')`;
        for (const statement of [
          sql`UPDATE jones_runtime_stop_intents SET identity_json='{"changed":true}'`,
          sql`DELETE FROM jones_runtime_stop_fences`,
          sql`INSERT OR REPLACE INTO jones_runtime_stop_intents VALUES ('fixture-stop','replacement-thread','{}')`,
          sql`INSERT OR REPLACE INTO jones_runtime_stop_observations VALUES ('fixture-stop','started','stopped')`,
        ])
          assert.strictEqual((yield* statement.pipe(Effect.result))._tag, "Failure");
        assert.deepEqual(yield* sql`SELECT * FROM foreign_runtime_history`, [
          { value: "untouched" },
        ]);
        assert.deepEqual(yield* sql`SELECT phase,result FROM jones_runtime_stop_observations`, [
          { phase: "started", result: "unknown" },
        ]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});

describe("104 deletion admission", () => {
  it.effect(
    "keeps original path/start custody and observations immutable without modifying foreign ledgers",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE jones_sql_migrations(migration_id INTEGER PRIMARY KEY,name TEXT NOT NULL)`;
        yield* sql`INSERT INTO jones_sql_migrations VALUES(7,'DeletionWorktreeAdmission')`;
        yield* sql`CREATE TABLE jones_native_workspace_admissions(claim_id TEXT PRIMARY KEY,worktree_path TEXT UNIQUE,basis_json TEXT)`;
        yield* sql`INSERT INTO jones_native_workspace_admissions VALUES('original-claim','/synthetic/original','{}')`;
        const ledger = yield* sql`SELECT * FROM jones_sql_migrations`;
        const native = yield* sql`SELECT * FROM jones_native_workspace_admissions`;
        yield* migrateDeletion;
        assert.deepStrictEqual(yield* sql`SELECT * FROM jones_sql_migrations`, ledger);
        assert.deepStrictEqual(yield* sql`SELECT * FROM jones_native_workspace_admissions`, native);
        yield* sql`INSERT INTO jones_deletion_worktree_admissions VALUES('effect:original','/synthetic/owned','{}','{}','started')`;
        for (const statement of [
          sql`UPDATE jones_deletion_worktree_admissions SET start_json='{"substituted":true}'`,
          sql`DELETE FROM jones_deletion_worktree_admissions`,
          sql`INSERT OR REPLACE INTO jones_deletion_worktree_admissions VALUES('effect:new','/synthetic/owned','{}','{}','started')`,
        ])
          assert.isTrue(Exit.isFailure(yield* statement.pipe(Effect.exit)));
        yield* sql`INSERT INTO jones_deletion_worktree_observations VALUES('effect:original',1,'{}','unknown')`;
        for (const statement of [
          sql`UPDATE jones_deletion_worktree_observations SET result='confirmed'`,
          sql`DELETE FROM jones_deletion_worktree_observations`,
        ])
          assert.isTrue(Exit.isFailure(yield* statement.pipe(Effect.exit)));
      }).pipe(Effect.provide(memory)),
  );
});
