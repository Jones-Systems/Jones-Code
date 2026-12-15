/* oxlint-disable effecttsgo/node-builtin-import -- shared template stores are synchronous temporary directories. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../../persistence/Migrations.ts";
import {
  decodeStoredTemplate,
  encodeStoredTemplate,
  fingerprintDatabase,
  isTestMigrationTemplateEnabled,
  makeMigrationTemplate,
  REGENERATED_SEED_COLUMNS,
  type Template,
} from "./migrationTemplate.ts";
import { makeDirectoryStore, sha256 } from "./migrationTemplateStore.ts";

// A fresh database prepared like Sqlite.layerSetup prepares one before migrating.
const inFreshDatabase = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;
    return yield* effect;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

interface Entry {
  readonly level: string;
  readonly message: unknown;
  readonly annotations: Readonly<Record<string, unknown>>;
}

const collectLogs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const entries: Array<Entry> = [];
    const collector = Logger.make((options) => {
      entries.push({
        level: options.logLevel,
        message: options.message,
        annotations: options.fiber.getRef(References.CurrentLogAnnotations),
      });
    });
    const result = yield* effect.pipe(
      Effect.provideService(Logger.CurrentLoggers, new Set([collector])),
      Effect.provideService(References.MinimumLogLevel, "All"),
    );
    return { result, entries };
  });

const seededRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fingerprint = yield* fingerprintDatabase();
  const rows: Record<string, ReadonlyArray<Record<string, unknown>>> = {};
  for (const [table, content] of Object.entries(fingerprint.tables)) {
    if (content.length === 0) continue;
    rows[table] = yield* sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${table}"`);
  }
  return rows;
});

const sameValue = (left: unknown, right: unknown) =>
  left instanceof Uint8Array && right instanceof Uint8Array
    ? Buffer.from(left).equals(Buffer.from(right))
    : Object.is(left, right);

it("server tests enable the template through their setup file", () => {
  assert.isTrue(isTestMigrationTemplateEnabled());
});

it.effect("a restored database has the same content and logs as a migrated one", () =>
  Effect.gen(function* () {
    const template = makeMigrationTemplate();
    const migrated = yield* inFreshDatabase(
      collectLogs(runMigrations()).pipe(
        // oxlint-disable-next-line effecttsgo/flat-map-map-to-zip-with -- legacy Jones pipeline keeps its sequential shape
        Effect.flatMap(({ entries }) =>
          fingerprintDatabase().pipe(Effect.map((fingerprint) => ({ entries, fingerprint }))),
        ),
      ),
    );
    const captured = yield* inFreshDatabase(
      template.wrap(runMigrations()).pipe(Effect.andThen(fingerprintDatabase())),
    );
    assert.equal(template.status(), "verifying");
    const restored = yield* inFreshDatabase(
      collectLogs(template.wrap(runMigrations())).pipe(
        // oxlint-disable-next-line effecttsgo/flat-map-map-to-zip-with -- legacy Jones pipeline keeps its sequential shape
        Effect.flatMap(({ entries }) =>
          Effect.all({ fingerprint: fingerprintDatabase(), rows: seededRows }).pipe(
            Effect.map((result) => ({ ...result, entries })),
          ),
        ),
      ),
    );
    assert.equal(template.status(), "verified");
    assert.deepStrictEqual(captured, migrated.fingerprint);
    assert.deepStrictEqual(restored.fingerprint, migrated.fingerprint);
    assert.deepStrictEqual(restored.entries, migrated.entries);
    assert.isAbove(migrated.entries.length, 0);

    // The restore evaluated the regenerated columns again instead of copying them.
    for (const [table, columns] of Object.entries(REGENERATED_SEED_COLUMNS)) {
      const rows = restored.rows[table];
      assert.isAbove(rows?.length ?? 0, 0, table);
      for (const row of rows ?? []) {
        for (const column of Object.keys(columns))
          assert.isString(row[column], `${table}.${column}`);
      }
    }

    // Later restores skip verification and still produce the same content.
    const again = yield* inFreshDatabase(
      template.wrap(runMigrations()).pipe(Effect.andThen(fingerprintDatabase())),
    );
    assert.deepStrictEqual(again, migrated.fingerprint);
  }),
);

it.live("only the regenerated seed columns differ between migrations at different times", () =>
  Effect.gen(function* () {
    const first = yield* inFreshDatabase(runMigrations().pipe(Effect.andThen(seededRows)));
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- SQLite's 'now' reads the OS clock, which no Effect clock controls; second-resolution seeds must change between runs.
    yield* Effect.sleep("1100 millis");
    const second = yield* inFreshDatabase(runMigrations().pipe(Effect.andThen(seededRows)));
    assert.deepStrictEqual(Object.keys(second).toSorted(), Object.keys(first).toSorted());
    const differing = new Set<string>();
    for (const [table, rows] of Object.entries(first)) {
      assert.equal(second[table]?.length, rows.length, table);
      rows.forEach((row, index) => {
        for (const [column, value] of Object.entries(row)) {
          if (!sameValue(second[table]?.[index]?.[column], value))
            differing.add(`${table}.${column}`);
        }
      });
    }
    const regenerated = Object.entries(REGENERATED_SEED_COLUMNS).flatMap(([table, columns]) =>
      Object.keys(columns).map((column) => `${table}.${column}`),
    );
    assert.deepStrictEqual([...differing].toSorted(), regenerated.toSorted());
  }),
);

it.effect("a database that already has schema runs the real migrations", () =>
  Effect.gen(function* () {
    const template = makeMigrationTemplate();
    yield* inFreshDatabase(template.wrap(runMigrations()));
    const result = yield* inFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE unrelated (value TEXT)`;
        yield* template.wrap(runMigrations());
        return yield* fingerprintDatabase();
      }),
    );
    assert.equal(template.status(), "verifying");
    assert.equal(result.objects[0]?.name, "unrelated");
    assert.isAbove(result.tables.effect_sql_migrations?.length ?? 0, 0);
  }),
);

// A template instance holds what one test process keeps in memory, so two instances that share a
// store stand in for two processes of one run.
const withStoreDirectory = <A, E, R>(use: (directory: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-migration-template-test-")),
    ),
    use,
    (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
  );

const sharedStore = (directory: string, sources = "sources") => ({
  store: makeDirectoryStore(directory),
  sourceDigest: sha256(sources),
});

// Counts how often a template ran the real migrations.
const countedMigrations = () => {
  let runs = 0;
  return {
    migrate: Effect.suspend(() => {
      runs += 1;
      return runMigrations();
    }),
    runs: () => runs,
  };
};

const storedFiles = (directory: string) =>
  NodeFS.readdirSync(directory).map((name) => NodePath.join(directory, name));

const migratedReference = inFreshDatabase(
  collectLogs(runMigrations()).pipe(
    // oxlint-disable-next-line effecttsgo/flat-map-map-to-zip-with -- keeps the order of the other cases
    Effect.flatMap(({ entries }) =>
      fingerprintDatabase().pipe(Effect.map((fingerprint) => ({ entries, fingerprint }))),
    ),
  ),
);

it.effect("a later process restores the stored template without running migrations", () =>
  withStoreDirectory((directory) =>
    Effect.gen(function* () {
      const migrated = yield* migratedReference;

      const first = makeMigrationTemplate(sharedStore(directory));
      const firstRuns = countedMigrations();
      yield* inFreshDatabase(first.wrap(firstRuns.migrate));
      assert.equal(firstRuns.runs(), 1);
      assert.equal(first.source(), "migration");
      assert.lengthOf(storedFiles(directory), 1);

      // Regenerated seed columns are evaluated on restore, never stored.
      const stored = JSON.parse(NodeFS.readFileSync(storedFiles(directory)[0]!, "utf8"));
      for (const seed of stored.seeds) {
        for (const column of Object.keys(REGENERATED_SEED_COLUMNS[seed.name] ?? {})) {
          assert.notInclude(seed.columns, `"${column}"`, `${seed.name}.${column}`);
        }
      }

      const second = makeMigrationTemplate(sharedStore(directory));
      const secondRuns = countedMigrations();
      const restored = yield* inFreshDatabase(
        collectLogs(second.wrap(secondRuns.migrate)).pipe(
          // oxlint-disable-next-line effecttsgo/flat-map-map-to-zip-with -- keeps the order of the other cases
          Effect.flatMap(({ entries }) =>
            Effect.all({ fingerprint: fingerprintDatabase(), rows: seededRows }).pipe(
              Effect.map((result) => ({ ...result, entries })),
            ),
          ),
        ),
      );
      assert.equal(secondRuns.runs(), 0);
      assert.equal(second.source(), "store");
      assert.equal(second.status(), "verified");
      assert.deepStrictEqual(restored.fingerprint, migrated.fingerprint);
      assert.deepStrictEqual(restored.entries, migrated.entries);
      for (const [table, columns] of Object.entries(REGENERATED_SEED_COLUMNS)) {
        for (const row of restored.rows[table] ?? []) {
          for (const column of Object.keys(columns))
            assert.isString(row[column], `${table}.${column}`);
        }
      }

      // The second process stored nothing new; its later databases restore from memory.
      assert.lengthOf(storedFiles(directory), 1);
      const again = yield* inFreshDatabase(
        second.wrap(secondRuns.migrate).pipe(Effect.andThen(fingerprintDatabase())),
      );
      assert.equal(secondRuns.runs(), 0);
      assert.deepStrictEqual(again, migrated.fingerprint);
    }),
  ),
);

it.effect("changed migration sources or a corrupt stored file run the real migrations", () =>
  withStoreDirectory((directory) =>
    Effect.gen(function* () {
      const migrated = yield* migratedReference;
      yield* inFreshDatabase(makeMigrationTemplate(sharedStore(directory)).wrap(runMigrations()));

      // Different sources select a different key, so nothing stored for the old ones applies.
      const changed = makeMigrationTemplate(sharedStore(directory, "changed sources"));
      const changedRuns = countedMigrations();
      yield* inFreshDatabase(changed.wrap(changedRuns.migrate));
      assert.equal(changedRuns.runs(), 1);
      assert.equal(changed.source(), "migration");
      assert.lengthOf(storedFiles(directory), 2);

      for (const file of storedFiles(directory)) NodeFS.writeFileSync(file, '{"format":1,"obj');
      const afterCorruption = makeMigrationTemplate(sharedStore(directory));
      const corruptRuns = countedMigrations();
      const result = yield* inFreshDatabase(
        afterCorruption.wrap(corruptRuns.migrate).pipe(Effect.andThen(fingerprintDatabase())),
      );
      assert.equal(corruptRuns.runs(), 1);
      assert.deepStrictEqual(result, migrated.fingerprint);

      // The process that migrated replaced the corrupt file, so the next one restores again.
      const next = makeMigrationTemplate(sharedStore(directory));
      const nextRuns = countedMigrations();
      yield* inFreshDatabase(next.wrap(nextRuns.migrate));
      assert.equal(nextRuns.runs(), 0);
      assert.equal(next.source(), "store");
    }),
  ),
);

it.effect("a stored template that does not restore its fingerprint falls back to migrations", () =>
  withStoreDirectory((directory) =>
    Effect.gen(function* () {
      const migrated = yield* migratedReference;
      yield* inFreshDatabase(makeMigrationTemplate(sharedStore(directory)).wrap(runMigrations()));
      // Drop one index: the file still decodes, but the restore no longer reproduces it.
      const [file] = storedFiles(directory);
      const stored = JSON.parse(NodeFS.readFileSync(file!, "utf8"));
      const index = stored.objects.findIndex(
        (object: { type: string; sql: string | null }) =>
          object.type === "index" && object.sql !== null,
      );
      assert.isAtLeast(index, 0);
      stored.objects.splice(index, 1);
      NodeFS.writeFileSync(file!, JSON.stringify(stored));

      const template = makeMigrationTemplate(sharedStore(directory));
      const runs = countedMigrations();
      const result = yield* inFreshDatabase(
        collectLogs(template.wrap(runs.migrate)).pipe(
          // oxlint-disable-next-line effecttsgo/flat-map-map-to-zip-with -- keeps the order of the other cases
          Effect.flatMap(({ entries }) =>
            fingerprintDatabase().pipe(Effect.map((fingerprint) => ({ entries, fingerprint }))),
          ),
        ),
      );
      assert.equal(runs.runs(), 1);
      assert.equal(template.status(), "disabled");
      assert.deepStrictEqual(result.fingerprint, migrated.fingerprint);
      assert.deepStrictEqual(result.entries, migrated.entries);
    }),
  ),
);

it("stored templates carry blobs and nested log values exactly and refuse what JSON cannot", () => {
  const template: Template = {
    objects: [
      { type: "table", name: "t", tbl_name: "t", sql: "CREATE TABLE t (v BLOB)" },
      { type: "index", name: "sqlite_autoindex_t_1", tbl_name: "t", sql: null },
    ],
    shadow: new Set(["t_data"]),
    seeds: new Map([
      [
        "t",
        {
          name: "t",
          columns: ["rowid", '"v"'],
          rows: [
            [1, new Uint8Array([0, 1, 254, 255])],
            [2, null],
            [3, "text"],
            [4, 1.5],
          ],
        },
      ],
    ]),
    fingerprint: '{"objects":[]}',
    logs: [
      {
        level: "Info",
        message: ["done", ["001_A", "002_B"], { b: "not a blob", o: { nested: true } }],
        annotations: { migration: "001_A", count: 2 },
      },
    ],
  };
  const stored = encodeStoredTemplate(template);
  assert.deepStrictEqual(decodeStoredTemplate(JSON.parse(JSON.stringify(stored))), template);

  for (const message of [[new Error("cause")], [Number.NaN], [-0], [1n]]) {
    assert.isUndefined(
      encodeStoredTemplate({ ...template, logs: [{ level: "Info", message, annotations: {} }] }),
    );
  }
  assert.isUndefined(decodeStoredTemplate({ ...(stored as object), format: 2 }));
  assert.isUndefined(
    decodeStoredTemplate({
      ...(stored as object),
      logs: [{ level: "All", message: ["x"], annotations: { o: {} } }],
    }),
  );
  assert.isUndefined(decodeStoredTemplate({ ...(stored as object), seeds: [{ name: "t" }] }));
});
