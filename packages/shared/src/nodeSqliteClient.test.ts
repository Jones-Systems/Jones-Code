// oxlint-disable-next-line effecttsgo/node-builtin-import -- Verifies piggybacked WAL observation avoids main-thread statSync calls.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import type * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";

import * as SqliteClient from "./nodeSqliteClient.ts";
import { withReadPriority } from "./jones/sqliteReadPriority.ts";
import type { SqliteReaderPoolOptions } from "./jones/sqliteReaderContracts.ts";

const startedWorkers = vi.hoisted((): Array<NodeWorkerThreads.Worker> => []);
const workerExits = vi.hoisted(() => new WeakMap<NodeWorkerThreads.Worker, Promise<void>>());
const silentWorkers = vi.hoisted(() => ({
  on: false,
  readyOnTerminate: false,
  terminationGate: undefined as Promise<void> | undefined,
  rejectTermination: false,
}));
const readerDiagnostic = vi.hoisted(() => ({
  port: undefined as NodeWorkerThreads.MessagePort | undefined,
  gate: undefined as SharedArrayBuffer | undefined,
}));
type WriterFault = "begin-reply" | "unknown-begin-reply" | "posted-update" | "rollback" | "close";
const writerDiagnostic = vi.hoisted(() => ({
  config: undefined as
    | { fault: WriterFault; port: NodeWorkerThreads.MessagePort; gate: Int32Array }
    | undefined,
}));
const walObservationDiagnostic = vi.hoisted(() => ({
  control: undefined as Int32Array | undefined,
}));
const workerTerminals = vi.hoisted(
  () =>
    new WeakMap<
      NodeWorkerThreads.Worker,
      {
        error?: Error;
        exitCode?: number;
        terminationRequested: boolean;
        terminationRequests: number;
      }
    >(),
);
const checkpointDiagnostic = vi.hoisted(() => ({
  port: undefined as NodeWorkerThreads.MessagePort | undefined,
  gate: undefined as SharedArrayBuffer | undefined,
}));
const failingWorkers = vi.hoisted(() => ({ message: undefined as string | undefined }));
const checkpointWorkers = vi.hoisted((): Array<NodeWorkerThreads.Worker> => []);
const checkpointWorkerOverrides = vi.hoisted(() => ({
  frames: undefined as number | undefined,
  maxAgeMs: undefined as number | undefined,
}));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class RecordedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      // Worker timers run outside the test clock. Shorten the interval and await worker replies.
      const data = args[1]?.workerData;
      if (data?.frames !== undefined) {
        data.frames = checkpointWorkerOverrides.frames ?? data.frames;
        data.maxAgeMs = checkpointWorkerOverrides.maxAgeMs ?? 25;
      }
      if (checkpointDiagnostic.port) {
        const [source, options] = args;
        // Observe the real first prepare on a separate port: parentPort messages acknowledge checks.
        const prelude = `
const __diagnostic = require("node:worker_threads").workerData.checkpointDiagnostic;
const __prototype = require("node:sqlite").DatabaseSync.prototype;
const __prepare = __prototype.prepare;
__prototype.prepare = function (...args) {
  __prototype.prepare = __prepare;
  __diagnostic.port.postMessage("first-prepare");
  __diagnostic.port.close();
  if (__diagnostic.gate) Atomics.wait(new Int32Array(__diagnostic.gate), 0, 0);
  return Reflect.apply(__prepare, this, args);
};
`;
        args = [
          prelude + String(source),
          {
            ...options,
            workerData: {
              ...options?.workerData,
              checkpointDiagnostic: {
                port: checkpointDiagnostic.port,
                gate: checkpointDiagnostic.gate,
              },
            },
            transferList: [...(options?.transferList ?? []), checkpointDiagnostic.port],
          },
        ];
      }
      if (readerDiagnostic.port) {
        const [source, options] = args;
        // Block only the marked statement in the real reader, after its startup handshake.
        const prelude = `
const __readerDiagnostic = require("node:worker_threads").workerData.readerDiagnostic;
const __readerPrototype = require("node:sqlite").DatabaseSync.prototype;
const __readerPrepare = __readerPrototype.prepare;
__readerPrototype.prepare = function (sql, ...args) {
  if (sql.includes("__reader_progress__")) {
    __readerDiagnostic.port.postMessage("query-start");
    __readerDiagnostic.port.close();
    Atomics.wait(new Int32Array(__readerDiagnostic.gate), 0, 0);
  }
  return Reflect.apply(__readerPrepare, this, [sql, ...args]);
};
`;
        args = [
          prelude + String(source),
          {
            ...options,
            workerData: {
              ...options?.workerData,
              readerDiagnostic: { port: readerDiagnostic.port, gate: readerDiagnostic.gate },
            },
            transferList: [...(options?.transferList ?? []), readerDiagnostic.port],
          },
        ];
      }
      if (writerDiagnostic.config && args[1]?.workerData?.requireWal === false) {
        const [source, options] = args;
        const diagnostic = writerDiagnostic.config;
        const prelude = `
const __writer = require("node:worker_threads").workerData.writerDiagnostic;
const __parent = require("node:worker_threads").parentPort;
const __sqlite = require("node:sqlite").DatabaseSync.prototype;
const __failBegin = __writer.fault === "begin-reply" || __writer.fault === "unknown-begin-reply";
const __postReply = __parent.postMessage.bind(__parent);
if (__writer.fault === "unknown-begin-reply") {
  __parent.postMessage = (reply) => {
    if (reply.error?.message === "BEGIN stepped before its reply failed") delete reply.isTransaction;
    __postReply(reply);
  };
}
const __wait = (event) => {
  __writer.port.postMessage(event);
  Atomics.wait(__writer.gate, 0, 0);
};
const __prepareWriter = __sqlite.prepare;
let __failedBegin = false;
__sqlite.prepare = function (sql, ...args) {
  const statement = Reflect.apply(__prepareWriter, this, [sql, ...args]);
  if (__failBegin && sql === "BEGIN IMMEDIATE" && !__failedBegin) {
    const run = statement.run.bind(statement);
    statement.run = (...params) => {
      __failedBegin = true;
      run(...params);
      this.exec("INSERT INTO entries VALUES ('abandoned')");
      throw new Error("BEGIN stepped before its reply failed");
    };
  }
  if (__writer.fault === "posted-update" && sql.includes("__paused_writer__")) {
    const run = statement.run.bind(statement);
    statement.run = (...params) => {
      const result = run(...params);
      __wait("posted-update");
      return result;
    };
  }
  return statement;
};
const __execWriter = __sqlite.exec;
__sqlite.exec = function (sql, ...args) {
  if (sql === "ROLLBACK") {
    if (__failBegin) __wait("reset-start");
    if (__writer.fault === "rollback" || __writer.fault === "close") {
      throw new Error("synthetic full ROLLBACK failure");
    }
  }
  return Reflect.apply(__execWriter, this, [sql, ...args]);
};
const __closeWriter = __sqlite.close;
let __closeFailed = false;
__sqlite.close = function () {
  if (__writer.fault === "close" && !__closeFailed) {
    __closeFailed = true;
    throw new Error("synthetic writer closure failure");
  }
  __closeWriter.call(this);
  Atomics.add(__writer.gate, 1, 1);
};
`;
        args = [
          prelude + String(source),
          {
            ...options,
            workerData: { ...options?.workerData, writerDiagnostic: diagnostic },
            transferList: [...(options?.transferList ?? []), diagnostic.port],
          },
        ];
      }
      if (walObservationDiagnostic.control && args[1]?.workerData?.observeWal === true) {
        const [source, options] = args;
        const control = walObservationDiagnostic.control;
        const prelude = `
const __walControl = require("node:worker_threads").workerData.walObservationControl;
const __walParent = require("node:worker_threads").parentPort;
const __walSqlite = require("node:sqlite").DatabaseSync.prototype;
const __walFs = require("node:fs");
const __walFilename = require("node:worker_threads").workerData.filename + "-wal";
const __walPrepare = __walSqlite.prepare;
__walSqlite.prepare = function (sql, ...args) {
  const statement = Reflect.apply(__walPrepare, this, [sql, ...args]);
  if (sql === "PRAGMA wal_checkpoint(NOOP)") {
    Atomics.add(__walControl, 1, 1);
    const get = statement.get.bind(statement);
    statement.get = (...params) => {
      if (Atomics.load(__walControl, 0) === 2) return { busy: 0, log: "invalid", checkpointed: 0 };
      return get(...params);
    };
  }
  if (sql === "PRAGMA journal_size_limit") {
    Atomics.add(__walControl, 2, 1);
    const get = statement.get.bind(statement);
    statement.get = (...params) => {
      if (Atomics.load(__walControl, 0) === 7 || Atomics.compareExchange(__walControl, 0, 3, 0) === 3) {
        return { journal_size_limit: Number.NaN };
      }
      return get(...params);
    };
    const iterate = statement.iterate.bind(statement);
    statement.iterate = (...params) => {
      if (Atomics.load(__walControl, 0) === 7) {
        throw new Error("synthetic journal size limit query failure");
      }
      return iterate(...params);
    };
  }
  return statement;
};
const __walStatSync = __walFs.statSync;
__walFs.statSync = function (target, ...args) {
  if (target === __walFilename) {
    Atomics.add(__walControl, 3, 1);
    const mode = Atomics.load(__walControl, 0);
    if (mode === 1 || Atomics.compareExchange(__walControl, 0, 6, 0) === 6) {
      throw Object.assign(new Error("synthetic EACCES"), { code: "EACCES" });
    }
    if (mode === 5) throw Object.assign(new Error("synthetic ENOENT"), { code: "ENOENT" });
  }
  return Reflect.apply(__walStatSync, this, [target, ...args]);
};
const __walPostMessage = __walParent.postMessage.bind(__walParent);
__walParent.postMessage = (reply, ...rest) => {
  if (
    Atomics.load(__walControl, 0) === 4 &&
    reply &&
    typeof reply === "object" &&
    "wal" in reply
  ) {
    const { wal: _omitted, ...withoutWal } = reply;
    return __walPostMessage(withoutWal, ...rest);
  }
  return __walPostMessage(reply, ...rest);
};
`;
        args = [
          prelude + String(source),
          {
            ...options,
            workerData: { ...options?.workerData, walObservationControl: control },
          },
        ];
      }
      super(
        ...((silentWorkers.on
          ? ["setInterval(() => {}, 1 << 30);", { eval: true }]
          : failingWorkers.message !== undefined
            ? [`throw new Error(${JSON.stringify(failingWorkers.message)});`, { eval: true }]
            : args) as ConstructorParameters<typeof actual.Worker>),
      );
      const terminal = { terminationRequested: false, terminationRequests: 0 } as {
        error?: Error;
        exitCode?: number;
        terminationRequested: boolean;
        terminationRequests: number;
      };
      workerTerminals.set(this, terminal);
      this.on("error", (error) => {
        terminal.error = error;
      });
      this.on("exit", (code) => {
        terminal.exitCode = code;
      });
      startedWorkers.push(this);
      workerExits.set(this, new Promise((resolve) => this.once("exit", () => resolve())));
      if (data?.frames !== undefined) checkpointWorkers.push(this);
    }
    override terminate() {
      const terminal = workerTerminals.get(this)!;
      terminal.terminationRequested = true;
      terminal.terminationRequests++;
      // A "ready" already queued when termination starts reaches the parent before "exit".
      if (silentWorkers.readyOnTerminate) this.emit("message", { type: "ready" });
      const gate = silentWorkers.terminationGate;
      const termination =
        gate === undefined ? super.terminate() : gate.then(() => super.terminate());
      // The real worker still exits; only the parent's cleanup proof is rejected.
      return silentWorkers.rejectTermination
        ? termination.then(() => {
            throw new Error("synthetic termination rejection");
          })
        : termination;
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

const withReaderClient = <A, E>(
  use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-reader-" });
    const filename = path.join(directory, "state.sqlite");
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('first')`;
      return yield* use(sql);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const countEntries = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ count: number }>`SELECT COUNT(*) AS count FROM entries`,
    (rows) => rows[0]?.count,
  );

const layer = it.layer(SqliteClient.layer({ filename: ":memory:" }));

layer("NodeSqliteClient", (it) => {
  it.effect("retries preparing a query after the missing schema becomes available", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const select = sql<{ name: string }>`SELECT name FROM created_after_prepare_failure`;
      const error = yield* select.pipe(Effect.flip);
      assert.equal(error._tag, "SqlError");
      assert.equal(error.reason.operation, "prepare");

      yield* sql`CREATE TABLE created_after_prepare_failure(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO created_after_prepare_failure VALUES ('recovered')`;
      assert.deepEqual(yield* select, [{ name: "recovered" }]);
      assert.deepEqual(yield* select.values, [["recovered"]]);
    }),
  );
});

const makeTempDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-transaction-" });
  const filename = path.join(directory, "state.sqlite");
  const other = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
    (database) => Effect.sync(() => database.close()),
  );
  yield* Effect.sync(() => {
    other.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE counters(id INTEGER PRIMARY KEY, value INTEGER NOT NULL);
      INSERT INTO counters VALUES (1, 0);
    `);
  });
  return { filename, other };
});

it.effect.each([false, true])("batches worker results without losing rows (reader=%s)", (reader) =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const route = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        reader ? effect.pipe(SqliteClient.readOnly) : effect;
      yield* route(sql`SELECT 1`);
      const worker = startedWorkers
        .filter((candidate) => !checkpointWorkers.includes(candidate))
        .at(-1)!;
      const batches: Array<ReadonlyArray<unknown>> = [];
      const record = (reply: { rows?: ReadonlyArray<unknown> }) => {
        if (Array.isArray(reply.rows) && reply.rows.length > 0) batches.push(reply.rows);
      };
      worker.prependListener("message", record);
      yield* Effect.gen(function* () {
        const text = "x".repeat(16 * 1024);
        const query = sql<{ n: number; text: string }>`
          WITH RECURSIVE sequence(n) AS (
            SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 300
          ) SELECT n, ${text} AS text FROM sequence
        `;
        const rows = yield* reader ? route(query.values) : query;
        assert.equal(rows.length, 300);
        for (const [index, row] of rows.entries()) {
          assert.deepEqual(row, reader ? [index + 1, text] : { n: index + 1, text });
        }
        assert.isAbove(batches.length, 1);
        for (const batch of batches) {
          assert.isAtMost(batch.length, 16_384);
          assert.isAtMost(batch.length * text.length * 2, 8 * 1024 * 1024);
        }
        batches.length = 0;
        const narrow = sql<{ n: number }>`
          WITH RECURSIVE sequence(n) AS (
            SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 10000
          ) SELECT n FROM sequence
        `;
        const narrowRows = yield* reader ? route(narrow.values) : narrow;
        assert.equal(narrowRows.length, 10_000);
        assert.deepEqual(narrowRows.at(-1), reader ? [10_000] : { n: 10_000 });
        assert.equal(batches.length, 1);
        if (!reader) {
          const [first, empty, last] = yield* sql.batch([narrow, sql`SELECT 1 WHERE 0`, narrow]);
          assert.deepEqual(first, narrowRows);
          assert.deepEqual(empty, []);
          assert.deepEqual(last, narrowRows);
          const large = "x".repeat(70_000);
          const lengths = yield* sql.batch([
            sql`SELECT length(${large}) AS size`,
            sql`SELECT 1 WHERE 0`,
            sql`SELECT length(${large + "!"}) AS size`,
          ]);
          assert.deepEqual(lengths, [[{ size: 70_000 }], [], [{ size: 70_001 }]]);
        }
      }).pipe(Effect.ensuring(Effect.sync(() => worker.off("message", record))));
    }).pipe(
      Effect.provide(SqliteClient.layer({ filename, writerWorker: true, readerWorker: true })),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("stops an interrupted scan and skips a canceled read queued behind it", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const query = (limit: number) => sql`
        WITH RECURSIVE sequence(n) AS (
          SELECT 1 FROM entries WHERE name = 'first'
          UNION ALL SELECT n + 1 FROM sequence WHERE n < ${limit}
        ) SELECT n FROM sequence
      `;
      const reads = Effect.gen(function* () {
        const worker = startedWorkers.at(-1)!;
        const scan = yield* Effect.forkChild(query(65_536), { startImmediately: true });
        // SQLite raises integer overflow if it takes even the first step of this read.
        const queued = yield* Effect.forkChild(sql`SELECT abs(-9223372036854775808)`, {
          startImmediately: true,
        });
        const batches: Array<number | "error"> = [];
        const interrupt = (reply: { rows?: ReadonlyArray<unknown>; more?: boolean }) => {
          batches.push(reply.rows?.length ?? "error");
          if (reply.more) {
            scan.interruptUnsafe();
            queued.interruptUnsafe();
          }
        };
        // One transaction keeps all three reads on this worker. Cancel before the first acknowledgment.
        worker.prependListener("message", interrupt);
        const count = yield* countEntries(sql).pipe(
          Effect.ensuring(Effect.sync(() => worker.off("message", interrupt))),
        );
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(scan)));
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(queued)));
        assert.deepEqual(batches.slice(1), [0, 0, 1]);
        assert.equal(count, 1);
      });
      yield* sql.withTransaction(reads).pipe(SqliteClient.readOnly);
      yield* sql`INSERT INTO entries VALUES ('second')`;
      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 2);
      assert.deepEqual(yield* query(2).pipe(SqliteClient.readOnly), [{ n: 1 }, { n: 2 }]);
    }),
  ),
);

