// oxlint-disable effecttsgo/node-builtin-import -- A real second process must hold the SQLite snapshot, and its WAL is measured on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as SqliteClient from "../../nodeSqliteClient.ts";
import { withReadPriority } from "../sqliteReadPriority.ts";
import { eventLoopTurn, isMessage, observeWorker } from "../sqliteWriterAdmission.fixture.ts";
import {
  makeOutsideReaderMonitor,
  type OutsideReaderLimits,
  type OwnReaders,
} from "./outsideReader.ts";

/** Records the client's real worker threads in the order it starts them. */
const recordWorkers = Effect.acquireRelease(
  Effect.sync(() => {
    const workers: Array<NodeWorkerThreads.Worker> = [];
    const record = (worker: NodeWorkerThreads.Worker) => workers.push(worker);
    process.on("worker", record);
    return { workers, record };
  }),
  ({ record }) => Effect.sync(() => process.off("worker", record)),
);

const captureLogs = () => {
  const records: Array<{ level: string; text: string }> = [];
  const paused = Deferred.makeUnsafe<void>();
  const logger = Logger.make(({ logLevel, message }) => {
    const text = JSON.stringify(message);
    if (!text.includes("outside")) return;
    records.push({ level: logLevel, text });
    if (logLevel === "Error") Deferred.doneUnsafe(paused, Effect.void);
  });
  return {
    records,
    levels: () => records.map(({ level }) => level),
    paused: Deferred.await(paused),
    layer: Logger.layer([logger], { mergeWithExisting: false }),
  };
};

const heldProcess = (hold: string) => `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
process.stdin.resume();
process.stdin.on("end", () => { db.close(); process.exit(0); });
${hold}
`;
const snapshotSource = heldProcess(`
db.exec("BEGIN");
db.prepare("SELECT COUNT(*) FROM entries").get();
process.stdout.write("held");
`);
/** Keeps SQLite's checkpoint lock while it waits for the readers that pin the WAL. */
const checkpointerSource = heldProcess(`
db.exec("PRAGMA busy_timeout = 60000");
process.stdout.write("held");
db.exec("PRAGMA wal_checkpoint(FULL)");
`);

/** Another process holding one read transaction, as a script or the sqlite3 shell would. */
const holdOutside = (filename: string, source = snapshotSource) =>
  Effect.gen(function* () {
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        NodeChildProcess.spawn(process.execPath, ["-e", source, filename], {
          stdio: ["pipe", "pipe", "inherit"],
        }),
      ),
      (owned) => Effect.sync(() => void owned.kill()),
    );
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          child.stdout.once("data", () => resolve());
          child.once("exit", (code) => reject(new Error(`outside reader exited: ${code}`)));
        }),
    );
    return {
      close: Effect.promise(() => {
        child.stdin.end();
        return exited;
      }),
      kill: Effect.promise(() => {
        child.kill("SIGKILL");
        return exited;
      }),
    };
  });

const payload = "x".repeat(8192);

interface Server {
  readonly sql: SqlClient.SqlClient;
  readonly walSize: () => number;
  readonly pinOutside: ReturnType<typeof holdOutside>;
  readonly checkpointOutside: ReturnType<typeof holdOutside>;
  readonly checkpointWorker: NodeWorkerThreads.Worker;
  /** Waits for the next message from the checkpoint worker that has these fields. */
  readonly reply: (fields: Record<string, unknown>) => Effect.Effect<unknown>;
  /** Waits for real checkpoint attempts that end the given way, starting now. */
  readonly attempts: (blocked: boolean, times?: number) => Effect.Effect<void>;
  /** Longer than a stalled pressure lane stays open plus the outside-reader delay. */
  readonly stall: Effect.Effect<void>;
}

interface ServerOptions extends OutsideReaderLimits {
  /** An existing database, for a server that starts again. */
  readonly filename?: string;
}

const temporaryDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "jones-outside-reader-" });
  return path.join(directory, "state.sqlite");
});

