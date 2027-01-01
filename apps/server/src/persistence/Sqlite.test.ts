// oxlint-disable effecttsgo/node-builtin-import -- Jones tests make temp database dirs synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { readerPoolOptions } from "../jones/serverParallelism/persistenceOptions.ts";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as CliError from "effect/cli/CliError";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";
import * as CheckedOwner from "../jones/cleanup/CheckedRuntimeOwner.ts";
import * as Incarnation from "../jones/cleanup/sharedAdmission/DatabaseIncarnation.ts";
import { makeOwnedFixture } from "../jones/cleanup/sharedAdmission/DatabaseIncarnation.fixture.ts";

const makeRecordingSqliteClientLayer = () => {
  const opened: Array<NodeSqliteClient.SqliteClientConfig> = [];
  const layer = Layer.succeed(SqlitePersistence.SqliteClientLayer, (config) => {
    opened.push(config);
    return NodeSqliteClient.layer(config);
  });
  return { opened, layer };
};

it.effect(
  "starts each memory database at the migration head without the previous user's writes",
  () =>
    Effect.gen(function* () {
      const inFreshDatabase = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const head = yield* sql<{
          readonly id: number;
        }>`SELECT MAX(migration_id) AS id FROM effect_sql_migrations`;
        assert.equal(head[0]?.id, BUILD_MIGRATION_HEAD);
        const settings = yield* sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`;
        assert.equal(settings[0]?.foreign_keys, 1);

        // A reused connection or an image captured at teardown would fail the next CREATE.
        yield* sql`CREATE TABLE private_to_this_scope (id INTEGER PRIMARY KEY)`;
        yield* sql`PRAGMA foreign_keys = OFF`;
      }).pipe(Effect.provide(SqlitePersistence.layerMemory));

      yield* inFreshDatabase;
      yield* inFreshDatabase;
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("upgrades an existing database on a read-write worker connection", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-upgrade-" });
    const dbPath = path.join(tempDir, "state.sqlite");
    const recorded = makeRecordingSqliteClientLayer();

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* runMigrations({ toMigrationInclusive: 81 });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
      assert.deepStrictEqual(
        yield* sql`
          SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN (
            'orchestration_v2_projection_nodes_parent_idx',
            'orchestration_v2_projection_nodes_provider_turn_idx',
            'orchestration_v2_projection_turn_items_provider_turn_idx'
          )
        `,
        [],
      );
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(
          Layer.provide(Layer.merge(NodeServices.layer, recorded.layer)),
        ),
      ),
    );
    expect(recorded.opened).toContainEqual(
      expect.objectContaining({
        filename: dbPath,
        readerWorker: true,
        writerWorker: true,
      }),
    );
    expect(
      recorded.opened.some(
        (config) => config.filename === dbPath && config.writerWorker === true && !config.readonly,
      ),
    ).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const ownT3Home = Effect.fn(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  // An empty home, so no boot service installed on this machine is read.
  const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  return yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
    Effect.provide(ProcessRunner.layer),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {}),
  );
});

const migrateTo = (toMigrationInclusive?: number) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* runMigrations({ toMigrationInclusive }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
    );
  });

const latestRecordedMigrationId = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const rows = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: number }>`
      SELECT MAX(migration_id) AS id FROM effect_sql_migrations
    `;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  return rows[0]?.id;
});

const layerT3Home = ServerConfig.layerTest(process.cwd(), { prefix: "t3-sqlite-cli-" });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("layerCliConfig", (it) => {
  it.effect("does not migrate a T3 home a running server owns", () =>
    Effect.gen(function* () {
      const recorded = BUILD_MIGRATION_HEAD - 1;
      yield* migrateTo(recorded);
      yield* ownT3Home();

      const opened = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.result,
      );

      assert.equal(yield* latestRecordedMigrationId, recorded);
      assert.equal(opened._tag, "Failure");
      if (opened._tag === "Failure") {
        assert.instanceOf(opened.failure, SqlitePersistence.ServerOwnsDatabaseError);
        assert.equal(CliError.getUserMessage(opened.failure), opened.failure.message);
      }
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect("refuses Jones-only pending history before setup writes", () =>
    Effect.gen(function* () {
      yield* migrateTo();
      const { dbPath } = yield* ServerConfig.ServerConfig;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM jones_sql_migrations WHERE migration_id = (SELECT MAX(migration_id) FROM jones_sql_migrations)`;
        yield* sql`CREATE TABLE s1_stat_probe(value TEXT)`;
        yield* sql`INSERT INTO s1_stat_probe VALUES ('retained')`;
        yield* sql`ANALYZE s1_stat_probe`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      const before = NodeFS.readFileSync(dbPath);
      yield* ownT3Home();
      const result = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.result,
      );
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure")
        assert.instanceOf(result.failure, SqlitePersistence.ServerOwnsDatabaseError);
      assert.deepEqual(NodeFS.readFileSync(dbPath), before);
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect("rejects a newer schema before changing the journal mode or clearing statistics", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureLayout')`;
        yield* sql`ANALYZE`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      const before = yield* fs.readFile(dbPath);
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.flip,
      );
      // Jones: the plan gate refuses by id before upstream's named refusal.
      assert.include(failure.message, `migration ${BUILD_MIGRATION_HEAD + 1}`);
      assert.deepEqual(yield* fs.readFile(dbPath), before);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("refuses a migration committed only in the WAL without checkpointing it", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      // Save a crash snapshot before closing the last connection checkpoints the WAL.
      const { main, wal } = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        const main = yield* fs.readFile(dbPath);
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureInWal')`;
        return { main, wal: yield* fs.readFile(`${dbPath}-wal`) };
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      yield* fs.writeFile(dbPath, main);
      yield* fs.writeFile(`${dbPath}-wal`, wal);

      const recorded = makeRecordingSqliteClientLayer();
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig.pipe(Layer.provide(recorded.layer))),
        Effect.flip,
      );
      // Jones: the plan gate refuses by id before upstream's named refusal, and before the
      // client opens the database at all, so only the absence of a writable open is checked.
      assert.include(failure.message, `migration ${BUILD_MIGRATION_HEAD + 1}`);
      expect(recorded.opened.some((config) => !config.readonly)).toBe(false);
      assert.deepEqual(yield* fs.readFile(dbPath), main);
      assert.deepEqual(yield* fs.readFile(`${dbPath}-wal`), wal);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("opens a current T3 home while a running server owns it", () =>
    Effect.gen(function* () {
      yield* migrateTo();
      yield* ownT3Home();

      yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerCliConfig));
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );
});