it.effect("coalesces savepoints with queries and preserves nested rollback", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const worker = startedWorkers.filter((entry) => !checkpointWorkers.includes(entry)).at(-1)!;
      using messages = vi.spyOn(worker, "postMessage");
      yield* sql.withTransaction(
        Effect.forEach(Array.from({ length: 53 }), () => sql.withTransaction(Effect.void)),
      );
      assert.equal(messages.mock.calls.length, 2);

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE counters SET value = 1 WHERE id = 1`;
          const failure = yield* sql
            .withTransaction(
              sql`UPDATE counters SET value = 2 WHERE id = 1`.pipe(
                Effect.andThen(Effect.fail("bad update")),
              ),
            )
            .pipe(Effect.flip);
          assert.equal(failure, "bad update");
          const sent = messages.mock.calls.length;
          assert.equal(
            yield* sql.withTransaction(Effect.fail("empty update")).pipe(Effect.flip),
            "empty update",
          );
          assert.equal(messages.mock.calls.length, sent);
          assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`, [{ value: 1 }]);
          assert.deepEqual(messages.mock.calls.at(-1)?.[0].savepoints, []);
          yield* sql.withTransaction(
            sql
              .withTransaction(
                sql`UPDATE counters SET value = 3 WHERE id = 1`.pipe(
                  Effect.andThen(Effect.fail("nested update")),
                ),
              )
              .pipe(Effect.flip),
          );
          assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`, [{ value: 1 }]);

          yield* sql.withTransaction(sql`UPDATE counters SET value = 4 WHERE id = 1`);
          yield* sql`UPDATE counters SET value = 5 WHERE id = 1`;
          const unsent = yield* sql
            .withTransaction(sql.unsafe("SELECT ?", [Symbol("uncloneable")]))
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(unsent));
        }),
      );
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`, [{ value: 5 }]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reuses a worker query after an iterator constraint failure", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE unique_entries(name TEXT UNIQUE)`;
      const insert = (name: string) =>
        sql<{ name: string }>`INSERT INTO unique_entries VALUES (${name}) RETURNING name`;
      yield* insert("first");
      const error = yield* insert("first").pipe(Effect.flip);
      assert.equal(error.reason._tag, "UniqueViolation");
      assert.deepEqual(yield* insert("second"), [{ name: "second" }]);
      const worker = startedWorkers.filter((entry) => !checkpointWorkers.includes(entry)).at(-1)!;
      using messages = vi.spyOn(worker, "postMessage");
      const failed = yield* SqliteClient.withAtomicBatches(sql, (batch) =>
        batch([insert("third"), insert("first")]),
      ).pipe(Effect.flip);
      assert.equal(failed.reason._tag, "UniqueViolation");
      assert.equal(messages.mock.calls.length, 1);
      assert.deepEqual(
        yield* SqliteClient.withAtomicBatches(sql, (batch) =>
          batch([
            insert("rolled back"),
            sql`DELETE FROM unique_entries WHERE name = 'rolled back'`,
          ]),
        ),
        [[{ name: "rolled back" }], []],
      );
      assert.equal(messages.mock.calls.length, 2);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const rejected = yield* sql
            .withTransaction(sql.batch([insert("third"), insert("first")]))
            .pipe(Effect.flip);
          assert.equal(rejected.reason._tag, "UniqueViolation");
          const before = messages.mock.calls.length;
          const rows = yield* sql.batch([
            insert("third"),
            sql`UPDATE unique_entries SET name = 'fourth' WHERE name = 'third'`,
            sql`SELECT name FROM unique_entries ORDER BY rowid`,
          ]);
          assert.equal(messages.mock.calls.length - before, 1);
          assert.deepEqual(rows, [
            [{ name: "third" }],
            [],
            [{ name: "first" }, { name: "second" }, { name: "fourth" }],
          ]);
        }),
      );
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Start before the writer opens so its startup reply shares the fake clock. Workers keep real timers.
const fakeCheckpointNotifications = Effect.acquireRelease(
  Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout"] })),
  () => Effect.sync(() => vi.useRealTimers()),
);

it.effect("notifies the checkpoint worker once per 50 ms window, including the trailing one", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* fakeCheckpointNotifications;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      using notifications = vi.spyOn(checkpointWorkers.at(-1)!, "postMessage");
      for (let write = 0; write < 20; write++) {
        yield* sql`UPDATE counters SET value = ${write} WHERE id = 1`;
      }
      // The first reply opened one window, and the other replies share its timer.
      assert.equal(notifications.mock.calls.length, 0);
      vi.advanceTimersByTime(49);
      assert.equal(notifications.mock.calls.length, 0);
      // A reply at 49 ms must not push the deadline out: a debounced timer would fire at 99 ms.
      yield* sql`UPDATE counters SET value = 20 WHERE id = 1`;
      vi.advanceTimersByTime(1);
      assert.equal(notifications.mock.calls.length, 1);
      yield* sql`UPDATE counters SET value = 21 WHERE id = 1`;
      vi.advanceTimersByTime(50);
      assert.equal(notifications.mock.calls.length, 2);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("commits on the worker writer after a returning write timed out on a lock", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 0`;
      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const error = yield* sql`UPDATE counters SET value = 1 WHERE id = 1 RETURNING value`.pipe(
        Effect.flip,
      );
      assert.equal(error.reason._tag, "LockTimeoutError");
      yield* Effect.sync(() => other.exec("COMMIT"));

      yield* sql.withTransaction(sql`UPDATE counters SET value = 2 WHERE id = 1`);
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[2]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])(
  "keeps another connection from committing between a transaction's read and write (worker=%s)",
  (writerWorker) =>
    Effect.gen(function* () {
      const { filename, other } = yield* makeTempDatabase;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const [row] = yield* sql<{ readonly value: number }>`
            SELECT value FROM counters WHERE id = 1
          `;
            // Deferred BEGIN permits a competing commit, causing SQLITE_BUSY_SNAPSHOT that no timeout can resolve.
            yield* Effect.sync(() =>
              assert.throws(
                () => other.exec("UPDATE counters SET value = value + 1 WHERE id = 1"),
                /database is locked/,
              ),
            );
            yield* sql`UPDATE counters SET value = ${(row?.value ?? 0) + 10} WHERE id = 1`;
          }),
        );
        yield* Effect.sync(() => other.exec("UPDATE counters SET value = value + 1 WHERE id = 1"));
        assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[11]]);
      }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker })));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])(
  "reports a transaction blocked by another writer as a lock timeout (worker=%s)",
  (writerWorker) =>
    Effect.gen(function* () {
      const { filename, other } = yield* makeTempDatabase;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA busy_timeout = 0`;
        const read = sql.withTransaction(sql`SELECT value FROM counters WHERE id = 1`.values);

        yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
        const error = yield* read.pipe(Effect.flip);
        assert.equal(error.reason._tag, "LockTimeoutError");

        yield* Effect.sync(() => other.exec("COMMIT"));
        assert.deepEqual(yield* read, [[0]]);
      }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker })));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("lets the event loop run while a write waits for another connection's lock", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 5000`;
      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const write = yield* Effect.forkChild(
        sql`UPDATE counters SET value = value + 1 WHERE id = 1`,
        { startImmediately: true },
      );
      // A writer on the event loop sleeps in SQLite's busy handler here, so this commit
      // cannot run until that write has already timed out.
      yield* eventLoopTurn;
      yield* Effect.sync(() => other.exec("UPDATE counters SET value = 10 WHERE id = 1; COMMIT"));
      yield* Fiber.join(write);
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[11]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("finishes a write already sent to the writer before its caller is interrupted", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 5000`;
      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const write = yield* Effect.forkChild(
        sql`UPDATE counters SET value = value + 1 WHERE id = 1`,
        { startImmediately: true },
      );
      yield* eventLoopTurn;
      const interrupted = yield* Effect.forkChild(Fiber.interrupt(write), {
        startImmediately: true,
      });
      yield* eventLoopTurn;
      // The write is waiting in the worker for the lock, so the interrupt has to wait too.
      assert.isUndefined(interrupted.pollUnsafe());
      yield* Effect.sync(() => other.exec("COMMIT"));
      yield* Fiber.join(interrupted);
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[1]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lets the writer commit while a read-only transaction is open", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const snapshotTaken = yield* Deferred.make<void>();
      const writer = yield* Effect.forkChild(
        Deferred.await(snapshotTaken).pipe(
          Effect.andThen(sql`INSERT INTO entries VALUES ('second')`),
        ),
      );
      const counts = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const before = yield* countEntries(sql);
            yield* Deferred.succeed(snapshotTaken, undefined);
            // Holding the writer lock here would deadlock this join.
            yield* Fiber.join(writer);
            const after = yield* countEntries(sql);
            return { before, after };
          }),
        )
        .pipe(SqliteClient.readOnly);

      assert.deepEqual(counts, { before: 1, after: 1 });
      assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 2);
    }),
  ),
);

it.effect("serves another read while a read-only transaction is open", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const opened = yield* Deferred.make<void>();
      const other = yield* Effect.forkChild(
        Deferred.await(opened).pipe(Effect.andThen(countEntries(sql).pipe(SqliteClient.readOnly))),
      );
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* countEntries(sql);
            yield* Deferred.succeed(opened, undefined);
            // One shared reader would make this join wait on the transaction forever.
            assert.equal(yield* Fiber.join(other), 1);
          }),
        )
        .pipe(SqliteClient.readOnly);
    }),
  ),
);

it.effect("gives a queued read the first reader that frees up", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const holders = yield* Effect.forEach([0, 1, 2, 3], () =>
        Effect.gen(function* () {
          const held = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const fiber = yield* sql
            .withTransaction(
              countEntries(sql).pipe(
                Effect.andThen(Deferred.succeed(held, undefined)),
                Effect.andThen(Deferred.await(release)),
              ),
            )
            .pipe(SqliteClient.readOnly, Effect.forkChild);
          yield* Deferred.await(held);
          return { fiber, release };
        }),
      );
      const cancelled = yield* Effect.uninterruptibleMask((restore) =>
        SqliteClient.readOnly(restore(sql.withTransaction(countEntries(sql)))),
      ).pipe((effect) => Effect.forkChild(effect, { startImmediately: true }));
      yield* Fiber.interrupt(cancelled);
      const cancelledRead = yield* Effect.uninterruptibleMask((restore) =>
        SqliteClient.readOnly(restore(countEntries(sql))),
      ).pipe((effect) => Effect.forkChild(effect, { startImmediately: true }));
      yield* Fiber.interrupt(cancelledRead);
      const queuedSpan = yield* Deferred.make<Tracer.Span>();
      const observeQueued: Statement.Transformer = (statement, _sql, _fiber, span) =>
        Deferred.succeed(queuedSpan, span).pipe(Effect.as(statement));
      const queued = yield* countEntries(sql).pipe(
        Effect.provideService(Statement.CurrentTransformer, observeQueued),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
        SqliteClient.readOnly,
        (effect) => Effect.forkChild(effect, { startImmediately: true }),
      );
      // Masked read-only work keeps its cancellation pending and still runs once a reader frees up.
      let maskedRan = 0;
      const maskedRuns = yield* Effect.forEach(
        [
          Effect.scoped(
            Effect.flatMap(sql.reserve, (connection) =>
              connection.executeUnprepared("SELECT 1", [], undefined),
            ),
          ).pipe(Effect.asVoid),
          sql.withTransaction(countEntries(sql)).pipe(Effect.asVoid),
        ],
        (effect) =>
          effect.pipe(
            Effect.andThen(Effect.sync(() => maskedRan++)),
            Effect.uninterruptible,
            SqliteClient.readOnly,
            (masked) => Effect.forkChild(masked, { startImmediately: true }),
          ),
      );
      const interrupting = yield* Effect.forEach(maskedRuns, (fiber) =>
        Effect.forkChild(Fiber.interrupt(fiber), { startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(holders[1]!.release, undefined);
      yield* Fiber.join(holders[1]!.fiber);
      // Pinned to the first reader it saw, this read would wait for that reader's transaction.
      assert.equal(yield* Fiber.join(queued), 1);
      assert.equal((yield* Deferred.await(queuedSpan)).attributes.get("db.lock_wait_ms"), 1000);
      for (const { fiber, release } of [holders[0]!, holders[2]!, holders[3]!]) {
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(fiber);
      }
      yield* Effect.forEach(interrupting, Fiber.join);
      assert.equal(maskedRan, 2);
    }),
  ),
);

// regression: #19226 read-only transactions run on the separate reader connection
it.effect("rejects a write in a read-only transaction", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const error = yield* sql
        .withTransaction(sql`INSERT INTO entries VALUES ('blocked')`)
        .pipe(SqliteClient.readOnly, Effect.flip);

      assert.equal(error._tag, "SqlError");
      assert.include(String(error.reason.cause), "readonly database");
      assert.equal(yield* countEntries(sql), 1);
    }),
  ),
);