const withServer = <A, E>(
  options: ServerOptions,
  use: (server: Server) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const filename = options.filename ?? (yield* temporaryDatabase);
    const { workers } = yield* recordWorkers;
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (options.filename === undefined) {
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
        yield* sql`INSERT INTO entries VALUES ('first')`;
        yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
      }
      // Node announces a new worker on the next tick.
      yield* eventLoopTurn;
      // Readers start on demand, so only the writer worker precedes the checkpoint worker.
      const checkpointWorker = workers[1]!;
      const journal = observeWorker(checkpointWorker);
      yield* Effect.addFinalizer(() => Effect.sync(journal.close));
      const reply = (fields: Record<string, unknown>) =>
        Effect.suspend(() =>
          journal.wait(
            (message) =>
              isMessage(message) &&
              Object.entries(fields).every(([name, value]) => message[name] === value),
            journal.messages.length,
          ),
        );
      const attempts = Effect.fnUntraced(function* (blocked: boolean, times = 1) {
        for (let attempt = 0; attempt < times; attempt++) {
          yield* reply({ type: "checkpoint", blocked });
        }
      });
      return yield* Effect.scoped(
        use({
          sql,
          walSize: () => NodeFS.statSync(`${filename}-wal`).size,
          pinOutside: holdOutside(filename),
          checkpointOutside: holdOutside(filename, checkpointerSource),
          checkpointWorker,
          reply,
          attempts,
          stall: Effect.gen(function* () {
            for (let step = 0; step < 8; step++) {
              yield* attempts(true, 2);
              yield* TestClock.adjust("500 millis");
            }
            yield* attempts(true, 2);
          }),
        }),
      );
    }).pipe(
      Effect.provide(
        SqliteClient.layer({
          filename,
          readerWorker: true,
          readerFailureMode: "fail",
          checkpointWorker: true,
          writerWorker: true,
          outsideReader: options,
          readerPool: {
            size: 2,
            interactiveQueueCapacity: 64,
            backgroundQueueCapacity: 64,
            interactiveQueueTimeoutMs: 3_000,
            backgroundQueueTimeoutMs: 3_000,
            leaseWatchdogMs: 60_000,
          },
        }),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const count = (sql: SqlClient.SqlClient, priority: "interactive" | "background") =>
  sql<{ count: number }>`SELECT COUNT(*) AS count FROM entries`.pipe(
    Effect.map((rows) => rows[0]!.count),
    SqliteClient.readOnly,
    withReadPriority(priority),
  );

const insert = (sql: SqlClient.SqlClient) => sql`INSERT INTO entries VALUES (${payload})`;

/** Inserts one row at a time and counts what SQLite accepted. */
const startWriting = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, rows: number) {
  const progress = { written: 0 };
  const fiber = yield* Effect.forkChild(
    insert(sql).pipe(
      Effect.tap(() => Effect.sync(() => progress.written++)),
      Effect.repeat({ times: rows - 1 }),
    ),
  );
  return { progress, fiber };
});

it.effect.each(["before the newest frames", "at the newest frame"] as const)(
  "keeps serving while another process pins the WAL %s",
  (pinned) => {
    const logs = captureLogs();
    return withServer({}, ({ sql, walSize, pinOutside, attempts, stall }) =>
      Effect.gen(function* () {
        if (pinned === "at the newest frame") yield* insert(sql);
        const outside = yield* pinOutside;
        yield* sql`PRAGMA journal_size_limit = 1024`;
        if (pinned === "before the newest frames") yield* insert(sql);
        // Live traffic keeps our own readers busy until the stalled pressure lane closes.
        const traffic = yield* Effect.forkScoped(
          count(sql, "interactive").pipe(Effect.andThen(eventLoopTurn), Effect.forever),
        );
        yield* stall;
        assert.equal(yield* count(sql, "interactive"), 2);
        assert.equal(yield* count(sql, "background"), 2);
        for (let write = 0; write < 20; write++) yield* insert(sql);
        assert.equal(yield* count(sql, "interactive"), 22);
        assert.isAbove(walSize(), 20 * payload.length);
        assert.deepEqual(logs.levels(), ["Warn"], "one warning per episode");
        assert.match(
          logs.records[0]!.text,
          /"durationMs":\d{4,}.*"logFrames":\d+.*"checkpointedFrames":\d+/,
        );

        const reset = yield* Effect.forkChild(attempts(false), { startImmediately: true });
        yield* outside.close;
        // The worker resets the WAL by itself: no write arrives to help it.
        yield* Fiber.join(reset);
        assert.equal(walSize(), 0);
        assert.deepEqual(logs.levels(), ["Warn", "Info"]);
        assert.isUndefined(traffic.pollUnsafe(), "no read failed at any point");
        yield* insert(sql);
        assert.equal(yield* count(sql, "interactive"), 23);
      }),
    ).pipe(Effect.provide(logs.layer));
  },
);

const walLimitBytes = 256 * 1024;