it.effect.each([2, 3] as const)(
  "worker startup applies pragmas and routes pool size %i read-only",
  (size) => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "s1-startup-"));
    const filename = NodePath.join(tempDir, "statev2.sqlite");
    const observations: Array<{ slotId: number }> = [];
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const [pragma, expected] of [
        ["foreign_keys", 1],
        ["synchronous", 1],
        ["busy_timeout", 5000],
        ["checkpoint_fullfsync", 1],
        ["temp_store", 2],
        ["journal_size_limit", 128 * 1024 * 1024],
      ] as const) {
        const rows = yield* sql.unsafe(`PRAGMA ${pragma}`);
        assert.equal(Object.values(rows[0]!)[0], expected, pragma);
      }
      assert.deepEqual(yield* sql`PRAGMA journal_mode`, [{ journal_mode: "wal" }]);
      yield* sql`CREATE TABLE s1_parent(id INTEGER PRIMARY KEY)`;
      yield* sql`CREATE TABLE s1_child(parent_id INTEGER REFERENCES s1_parent(id))`;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(sql`INSERT INTO s1_child VALUES (77)`)));
      assert.deepEqual(yield* sql`SELECT 1 AS value`.pipe(NodeSqliteClient.readOnly), [
        { value: 1 },
      ]);
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(
            sql`INSERT INTO s1_parent VALUES (77)`.pipe(NodeSqliteClient.readOnly),
          ),
        ),
      );
      assert.isTrue(observations.some(({ slotId }) => slotId >= 0 && slotId < size));
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(
          filename,
          readerPoolOptions(size, (event) => observations.push(event)),
        ).pipe(Layer.provide(NodeServices.layer)),
      ),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
    );
  },
);

it.effect("a server without enrollment binds only its managed database client", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { heldRuntimeOwner } = yield* ownT3Home();
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const localOwner = Layer.succeed(CheckedOwner.HeldRuntimeOwner, {
        token: heldRuntimeOwner,
      });
      const token = yield* Effect.gen(function* () {
        const token = yield* CheckedOwner.bindHeldDatabaseOwner(heldRuntimeOwner);
        CheckedOwner.assertCheckedDatabaseOwner(token);
        const rawBind = yield* CheckedOwner.bindHeldDatabaseOwner(heldRuntimeOwner).pipe(
          Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
          Effect.result,
        );
        assert.strictEqual(rawBind._tag, "Failure");
        if (rawBind._tag === "Failure")
          assert.strictEqual(rawBind.failure.reason, "application_sql_client_binding_mismatch");
        return token;
      }).pipe(Effect.provide(SqlitePersistence.layerConfig.pipe(Layer.provide(localOwner))));
      assert.throws(
        () => CheckedOwner.assertCheckedDatabaseOwner(token),
        CheckedOwner.CheckedRuntimeOwnerError,
      );
    }),
  ).pipe(
    Effect.provide(
      layerT3Home.pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
  ),
);

// Jones integration seam: the actual worker-backed persistence layer consumes
// root's infrastructure port before setup and retains its checked open binding.
it.effect("participating persistence certifies the actual worker before and after migrations", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* makeOwnedFixture;
      const before = NodeFS.statSync(f.dbPath, { bigint: true });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const token = yield* CheckedOwner.bindHeldDatabaseOwner(f.owner);
        const sharedToken = Incarnation.checkedForSql(f.owner, sql);
        assert.strictEqual(token, sharedToken);
        assert.equal(
          Incarnation.bindingForSql(sharedToken, sql).database.inode,
          String(before.ino),
        );
        CheckedOwner.assertCheckedDatabaseOwner(token);
        const migrations = yield* sql`SELECT migration_id FROM jones_sql_migrations`;
        assert.isAbove(migrations.length, 0);
      }).pipe(
        Effect.provide(SqlitePersistence.layerFromPath(f.dbPath)),
        Effect.provideService(Incarnation.OpenInfrastructure, f.infrastructure),
        Effect.provideService(CheckedOwner.HeldRuntimeOwner, { token: f.owner }),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