it.effect("keeps read-only work inside a write transaction on the writer", () =>
  withReaderClient((sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO entries VALUES ('uncommitted')`;
        const count = yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly);
        assert.equal(count, 2);
      }),
    ),
  ),
);

it.effect("fails a read-only transaction whose reader stops, then starts a new reader", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const startedBefore = startedWorkers.length;
      const error = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* countEntries(sql);
            yield* Effect.promise(() => startedWorkers.at(-1)!.terminate());
            return yield* countEntries(sql);
          }),
        )
        .pipe(SqliteClient.readOnly, Effect.flip);

      assert.equal(error._tag, "SqlError");
      assert.include(String(error.reason.cause), "Database reader exited");
      assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
      assert.equal(startedWorkers.length, startedBefore + 2);
    }),
  ),
);

const withFileClient = <A, E>(
  setup: (
    sql: SqlClient.SqlClient,
    filename: string,
  ) => Effect.Effect<A, E, SqlClient.SqlClient | FileSystem.FileSystem>,
  options: Pick<
    SqliteClient.SqliteClientConfig,
    | "readerStartupTimeout"
    | "readerFailureMode"
    | "readerWorker"
    | "readerPool"
    | "checkpointWorker"
    | "writerWorker"
  > = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-reader-off-" });
    const filename = path.join(directory, "state.sqlite");
    return yield* Effect.gen(function* () {
      return yield* setup(yield* SqlClient.SqlClient, filename);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readerWorker: true, ...options })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const withWriterFault = <A, E>(
  fault: WriterFault,
  use: (
    sql: SqlClient.SqlClient,
    probe: { event: Effect.Effect<string>; release: Effect.Effect<void>; closed: () => number },
  ) => Effect.Effect<A, E>,
  options: { readonly checkpointWorker?: boolean } = {},
) =>
  Effect.gen(function* () {
    const { port1, port2 } = new NodeWorkerThreads.MessageChannel();
    const gate = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
    const release = Effect.sync(() => {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
    });
    const event = Effect.callback<string>((resume) => {
      const receive = (message: string) => resume(Effect.succeed(message));
      port1.once("message", receive);
      return Effect.sync(() => {
        port1.off("message", receive);
      });
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        writerDiagnostic.config = undefined;
        port1.close();
        port2.close();
      }),
    );
    writerDiagnostic.config = { fault, port: port2, gate };
    return yield* withFileClient(
      (sql) =>
        use(sql, { event, release, closed: () => Atomics.load(gate, 1) }).pipe(
          Effect.ensuring(release),
        ),
      {
        writerWorker: true,
        readerWorker: false,
        checkpointWorker: options.checkpointWorker ?? false,
      },
    );
  }).pipe(Effect.scoped);

it.effect.each([{ readerFailureMode: "fallback" }, { readerFailureMode: "fail" }] as const)(
  "recovers a timed-out reader after cleanup and coalesces concurrent retries ($readerFailureMode)",
  ({ readerFailureMode }) =>
    withFileClient(
      (sql) =>
        Effect.gen(function* () {
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
          yield* sql`INSERT INTO entries VALUES ('kept')`;
          const startedBefore = startedWorkers.length;
          const writerPrepare = vi.spyOn(NodeSqlite.DatabaseSync.prototype, "prepare");
          const read = sql<{ count: number }>`
            SELECT COUNT(*) AS count FROM entries /* strict-reader-probe */
          `;
          const unavailableRead = read.pipe(
            SqliteClient.readOnly,
            Effect.match({
              onFailure: (error) => {
                assert.equal(readerFailureMode, "fail");
                assert.equal(error._tag, "SqlError");
                assert.equal(error.reason.operation, "open");
                return undefined;
              },
              onSuccess: (rows) => {
                assert.equal(readerFailureMode, "fallback");
                return rows[0]?.count;
              },
            }),
          );
          const assertUnavailableRead = Effect.gen(function* () {
            assert.equal(yield* unavailableRead, readerFailureMode === "fail" ? undefined : 1);
            if (readerFailureMode === "fail") {
              assert.isFalse(
                writerPrepare.mock.calls.some(([sql]) => sql.includes("strict-reader-probe")),
              );
            }
          });
          let releaseTermination = () => {};
          silentWorkers.on = true;
          silentWorkers.readyOnTerminate = true;
          silentWorkers.terminationGate = new Promise<void>((resolve) => {
            releaseTermination = resolve;
          });
          yield* Effect.gen(function* () {
            const reads = yield* Effect.forkChild(
              Effect.all(
                Array.from({ length: 8 }, () => unavailableRead),
                { concurrency: "unbounded" },
              ),
              { startImmediately: true },
            );
            yield* TestClock.adjust("100 millis");
            assert.deepEqual(
              yield* Fiber.join(reads),
              Array(8).fill(readerFailureMode === "fail" ? undefined : 1),
            );
            yield* assertUnavailableRead;
            yield* sql`INSERT INTO entries VALUES ('writer-progress')`;
            assert.equal(yield* countEntries(sql), 2);
            yield* sql`DELETE FROM entries WHERE name = 'writer-progress'`;
            const retired = startedWorkers.at(-1)!;
            assert.equal(startedWorkers.length, startedBefore + 1);
            assert.equal(workerTerminals.get(retired)!.terminationRequests, 1);
            assert.isUndefined(workerTerminals.get(retired)!.exitCode);
            silentWorkers.on = false;
            silentWorkers.readyOnTerminate = false;
            // Neither a late ready nor demand during termination can start or revive a reader.
            retired.emit("message", { type: "ready" });
            yield* assertUnavailableRead;
            assert.equal(startedWorkers.length, startedBefore + 1);
            const cancelled = yield* Effect.forkChild(
              unavailableRead.pipe(Effect.andThen(Effect.never)),
              {
                startImmediately: true,
              },
            );
            yield* Fiber.interrupt(cancelled);
            assert.equal(startedWorkers.length, startedBefore + 1);
            releaseTermination();
            yield* Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  if (workerTerminals.get(retired)!.exitCode !== undefined) resolve();
                  else retired.once("exit", () => resolve());
                }),
            );
            yield* eventLoopTurn;
            yield* assertUnavailableRead;
            assert.equal(startedWorkers.length, startedBefore + 1);
            yield* TestClock.adjust("1 second");
            const recovered = yield* Effect.all(
              Array.from({ length: 8 }, () => countEntries(sql).pipe(SqliteClient.readOnly)),
              { concurrency: "unbounded" },
            );
            assert.deepEqual(recovered, Array(8).fill(1));
            assert.equal(startedWorkers.length, startedBefore + 2);
            const error = yield* sql
              .withTransaction(sql`INSERT INTO entries VALUES ('blocked')`)
              .pipe(SqliteClient.readOnly, Effect.flip);
            assert.include(String(error.reason.cause), "readonly database");
            assert.equal(workerTerminals.get(retired)!.terminationRequests, 1);
            assert.equal(yield* countEntries(sql), 1);
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                silentWorkers.on = false;
                silentWorkers.readyOnTerminate = false;
                silentWorkers.terminationGate = undefined;
                releaseTermination();
                writerPrepare.mockRestore();
              }),
            ),
          );
        }),
      { readerStartupTimeout: "100 millis", readerFailureMode },
    ),
);

it.effect.each([
  { writerWorker: false, configured: false },
  { writerWorker: true, configured: false },
  { writerWorker: false, configured: true },
  { writerWorker: true, configured: true },
])(
  "waits for legacy reader retirement through interrupted close (worker=$writerWorker, configured=$configured)",
  ({ writerWorker, configured }) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const retired = yield* Deferred.make<void>();
      let expectedStarts = startedWorkers.length + 1;
      let writer: NodeWorkerThreads.Worker | undefined;
      let releaseTermination = () => {};
      silentWorkers.on = false;
      silentWorkers.terminationGate = new Promise<void>((resolve) => {
        releaseTermination = resolve;
      });
      yield* Effect.gen(function* () {
        const work = yield* Effect.forkChild(
          withFileClient(
            (sql) =>
              Effect.gen(function* () {
                yield* sql`PRAGMA journal_mode = WAL`;
                expectedStarts = startedWorkers.length + 1;
                writer = writerWorker
                  ? startedWorkers.filter((worker) => !checkpointWorkers.includes(worker)).at(-1)
                  : undefined;
                silentWorkers.on = true;
                yield* Deferred.succeed(started, undefined);
                const result = yield* sql`SELECT 1`.pipe(SqliteClient.readOnly, Effect.result);
                assert.equal(result._tag, configured ? "Failure" : "Success");
                yield* Deferred.succeed(retired, undefined);
              }),
            {
              writerWorker,
              ...(configured
                ? { readerStartupTimeout: "100 millis", readerFailureMode: "fail" as const }
                : {}),
            },
          ),
          { startImmediately: true },
        );
        yield* Deferred.await(started);
        yield* TestClock.adjust(configured ? "100 millis" : "10 seconds");
        yield* Deferred.await(retired);
        yield* eventLoopTurn;
        const reader = startedWorkers.at(-1)!;
        assert.isUndefined(work.pollUnsafe());
        assert.equal(workerTerminals.get(reader)!.terminationRequests, 1);
        const interrupted = yield* Effect.forkChild(Fiber.interrupt(work), {
          startImmediately: true,
        });
        assert.isUndefined(interrupted.pollUnsafe());
        if (writer !== undefined) assert.isAbove(writer.threadId, 0);
        reader.emit("message", { type: "ready" });
        assert.equal(startedWorkers.length, expectedStarts);
        releaseTermination();
        yield* Fiber.join(interrupted);
        if (writer !== undefined) assert.equal(writer.threadId, -1);
        assert.equal(workerTerminals.get(reader)!.terminationRequests, 1);
        assert.isDefined(workerTerminals.get(reader)!.exitCode);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            silentWorkers.on = false;
            silentWorkers.terminationGate = undefined;
            releaseTermination();
          }),
        ),
      );
    }),
);

it.effect.each([
  { writerWorker: false, configured: false },
  { writerWorker: true, configured: false },
  { writerWorker: false, configured: true },
  { writerWorker: true, configured: true },
])(
  "does not replace an unproved legacy reader or close its writer (worker=$writerWorker, configured=$configured)",
  ({ writerWorker, configured }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "s1-legacy-retirement-" });
      const scope = yield* Scope.make();
      const prepare = vi.spyOn(NodeSqlite.DatabaseSync.prototype, "prepare");
      let database: NodeSqlite.DatabaseSync | undefined;
      let writer: NodeWorkerThreads.Worker | undefined;
      let reader: NodeWorkerThreads.Worker | undefined;
      let restoreClose = () => {};
      let assertCloseRefused = () => {};
      yield* Effect.gen(function* () {
        const context = yield* Layer.build(
          SqliteClient.layer({
            filename: path.join(directory, "state.sqlite"),
            readerWorker: true,
            writerWorker,
            ...(configured
              ? { readerStartupTimeout: "100 millis", readerFailureMode: "fail" as const }
              : {}),
          }),
        ).pipe(Effect.provideService(Scope.Scope, scope));
        const sql = Context.get(context, SqlClient.SqlClient);
        yield* sql`PRAGMA journal_mode = WAL`;
        const writerContext = prepare.mock.contexts.at(-1);
        if (writerContext instanceof NodeSqlite.DatabaseSync) database = writerContext;
        prepare.mockRestore();
        writer = writerWorker
          ? startedWorkers.filter((worker) => !checkpointWorkers.includes(worker)).at(-1)
          : undefined;
        if (writerWorker) {
          const close = vi.spyOn(writer!, "postMessage");
          restoreClose = () => close.mockRestore();
          assertCloseRefused = () => {
            assert.isFalse(
              close.mock.calls.some(
                ([message]) =>
                  typeof message === "object" &&
                  message !== null &&
                  "type" in message &&
                  message.type === "close",
              ),
            );
            assert.isAbove(writer!.threadId, 0);
          };
        } else {
          assert.isDefined(database);
          const close = vi.spyOn(database, "close");
          restoreClose = () => close.mockRestore();
          assertCloseRefused = () => assert.equal(close.mock.calls.length, 0);
        }
        const startedBefore = startedWorkers.length;
        silentWorkers.on = true;
        silentWorkers.rejectTermination = true;
        const read = yield* Effect.forkChild(
          sql`SELECT 1`.pipe(SqliteClient.readOnly, Effect.result),
          { startImmediately: true },
        );
        yield* TestClock.adjust(configured ? "100 millis" : "10 seconds");
        assert.equal((yield* Fiber.join(read))._tag, configured ? "Failure" : "Success");
        reader = startedWorkers.at(-1)!;
        yield* Effect.promise(() => workerExits.get(reader!)!);
        yield* eventLoopTurn;
        silentWorkers.on = false;
        silentWorkers.rejectTermination = false;
        yield* TestClock.adjust("1 minute");
        assert.equal(
          (yield* sql`SELECT 1`.pipe(SqliteClient.readOnly, Effect.result))._tag,
          configured ? "Failure" : "Success",
        );
        assert.equal(startedWorkers.length, startedBefore + 1);
        assert.equal(workerTerminals.get(reader)!.terminationRequests, 1);
        assert.deepEqual(yield* sql`SELECT 1 AS value`, [{ value: 1 }]);
        const closed = yield* Effect.exit(Scope.close(scope, Exit.void));
        assert.isTrue(Exit.isFailure(closed));
        if (Exit.isFailure(closed))
          assert.include(
            Cause.pretty(closed.cause),
            "SQLite writer retained because reader termination is unproved",
          );
        assertCloseRefused();
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            silentWorkers.on = false;
            silentWorkers.rejectTermination = false;
            yield* Effect.exit(Scope.close(scope, Exit.void));
            // Test-owned recovery only: prove reader exit directly before releasing the retained writer.
            yield* Effect.promise(async () => {
              if (reader !== undefined) await reader.terminate();
              if (writer !== undefined && writer.threadId !== -1) {
                const exited = workerExits.get(writer)!;
                writer.ref();
                // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker close after fixture-owned reader exit proof.
                writer.postMessage({ type: "close" });
                await exited;
              } else if (!writerWorker && database?.isOpen) database.close();
            });
            restoreClose();
            prepare.mockRestore();
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { filename: ":memory:", readerWorker: true },
  { filename: "", readerWorker: true },
])("keeps strict reader policy inactive for non-worker databases ($filename)", (options) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const startedBefore = startedWorkers.length;
    yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
    yield* sql`INSERT INTO entries VALUES ('kept')`;
    assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
    assert.equal(startedWorkers.length, startedBefore);
  }).pipe(Effect.provide(SqliteClient.layer({ ...options, readerFailureMode: "fail" }))),
);

it.effect("keeps strict reader policy inactive when the file reader is disabled", () =>
  withFileClient(
    (sql) =>
      Effect.gen(function* () {
        const startedBefore = startedWorkers.length;
        yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
        yield* sql`INSERT INTO entries VALUES ('kept')`;
        assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
        assert.equal(startedWorkers.length, startedBefore);
      }),
    { readerWorker: false, readerFailureMode: "fail" },
  ),
);

it.effect("fails strict reads permanently when the database does not use WAL", () =>
  withFileClient(
    (sql) =>
      Effect.gen(function* () {
        yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
        yield* sql`INSERT INTO entries VALUES ('kept')`;
        const startedBefore = startedWorkers.length;
        const read = countEntries(sql).pipe(SqliteClient.readOnly, Effect.flip);
        assert.equal((yield* read)._tag, "SqlError");
        yield* TestClock.adjust("1 minute");
        assert.equal((yield* read)._tag, "SqlError");
        assert.equal(startedWorkers.length, startedBefore + 1);
        assert.equal(yield* countEntries(sql), 1);
      }),
    { readerFailureMode: "fail" },
  ),
);

it.effect("lets the event loop and writer advance while a reader statement is busy", () =>
  Effect.gen(function* () {
    const { port1, port2 } = new NodeWorkerThreads.MessageChannel();
    const gate = new Int32Array(new SharedArrayBuffer(4));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        port1.close();
        port2.close();
        readerDiagnostic.port = undefined;
        readerDiagnostic.gate = undefined;
      }),
    );
    readerDiagnostic.port = port2;
    readerDiagnostic.gate = gate.buffer;
    const queryStarted = new Promise<void>((resolve) => port1.once("message", () => resolve()));
    yield* withReaderClient((sql) =>
      Effect.gen(function* () {
        const read = yield* Effect.forkChild(
          sql<{ count: number }>`
            SELECT COUNT(*) AS count FROM entries /* __reader_progress__ */
          `.pipe(SqliteClient.readOnly),
          { startImmediately: true },
        );
        yield* Effect.promise(() => queryStarted);
        yield* eventLoopTurn;
        yield* sql`INSERT INTO entries VALUES ('writer-progress')`;
        assert.equal(yield* countEntries(sql), 2);
        assert.isUndefined(read.pollUnsafe());
        yield* Effect.sync(() => {
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
        });
        assert.deepEqual(yield* Fiber.join(read), [{ count: 2 }]);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            Atomics.store(gate, 0, 1);
            Atomics.notify(gate, 0);
          }),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("uses the writer when the reader cannot open the database", () =>
  withFileClient((sql, filename) =>
    Effect.gen(function* () {
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('kept')`;
      yield* (yield* FileSystem.FileSystem).remove(filename);
      const startedBefore = startedWorkers.length;

      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 1);
      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 1);

      // A read beside an open read transaction must not start a worker on the next slot.
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* sql
        .withTransaction(
          countEntries(sql).pipe(
            Effect.andThen(Deferred.succeed(held, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
        )
        .pipe(SqliteClient.readOnly, Effect.forkChild);
      yield* Deferred.await(held);
      const other = yield* countEntries(sql).pipe(SqliteClient.readOnly, (effect) =>
        Effect.forkChild(effect, { startImmediately: true }),
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      assert.equal(yield* Fiber.join(other), 1);
      assert.equal(startedWorkers.length, startedBefore + 1);
    }),
  ),
);

const withLogLines = <A, E, R>(
  use: (lines: Queue.Queue<ReadonlyArray<unknown>>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const lines = yield* Queue.unbounded<ReadonlyArray<unknown>>();
    const logger = Logger.make(({ logLevel, message }) => {
      Queue.offerUnsafe(lines, [logLevel, ...(message as ReadonlyArray<unknown>)]);
    });
    return yield* use(lines).pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
  });

const readConnection = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const spans: Array<Tracer.Span> = [];
    const observe: Statement.Transformer = (statement, _sql, _fiber, span) =>
      Effect.sync(() => {
        spans.push(span);
        return statement;
      });
    const count = yield* countEntries(sql).pipe(
      SqliteClient.readOnly,
      Effect.provideService(Statement.CurrentTransformer, observe),
      Effect.provideService(Statement.SpanPropagationEnabled, true),
    );
    return { count, connection: spans.map((span) => span.attributes.get("db.connection")) };
  });