it.effect("pauses writes but not reads at the WAL ceiling, then resumes", () => {
  const logs = captureLogs();
  return withServer({ walLimitBytes }, ({ sql, walSize, pinOutside, attempts, stall }) =>
    Effect.gen(function* () {
      const outside = yield* pinOutside;
      yield* sql`PRAGMA journal_size_limit = 1024`;
      const { progress, fiber } = yield* startWriting(sql, 100);
      yield* stall;
      yield* logs.paused;
      const paused = progress.written;
      yield* attempts(true, 3);
      assert.equal(progress.written, paused, "no write may pass the ceiling");
      assert.isBelow(paused, 100);
      // One statement can cross the ceiling; the next one waits.
      assert.isBelow(walSize(), walLimitBytes + 64 * 1024);
      assert.equal(yield* count(sql, "interactive"), paused + 1);
      assert.equal(yield* count(sql, "background"), paused + 1);

      yield* outside.close;
      yield* Fiber.join(fiber);
      assert.equal(yield* count(sql, "interactive"), 101);
      assert.deepEqual(logs.levels(), ["Warn", "Error", "Info"]);
    }),
  ).pipe(Effect.provide(logs.layer));
});

it.effect("stops a batch at the ceiling but keeps a transaction whole", () => {
  const logs = captureLogs();
  return withServer({ walLimitBytes }, ({ sql, walSize, pinOutside, attempts, stall }) =>
    Effect.gen(function* () {
      const outside = yield* pinOutside;
      yield* sql`PRAGMA journal_size_limit = 1024`;
      yield* insert(sql);
      yield* stall;
      const rows = Array.from({ length: 100 }, () => insert(sql));
      yield* sql.withTransaction(sql.batch(rows.slice(0, 5)));
      assert.equal(yield* count(sql, "interactive"), 7);
      const batch = yield* Effect.forkChild(
        sql.batch([...rows, sql`SELECT COUNT(*) AS count FROM entries`]),
      );
      yield* logs.paused;
      yield* attempts(true, 3);
      assert.isUndefined(batch.pollUnsafe());
      assert.isBelow(walSize(), walLimitBytes + 64 * 1024);
      yield* outside.close;
      const results = yield* Fiber.join(batch);
      assert.lengthOf(results, 101);
      assert.deepEqual(results[100], [{ count: 107 }], "each statement keeps its own rows");

      // A transaction that was admitted below the ceiling finishes above it.
      const again = yield* pinOutside;
      yield* insert(sql);
      yield* stall;
      yield* sql.withTransaction(Effect.forEach(rows, (row) => row));
      assert.isAbove(walSize(), walLimitBytes);
      yield* again.close;
      assert.equal(yield* count(sql, "interactive"), 208);
    }),
  ).pipe(Effect.provide(logs.layer));
});

it.effect("resets the WAL after a rollback when only pooled reads follow", () =>
  withServer({}, ({ sql, walSize, pinOutside, reply, stall }) =>
    Effect.gen(function* () {
      const outside = yield* pinOutside;
      yield* sql`PRAGMA journal_size_limit = 1024`;
      yield* insert(sql);
      yield* stall;
      const rolledBack = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* insert(sql);
            const requested = yield* Effect.forkChild(reply({ type: "truncate-request" }), {
              startImmediately: true,
            });
            yield* outside.close;
            yield* Fiber.join(requested);
            return yield* Effect.fail("abandoned" as const);
          }),
        )
        .pipe(Effect.flip);
      assert.equal(rolledBack, "abandoned");
      assert.equal(yield* count(sql, "interactive"), 2);
      assert.equal(yield* count(sql, "background"), 2);
      assert.equal(walSize(), 0);
    }),
  ),
);

it.effect("keeps the ceiling after the checkpoint worker dies", () => {
  const logs = captureLogs();
  return withServer({ walLimitBytes }, ({ sql, walSize, pinOutside, checkpointWorker, stall }) =>
    Effect.gen(function* () {
      const outside = yield* pinOutside;
      yield* sql`PRAGMA journal_size_limit = 1024`;
      const { progress, fiber } = yield* startWriting(sql, 100);
      yield* stall;
      yield* logs.paused;
      const paused = progress.written;
      yield* Effect.promise(() => checkpointWorker.terminate());
      for (let retry = 0; retry < 20; retry++) {
        yield* TestClock.adjust("1 second");
        assert.equal(yield* count(sql, "interactive"), paused + 1);
      }
      assert.equal(progress.written, paused, "losing the worker must not lift the ceiling");
      assert.isBelow(walSize(), walLimitBytes + 64 * 1024);

      yield* outside.close;
      while (fiber.pollUnsafe() === undefined) {
        yield* TestClock.adjust("1 second");
        yield* eventLoopTurn;
      }
      yield* Fiber.join(fiber);
      assert.equal(yield* count(sql, "interactive"), 101);
      assert.deepEqual(logs.levels(), ["Warn", "Error"]);
    }),
  ).pipe(Effect.provide(logs.layer));
});

