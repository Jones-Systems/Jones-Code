import * as NodeSqlite from "node:sqlite";
import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import { describe } from "vite-plus/test";
import * as SqliteClient from "../nodeSqliteClient.ts";
import { eventLoopTurn } from "./sqliteWriterAdmission.fixture.ts";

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
  options: Partial<SqliteClient.SqliteClientConfig> = {},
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
          ...options,
        }),
      ),
    );
    const db = new NodeSqlite.DatabaseSync(filename);
    const names = db.prepare("SELECT name FROM entries ORDER BY name").all();
    db.close();
    return names.map(({ name }) => name);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

/** SQLite ends the read transaction itself: a temporary table outgrows its page limit. */
const loseReadTransaction = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`SELECT * FROM entries`;
    yield* sql`CREATE TEMP TABLE IF NOT EXISTS spill(body)`;
    yield* sql`PRAGMA temp.max_page_count = 3`;
    yield* sql`INSERT INTO temp.spill VALUES (${tooLarge})`;
  });

const readerKinds = {
  pooled: {
    readerPool: {
      size: 2,
      interactiveQueueCapacity: 8,
      backgroundQueueCapacity: 8,
      interactiveQueueTimeoutMs: 3_000,
      backgroundQueueTimeoutMs: 3_000,
      leaseWatchdogMs: 60_000,
    },
  },
  legacy: {},
  configured: { readerFailureMode: "fail" },
  "on the writer thread": { readerWorker: false },
  "on this thread": { readerWorker: false, writerWorker: false },
} as const;

describe.concurrent("isolated lost-transaction recovery", () => {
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
                      [
                        insert(sql, "large", tooLarge),
                        insert(sql, "sibling"),
                        insert(sql, "third"),
                      ],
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
                    yield* sql
                      .withTransaction(insert(sql, "second nested"))
                      .pipe(Effect.ignoreCause);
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

  it.effect.each(Object.keys(readerKinds) as Array<keyof typeof readerKinds>)(
    "keeps reading after SQLite ends a read transaction (%s reader)",
    (kind) =>
      savedAfter(
        (sql) =>
          Effect.gen(function* () {
            yield* insert(sql, "kept");
            const names = sql`SELECT name FROM entries`.pipe(SqliteClient.readOnly);
            const lost = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* loseReadTransaction(sql).pipe(Effect.ignore);
                  const refused = yield* sql`SELECT name FROM entries`.pipe(
                    Effect.flip,
                    Effect.orDie,
                  );
                  assert.match(
                    messageOf(refused),
                    /database or disk is full/,
                    "one snapshot or none",
                  );
                }),
              )
              .pipe(SqliteClient.readOnly, Effect.flip);
            assert.match(messageOf(lost), /database or disk is full/);
            assert.lengthOf(yield* names, 1);

            // The caller lets go of its connection without any cleanup statement.
            yield* Effect.scoped(
              Effect.gen(function* () {
                const connection = yield* sql.reserve;
                const run = (text: string, params: ReadonlyArray<unknown> = []) =>
                  connection.executeUnprepared(text, params, undefined);
                yield* run("BEGIN");
                yield* run("SELECT * FROM entries");
                yield* run("CREATE TEMP TABLE IF NOT EXISTS spill(body)");
                yield* run("PRAGMA temp.max_page_count = 3");
                const failure = yield* run("INSERT INTO temp.spill VALUES (?)", [tooLarge]).pipe(
                  Effect.flip,
                );
                assert.match(messageOf(failure), /database or disk is full/);
              }),
            ).pipe(SqliteClient.readOnly);
            for (let read = 0; read < 6; read++) assert.lengthOf(yield* names, 1);
            yield* sql.withTransaction(names).pipe(SqliteClient.readOnly);

            // This one lets go of a snapshot that is still open. The main-thread client has no
            // reader lease to end it with.
            if (kind !== "on this thread")
              yield* Effect.scoped(
                Effect.flatMap(sql.reserve, (connection) =>
                  Effect.andThen(
                    connection.executeUnprepared("BEGIN", [], undefined),
                    connection.executeUnprepared("SELECT * FROM entries", [], undefined),
                  ),
                ),
              ).pipe(SqliteClient.readOnly);
            yield* insert(sql, "next write");
            for (let read = 0; read < 6; read++) assert.lengthOf(yield* names, 2, "a new snapshot");
            yield* sql.withTransaction(names).pipe(SqliteClient.readOnly);
          }),
        true,
        readerKinds[kind],
      ).pipe(Effect.map((saved) => assert.deepEqual(saved, ["kept", "next write"]))),
  );
});

/** The checkpoint worker is the last one the client starts; readers follow on demand. */
const withCheckpointWorker = <A, E>(
  use: (worker: () => NodeWorkerThreads.Worker) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const workers: Array<NodeWorkerThreads.Worker> = [];
    const record = (worker: NodeWorkerThreads.Worker) => workers.push(worker);
    yield* Effect.acquireRelease(
      Effect.sync(() => process.on("worker", record)),
      () => Effect.sync(() => process.off("worker", record)),
    );
    return yield* use(() => workers.at(-1)!);
  }).pipe(Effect.scoped);