const withWorkers = <A, E, R>(
  mode: { readonly failWith?: string; readonly silent?: boolean },
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      failingWorkers.message = mode.failWith;
      silentWorkers.on = mode.silent ?? false;
    }),
    () => effect,
    () =>
      Effect.sync(() => {
        failingWorkers.message = undefined;
        silentWorkers.on = false;
      }),
  );

const awaitLastWorkerRetirement = () =>
  Effect.promise(() => workerExits.get(startedWorkers.at(-1)!)!).pipe(
    Effect.andThen(eventLoopTurn),
  );

const unavailableWarning = "SQLite reader worker unavailable; reads use the writer";

const notWal = "database uses journal_mode delete, not wal";

it.effect.each([
  {
    failure: "a crash",
    workers: { failWith: "reader start failed" },
    startup: Duration.zero,
    reason: "Database reader failed: reader start failed",
  },
  {
    failure: "a startup timeout",
    workers: { silent: true },
    startup: Duration.seconds(10),
    reason: "Database reader did not open the database within 10000 ms",
  },
])(
  "reads on the writer after $failure until a retry starts the reader again",
  ({ workers, startup, reason }) =>
    withLogLines((lines) =>
      withReaderClient((sql) =>
        Effect.gen(function* () {
          const failed = yield* withWorkers(
            workers,
            Effect.gen(function* () {
              const read = yield* Effect.forkChild(readConnection(sql), {
                startImmediately: true,
              });
              yield* TestClock.adjust(startup);
              return yield* Fiber.join(read);
            }),
          );
          assert.deepEqual(failed, { count: 1, connection: ["writer"] });
          const startedBefore = startedWorkers.length;
          assert.deepEqual(yield* readConnection(sql), { count: 1, connection: ["writer"] });
          assert.equal(startedWorkers.length, startedBefore);
          assert.deepEqual(yield* Queue.take(lines), ["Warn", unavailableWarning, { reason }]);

          yield* awaitLastWorkerRetirement();
          yield* TestClock.adjust("1 second");
          assert.equal(startedWorkers.length, startedBefore + 1);
          assert.deepEqual(yield* Queue.take(lines), [
            "Info",
            "SQLite reader worker available again; reads use the reader workers",
          ]);
          assert.deepEqual(yield* readConnection(sql), { count: 1, connection: ["reader"] });
          assert.equal(Queue.sizeUnsafe(lines), 0);
        }),
      ),
    ),
);

it.effect("backs off a reader that never starts without logging each retry", () =>
  withLogLines((lines) =>
    withReaderClient((sql) =>
      withWorkers(
        { silent: true },
        Effect.gen(function* () {
          const read = yield* Effect.forkChild(readConnection(sql), { startImmediately: true });
          yield* TestClock.adjust("10 seconds");
          assert.deepEqual(yield* Fiber.join(read), { count: 1, connection: ["writer"] });

          const startedBefore = startedWorkers.length;
          // Each retry waits 10 s for startup; the gaps between them double from 1 s up to a minute.
          // Advance virtual time only after the previous native worker really exited.
          for (const delay of [1, 2, 4, 8, 16, 32, 60, 60, 60, 60, 60, 60]) {
            yield* awaitLastWorkerRetirement();
            const beforeRetry = startedWorkers.length;
            yield* TestClock.adjust(Duration.seconds(delay));
            assert.equal(startedWorkers.length, beforeRetry + 1);
            yield* TestClock.adjust("10 seconds");
          }
          yield* awaitLastWorkerRetirement();
          yield* TestClock.adjust("57 seconds");
          assert.equal(startedWorkers.length - startedBefore, 12);
          assert.equal(Queue.sizeUnsafe(lines), 1);
        }),
      ),
    ),
  ),
);

it.effect.each([
  { phase: "the retry waits", beforeClose: Duration.zero, retries: 0 },
  { phase: "a retried reader starts", beforeClose: Duration.seconds(1), retries: 1 },
])("stops retrying the reader when the client closes while $phase", ({ beforeClose, retries }) =>
  withWorkers(
    { silent: true },
    Effect.gen(function* () {
      const startedAtClose = yield* withReaderClient((sql) =>
        Effect.gen(function* () {
          const read = yield* Effect.forkChild(readConnection(sql), { startImmediately: true });
          yield* TestClock.adjust("10 seconds");
          assert.deepEqual(yield* Fiber.join(read), { count: 1, connection: ["writer"] });

          const startedBefore = startedWorkers.length;
          yield* awaitLastWorkerRetirement();
          yield* TestClock.adjust(beforeClose);
          assert.equal(startedWorkers.length - startedBefore, retries);
          return startedWorkers.length;
        }),
      );
      yield* TestClock.adjust("10 minutes");
      assert.equal(startedWorkers.length, startedAtClose);
    }),
  ),
);

it.effect.each([
  {
    when: "the database is not in WAL mode",
    journalMode: "DELETE",
    workers: {},
    starts: 1,
    logged: [["Warn", unavailableWarning, { reason: notWal }]],
  },
  {
    when: "a retry finds the database out of WAL mode",
    journalMode: "WAL",
    workers: { failWith: "reader start failed" },
    starts: 2,
    logged: [
      ["Warn", unavailableWarning, { reason: "Database reader failed: reader start failed" }],
      [
        "Info",
        "SQLite reader worker retries stopped permanently; reads use the writer",
        { reason: notWal },
      ],
    ],
  },
])(
  "keeps readers off without further retries when $when",
  ({ journalMode, workers, starts, logged }) =>
    withLogLines((lines) =>
      withFileClient((sql) =>
        Effect.gen(function* () {
          yield* sql.unsafe(`PRAGMA journal_mode = ${journalMode}`);
          yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
          yield* sql`INSERT INTO entries VALUES ('kept')`;
          const startedBefore = startedWorkers.length;

          const failed = yield* withWorkers(workers, readConnection(sql));
          assert.deepEqual(failed, { count: 1, connection: ["writer"] });
          yield* awaitLastWorkerRetirement();
          yield* sql`PRAGMA journal_mode = DELETE`;
          yield* TestClock.adjust("1 second");
          // The retry handles its startup result on a separate fiber from the worker exit.
          assert.deepEqual(yield* Queue.takeN(lines, logged.length), logged);
          yield* awaitLastWorkerRetirement();
          yield* TestClock.adjust("1 hour");
          assert.deepEqual(yield* readConnection(sql), { count: 1, connection: ["writer"] });
          assert.equal(startedWorkers.length, startedBefore + starts);
          assert.deepEqual(yield* Queue.clear(lines), []);
        }),
      ),
    ),
);

it.effect("finishes masked database cleanup after its caller is interrupted", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE cleanup_writes(value INTEGER PRIMARY KEY)`;
    const entered = yield* Deferred.make<void>();
    const work = yield* Effect.forkChild(
      Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            yield* sql`INSERT INTO cleanup_writes VALUES (1)`;
            yield* sql.withTransaction(sql`INSERT INTO cleanup_writes VALUES (2)`);
          }),
        ),
      ),
      { startImmediately: true },
    );
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(work);
    assert.deepEqual(yield* sql`SELECT value FROM cleanup_writes ORDER BY value`.values, [
      [1],
      [2],
    ]);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

// oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary that lets the worker's queued messages land, not a wait for time
const eventLoopTurn = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

it.effect.each(
  [
    { reservation: false, masked: false },
    { reservation: false, masked: true },
    { reservation: true, masked: false },
    { reservation: true, masked: true },
  ].flatMap((entry) => [
    { ...entry, worker: false },
    { ...entry, worker: true },
  ]),
)(
  "preserves caller cancellation while waiting (reservation=$reservation, masked=$masked, worker=$worker)",
  ({ reservation, masked, worker }) => {
    const program = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE entries(value INTEGER)`;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* Effect.forkChild(
        sql.withTransaction(
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ),
        { startImmediately: true },
      );
      yield* Deferred.await(held);
      const entered = yield* Deferred.make<void>();
      const body = sql`INSERT INTO entries VALUES (1)`.pipe(
        Effect.andThen(Deferred.succeed(entered, undefined)),
      );
      const acquire = reservation
        ? Effect.scoped(
            Effect.gen(function* () {
              const connection = yield* sql.reserve;
              yield* connection.executeUnprepared("INSERT INTO entries VALUES (1)", [], undefined);
              yield* Deferred.succeed(entered, undefined);
            }),
          )
        : sql.withTransaction(body);
      const waiter = yield* Effect.forkChild(masked ? Effect.uninterruptible(acquire) : acquire, {
        startImmediately: true,
      });
      const cancelled = yield* Effect.forkChild(Fiber.interrupt(waiter), {
        startImmediately: true,
      });
      yield* Effect.gen(function* () {
        yield* eventLoopTurn;
        assert.equal(cancelled.pollUnsafe() !== undefined, !masked);
        assert.isFalse(yield* Deferred.isDone(entered));
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      yield* Fiber.join(holder);
      yield* Fiber.join(cancelled);
      assert.equal(yield* Deferred.isDone(entered), masked);
      yield* sql.withTransaction(sql`INSERT INTO entries VALUES (2)`);
      assert.deepEqual(
        yield* sql`SELECT value FROM entries ORDER BY value`.values,
        masked ? [[1], [2]] : [[2]],
      );
    });
    return worker
      ? withFileClient(() => program, { writerWorker: true })
      : program.pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })));
  },
);

const readerPoolOptions = (size: 2 | 3): SqliteReaderPoolOptions => ({
  size,
  interactiveQueueCapacity: 64,
  backgroundQueueCapacity: 64,
  interactiveQueueTimeoutMs: 10_000,
  backgroundQueueTimeoutMs: 30_000,
  leaseWatchdogMs: 60_000,
});

it.effect("annotates the real statement span for an ordinary pooled read", () =>
  withFileClient(
    (sql) =>
      Effect.gen(function* () {
        yield* sql`PRAGMA journal_mode = WAL`;
        const observed = yield* Deferred.make<Tracer.Span>();
        const observeStatement: Statement.Transformer = (statement, _sql, _fiber, span) =>
          Deferred.succeed(observed, span).pipe(Effect.as(statement));
        assert.deepEqual(
          yield* sql`SELECT 1 AS value`.pipe(
            SqliteClient.readOnly,
            Effect.provideService(Statement.CurrentTransformer, observeStatement),
            Effect.provideService(Statement.SpanPropagationEnabled, true),
          ),
          [{ value: 1 }],
        );
        const span = yield* Deferred.await(observed);
        assert.equal(span.attributes.get("db.connection"), "reader");
        const wait = span.attributes.get("db.lock_wait_ms");
        assert.typeOf(wait, "number");
        assert.isTrue(Number.isFinite(wait));
        assert.isAtLeast(wait as number, 0);
      }),
    { readerPool: readerPoolOptions(2), readerFailureMode: "fail" },
  ),
);

