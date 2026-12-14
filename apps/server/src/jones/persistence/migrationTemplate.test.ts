import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../../persistence/Migrations.ts";
import {
  fingerprintDatabase,
  isTestMigrationTemplateEnabled,
  makeMigrationTemplate,
  REGENERATED_SEED_COLUMNS,
} from "./migrationTemplate.ts";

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