describe("checkpoint worker exit recovery", { concurrent: false }, () => {
  it.effect.each([true, false])(
    "keeps writing when the checkpoint worker exits during a lost transaction (writerWorker=%s)",
    (writerWorker) =>
      withCheckpointWorker((worker) =>
        Effect.gen(function* () {
          const saved = yield* savedAfter(
            (sql) =>
              Effect.gen(function* () {
                const failure = yield* sql
                  .withTransaction(
                    Effect.gen(function* () {
                      yield* insert(sql, "before");
                      yield* insert(sql, "large", tooLarge).pipe(Effect.ignore);
                      // Node announces a new worker on the next tick.
                      yield* eventLoopTurn;
                      yield* Effect.promise(() => worker().terminate());
                      // The setting is restored now, while the transaction still awaits its cleanup.
                      for (let write = 0; write < 5; write++) {
                        const refused = yield* insert(sql, "unprotected").pipe(
                          Effect.flip,
                          Effect.orDie,
                        );
                        assert.match(messageOf(refused), /database or disk is full/);
                      }
                    }),
                  )
                  .pipe(Effect.flip);
                assert.match(messageOf(failure), /database or disk is full/);
                yield* insert(sql, "next");
                yield* sql.withTransaction(insert(sql, "next transaction"));
                const names = sql`SELECT name FROM entries`.pipe(SqliteClient.readOnly);
                assert.lengthOf(yield* names, 2);
              }),
            writerWorker,
            { checkpointWorker: true },
          );
          assert.deepEqual(saved, ["next", "next transaction"]);
        }),
      ),
  );

  it.effect("tries again after it could not take checkpoints back from an exited worker", () =>
    withCheckpointWorker((worker) =>
      Effect.gen(function* () {
        const saved = yield* savedAfter((sql) =>
          Effect.gen(function* () {
            const target = worker();
            const terminate = target.terminate.bind(target);
            let attempts = 0;
            target.terminate = () =>
              attempts++ === 0 ? Promise.reject(new Error("not yet")) : terminate();
            yield* Effect.promise(terminate);
            yield* insert(sql, "retried");
            assert.equal(attempts, 2);
          }),
        );
        assert.deepEqual(saved, ["retried"]);
      }),
    ),
  );
});

/** Every way one statement can fail; each runs as a write and as a read. */
const failures: Record<
  string,
  (sql: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError.SqlError>
> = {
  "unknown table": (sql) => sql`SELECT * FROM missing`,
  constraint: (sql) => sql`INSERT INTO entries VALUES (NULL, 'x')`,
  "full disk": (sql) => insert(sql, "large", tooLarge),
  "full disk in a batch": (sql) => sql.batch([insert(sql, "large", tooLarge), insert(sql, "a")]),
  "full disk in an atomic batch": (sql) =>
    SqliteClient.withAtomicBatches(sql, (batch) =>
      batch([insert(sql, "a"), insert(sql, "large", tooLarge)]),
    ),
  "full disk in a transaction": (sql) =>
    sql.withTransaction(Effect.andThen(insert(sql, "a"), insert(sql, "large", tooLarge))),
  "full disk in a nested transaction": (sql) =>
    sql.withTransaction(sql.withTransaction(insert(sql, "large", tooLarge))),
  "full temporary storage in a transaction": (sql) => sql.withTransaction(loseReadTransaction(sql)),
  "rejected commit": (sql) =>
    sql.withTransaction(sql`INSERT INTO children VALUES ('missing parent')`),
  "rejected begin": (sql) => sql.withTransaction(sql`BEGIN`),
  "abandoned lost transaction": (sql) =>
    Effect.scoped(
      Effect.gen(function* () {
        const connection = yield* sql.reserve;
        const run = (text: string, params: ReadonlyArray<unknown> = []) =>
          connection.executeUnprepared(text, params, undefined);
        yield* run("BEGIN");
        yield* run("INSERT INTO entries VALUES ('large', ?)", [tooLarge]);
      }),
    ),
};

describe.concurrent("recovery after failed statements", () => {
  it.effect.each([...Object.keys(readerKinds), "uncoordinated"] as Array<
    keyof typeof readerKinds | "uncoordinated"
  >)("serves the next write and read after any failed statement (%s)", (kind) =>
    Effect.gen(function* () {
      let expected = 0;
      const saved = yield* savedAfter(
        (sql) =>
          Effect.gen(function* () {
            yield* sql`CREATE TABLE parents(name TEXT PRIMARY KEY)`;
            yield* sql`CREATE TABLE children(
            parent TEXT REFERENCES parents(name) DEFERRABLE INITIALLY DEFERRED
          )`;
            for (const [name, fail] of Object.entries(failures)) {
              for (const attempt of [fail(sql), fail(sql).pipe(SqliteClient.readOnly)]) {
                assert.isTrue(Exit.isFailure(yield* Effect.exit(attempt)), name);
                yield* insert(sql, "next");
                expected++;
                // Twice, so a pool that rotates would reach the reader that failed.
                for (let read = 0; read < 2; read++) {
                  const rows = yield* sql`SELECT name FROM entries`.pipe(SqliteClient.readOnly);
                  assert.lengthOf(rows, expected, name);
                }
              }
            }
          }),
        true,
        kind === "uncoordinated" ? { checkpointWorker: undefined } : readerKinds[kind],
      );
      assert.deepEqual(
        saved,
        Array.from({ length: expected }, () => "next"),
      );
    }),
  );
});