it.effect.each([2, 3] as const)(
  "opens exactly %s independent SQLite reader connections and keeps reservations pinned",
  (size) =>
    withFileClient(
      (sql) =>
        Effect.gen(function* () {
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
          yield* sql`INSERT INTO entries VALUES ('first')`;
          const before = startedWorkers.length;
          const release = yield* Deferred.make<void>();
          const ready = yield* Effect.forEach(Array.from({ length: size }), () =>
            Deferred.make<void>(),
          );
          const holders = [];
          // Occupied shared connections force the last reservation onto the interactive reader.
          for (let index = 0; index < size; index++) {
            const indexNow = index;
            holders.push(
              yield* Effect.forkChild(
                Effect.scoped(
                  Effect.gen(function* () {
                    const connection = yield* sql.reserve;
                    yield* connection.executeUnprepared(
                      "PRAGMA cache_size = " + (100 + indexNow),
                      [],
                      undefined,
                    );
                    yield* Deferred.succeed(ready[indexNow]!, undefined);
                    yield* Deferred.await(release);
                    assert.deepEqual(
                      yield* connection.executeUnprepared("PRAGMA cache_size", [], undefined),
                      [{ cache_size: 100 + indexNow }],
                    );
                  }),
                ).pipe(
                  SqliteClient.readOnly,
                  withReadPriority(indexNow === size - 1 ? "interactive" : "background"),
                ),
                { startImmediately: true },
              ),
            );
            yield* Deferred.await(ready[index]!);
          }
          assert.equal(startedWorkers.length - before, size);
          yield* sql`INSERT INTO entries VALUES ('committed')`;
          yield* Deferred.succeed(release, undefined);
          for (const holder of holders) yield* Fiber.join(holder);
          const released = yield* Effect.scoped(sql.reserve.pipe(SqliteClient.readOnly));
          const retired = yield* released
            .executeUnprepared("SELECT 1", [], undefined)
            .pipe(Effect.flip);
          assert.include(String(retired.reason.cause), "generation-retired");
          assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 2);
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO entries VALUES ('writer-affinity')`;
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const connection = yield* sql.reserve;
                  assert.deepEqual(
                    yield* connection.executeUnprepared(
                      "SELECT COUNT(*) AS count FROM entries",
                      [],
                      undefined,
                    ),
                    [{ count: 3 }],
                  );
                }),
              ).pipe(SqliteClient.readOnly);
            }),
          );
          assert.equal(startedWorkers.length - before, size);
        }),
      { readerPool: readerPoolOptions(size), readerFailureMode: "fail" },
    ),
);

it.effect.each([2, 3] as const)(
  "keeps one reader generation and snapshot through nested savepoint rollback (size=%s)",
  (size) =>
    withFileClient(
      (sql) =>
        Effect.gen(function* () {
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
          yield* sql`INSERT INTO entries VALUES ('first')`;
          const snapshot = yield* Deferred.make<void>();
          const committed = yield* Deferred.make<void>();
          const reader = yield* Effect.forkChild(
            sql
              .withTransaction(
                Effect.gen(function* () {
                  assert.equal(yield* countEntries(sql), 1);
                  yield* sql`PRAGMA cache_size = 321`;
                  yield* Deferred.succeed(snapshot, undefined);
                  yield* Deferred.await(committed);
                  const failure = yield* sql
                    .withTransaction(
                      Effect.gen(function* () {
                        assert.equal(yield* countEntries(sql), 1);
                        assert.deepEqual(yield* sql`PRAGMA cache_size`, [{ cache_size: 321 }]);
                        return yield* Effect.fail("rollback-savepoint");
                      }),
                    )
                    .pipe(Effect.flip);
                  assert.equal(failure, "rollback-savepoint");
                  assert.equal(yield* countEntries(sql), 1);
                }),
              )
              .pipe(SqliteClient.readOnly),
            { startImmediately: true },
          );
          yield* Deferred.await(snapshot);
          yield* sql`INSERT INTO entries VALUES ('later')`;
          yield* Deferred.succeed(committed, undefined);
          yield* Fiber.join(reader);
          assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 2);
        }),
      { readerPool: readerPoolOptions(size), readerFailureMode: "fail" },
    ),
);

it.effect("keeps interrupted native SQL on its occupied shared slot until its reply", () =>
  withFileClient(
    (sql) =>
      Effect.gen(function* () {
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
        yield* sql`INSERT INTO entries VALUES ('first')`;
        const { port1, port2 } = new NodeWorkerThreads.MessageChannel();
        const gate = new Int32Array(new SharedArrayBuffer(4));
        const unblock = () => {
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
        };
        const started = new Promise<void>((resolve) => port1.once("message", () => resolve()));
        readerDiagnostic.port = port2;
        readerDiagnostic.gate = gate.buffer;
        yield* Effect.gen(function* () {
          const before = startedWorkers.length;
          const running = yield* Effect.forkChild(
            sql`SELECT COUNT(*) AS count FROM entries /* __reader_progress__ */`.pipe(
              SqliteClient.readOnly,
              withReadPriority("background"),
            ),
            { startImmediately: true },
          );
          yield* Effect.promise(() => started);
          readerDiagnostic.port = undefined;
          readerDiagnostic.gate = undefined;
          const cancelled = yield* Effect.forkChild(Fiber.interrupt(running), {
            startImmediately: true,
          });
          const queued = yield* Effect.forkChild(
            countEntries(sql).pipe(SqliteClient.readOnly, withReadPriority("background")),
            { startImmediately: true },
          );
          assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
          assert.isUndefined(cancelled.pollUnsafe());
          assert.isUndefined(queued.pollUnsafe());
          assert.equal(startedWorkers.length - before, 2);
          yield* sql`INSERT INTO entries VALUES ('writer-progress')`;
          unblock();
          yield* Fiber.join(cancelled);
          assert.equal(yield* Fiber.join(queued), 2);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              unblock();
              port1.close();
              port2.close();
              readerDiagnostic.port = undefined;
              readerDiagnostic.gate = undefined;
            }),
          ),
        );
      }),
    { readerPool: readerPoolOptions(2), readerFailureMode: "fail" },
  ),
);

it.effect(
  "fails a crashed pooled transaction as a unit and opens only a fresh later generation",
  () =>
    withFileClient(
      (sql) =>
        Effect.gen(function* () {
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
          yield* sql`INSERT INTO entries VALUES ('first')`;
          const before = startedWorkers.length;
          const error = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                assert.equal(yield* countEntries(sql), 1);
                yield* Effect.promise(() => startedWorkers.at(-1)!.terminate());
                return yield* countEntries(sql);
              }),
            )
            .pipe(SqliteClient.readOnly, withReadPriority("background"), Effect.flip);
          assert.equal(error._tag, "SqlError");
          assert.equal(startedWorkers.length - before, 1);
          const cooling = yield* countEntries(sql).pipe(
            SqliteClient.readOnly,
            withReadPriority("background"),
            Effect.flip,
          );
          assert.include(String(cooling.reason.cause), "reader-unavailable");
          yield* TestClock.adjust("1 second");
          assert.equal(
            yield* countEntries(sql).pipe(SqliteClient.readOnly, withReadPriority("background")),
            1,
          );
          assert.equal(startedWorkers.length - before, 2);
        }),
      { readerPool: readerPoolOptions(2), readerFailureMode: "fail" },
    ),
);

it.effect("never falls back to the synchronous writer for an enabled pool", () =>
  withFileClient(
    (sql) =>
      Effect.gen(function* () {
        yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
        yield* sql`INSERT INTO entries VALUES ('first')`;
        const prepare = vi.spyOn(NodeSqlite.DatabaseSync.prototype, "prepare");
        yield* Effect.gen(function* () {
          const error =
            yield* sql`SELECT COUNT(*) AS count FROM entries /* pool-fail-closed */`.pipe(
              SqliteClient.readOnly,
              Effect.flip,
            );
          assert.equal(error._tag, "SqlError");
          assert.isFalse(
            prepare.mock.calls.some(([statement]) => statement.includes("pool-fail-closed")),
          );
          assert.equal(yield* countEntries(sql), 1);
        }).pipe(Effect.ensuring(Effect.sync(() => prepare.mockRestore())));
      }),
    { readerPool: readerPoolOptions(2), readerFailureMode: "fallback" },
  ),
);

it.effect.each([false, true])(
  "drains a pinned pool snapshot under real WAL pressure before admitting a new reader (worker=%s)",
  (writerWorker) =>
    withFileClient(
      (sql) =>
        Effect.gen(function* () {
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
          yield* sql`INSERT INTO entries VALUES ('first')`;
          const checkpoint = startedWorkers.at(-1)!;
          assert.isAbove(
            checkpoint.threadId,
            0,
            "unavailable coverage: real checkpoint-worker APIs are required",
          );
          // Start with an empty WAL so the next insert is the write that crosses the limit.
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
          const release = yield* Deferred.make<void>();
          const pinned = yield* Deferred.make<void>();
          const reader = yield* Effect.forkChild(
            sql
              .withTransaction(
                Effect.gen(function* () {
                  assert.equal(yield* countEntries(sql), 1);
                  yield* Deferred.succeed(pinned, undefined);
                  yield* Deferred.await(release);
                  // Statement continuation and rollback/commit never re-enter the new-lease gate.
                  assert.equal(yield* countEntries(sql), 1);
                }),
              )
              .pipe(SqliteClient.readOnly, withReadPriority("background")),
            { startImmediately: true },
          );
          yield* Deferred.await(pinned);
          let resolveBlocked: () => void = () => {};
          const blocked = new Promise<void>((resolve) => {
            resolveBlocked = resolve;
          });
          const observe = (message: unknown) => {
            if (
              typeof message === "object" &&
              message !== null &&
              "type" in message &&
              message.type === "checkpoint" &&
              "blocked" in message &&
              message.blocked === true
            )
              resolveBlocked();
          };
          checkpoint.on("message", observe);
          yield* Effect.gen(function* () {
            yield* sql`PRAGMA journal_size_limit = 1024`;
            yield* sql`INSERT INTO entries VALUES (${"x".repeat(8192)})`;
            yield* Effect.promise(() => blocked);
            if (writerWorker) {
              const waitingWrite = yield* Effect.forkChild(
                sql`INSERT INTO entries VALUES ('cancelled-waiter')`,
                { startImmediately: true },
              );
              yield* eventLoopTurn;
              assert.isUndefined(waitingWrite.pollUnsafe());
              yield* Fiber.interrupt(waitingWrite);
            }
            const before = startedWorkers.length;
            const next = yield* Effect.forkChild(countEntries(sql).pipe(SqliteClient.readOnly), {
              startImmediately: true,
            });
            assert.isUndefined(next.pollUnsafe());
            assert.equal(
              startedWorkers.length,
              before,
              "pressure must gate before the reserved reader starts",
            );
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(reader);
            assert.equal(yield* Fiber.join(next), 2);
            yield* sql`INSERT INTO entries VALUES ('writer-recovered')`;
            assert.equal(yield* countEntries(sql), 3);
          }).pipe(
            Effect.ensuring(Deferred.succeed(release, undefined)),
            Effect.ensuring(Effect.sync(() => checkpoint.off("message", observe))),
          );
        }),
      {
        readerPool: readerPoolOptions(2),
        readerFailureMode: "fail",
        checkpointWorker: true,
        writerWorker,
      },
    ),
);

it.effect(
  "retires a timed-out pooled startup, fences late ready, and retries only on later demand",
  () =>
    withFileClient(
      (sql) =>
        Effect.gen(function* () {
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
          yield* sql`INSERT INTO entries VALUES ('first')`;
          const before = startedWorkers.length;
          silentWorkers.on = true;
          silentWorkers.readyOnTerminate = true;
          yield* Effect.gen(function* () {
            const reservationScope = yield* Scope.make();
            yield* Effect.addFinalizer((exit) => Scope.close(reservationScope, exit));
            const reserve = Scope.provide(
              sql.reserve.pipe(SqliteClient.readOnly, withReadPriority("background")),
              reservationScope,
            );
            const first = yield* Effect.forkChild(reserve.pipe(Effect.flip), {
              startImmediately: true,
            });
            yield* TestClock.adjust("100 millis");
            assert.equal((yield* Fiber.join(first))._tag, "SqlError");
            const old = startedWorkers.at(-1)!;
            assert.equal(workerTerminals.get(old)!.terminationRequests, 1);
            assert.isDefined(workerTerminals.get(old)!.exitCode);
            old.emit("message", { type: "ready" });
            const cooling = yield* countEntries(sql).pipe(
              SqliteClient.readOnly,
              withReadPriority("background"),
              Effect.flip,
            );
            assert.include(String(cooling.reason.cause), "reader-unavailable");
            assert.equal(startedWorkers.length - before, 1);
            silentWorkers.on = false;
            silentWorkers.readyOnTerminate = false;
            yield* TestClock.adjust("1 second");
            const recovered = yield* reserve;
            assert.deepEqual(
              yield* recovered.executeUnprepared(
                "SELECT COUNT(*) AS count FROM entries",
                [],
                undefined,
              ),
              [{ count: 1 }],
            );
            assert.equal(startedWorkers.length - before, 2);
          }).pipe(
            Effect.scoped,
            Effect.ensuring(
              Effect.sync(() => {
                silentWorkers.on = false;
                silentWorkers.readyOnTerminate = false;
              }),
            ),
          );
        }),
      {
        readerPool: readerPoolOptions(2),
        readerStartupTimeout: "100 millis",
        readerFailureMode: "fail",
      },
    ),
);

it.effect("serves a warm reserved reader while a shared slot waits for cold startup", () =>
  withFileClient(
    (sql) =>
      Effect.gen(function* () {
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
        yield* sql`INSERT INTO entries VALUES ('first')`;
        assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
        silentWorkers.on = true;
        yield* Effect.gen(function* () {
          const starting = yield* Effect.forkChild(
            countEntries(sql).pipe(
              SqliteClient.readOnly,
              withReadPriority("background"),
              Effect.flip,
            ),
            { startImmediately: true },
          );
          assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
          assert.isUndefined(starting.pollUnsafe());
          yield* TestClock.adjust("100 millis");
          assert.equal((yield* Fiber.join(starting))._tag, "SqlError");
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              silentWorkers.on = false;
            }),
          ),
        );
      }),
    {
      readerPool: readerPoolOptions(2),
      readerStartupTimeout: "100 millis",
      readerFailureMode: "fail",
    },
  ),
);

it.effect("drains a small WAL after a reader releases frame zero without another write", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    other.exec("PRAGMA wal_checkpoint(TRUNCATE); BEGIN; SELECT * FROM counters");
    yield* fakeCheckpointNotifications;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const worker = checkpointWorkers.at(-1)!;
      const pinned = yield* Queue.unbounded<number>();
      const drained = yield* Queue.unbounded<number>();
      const onMessage = (message: { type: string; log: number; checkpointed: number }) => {
        if (message.type !== "checked" || message.log <= 0) return;
        Queue.offerUnsafe(message.checkpointed === 0 ? pinned : drained, message.checkpointed);
      };
      worker.on("message", onMessage);
      try {
        yield* sql`UPDATE counters SET value = 1`;
        // Release one writer notification. Only the worker's timer can produce the next reply.
        vi.advanceTimersByTime(50);
        yield* Queue.take(pinned);
        yield* Queue.take(pinned);
        other.exec("COMMIT");
        assert.equal(yield* Queue.take(drained), 1);
      } finally {
        worker.off("message", onMessage);
      }
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("checkpoints at the frame threshold without spinning after a pinned attempt", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    other.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    yield* fakeCheckpointNotifications;
    yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        checkpointWorkerOverrides.frames = 4;
        checkpointWorkerOverrides.maxAgeMs = 60_000;
      }),
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const worker = checkpointWorkers.at(-1)!;
          const checked = yield* Queue.unbounded<{
            readonly log: number;
            readonly checkpointed: number;
          }>();
          const onMessage = (message: { type: string; log: number; checkpointed: number }) => {
            if (message.type !== "checked") return;
            Queue.offerUnsafe(checked, { log: message.log, checkpointed: message.checkpointed });
          };
          worker.on("message", onMessage);
          try {
            for (const value of [1, 2, 3]) {
              yield* sql`UPDATE counters SET value = ${value}`;
              vi.advanceTimersByTime(50);
              assert.deepEqual(yield* Queue.take(checked), { log: value, checkpointed: 0 });
            }
            yield* sql`UPDATE counters SET value = 4`;
            vi.advanceTimersByTime(50);
            assert.deepEqual(yield* Queue.take(checked), { log: 4, checkpointed: 4 });

            other.exec("BEGIN; SELECT * FROM counters");
            for (const value of [5, 6, 7, 8]) {
              yield* sql`UPDATE counters SET value = ${value}`;
            }
            vi.advanceTimersByTime(50);
            assert.deepEqual(yield* Queue.take(checked), { log: 4, checkpointed: 0 });

            other.exec("COMMIT");
            for (const value of [9, 10, 11]) {
              yield* sql`UPDATE counters SET value = ${value}`;
            }
            vi.advanceTimersByTime(50);
            assert.deepEqual(yield* Queue.take(checked), { log: 7, checkpointed: 0 });

            yield* sql`UPDATE counters SET value = 12`;
            vi.advanceTimersByTime(50);
            assert.deepEqual(yield* Queue.take(checked), { log: 8, checkpointed: 8 });
          } finally {
            worker.off("message", onMessage);
          }
        }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true }))),
      () =>
        Effect.sync(() => {
          checkpointWorkerOverrides.frames = undefined;
          checkpointWorkerOverrides.maxAgeMs = undefined;
        }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps writes moving while an outside reader pins the WAL, then trims the WAL", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-pinned-wal-" });
    const filename = path.join(directory, "state.sqlite");
    // Stands in for `sqlite3 statev2.sqlite` or a backup script reading the database.
    const outside = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
      (db) =>
        Effect.sync(() => {
          if (db.isTransaction) db.exec("COMMIT");
          db.close();
        }),
    );
    outside.exec("PRAGMA journal_mode = WAL; CREATE TABLE blobs(data BLOB NOT NULL)");
    const walSize = fs.stat(`${filename}-wal`).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orDie,
    );
    const limit = 8 * 1024 * 1024;
    const payload = new Uint8Array(1024 * 1024).fill(7);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe(`PRAGMA journal_size_limit = ${limit}`);
      yield* sql`INSERT INTO blobs VALUES (${payload})`;
      outside.exec("BEGIN");
      outside.prepare("SELECT COUNT(*) FROM blobs").get();
      for (let write = 0; write < 24; write++) yield* sql`INSERT INTO blobs VALUES (${payload})`;
      assert.isAbove(yield* walSize, limit);
      outside.exec("COMMIT");
      const checkpointer = checkpointWorkers.at(-1)!;
      const caughtUp = Effect.callback<void>((resume) => {
        const onMessage = (message: { type?: unknown; log?: unknown; checkpointed?: unknown }) => {
          if (
            message?.type === "checked" &&
            typeof message.log === "number" &&
            message.log > 0 &&
            message.log === message.checkpointed
          ) {
            resume(Effect.void);
          }
        };
        checkpointer.on("message", onMessage);
        checkpointer.ref();
        return Effect.sync(() => {
          checkpointer.off("message", onMessage);
          checkpointer.unref();
        });
      });
      // The worker checkpoints the released frames; the next write restarts the WAL at the limit.
      yield* Effect.all([caughtUp, sql`DELETE FROM blobs WHERE rowid = 1`], { concurrency: 2 });
      yield* sql`DELETE FROM blobs WHERE rowid = 2`;
      assert.isAtMost(yield* walSize, limit);
      assert.deepEqual(yield* sql`SELECT COUNT(*) FROM blobs`.values, [[23]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("Jones pooled reads retain every ordered bigint across upstream chunk receipts", () =>
  withFileClient(
    (sql) =>
      Effect.gen(function* () {
        yield* sql`PRAGMA journal_mode = WAL`;
        const base = 9_007_199_254_740_992n;
        const rows = yield* sql<{ ordinal: bigint; payload: string }>`
        WITH RECURSIVE sequence(value) AS (
          SELECT 1 UNION ALL SELECT value + 1 FROM sequence WHERE value < 33000
        ) SELECT value + ${base} AS ordinal, printf('%08d', value) AS payload
          FROM sequence ORDER BY value
      `.pipe(Effect.provideService(SqlClient.SafeIntegers, true), SqliteClient.readOnly);
        assert.equal(rows.length, 33000);
        for (let index = 0; index < rows.length; index++) {
          assert.equal(rows[index]!.ordinal, base + BigInt(index + 1));
          assert.equal(rows[index]!.payload, String(index + 1).padStart(8, "0"));
        }
        assert.deepEqual(yield* sql`SELECT 7 AS value`.pipe(SqliteClient.readOnly), [{ value: 7 }]);
      }),
    { readerPool: readerPoolOptions(2), readerFailureMode: "fail" },
  ),
);

it.effect.each(["transaction", "standalone"] as const)(
  "cleans up a failed BEGIN reply before a queued %s write",
  (kind) =>
    withWriterFault(kind === "transaction" ? "begin-reply" : "unknown-begin-reply", (sql, probe) =>
      Effect.gen(function* () {
        yield* sql`CREATE TABLE entries(name TEXT)`;
        const writer = startedWorkers.at(-1)!;
        using posts = vi.spyOn(writer, "postMessage");
        const failed = yield* Effect.forkChild(
          sql.withTransaction(Effect.die("BEGIN must fail before the body")).pipe(Effect.exit),
          { startImmediately: true },
        );
        assert.equal(
          yield* Effect.raceFirst(probe.event, Fiber.await(failed).pipe(Effect.as("lease ended"))),
          "reset-start",
        );
        const before = posts.mock.calls.length;
        const insert = sql`INSERT INTO entries VALUES ('queued')`;
        const queued = yield* Effect.forkChild(
          kind === "transaction" ? sql.withTransaction(insert) : insert,
          { startImmediately: true },
        );
        assert.isUndefined(queued.pollUnsafe());
        assert.equal(posts.mock.calls.length, before);
        yield* probe.release;
        const exit = yield* Fiber.join(failed);
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          const failure = Cause.squash(exit.cause);
          assert.isTrue(SqlError.isSqlError(failure));
          if (SqlError.isSqlError(failure))
            assert.equal(
              (failure.reason.cause as Error).message,
              "BEGIN stepped before its reply failed",
            );
        }
        yield* Fiber.join(queued);
        yield* sql.withTransaction(sql`INSERT INTO entries VALUES ('later')`);
        assert.deepEqual(yield* sql`SELECT name FROM entries ORDER BY rowid`, [
          { name: "queued" },
          { name: "later" },
        ]);
      }),
    ),
);

it.effect("drains an interrupted writer request before rolling back and releasing its lease", () =>
  withWriterFault("posted-update", (sql, probe) =>
    Effect.gen(function* () {
      yield* sql`CREATE TABLE entries(name TEXT)`;
      yield* sql`INSERT INTO entries VALUES ('original')`;
      const running = yield* Effect.forkChild(
        sql.withTransaction(sql`UPDATE entries SET name = 'abandoned' /* __paused_writer__ */`),
        { startImmediately: true },
      );
      assert.equal(yield* probe.event, "posted-update");
      const interrupted = yield* Effect.forkChild(Fiber.interrupt(running), {
        startImmediately: true,
      });
      const queued = yield* Effect.forkChild(sql`INSERT INTO entries VALUES ('queued')`, {
        startImmediately: true,
      });
      assert.isUndefined(interrupted.pollUnsafe());
      assert.isUndefined(queued.pollUnsafe());
      yield* probe.release;
      yield* Fiber.join(interrupted);
      yield* Fiber.join(queued);
      assert.deepEqual(yield* sql`SELECT name FROM entries ORDER BY rowid`, [
        { name: "original" },
        { name: "queued" },
      ]);
    }),
  ),
);

it.effect("reopens the handle after failed rollback and restores writer pragmas", () =>
  withWriterFault("rollback", (sql, probe) =>
    Effect.gen(function* () {
      const pragmas = [
        ["foreign_keys", "ON", 1],
        ["synchronous", "NORMAL", 1],
        ["busy_timeout", "173", 173],
        ["checkpoint_fullfsync", "ON", 1],
        ["temp_store", "MEMORY", 2],
        ["journal_size_limit", "16777216", 16777216],
        ["wal_autocheckpoint", "23", 23],
      ] as const;
      yield* sql`PRAGMA journal_mode = WAL`;
      for (const [name, value] of pragmas) yield* sql.unsafe(`PRAGMA ${name} = ${value}`);
      yield* sql`CREATE TABLE parent(id INTEGER PRIMARY KEY)`;
      yield* sql`CREATE TABLE entries(id INTEGER REFERENCES parent(id))`;
      const entries = sql`SELECT id FROM entries`;
      assert.deepEqual(yield* entries, []);
      const writer = startedWorkers.at(-1);
      const failure = yield* sql
        .withTransaction(
          sql`INSERT INTO parent VALUES (7)`.pipe(
            Effect.andThen(sql`INSERT INTO entries VALUES (7)`),
            Effect.andThen(Effect.fail("original transaction failure")),
          ),
        )
        .pipe(Effect.flip);
      assert.equal(failure, "original transaction failure");
      assert.equal(probe.closed(), 1);
      assert.strictEqual(startedWorkers.at(-1), writer);
      assert.deepEqual(yield* entries, []);
      assert.deepEqual(yield* sql`PRAGMA journal_mode`.values, [["wal"]]);
      for (const [name, , expected] of pragmas)
        assert.deepEqual(yield* sql.unsafe(`PRAGMA ${name}`).values, [[expected]], name);
      assert.equal(
        (yield* sql`INSERT INTO entries VALUES (7)`.pipe(Effect.flip)).reason._tag,
        "ConstraintError",
      );
      yield* sql.withTransaction(
        sql`INSERT INTO parent VALUES (7)`.pipe(
          Effect.andThen(sql`INSERT INTO entries VALUES (7)`),
        ),
      );
      assert.deepEqual(yield* entries, [{ id: 7 }]);
    }),
  ),
);

it.effect(
  "fences the writer and preserves the transaction failure when old handle closure fails",
  () =>
    withWriterFault("close", (sql, probe) =>
      Effect.gen(function* () {
        yield* sql`CREATE TABLE entries(name TEXT)`;
        const failure = yield* sql
          .withTransaction(
            sql`INSERT INTO entries VALUES ('abandoned')`.pipe(
              Effect.andThen(Effect.fail("original transaction failure")),
            ),
          )
          .pipe(Effect.flip);
        assert.equal(failure, "original transaction failure");
        assert.equal(probe.closed(), 0);
        const standalone = yield* sql`INSERT INTO entries VALUES ('fenced')`.pipe(Effect.flip);
        assert.equal(standalone.reason._tag, "ConnectionError");
        assert.strictEqual(
          yield* sql.withTransaction(Effect.die("writer must stay fenced")).pipe(Effect.flip),
          standalone,
        );
        assert.equal(probe.closed(), 0);
      }),
    ),
);

it.effect(
  "worker failed COMMIT preserves the original SQLite error and rolls back before reuse",
  () =>
    withFileClient(
      (sql) =>
        Effect.gen(function* () {
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`PRAGMA foreign_keys = ON`;
          yield* sql`CREATE TABLE commit_parent(id INTEGER PRIMARY KEY)`;
          yield* sql`CREATE TABLE commit_child(id INTEGER REFERENCES commit_parent(id) DEFERRABLE INITIALLY DEFERRED)`;
          const error = yield* sql
            .withTransaction(sql`INSERT INTO commit_child VALUES (19)`)
            .pipe(Effect.flip);
          assert.equal(error._tag, "SqlError");
          assert.equal((error.reason.cause as { errcode?: number }).errcode, 787);
          assert.deepEqual(yield* sql`SELECT * FROM commit_child`, []);
          yield* sql`INSERT INTO commit_parent VALUES (19)`;
          yield* sql.withTransaction(sql`INSERT INTO commit_child VALUES (19)`);
          assert.deepEqual(yield* sql`SELECT * FROM commit_child`, [{ id: 19 }]);
        }),
      { writerWorker: true },
    ),
);

it.effect("worker loss fails the whole writer transaction and never recreates its connection", () =>
  withFileClient(
    (sql) =>
      Effect.gen(function* () {
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* sql`CREATE TABLE writer_loss(value INTEGER)`;
        const writer = startedWorkers
          .filter((worker) => !checkpointWorkers.includes(worker))
          .at(-1)!;
        const before = startedWorkers.length;
        const failed = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO writer_loss VALUES (1)`;
              yield* Effect.promise(() => writer.terminate());
              yield* sql`INSERT INTO writer_loss VALUES (2)`;
            }),
          )
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(failed));
        assert.isTrue(Exit.isFailure(yield* Effect.exit(sql`SELECT * FROM writer_loss`)));
        assert.equal(startedWorkers.length, before);
      }),
    { writerWorker: true },
  ),
);