it.effect("holds writes on a nearly full or unreadable disk only while a reader blocks", () => {
  const logs = captureLogs();
  let freeBytes: number | undefined;
  let diskReads = 0;
  const readFreeBytes = async () => {
    diskReads++;
    if (freeBytes === undefined) throw new Error("statfs failed");
    return freeBytes;
  };
  return withServer({ readFreeBytes }, ({ sql, pinOutside, attempts, stall, checkpointWorker }) =>
    Effect.gen(function* () {
      for (let write = 0; write < 5; write++) yield* insert(sql);
      yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
      const outside = yield* pinOutside;
      yield* sql`PRAGMA journal_size_limit = 1024`;
      yield* insert(sql);
      yield* stall;
      const write = yield* Effect.forkChild(insert(sql));
      yield* logs.paused;
      assert.match(logs.records.at(-1)!.text, /cannot be read/);
      yield* attempts(true, 3);
      assert.isUndefined(write.pollUnsafe(), "unknown free space holds the write");
      freeBytes = 200 * 1024 * 1024;
      yield* attempts(true, 3);
      assert.isUndefined(write.pollUnsafe(), "low free space holds the write");
      assert.equal(yield* count(sql, "interactive"), 7);
      freeBytes = 1024 * 1024 * 1024;
      yield* Fiber.join(write);
      const reads = diskReads;
      yield* attempts(true, 3);
      assert.equal(diskReads, reads, "no writer waits, so nothing reads the disk");

      freeBytes = undefined;
      const reset = yield* Effect.forkChild(attempts(false), { startImmediately: true });
      yield* outside.close;
      yield* Fiber.join(reset);
      for (let after = 0; after < 5; after++) yield* insert(sql);
      yield* Effect.promise(() => checkpointWorker.terminate());
      for (let after = 0; after < 5; after++) yield* insert(sql);
      assert.equal(yield* count(sql, "interactive"), 18);
    }),
  ).pipe(Effect.provide(logs.layer));
});

it.effect("keeps serving when a second outside reader arrives before the first leaves", () => {
  const logs = captureLogs();
  return withServer({}, ({ sql, walSize, pinOutside, attempts, stall }) =>
    Effect.gen(function* () {
      const first = yield* pinOutside;
      yield* sql`PRAGMA journal_size_limit = 1024`;
      yield* insert(sql);
      yield* stall;
      yield* insert(sql);
      const second = yield* pinOutside;
      yield* insert(sql);
      yield* first.close;
      yield* stall;
      for (let write = 0; write < 5; write++) yield* insert(sql);
      assert.equal(yield* count(sql, "interactive"), 9);
      assert.equal(yield* count(sql, "background"), 9);
      assert.deepEqual(logs.levels(), ["Warn", "Info", "Warn"], "each reader is its own episode");

      const reset = yield* Effect.forkChild(attempts(false), { startImmediately: true });
      yield* second.close;
      yield* Fiber.join(reset);
      assert.equal(walSize(), 0);
      yield* insert(sql);
      assert.equal(yield* count(sql, "interactive"), 10);
    }),
  ).pipe(Effect.provide(logs.layer));
});

