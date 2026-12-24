import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as SqliteClient from "../nodeSqliteClient.ts";

const small = "s";
/** Does not fit in the pages left, so SQLite reports SQLITE_FULL and rolls everything back. */
const tooLarge = "x".repeat(1024 * 1024);

const insert = (sql: SqlClient.SqlClient, name: string, body = small) =>
  sql`INSERT INTO entries VALUES (${name}, ${body})`;

const messageOf = (error: SqlError.SqlError) => String((error.reason.cause as Error).message);

/** Runs against a full database, then reopens the file to see what was really saved. */
const savedAfter = <E>(
  use: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, E>,
  writerWorker = true,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "jones-lost-transaction-" });
    const filename = path.join(directory, "state.sqlite");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL, body TEXT NOT NULL)`;
      yield* sql`PRAGMA max_page_count = 20`;
      yield* use(sql);
    }).pipe(
      Effect.provide(
        SqliteClient.layer({
          filename,
          readerWorker: writerWorker,
          checkpointWorker: writerWorker,
          writerWorker,
        }),
      ),
    );
    const db = new NodeSqlite.DatabaseSync(filename);
    const names = db.prepare("SELECT name FROM entries ORDER BY name").all();
    db.close();
    return names.map(({ name }) => name);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect.each([true, false])(
  "saves nothing from a transaction SQLite ended under concurrent statements (writerWorker=%s)",
  (writerWorker) =>
    Effect.gen(function* () {
      const saved = yield* savedAfter(
        (sql) =>
          Effect.gen(function* () {
            const failure = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* insert(sql, "before");
                  yield* Effect.all(
                    [insert(sql, "large", tooLarge), insert(sql, "sibling"), insert(sql, "third")],
                    { concurrency: "unbounded" },
                  );
                }),
              )
              .pipe(Effect.flip);
            assert.match(messageOf(failure), /database or disk is full/);
            yield* insert(sql, "next lease");
          }),
        writerWorker,
      );
      assert.deepEqual(saved, ["next lease"]);
    }),
);

it.effect.each([true, false])(
  "fails the transaction with the original error when its caller ignores it (writerWorker=%s)",
  (writerWorker) =>
    Effect.gen(function* () {
      const saved = yield* savedAfter(
        (sql) =>
          Effect.gen(function* () {
            const failure = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* insert(sql, "before");
                  yield* insert(sql, "large", tooLarge).pipe(Effect.ignore);
                  yield* insert(sql, "after").pipe(Effect.ignore);
                  yield* sql
                    .batch([insert(sql, "batch 1"), insert(sql, "batch 2")])
                    .pipe(Effect.ignore);
                }),
              )
              .pipe(Effect.flip);
            assert.match(messageOf(failure), /database or disk is full/);
            yield* sql.withTransaction(insert(sql, "next transaction"));
          }),
        writerWorker,
      );
      assert.deepEqual(saved, ["next transaction"]);
    }),
);

it.effect.each([true, false])(
  "ends the outer transaction when a nested one loses it (writerWorker=%s)",
  (writerWorker) =>
    Effect.gen(function* () {
      const saved = yield* savedAfter(
        (sql) =>
          Effect.gen(function* () {
            const exit = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* insert(sql, "outer");
                  yield* sql
                    .withTransaction(
                      Effect.andThen(
                        insert(sql, "nested"),
                        sql.batch([
                          insert(sql, "batched"),
                          insert(sql, "large", tooLarge),
                          insert(sql, "rest of batch"),
                        ]),
                      ),
                    )
                    .pipe(Effect.ignoreCause);
                  yield* insert(sql, "after nested").pipe(Effect.ignoreCause);
                  yield* sql.withTransaction(insert(sql, "second nested")).pipe(Effect.ignoreCause);
                }),
              )
              .pipe(Effect.flip);
            assert.match(messageOf(exit), /database or disk is full/);
            yield* insert(sql, "next lease");
          }),
        writerWorker,
      );
      assert.deepEqual(saved, ["next lease"]);
    }),
);

it.effect("lets an explicit ROLLBACK recover a reserved connection", () =>
  Effect.gen(function* () {
    const saved = yield* savedAfter((sql) =>
      Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* sql.reserve;
          const run = (text: string, params: ReadonlyArray<unknown> = []) =>
            connection.executeUnprepared(text, params, undefined);
          const add = "INSERT INTO entries VALUES (?, ?)";
          yield* run("BEGIN IMMEDIATE");
          yield* run(add, ["large", tooLarge]).pipe(Effect.flip);
          const refused = yield* run(add, ["unprotected", small]).pipe(Effect.flip);
          assert.match(messageOf(refused), /database or disk is full/);
          yield* run("ROLLBACK");
          yield* run("BEGIN IMMEDIATE");
          yield* run(add, ["recovered", small]);
          yield* run("COMMIT");
        }),
      ),
    );
    assert.deepEqual(saved, ["recovered"]);
  }),
);

it.effect("still commits after an error that leaves the transaction open", () =>
  Effect.gen(function* () {
    const saved = yield* savedAfter((sql) =>
      sql.withTransaction(
        Effect.gen(function* () {
          yield* insert(sql, "before");
          yield* sql`INSERT INTO entries VALUES (NULL, 'x')`.pipe(Effect.flip);
          yield* insert(sql, "after");
        }),
      ),
    );
    assert.deepEqual(saved, ["after", "before"]);
  }),
);