it.effect.each([false, true])(
  "quarantines a pooled slot on unproved retirement, isolates slot 0, and recovers on late exit (rejectTermination=%s)",
  (rejectTermination) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reader-quarantine-" });
      const scope = yield* Scope.make();
      const prepare = vi.spyOn(NodeSqlite.DatabaseSync.prototype, "prepare");
      let database: NodeSqlite.DatabaseSync | undefined;
      let retired: NodeWorkerThreads.Worker | undefined;
      let releaseTermination = () => {};
      yield* Effect.gen(function* () {
        const context = yield* Layer.build(
          SqliteClient.layer({
            filename: path.join(directory, "state.sqlite"),
            readerPool: readerPoolOptions(2),
            readerFailureMode: "fail",
            readerStartupTimeout: "100 millis",
            // Real time: long enough for slot 0 to start while slot 1 is still retiring.
            readerRetirementTimeout: "3 seconds",
          }),
        ).pipe(Effect.provideService(Scope.Scope, scope));
        const sql = Context.get(context, SqlClient.SqlClient);
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
        yield* sql`INSERT INTO entries VALUES ('first')`;
        const writerContext = prepare.mock.contexts.at(-1);
        if (writerContext instanceof NodeSqlite.DatabaseSync) database = writerContext;
        prepare.mockRestore();
        const background = countEntries(sql).pipe(
          SqliteClient.readOnly,
          withReadPriority("background"),
        );
        const before = startedWorkers.length;
        silentWorkers.on = true;
        silentWorkers.rejectTermination = rejectTermination;
        silentWorkers.terminationGate = new Promise<void>((resolve) => {
          releaseTermination = resolve;
        });
        // Slot 1 starts a worker that never opens; its startup times out and termination hangs.
        const stuck = yield* Effect.forkChild(background.pipe(Effect.flip), {
          startImmediately: true,
        });
        for (let turn = 0; turn < 100 && startedWorkers.length === before; turn++)
          yield* eventLoopTurn;
        retired = startedWorkers.at(-1)!;
        assert.equal(startedWorkers.length, before + 1);
        silentWorkers.on = false;
        yield* TestClock.adjust("100 millis");
        assert.equal(workerTerminals.get(retired)!.terminationRequests, 1);
        // Slot 0 cold-starts on its own management lane while slot 1 is still retiring.
        assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
        assert.isUndefined(stuck.pollUnsafe(), "slot 0 must not wait for slot 1's retirement");
        assert.equal(startedWorkers.length, before + 2);
        assert.include(String((yield* Fiber.join(stuck)).reason.cause), "reader-unavailable");
        // Quarantined: background reads fail at once and start nothing.
        const quarantined = yield* background.pipe(Effect.flip);
        assert.include(String(quarantined.reason.cause), "reader-unavailable");
        assert.equal(startedWorkers.length, before + 2);
        assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);

        releaseTermination();
        yield* Effect.promise(() => workerExits.get(retired!)!);
        yield* eventLoopTurn;
        if (rejectTermination) {
          // An exit after rejected termination is not proof: the slot stays quarantined.
          yield* TestClock.adjust("1 minute");
          const still = yield* background.pipe(Effect.flip);
          assert.include(String(still.reason.cause), "reader-unavailable");
          assert.equal(startedWorkers.length, before + 2);
          const closed = yield* Effect.exit(Scope.close(scope, Exit.void));
          assert.isTrue(Exit.isFailure(closed));
          if (Exit.isFailure(closed))
            assert.include(
              Cause.pretty(closed.cause),
              "SQLite writer retained because reader termination is unproved",
            );
          return;
        }
        // Late proof returns the slot after its cooldown.
        const cooling = yield* background.pipe(Effect.flip);
        assert.include(String(cooling.reason.cause), "reader-unavailable");
        yield* TestClock.adjust("2 seconds");
        assert.equal(yield* background, 1);
        assert.equal(startedWorkers.length, before + 3);
        assert.isTrue(Exit.isSuccess(yield* Effect.exit(Scope.close(scope, Exit.void))));
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            silentWorkers.on = false;
            silentWorkers.rejectTermination = false;
            silentWorkers.terminationGate = undefined;
            releaseTermination();
            yield* Effect.exit(Scope.close(scope, Exit.void));
            // Test-owned recovery only: release the writer a rejected termination retained.
            if (database?.isOpen) database.close();
            prepare.mockRestore();
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("fails with the statement error when SQLite already rolled the transaction back", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE blobs(value BLOB)`;
    yield* sql`PRAGMA max_page_count = 20`;
    // SQLITE_FULL makes SQLite end the transaction itself, so the cleanup ROLLBACK finds none.
    const exit = yield* sql
      .withTransaction(
        Effect.forEach(
          Array.from({ length: 100 }),
          () => sql`INSERT INTO blobs VALUES (randomblob(4000))`,
        ),
      )
      .pipe(Effect.exit);
    assert.isTrue(Exit.hasFails(exit), String(exit));
    assert.isFalse(Exit.hasDies(exit), String(exit));
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

const withWalObservationControl = <A, E, R>(use: (control: Int32Array) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const control = new Int32Array(new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT));
      walObservationDiagnostic.control = control;
      return control;
    }),
    use,
    () =>
      Effect.sync(() => {
        walObservationDiagnostic.control = undefined;
      }),
  );

const holdCheckpointMessages = (checkpoint: NodeWorkerThreads.Worker) => {
  const send = checkpoint.postMessage.bind(checkpoint);
  const queued: Array<Parameters<typeof checkpoint.postMessage>> = [];
  const check = Promise.withResolvers<{ id: number; journalSizeLimit?: number; force?: boolean }>();
  let released = false;
  const spy = vi.spyOn(checkpoint, "postMessage").mockImplementation((...args) => {
    queued.push(args);
    const [message] = args;
    if (message?.type === "check" && typeof message.id === "number") check.resolve(message);
  });
  return {
    queued,
    firstCheck: Effect.promise(() => check.promise),
    release() {
      if (released) return;
      released = true;
      spy.mockRestore();
      for (const args of queued.splice(0)) send(...args);
    },
  };
};

const spyMainThreadStatSync = <A, E, R>(
  use: (calls: ReadonlyArray<string>) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const fsBuiltin = process.getBuiltinModule("node:fs") as typeof NodeFS & {
        statSync: typeof NodeFS.statSync;
      };
      const original = fsBuiltin.statSync;
      const calls: Array<string> = [];
      fsBuiltin.statSync = ((...args: Parameters<typeof NodeFS.statSync>) => {
        calls.push(String(args[0]));
        return Reflect.apply(original, fsBuiltin, args);
      }) as typeof NodeFS.statSync;
      NodeModule.syncBuiltinESMExports();
      return { fsBuiltin, original, calls };
    }),
    ({ calls }) => use(calls),
    ({ fsBuiltin, original }) =>
      Effect.sync(() => {
        fsBuiltin.statSync = original;
        NodeModule.syncBuiltinESMExports();
      }),
  );

it.effect("piggybacks WAL observation in a single IPC reply without main-thread statSync", () =>
  withWalObservationControl((control) =>
    withFileClient(
      (sql, filename) =>
        Effect.gen(function* () {
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
          yield* sql`PRAGMA journal_size_limit = 16777216`;
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;

          const writer = startedWorkers
            .filter((worker) => !checkpointWorkers.includes(worker))
            .at(-1)!;
          const replies: Array<{
            readonly isTransaction?: boolean;
            readonly wal?: Record<string, unknown>;
          }> = [];
          const recordReply = (reply: {
            readonly isTransaction?: boolean;
            readonly wal?: Record<string, unknown>;
          }) => {
            replies.push(reply);
          };
          writer.prependListener("message", recordReply);
          using messages = vi.spyOn(writer, "postMessage");

          yield* spyMainThreadStatSync((statCalls) =>
            Effect.gen(function* () {
              const mainWalStats = () =>
                statCalls.filter((target) => target === `${filename}-wal`).length;

              // Prove the main-thread statSync spy intercepts live ESM namespace calls.
              NodeFS.statSync(filename);
              assert.isTrue(statCalls.includes(filename));

              // Standalone writer statement: 1 IPC round-trip (not 3), 0 main-thread statSync.
              const workerStatsBefore = Atomics.load(control, 3);
              yield* sql`INSERT INTO entries VALUES ('standalone')`;
              assert.equal(messages.mock.calls.length, 1);
              assert.equal(mainWalStats(), 0);
              assert.isAbove(Atomics.load(control, 3), workerStatsBefore);
              assert.deepInclude(replies.at(-1)?.wal, {
                ok: true,
                journalSizeLimit: 16_777_216,
                oversized: false,
              });
              assert.isAbove(Number(replies.at(-1)?.wal?.log), 0);

              // Atomic batch: 1 IPC round-trip (not 3), 0 main-thread statSync.
              messages.mockClear();
              replies.length = 0;
              yield* SqliteClient.withAtomicBatches(sql, (batch) =>
                batch([
                  sql`INSERT INTO entries VALUES ('atomic-1')`,
                  sql`INSERT INTO entries VALUES ('atomic-2')`,
                ]),
              );
              assert.equal(messages.mock.calls.length, 1);
              assert.equal(mainWalStats(), 0);
              assert.deepInclude(replies.at(-1)?.wal, {
                ok: true,
                journalSizeLimit: 16_777_216,
                oversized: false,
              });

              // Explicit transaction: 3 IPC round-trips (BEGIN, INSERT, COMMIT — not 5).
              // Only COMMIT carries the piggybacked WAL observation.
              messages.mockClear();
              replies.length = 0;
              yield* sql.withTransaction(sql`INSERT INTO entries VALUES ('tx')`);
              assert.equal(messages.mock.calls.length, 3);
              assert.equal(mainWalStats(), 0);
              assert.lengthOf(replies, 3);
              assert.isUndefined(replies[0]?.wal);
              assert.isUndefined(replies[1]?.wal);
              assert.deepInclude(replies[2]?.wal, {
                ok: true,
                journalSizeLimit: 16_777_216,
                oversized: false,
              });

              // Prepared WAL pragma StatementSync handles are cached and reused across commits.
              for (let i = 0; i < 5; i++) {
                yield* sql`INSERT INTO entries VALUES (${`repeat-${i}`})`;
              }
              assert.equal(Atomics.load(control, 1), 1);
              assert.equal(Atomics.load(control, 2), 1);
              assert.equal(mainWalStats(), 0);
            }),
          ).pipe(Effect.ensuring(Effect.sync(() => writer.off("message", recordReply))));
        }),
      {
        writerWorker: true,
        checkpointWorker: true,
        readerPool: readerPoolOptions(2),
        readerFailureMode: "fail",
      },
    ),
  ),
);

it.effect(
  "immediately observes runtime PRAGMA journal_size_limit changes and gates the next queued writer after COMMIT",
  () =>
    withWalObservationControl((control) =>
      withFileClient(
        (sql, filename) =>
          Effect.gen(function* () {
            yield* sql`PRAGMA journal_mode = WAL`;
            yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
            yield* sql`PRAGMA journal_size_limit = 16777216`;
            yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;

            const writer = startedWorkers
              .filter((worker) => !checkpointWorkers.includes(worker))
              .at(-1)!;
            const checkpoint = checkpointWorkers.at(-1)!;
            const outside = yield* Effect.acquireRelease(
              Effect.sync(() => new NodeSqlite.DatabaseSync(filename, { readOnly: true })),
              (db) =>
                Effect.sync(() => {
                  if (db.isTransaction) db.exec("ROLLBACK");
                  db.close();
                }),
            );
            outside.exec("BEGIN; SELECT COUNT(*) FROM entries;");

            const replies: Array<{ readonly wal?: Record<string, unknown> }> = [];
            const recordReply = (reply: { readonly wal?: Record<string, unknown> }) => {
              replies.push(reply);
            };
            writer.prependListener("message", recordReply);
            const hold = holdCheckpointMessages(checkpoint);

            yield* Effect.gen(function* () {
              // Under the 16 MiB limit, an 8 KiB write is not oversized.
              yield* sql`INSERT INTO entries VALUES (${"a".repeat(8192)})`;
              assert.deepInclude(replies.at(-1)?.wal, {
                ok: true,
                journalSizeLimit: 16_777_216,
                oversized: false,
              });

              // Lower journal_size_limit inside a transaction: COMMIT must observe 1024 immediately
              // (without caching the previous value) and gate the very next queued writer.
              hold.queued.length = 0;
              yield* sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`PRAGMA journal_size_limit = 1024`;
                  yield* sql`INSERT INTO entries VALUES (${"b".repeat(8192)})`;
                }),
              );
              assert.deepInclude(replies.at(-1)?.wal, {
                ok: true,
                journalSizeLimit: 1024,
                oversized: true,
              });
              // Cached StatementSync handles were reused rather than re-prepared.
              assert.equal(Atomics.load(control, 1), 1);
              assert.equal(Atomics.load(control, 2), 1);
              const checkRequest = hold.queued.find(
                ([msg]) => typeof msg === "object" && msg !== null && msg.type === "check",
              )?.[0] as { journalSizeLimit?: number; force?: boolean } | undefined;
              assert.equal(checkRequest?.journalSizeLimit, 1024);
              assert.equal(checkRequest?.force, true);

              // The next queued writer must be held before posting to the writer worker.
              using posts = vi.spyOn(writer, "postMessage");
              const queued = yield* Effect.forkChild(sql`INSERT INTO entries VALUES ('gated')`, {
                startImmediately: true,
              });
              yield* eventLoopTurn;
              assert.isUndefined(queued.pollUnsafe());
              assert.equal(posts.mock.calls.length, 0);

              // Releasing the pin and checkpoint traffic lets the checkpoint clear pressure.
              outside.exec("ROLLBACK");
              hold.release();
              yield* Fiber.join(queued);

              // Raising journal_size_limit at runtime is observed immediately too.
              yield* sql`PRAGMA journal_size_limit = 33554432`;
              assert.deepInclude(replies.at(-1)?.wal, {
                ok: true,
                journalSizeLimit: 33_554_432,
                oversized: false,
              });
              assert.equal(Atomics.load(control, 2), 1);
              assert.equal(yield* countEntries(sql), 3);
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  hold.release();
                  writer.off("message", recordReply);
                }),
              ),
            );
          }).pipe(Effect.scoped),
        {
          writerWorker: true,
          checkpointWorker: true,
          readerPool: readerPoolOptions(2),
          readerFailureMode: "fail",
        },
      ),
    ),
);

const walLimitFailures = [
  "WAL stat fails",
  "the second batch group cannot be cloned",
  "a transaction lowers the limit and rolls back",
] as const;

it.effect.each(walLimitFailures)(
  "keeps writers behind the live journal size limit when %s",
  (failure) =>
    withWalObservationControl((control) =>
      withFileClient(
        (sql, filename) =>
          Effect.gen(function* () {
            yield* sql`PRAGMA journal_mode = WAL`;
            yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
            yield* sql`PRAGMA journal_size_limit = 16777216`;
            yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
            const writer = startedWorkers.findLast(
              (worker) => !checkpointWorkers.includes(worker),
            )!;
            const checkpoint = checkpointWorkers.at(-1)!;
            const pinned = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const reader = yield* Effect.forkChild(
              sql
                .withTransaction(
                  Effect.gen(function* () {
                    yield* countEntries(sql);
                    yield* Deferred.succeed(pinned, undefined);
                    yield* Deferred.await(release);
                  }),
                )
                .pipe(SqliteClient.readOnly, withReadPriority("background")),
              { startImmediately: true },
            );
            yield* Deferred.await(pinned);
            yield* sql`INSERT INTO entries VALUES (${"x".repeat(70_000)})`;
            assert.isAbove(NodeFS.statSync(`${filename}-wal`).size, 12_000);

            const hold = holdCheckpointMessages(checkpoint);
            yield* Effect.gen(function* () {
              if (failure === "WAL stat fails") {
                Atomics.store(control, 0, 6);
                yield* sql`PRAGMA journal_size_limit = 12000`;
                assert.equal(Atomics.load(control, 0), 0, "the writer hit the one-shot stat fault");
              } else if (failure === "the second batch group cannot be cloned") {
                const large = "y".repeat(70_000);
                const exit = yield* Effect.scoped(
                  Effect.flatMap(sql.reserve, (connection) =>
                    connection.executeBatch!([
                      ["PRAGMA journal_size_limit = 12000", []],
                      ["INSERT INTO entries VALUES (?)", [large]],
                      ["INSERT INTO entries VALUES (? || ?)", [large, Symbol("uncloneable")]],
                    ]),
                  ),
                ).pipe(Effect.exit);
                assert(Exit.isFailure(exit));
                assert.include(Cause.pretty(exit.cause), "could not be cloned");
              } else {
                const abort = yield* sql
                  .withTransaction(
                    sql`PRAGMA journal_size_limit = 12000`.pipe(
                      Effect.andThen(Effect.fail("fixture rollback")),
                    ),
                  )
                  .pipe(Effect.flip);
                assert.equal(abort, "fixture rollback");
              }

              using posts = vi.spyOn(writer, "postMessage");
              const waiter = yield* Effect.forkChild(
                sql`INSERT INTO entries VALUES ('after-pin')`,
                {
                  startImmediately: true,
                },
              );
              const check = yield* Effect.raceFirst(
                hold.firstCheck,
                Fiber.join(waiter).pipe(
                  Effect.andThen(
                    Effect.die(new Error("the queued write crossed the pinned WAL limit")),
                  ),
                ),
              );
              assert.equal(check.journalSizeLimit, 12_000);
              assert.equal(check.force, true);
              const blocked = yield* Effect.callback<boolean>((resume) => {
                const onMessage = (reply: { type?: unknown; id?: unknown; blocked?: unknown }) => {
                  if (reply?.type === "checkpoint" && reply.id === check.id) {
                    resume(Effect.succeed(reply.blocked === true));
                  }
                };
                checkpoint.on("message", onMessage);
                hold.release();
                return Effect.sync(() => {
                  checkpoint.off("message", onMessage);
                });
              });
              assert.isTrue(blocked, "the actual checkpoint must respect the lower limit");
              yield* eventLoopTurn;
              assert.isFalse(
                posts.mock.calls.some(([request]) => request?.connectionSetting !== true),
                "the queued write must wait for the pin",
              );
              yield* Deferred.succeed(release, undefined);
              yield* Fiber.join(reader);
              yield* Fiber.join(waiter);
              assert.equal(
                yield* countEntries(sql),
                failure === "the second batch group cannot be cloned" ? 3 : 2,
              );
            }).pipe(
              Effect.ensuring(Deferred.succeed(release, undefined)),
              Effect.ensuring(Effect.sync(hold.release)),
            );
          }),
        {
          writerWorker: true,
          checkpointWorker: true,
          readerPool: readerPoolOptions(2),
          readerFailureMode: "fail",
        },
      ),
    ),
);

const failedWalLimitQuery = (writer: NodeWorkerThreads.Worker) =>
  Effect.callback<void>((resume) => {
    const receive = (reply: { error?: { message?: string } }) => {
      if (reply.error?.message === "synthetic journal size limit query failure") {
        resume(Effect.void);
      }
    };
    writer.on("message", receive);
    return Effect.sync(() => {
      writer.off("message", receive);
    });
  });

it.effect(
  "shares a failed WAL limit retry across queued writer leases until the next attempt",
  () =>
    withWalObservationControl((control) =>
      withFileClient(
        (sql) =>
          Effect.gen(function* () {
            yield* Effect.acquireRelease(
              Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
              () => Effect.sync(() => vi.useRealTimers()),
            );
            yield* sql`PRAGMA journal_mode = WAL`;
            yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
            const writer = startedWorkers.findLast(
              (worker) => !checkpointWorkers.includes(worker),
            )!;
            Atomics.store(control, 0, 7);
            const initial = yield* Effect.forkChild(failedWalLimitQuery(writer), {
              startImmediately: true,
            });
            yield* sql`INSERT INTO entries VALUES ('committed')`;
            yield* Fiber.join(initial);
            yield* eventLoopTurn;

            using posts = vi.spyOn(writer, "postMessage");
            const insert = sql`INSERT INTO entries VALUES ('blocked')`;
            const waiting = yield* Effect.forkChild(
              Effect.all(
                [
                  insert.pipe(Effect.flip),
                  sql.withTransaction(insert).pipe(Effect.flip),
                  SqliteClient.withAtomicBatches(sql, (batch) => batch([insert])).pipe(Effect.flip),
                ],
                { concurrency: "unbounded" },
              ),
              { startImmediately: true },
            );
            vi.advanceTimersByTime(100);
            const failures = yield* Fiber.join(waiting);
            for (const failure of failures) {
              assert.equal(failure._tag, "SqlError");
              assert.equal(failure.message, "Failed to read the SQLite writer journal size limit");
            }
            assert.lengthOf(posts.mock.calls, 1, "the retry alone reached the writer");
            assert.equal(posts.mock.calls[0]![0].sql, "PRAGMA journal_size_limit");

            Atomics.store(control, 0, 0);
            vi.advanceTimersByTime(200);
            yield* sql`INSERT INTO entries VALUES ('recovered')`;
            assert.deepEqual(yield* sql`SELECT name FROM entries ORDER BY rowid`.values, [
              ["committed"],
              ["recovered"],
            ]);
          }).pipe(Effect.scoped),
        { writerWorker: true, checkpointWorker: true },
      ),
    ),
);

it.effect.each(["transient", "persistent"] as const)(
  "retries a %s WAL limit read failure without depending on another write",
  (fault) =>
    withWalObservationControl((control) =>
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
          () => Effect.sync(() => vi.useRealTimers()),
        );
        yield* withFileClient(
          (sql) =>
            Effect.gen(function* () {
              yield* sql`PRAGMA journal_mode = WAL`;
              yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
              yield* sql`PRAGMA journal_size_limit = 16777216`;
              yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
              // Keep lease cleanup from issuing a separate reset while the refresh is in flight.
              const connection = yield* sql.reserve;
              const writer = startedWorkers.findLast(
                (worker) => !checkpointWorkers.includes(worker),
              )!;
              using checkpointRequests = vi.spyOn(checkpointWorkers.at(-1)!, "postMessage");
              using writerRequests = vi.spyOn(writer, "postMessage");
              const refreshes = () =>
                writerRequests.mock.calls.filter(
                  ([request]) =>
                    request?.connectionSetting === true &&
                    request.sql === "PRAGMA journal_size_limit",
                ).length;

              Atomics.store(control, 0, 7);
              const failed = yield* Effect.forkChild(failedWalLimitQuery(writer), {
                startImmediately: true,
              });
              yield* connection.executeRaw(
                "INSERT INTO entries VALUES ('first after truncate')",
                [],
              );
              yield* Fiber.join(failed);
              yield* eventLoopTurn;
              assert.equal(refreshes(), 1);
              assert.lengthOf(checkpointRequests.mock.calls, 0);

              const interactive = countEntries(sql).pipe(
                SqliteClient.readOnly,
                withReadPriority("interactive"),
              );
              const background = countEntries(sql).pipe(
                SqliteClient.readOnly,
                withReadPriority("background"),
              );
              if (fault === "transient") {
                Atomics.store(control, 0, 0);
                vi.advanceTimersByTime(61_000);
                vi.useRealTimers();
                const reads = yield* Effect.forEach([interactive, background], Effect.exit, {
                  concurrency: 2,
                });
                assert.deepEqual(reads, [Exit.succeed(1), Exit.succeed(1)]);
                assert.equal(refreshes(), 2);
                assert.lengthOf(checkpointRequests.mock.calls, 1);
                return;
              }

              for (const [index, delay] of [100, 200].entries()) {
                const attempt = yield* Effect.forkChild(failedWalLimitQuery(writer), {
                  startImmediately: true,
                });
                vi.advanceTimersByTime(delay - 1);
                assert.equal(refreshes(), index + 1, "no retry before the backoff expires");
                vi.advanceTimersByTime(1);
                yield* eventLoopTurn;
                assert.equal(refreshes(), index + 2, "one retry after the backoff expires");
                yield* Fiber.join(attempt);
                yield* eventLoopTurn;
              }
              const waiting = yield* Effect.forkChild(
                Effect.all([interactive.pipe(Effect.flip), background.pipe(Effect.flip)], {
                  concurrency: 2,
                }),
                { startImmediately: true },
              );
              yield* eventLoopTurn;
              vi.advanceTimersByTime(250);
              const failures = yield* Fiber.join(waiting);
              for (const failure of failures) {
                assert.include(failure.reason.cause, {
                  _tag: "SqliteReaderAdmissionError",
                  reason: "checkpoint-held",
                });
              }
              assert.equal(refreshes(), 3);
              assert.lengthOf(checkpointRequests.mock.calls, 0);
            }).pipe(Effect.scoped),
          {
            writerWorker: true,
            checkpointWorker: true,
            readerPool: {
              ...readerPoolOptions(2),
              interactiveQueueTimeoutMs: 250,
              backgroundQueueTimeoutMs: 250,
            },
            readerFailureMode: "fail",
          },
        );
        if (fault === "persistent") assert.equal(vi.getTimerCount(), 0, "close cancels the retry");
      }).pipe(Effect.scoped),
    ),
);

it.effect(
  "fails closed on piggybacked WAL statSync errors, invalid pragmas, and omitted observations, while allowing ENOENT",
  () =>
    withWalObservationControl((control) =>
      withFileClient(
        (sql) =>
          Effect.gen(function* () {
            yield* sql`PRAGMA journal_mode = WAL`;
            yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
            yield* sql`PRAGMA journal_size_limit = 16777216`;
            yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;

            const writer = startedWorkers
              .filter((worker) => !checkpointWorkers.includes(worker))
              .at(-1)!;
            const checkpoint = checkpointWorkers.at(-1)!;
            const replies: Array<{ readonly wal?: Record<string, unknown> }> = [];
            const recordReply = (reply: { readonly wal?: Record<string, unknown> }) => {
              replies.push(reply);
            };
            writer.prependListener("message", recordReply);

            yield* Effect.gen(function* () {
              // ENOENT means no WAL file exists yet -> not oversized, does not fail closed.
              {
                const hold = holdCheckpointMessages(checkpoint);
                Atomics.store(control, 0, 5);
                yield* Effect.gen(function* () {
                  yield* sql`INSERT INTO entries VALUES ('enoent-ok')`;
                  assert.deepInclude(replies.at(-1)?.wal, {
                    ok: true,
                    journalSizeLimit: 16_777_216,
                    oversized: false,
                  });
                  // Next write proceeds immediately without waiting for the held checkpoint worker.
                  yield* sql`INSERT INTO entries VALUES ('after-enoent')`;
                }).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      Atomics.store(control, 0, 0);
                      hold.release();
                    }),
                  ),
                );
              }

              // Non-ENOENT statSync error, invalid pragma integers, and omitted WAL all fail closed.
              for (const [label, mode, expectWal] of [
                ["stat-eacces", 1, { ok: false, journalSizeLimit: 16_777_216 }],
                ["invalid-noop", 2, { ok: false, journalSizeLimit: 16_777_216 }],
                ["invalid-limit", 3, { ok: false }],
                ["omitted-wal", 4, undefined],
              ] as const) {
                const hold = holdCheckpointMessages(checkpoint);
                Atomics.store(control, 0, mode);
                yield* Effect.gen(function* () {
                  const writeReply = replies.length;
                  yield* sql`INSERT INTO entries VALUES (${label})`;
                  assert.deepEqual(replies[writeReply]?.wal, expectWal, label);
                  const check = yield* hold.firstCheck;
                  assert.equal(check.force, true, `${label}: expected urgent checkpoint check`);
                  assert.equal(check.journalSizeLimit, 16_777_216, label);
                  const blockedWrite = yield* Effect.forkChild(
                    sql`INSERT INTO entries VALUES (${`after-${label}`})`,
                    { startImmediately: true },
                  );
                  const blockedRead = yield* Effect.forkChild(
                    countEntries(sql).pipe(SqliteClient.readOnly),
                    { startImmediately: true },
                  );
                  yield* eventLoopTurn;
                  assert.isUndefined(blockedWrite.pollUnsafe(), `${label}: write must be held`);
                  assert.isUndefined(blockedRead.pollUnsafe(), `${label}: read must be held`);

                  Atomics.store(control, 0, 0);
                  hold.release();
                  yield* Fiber.join(blockedWrite);
                  yield* Fiber.join(blockedRead);
                }).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      Atomics.store(control, 0, 0);
                      hold.release();
                    }),
                  ),
                );
              }

              {
                const hold = holdCheckpointMessages(checkpoint);
                Atomics.store(control, 0, 7);
                yield* Effect.gen(function* () {
                  yield* sql`INSERT INTO entries VALUES ('unreadable-limit')`;
                  const failure = yield* sql`INSERT INTO entries VALUES ('must-not-run')`.pipe(
                    Effect.flip,
                  );
                  assert.equal(failure._tag, "SqlError");
                  assert.isEmpty(hold.queued, "no checkpoint may use the old limit");
                }).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      Atomics.store(control, 0, 0);
                      hold.release();
                    }),
                  ),
                );
              }

              // Normal piggybacked observation works again once faults clear.
              yield* sql`INSERT INTO entries VALUES ('recovered')`;
              assert.deepInclude(replies.at(-1)?.wal, {
                ok: true,
                journalSizeLimit: 16_777_216,
                oversized: false,
              });
              assert.deepEqual(
                yield* sql`SELECT COUNT(*) FROM entries WHERE name = 'must-not-run'`.values,
                [[0]],
              );
            }).pipe(Effect.ensuring(Effect.sync(() => writer.off("message", recordReply))));
          }),
        {
          writerWorker: true,
          checkpointWorker: true,
          readerPool: readerPoolOptions(2),
          readerFailureMode: "fail",
        },
      ),
    ),
);

it.effect(
  "reopens coordinated writer after failed rollback, clears cached WAL statements, and restores pragmas",
  () =>
    withWalObservationControl((control) =>
      withWriterFault(
        "rollback",
        (sql, probe) =>
          Effect.gen(function* () {
            yield* sql`PRAGMA journal_mode = WAL`;
            yield* sql`PRAGMA foreign_keys = ON`;
            yield* sql`PRAGMA temp_store = MEMORY`;
            yield* sql`PRAGMA journal_size_limit = 16777216`;
            yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
            yield* sql`INSERT INTO entries VALUES ('before-reopen')`;
            assert.equal(Atomics.load(control, 1), 1);

            const writer = startedWorkers
              .filter((worker) => !checkpointWorkers.includes(worker))
              .at(-1)!;
            const replies: Array<{ readonly wal?: Record<string, unknown> }> = [];
            const recordReply = (reply: { readonly wal?: Record<string, unknown> }) => {
              replies.push(reply);
            };
            writer.prependListener("message", recordReply);

            yield* Effect.gen(function* () {
              const failure = yield* sql
                .withTransaction(
                  sql`INSERT INTO entries VALUES ('abandoned')`.pipe(
                    Effect.andThen(Effect.fail("rollback-trigger")),
                  ),
                )
                .pipe(Effect.flip);
              assert.equal(failure, "rollback-trigger");
              assert.equal(probe.closed(), 1);

              // Post-reopen commit re-prepares cleared WAL statements and preserves restored pragmas.
              yield* sql`INSERT INTO entries VALUES ('after-reopen')`;
              assert.equal(Atomics.load(control, 1), 2);
              assert.deepInclude(replies.at(-1)?.wal, {
                ok: true,
                journalSizeLimit: 16_777_216,
                oversized: false,
              });
              // Subsequent commit reuses the freshly cached handle.
              yield* sql`INSERT INTO entries VALUES ('after-reopen-2')`;
              assert.equal(Atomics.load(control, 1), 2);
              assert.deepEqual(yield* sql`PRAGMA foreign_keys`.values, [[1]]);
              assert.deepEqual(yield* sql`PRAGMA temp_store`.values, [[2]]);
              assert.deepEqual(yield* sql`PRAGMA journal_size_limit`.values, [[16_777_216]]);
              assert.deepEqual(yield* sql`PRAGMA wal_autocheckpoint`.values, [[0]]);
              assert.deepEqual(yield* sql`SELECT name FROM entries ORDER BY rowid`, [
                { name: "before-reopen" },
                { name: "after-reopen" },
                { name: "after-reopen-2" },
              ]);
            }).pipe(Effect.ensuring(Effect.sync(() => writer.off("message", recordReply))));
          }),
        { checkpointWorker: true },
      ),
    ),
);

it.effect(
  "preserves accurate WAL state without spurious uncertainty under concurrent reserved writer writes",
  () =>
    withFileClient(
      (sql) =>
        Effect.gen(function* () {
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
          yield* sql`PRAGMA journal_size_limit = 16777216`;
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;

          const writer = startedWorkers
            .filter((worker) => !checkpointWorkers.includes(worker))
            .at(-1)!;
          const checkpoint = checkpointWorkers.at(-1)!;
          const hasUrgentCheck = (
            queued: ReadonlyArray<Parameters<typeof checkpoint.postMessage>>,
          ) =>
            queued.some(
              ([msg]) =>
                typeof msg === "object" &&
                msg !== null &&
                msg.type === "check" &&
                msg.force === true,
            );

          // 1. Overlapping non-transactional writes via withAtomicBatches keep uncertain=false.
          {
            const hold = holdCheckpointMessages(checkpoint);
            yield* Effect.gen(function* () {
              yield* SqliteClient.withAtomicBatches(sql, (batch) =>
                Effect.all(
                  [
                    batch([sql`INSERT INTO entries VALUES ('atomic-a1')`]),
                    batch([sql`INSERT INTO entries VALUES ('atomic-b1')`]),
                    batch([sql`INSERT INTO entries VALUES ('atomic-c1')`]),
                    batch([sql`INSERT INTO entries VALUES ('atomic-d1')`]),
                  ],
                  { concurrency: "unbounded" },
                ),
              );
              assert.isFalse(
                hasUrgentCheck(hold.queued),
                "concurrent atomic batches must not trigger spurious uncertainty",
              );
              // Admission stays open for both writers and readers while checkpoint traffic is held.
              yield* sql`INSERT INTO entries VALUES ('after-atomic')`;
              assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 5);
            }).pipe(Effect.ensuring(Effect.sync(() => hold.release())));
          }

          // 2. Overlapping non-transactional writes on sql.reserve keep uncertain=false.
          {
            const hold = holdCheckpointMessages(checkpoint);
            yield* Effect.gen(function* () {
              yield* Effect.scoped(
                Effect.flatMap(sql.reserve, (connection) =>
                  Effect.all(
                    [
                      connection.execute("INSERT INTO entries VALUES (?)", ["res-1"], undefined),
                      connection.execute("INSERT INTO entries VALUES (?)", ["res-2"], undefined),
                      connection.execute("INSERT INTO entries VALUES (?)", ["res-3"], undefined),
                      connection.execute("INSERT INTO entries VALUES (?)", ["res-4"], undefined),
                    ],
                    { concurrency: "unbounded" },
                  ),
                ),
              );
              assert.isFalse(
                hasUrgentCheck(hold.queued),
                "concurrent reserved writes must not trigger spurious uncertainty",
              );
              yield* sql`INSERT INTO entries VALUES ('after-reserve')`;
              assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 10);
            }).pipe(Effect.ensuring(Effect.sync(() => hold.release())));
          }

          // 3. Monotonic reply sequence prevents an older fiber's late observe from overwriting
          // a newer journal_size_limit / oversized WAL observation.
          {
            const hold = holdCheckpointMessages(checkpoint);
            yield* Effect.gen(function* () {
              yield* Effect.scoped(
                Effect.flatMap(sql.reserve, (connection) =>
                  Effect.gen(function* () {
                    let resolveFirstPosted = () => {};
                    const firstPosted = new Promise<void>((resolve) => {
                      resolveFirstPosted = resolve;
                    });
                    const originalPost = writer.postMessage.bind(writer);
                    using postSpy = vi
                      .spyOn(writer, "postMessage")
                      .mockImplementation((...args) => {
                        postSpy.mockRestore();
                        resolveFirstPosted();
                        return originalPost(...args);
                      });
                    const older = yield* Effect.forkChild(
                      connection
                        .execute("INSERT INTO entries VALUES (?)", ["seq-older"], (rows) => rows)
                        .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
                      { startImmediately: true },
                    );
                    yield* Effect.promise(() => firstPosted);
                    yield* Effect.all(
                      [
                        connection.executeRaw("PRAGMA journal_size_limit = 1024", []),
                        connection.executeRaw("INSERT INTO entries VALUES (?)", ["y".repeat(8192)]),
                      ],
                      { concurrency: "unbounded" },
                    );
                    yield* Fiber.join(older);
                  }),
                ),
              );
              const checkRequest = hold.queued.find(
                ([msg]) => typeof msg === "object" && msg !== null && msg.type === "check",
              )?.[0] as { journalSizeLimit?: number; force?: boolean } | undefined;
              assert.equal(checkRequest?.journalSizeLimit, 1024);
              assert.equal(checkRequest?.force, true);

              // The next write is gated by pressure until checkpoint traffic is released.
              const gated = yield* Effect.forkChild(
                sql`INSERT INTO entries VALUES ('after-seq-pressure')`,
                { startImmediately: true },
              );
              yield* eventLoopTurn;
              assert.isUndefined(gated.pollUnsafe());
              hold.release();
              yield* Fiber.join(gated);
            }).pipe(Effect.ensuring(Effect.sync(() => hold.release())));
          }

          // Clear pressure from the 1024-byte limit while keeping journal_size_limit = 1024.
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;

          // 4. Reverse ordering: older oversized write cannot overwrite a newer raised size limit.
          {
            const hold = holdCheckpointMessages(checkpoint);
            yield* Effect.gen(function* () {
              yield* Effect.scoped(
                Effect.flatMap(sql.reserve, (connection) =>
                  Effect.gen(function* () {
                    // Fork synchronously so both writes pass admission before either reply lands.
                    const older = yield* Effect.forkChild(
                      connection.execute(
                        "INSERT INTO entries VALUES (?)",
                        ["z".repeat(8192)],
                        (rows) => rows,
                      ),
                      { startImmediately: true },
                    );
                    yield* connection.executeRaw("PRAGMA journal_size_limit = 16777216", []);
                    yield* Fiber.join(older);
                  }),
                ),
              );
              assert.isFalse(
                hasUrgentCheck(hold.queued),
                "older oversized observation must not overwrite newer raised journal_size_limit",
              );
              yield* sql`INSERT INTO entries VALUES ('after-raised-limit')`;
              assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 15);
            }).pipe(Effect.ensuring(Effect.sync(() => hold.release())));
          }

          // 5. Multi-group executeBatch still fails closed if postMessage throws on group 2.
          {
            const hold = holdCheckpointMessages(checkpoint);
            const originalPost = writer.postMessage.bind(writer);
            let posts = 0;
            let threwOnGroup2 = false;
            using postSpy = vi.spyOn(writer, "postMessage").mockImplementation((...args) => {
              posts++;
              if (posts === 2) {
                threwOnGroup2 = true;
                throw new Error("synthetic postMessage failure on group 2");
              }
              return originalPost(...args);
            });
            yield* Effect.gen(function* () {
              const large = "L".repeat(70_000);
              const exit = yield* Effect.scoped(
                Effect.flatMap(sql.reserve, (connection) =>
                  connection.executeBatch!([
                    ["INSERT INTO entries VALUES (?)", [large]],
                    ["INSERT INTO entries VALUES (?)", [large]],
                  ]),
                ),
              ).pipe(Effect.exit);
              assert.isTrue(Exit.isFailure(exit));
              assert.isTrue(threwOnGroup2);
              const check = yield* hold.firstCheck;
              assert.isTrue(
                check.force === true,
                "failed group 2 must clear group 1 WAL observation and fail closed",
              );
              postSpy.mockRestore();
              const blockedWrite = yield* Effect.forkChild(
                sql`INSERT INTO entries VALUES ('after-group2-fail')`,
                { startImmediately: true },
              );
              const blockedRead = yield* Effect.forkChild(
                countEntries(sql).pipe(SqliteClient.readOnly),
                { startImmediately: true },
              );
              yield* eventLoopTurn;
              assert.isUndefined(blockedWrite.pollUnsafe());
              assert.isUndefined(blockedRead.pollUnsafe());
              hold.release();
              yield* Fiber.join(blockedWrite);
              yield* Fiber.join(blockedRead);
              assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 17);
            }).pipe(Effect.ensuring(Effect.sync(() => hold.release())));
          }
        }),
      {
        writerWorker: true,
        checkpointWorker: true,
        readerPool: readerPoolOptions(2),
        readerFailureMode: "fail",
      },
    ),
);