it.effect("shuts down and restarts while an outside reader holds a write at the ceiling", () => {
  const before = captureLogs();
  const after = captureLogs();
  return Effect.gen(function* () {
    const filename = yield* temporaryDatabase;
    yield* Effect.sync(() => {
      const db = new NodeSqlite.DatabaseSync(filename);
      db.exec("PRAGMA journal_mode = WAL; CREATE TABLE entries(name TEXT NOT NULL)");
      db.exec("INSERT INTO entries VALUES ('first')");
      db.close();
    });
    const outside = yield* holdOutside(filename);
    const accepted = yield* withServer({ filename, walLimitBytes }, ({ sql, stall }) =>
      Effect.gen(function* () {
        yield* sql`PRAGMA journal_size_limit = 1024`;
        const { progress } = yield* startWriting(sql, 100);
        yield* stall;
        yield* before.paused;
        return progress.written;
      }),
    ).pipe(Effect.provide(before.layer));

    yield* withServer({ filename, walLimitBytes }, ({ sql, walSize, stall }) =>
      Effect.gen(function* () {
        assert.equal(yield* count(sql, "interactive"), accepted + 1, "accepted writes survive");
        yield* sql`PRAGMA journal_size_limit = 1024`;
        const { progress, fiber } = yield* startWriting(sql, 20);
        yield* stall;
        yield* after.paused;
        assert.isBelow(progress.written, 3, "the ceiling still holds after a restart");
        assert.isBelow(walSize(), walLimitBytes + 64 * 1024);
        assert.equal(yield* count(sql, "interactive"), accepted + 1 + progress.written);
        yield* outside.close;
        yield* Fiber.join(fiber);
        assert.equal(yield* count(sql, "interactive"), accepted + 21);
      }),
    ).pipe(Effect.provide(after.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
});

it.effect("does not mistake another connection's checkpoint for an outside reader", () => {
  const logs = captureLogs();
  return withServer({}, ({ sql, pinOutside, checkpointOutside, reply, stall }) =>
    Effect.gen(function* () {
      yield* pinOutside;
      yield* sql`PRAGMA journal_size_limit = 1024`;
      yield* insert(sql);
      const checkpointer = yield* checkpointOutside;
      yield* reply({ type: "checkpoint", blocked: true, attempted: false });
      yield* stall;
      assert.lengthOf(logs.records, 0, "a refused attempt says nothing about readers");
      yield* checkpointer.kill;
      yield* stall;
      assert.deepEqual(logs.levels(), ["Warn"]);
    }),
  ).pipe(Effect.provide(logs.layer));
});

it.effect("still holds writes and reads while our own reader pins the WAL", () => {
  const logs = captureLogs();
  return withServer({}, ({ sql, attempts, stall }) =>
    Effect.gen(function* () {
      const pinned = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const own = yield* Effect.forkChild(
        sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`SELECT COUNT(*) FROM entries`;
              yield* Deferred.succeed(pinned, undefined);
              yield* Deferred.await(release);
            }),
          )
          .pipe(SqliteClient.readOnly, withReadPriority("background")),
      );
      yield* Deferred.await(pinned);
      yield* sql`PRAGMA journal_size_limit = 1024`;
      yield* insert(sql);
      yield* stall;
      const write = yield* Effect.forkChild(insert(sql), { startImmediately: true });
      const read = yield* Effect.forkChild(count(sql, "interactive"), { startImmediately: true });
      yield* attempts(true, 3);
      assert.isUndefined(write.pollUnsafe());
      assert.isUndefined(read.pollUnsafe());
      assert.lengthOf(logs.records, 0, "our own reader is never reported as an outside one");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(own);
      yield* Fiber.join(write);
      yield* Fiber.join(read);
    }),
  ).pipe(Effect.provide(logs.layer));
});

it.effect("needs an uninterrupted second without our readers, writer or copying progress", () =>
  Effect.gen(function* () {
    const monitor = yield* makeOutsideReaderMonitor("/nonexistent/state.sqlite");
    let own: OwnReaders = { active: 0, granted: 0 };
    monitor.trackOwnReaders(() => own);
    const sample = (
      overrides: { checkpointedFrames?: number; writerIdle?: boolean; attempted?: boolean } = {},
    ) =>
      monitor.sample({
        logFrames: 100,
        checkpointedFrames: 10,
        blocked: true,
        attempted: true,
        writerIdle: true,
        ...overrides,
      });
    const almost = TestClock.adjust("900 millis");

    sample();
    yield* almost;
    own = { active: 1, granted: 1 };
    sample();
    own = { active: 0, granted: 1 };
    yield* almost;
    sample();
    yield* almost;
    own = { active: 0, granted: 2 };
    sample();
    assert.isFalse(monitor.active(), "a lease that opened and closed between samples counts");
    yield* almost;
    sample({ writerIdle: false });
    yield* almost;
    sample();
    yield* almost;
    sample({ attempted: false });
    yield* almost;
    sample();
    yield* almost;
    sample({ checkpointedFrames: 11 });
    yield* almost;
    sample({ checkpointedFrames: 11 });
    assert.isFalse(monitor.active(), "copying moved less than a second ago");
    yield* TestClock.adjust("100 millis");
    sample({ checkpointedFrames: 11 });
    assert.isTrue(monitor.active());
    own = { active: 2, granted: 9 };
    sample({ checkpointedFrames: 11 });
    assert.isTrue(monitor.active(), "readers we admitted since start at newer frames");
    sample({ checkpointedFrames: 12 });
    assert.isFalse(monitor.active(), "copying progress restores normal gating");
  }),
);
