// oxlint-disable effecttsgo/node-builtin-import -- A real second process must hold the SQLite snapshot, and its WAL is measured on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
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
import { makeOutsideReaderMonitor, type OwnReaders } from "./outsideReader.ts";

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

const outsideReaderSource = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1], { readOnly: true });
db.exec("BEGIN");
db.prepare("SELECT COUNT(*) FROM entries").get();
process.stdout.write("held");
process.stdin.resume();
process.stdin.on("end", () => { db.close(); process.exit(0); });
`;

/** Another process holding one read transaction, as a script or the sqlite3 shell would. */
const holdOutsideReader = (filename: string) =>
  Effect.gen(function* () {
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        NodeChildProcess.spawn(process.execPath, ["-e", outsideReaderSource, filename], {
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
    };
  });

const payload = "x".repeat(8192);

interface Server {
  readonly sql: SqlClient.SqlClient;
  readonly walSize: () => number;
  readonly pinOutside: ReturnType<typeof holdOutsideReader>;
  /** Waits for real checkpoint attempts that end the given way, starting now. */
  readonly attempts: (blocked: boolean, times?: number) => Effect.Effect<void>;
  /** Longer than a stalled pressure lane stays open plus the outside-reader delay. */
  readonly stall: Effect.Effect<void>;
}

const withServer = <A, E>(
  options: { readonly writerWorker: boolean; readonly walLimitBytes?: number },
  use: (server: Server) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "jones-outside-reader-" });
    const filename = path.join(directory, "state.sqlite");
    const { workers } = yield* recordWorkers;
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('first')`;
      yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
      // Node announces a new worker on the next tick.
      yield* eventLoopTurn;
      // Readers start on demand, so only a writer worker can precede the checkpoint worker.
      const journal = observeWorker(workers[options.writerWorker ? 1 : 0]!);
      yield* Effect.addFinalizer(() => Effect.sync(journal.close));
      const attempts = Effect.fnUntraced(function* (blocked: boolean, times = 1) {
        for (let attempt = 0; attempt < times; attempt++) {
          yield* journal.wait(
            (message) =>
              isMessage(message) && message.type === "checkpoint" && message.blocked === blocked,
            journal.messages.length,
          );
        }
      });
      return yield* Effect.scoped(
        use({
          sql,
          walSize: () => NodeFS.statSync(`${filename}-wal`).size,
          pinOutside: holdOutsideReader(filename),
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
          writerWorker: options.writerWorker,
          outsideReaderWalLimitBytes: options.walLimitBytes,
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

it.effect.each([
  { writerWorker: true, pinned: "before the newest frames" },
  { writerWorker: true, pinned: "at the newest frame" },
  { writerWorker: false, pinned: "before the newest frames" },
] as const)(
  "keeps serving while another process pins the WAL $pinned (writerWorker=$writerWorker)",
  ({ writerWorker, pinned }) => {
    const logs = captureLogs();
    return withServer({ writerWorker }, ({ sql, walSize, pinOutside, attempts, stall }) =>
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

it.effect.each([true, false])(
  "pauses writes but not reads at the WAL ceiling, then resumes (writerWorker=%s)",
  (writerWorker) => {
    const logs = captureLogs();
    const walLimitBytes = 256 * 1024;
    return withServer(
      { writerWorker, walLimitBytes },
      ({ sql, walSize, pinOutside, attempts, stall }) =>
        Effect.gen(function* () {
          const outside = yield* pinOutside;
          yield* sql`PRAGMA journal_size_limit = 1024`;
          let written = 0;
          const writing = yield* Effect.forkChild(
            insert(sql).pipe(
              Effect.tap(() => Effect.sync(() => written++)),
              Effect.repeat({ times: 99 }),
            ),
          );
          yield* stall;
          yield* logs.paused;
          const paused = written;
          yield* attempts(true, 3);
          assert.equal(written, paused, "no write may pass the ceiling");
          assert.isBelow(paused, 100);
          // One statement can cross the ceiling; the next one waits.
          assert.isBelow(walSize(), walLimitBytes + 64 * 1024);
          assert.equal(yield* count(sql, "interactive"), paused + 1);
          assert.equal(yield* count(sql, "background"), paused + 1);

          yield* outside.close;
          yield* Fiber.join(writing);
          assert.equal(yield* count(sql, "interactive"), 101);
          assert.deepEqual(logs.levels(), ["Warn", "Error", "Info"]);
        }),
    ).pipe(Effect.provide(logs.layer));
  },
);

it.effect("still holds writes and reads while our own reader pins the WAL", () => {
  const logs = captureLogs();
  return withServer({ writerWorker: true }, ({ sql, attempts, stall }) =>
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
    const sample = (overrides: { checkpointedFrames?: number; writerIdle?: boolean } = {}) =>
      monitor.sample({
        logFrames: 100,
        checkpointedFrames: 10,
        blocked: true,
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
    sample({ checkpointedFrames: 11 });
    yield* almost;
    sample({ checkpointedFrames: 11 });
    assert.isFalse(monitor.active(), "copying moved less than a second ago");
    yield* TestClock.adjust("100 millis");
    sample({ checkpointedFrames: 11 });
    assert.isTrue(monitor.active());
    assert.isFalse(monitor.admitsWrites(), "an unreadable WAL size must not count as bounded");

    own = { active: 2, granted: 9 };
    sample({ checkpointedFrames: 11 });
    assert.isTrue(monitor.active(), "readers we admitted since start at newer frames");
    sample({ checkpointedFrames: 12 });
    assert.isFalse(monitor.active(), "copying progress restores normal gating");
  }),
);
