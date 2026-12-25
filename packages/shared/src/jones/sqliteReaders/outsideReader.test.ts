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
import { vi } from "vite-plus/test";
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
  const logger = Logger.make(({ logLevel, message }) => {
    const text = JSON.stringify(message);
    if (!text.includes("outside")) return;
    records.push({ level: logLevel, text });
  });
  return {
    records,
    levels: () => records.map(({ level }) => level),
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
const MiB = 1024 * 1024;

interface Server {
  readonly sql: SqlClient.SqlClient;
  readonly walSize: () => number;
  /** Opens a second connection that reads the WAL's frame counts without copying anything. */
  readonly watchFrames: Effect.Effect<
    () => { readonly log: number; readonly checkpointed: number },
    never,
    Scope.Scope
  >;
  readonly pinOutside: ReturnType<typeof holdOutside>;
  readonly checkpointOutside: ReturnType<typeof holdOutside>;
  /** Waits for the next message from the checkpoint worker that has these fields. */
  readonly reply: (fields: Record<string, unknown>) => Effect.Effect<unknown>;
  /** Waits for real checkpoint attempts that end the given way, starting now. */
  readonly attempts: (blocked: boolean, times?: number) => Effect.Effect<void>;
  /** Longer than a stalled pressure lane stays open plus the outside-reader delay. */
  readonly stall: Effect.Effect<void>;
}

const temporaryDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "jones-outside-reader-" });
  return path.join(directory, "state.sqlite");
});

const withServer = <A, E>(use: (server: Server) => Effect.Effect<A, E, Scope.Scope>) =>
  Effect.gen(function* () {
    const filename = yield* temporaryDatabase;
    const { workers } = yield* recordWorkers;
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('first')`;
      yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
      // Node announces a new worker on the next tick.
      yield* eventLoopTurn;
      // Readers start on demand, so only the writer worker precedes the checkpoint worker.
      const journal = observeWorker(workers[1]!);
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
          watchFrames: Effect.acquireRelease(
            Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
            (db) => Effect.sync(() => db.close()),
          ).pipe(
            Effect.map((db) => {
              const noop = db.prepare("PRAGMA wal_checkpoint(NOOP)");
              return () => {
                const row = noop.get();
                return { log: Number(row?.log), checkpointed: Number(row?.checkpointed) };
              };
            }),
          ),
          pinOutside: holdOutside(filename),
          checkpointOutside: holdOutside(filename, checkpointerSource),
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

it.effect.each(["before the newest frames", "at the newest frame"] as const)(
  "warns once while another process pins the WAL %s, and leaves admission alone",
  (pinned) => {
    const logs = captureLogs();
    return withServer(({ sql, pinOutside, attempts, stall }) =>
      Effect.gen(function* () {
        if (pinned === "at the newest frame") yield* insert(sql);
        const outside = yield* pinOutside;
        yield* sql`PRAGMA journal_size_limit = 1024`;
        if (pinned === "before the newest frames") yield* insert(sql);
        yield* stall;
        const write = yield* Effect.forkChild(insert(sql), { startImmediately: true });
        yield* attempts(true, 3);
        assert.isUndefined(write.pollUnsafe(), "the warning admits nothing by itself");
        assert.deepEqual(logs.levels(), ["Warn"]);
        assert.match(
          logs.records[0]!.text,
          /"durationMs":\d{4,}.*"logFrames":\d+.*"checkpointedFrames":\d+/,
        );
        yield* outside.close;
        yield* Fiber.join(write);
        assert.equal(yield* count(sql, "interactive"), 3);
        assert.deepEqual(logs.levels(), ["Warn", "Info"]);
      }),
    ).pipe(Effect.provide(logs.layer));
  },
);

it.effect("resets the WAL after a rollback when only pooled reads follow", () =>
  withServer(({ sql, walSize, pinOutside, reply }) =>
    Effect.gen(function* () {
      const fill = (bytes: number) => sql`INSERT INTO entries VALUES (zeroblob(${bytes}))`;
      yield* sql`PRAGMA journal_size_limit = ${sql.literal(String(8 * MiB))}`;
      const outside = yield* pinOutside;
      // Enough for the worker to keep retrying, too little to close admission.
      const retrying = yield* Effect.forkChild(reply({ type: "checkpoint", blocked: false }), {
        startImmediately: true,
      });
      yield* fill(5 * MiB);
      yield* Fiber.join(retrying);
      const rolledBack = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            // Uncommitted pages spill into the WAL file and push it past its size limit.
            yield* fill(12 * MiB);
            assert.isAbove(walSize(), 8 * MiB);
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

const until = (done: () => boolean) =>
  Effect.promise(() => vi.waitUntil(done, { timeout: 10_000, interval: 5 }));

/** Keeps one of our own readers open on the WAL as it is now. */
const pinOwn = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const pinned = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const reader = yield* Effect.forkChild(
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
  return Deferred.succeed(release, undefined).pipe(Effect.andThen(Fiber.join(reader)));
});

it.effect("restarts the WAL near the checkpoint threshold however often pooled reads finish", () =>
  withServer(({ sql, watchFrames }) =>
    Effect.gen(function* () {
      const frames = yield* watchFrames;
      const restarts: Array<number> = [];
      let previous = 0;
      yield* Effect.forEach(Array.from({ length: 150 }), () =>
        Effect.gen(function* () {
          yield* sql`INSERT INTO entries VALUES (zeroblob(${64 * 1024}))`;
          yield* count(sql, "interactive");
          const { log } = frames();
          if (log < previous) restarts.push(previous);
          previous = log;
          // A quiet moment, so the next write can restart the log if it was copied.
          yield* TestClock.withLive(Effect.sleep("15 millis"));
          if (log >= 1_000) yield* until(() => frames().checkpointed === log);
        }),
      );
      assert.isAtLeast(restarts.length, 2);
      for (const length of restarts) {
        assert.isAtLeast(length, 1_000, `restarted after ${restarts.join(", ")} frames`);
        assert.isBelow(length, 1_100, `restarted after ${restarts.join(", ")} frames`);
      }
    }),
  ),
);

it.effect("copies the tail a reader held back once the WAL is past the threshold", () =>
  withServer(({ sql, watchFrames }) =>
    Effect.gen(function* () {
      const frames = yield* watchFrames;
      yield* sql`INSERT INTO entries VALUES (zeroblob(${3.5 * MiB}))`;
      const pinned = frames().log;
      assert.isBelow(pinned, 1_000);
      const release = yield* pinOwn(sql);
      yield* sql`INSERT INTO entries VALUES (zeroblob(${MiB}))`;
      const { log } = frames();
      assert.isAtLeast(log, 1_000);
      yield* until(() => frames().checkpointed === pinned);
      yield* release;
      yield* until(() => frames().checkpointed === log);
      yield* insert(sql);
      assert.isBelow(frames().log, 100, "the next write restarts the log");
    }),
  ),
);

it.effect("copies frames below the threshold after 30 seconds without another write", () =>
  withServer(({ sql, watchFrames, reply }) =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
        () => Effect.sync(() => vi.useRealTimers()),
      );
      const frames = yield* watchFrames;
      yield* insert(sql);
      yield* count(sql, "interactive");
      vi.advanceTimersByTime(20_000);
      // A later write must not start the wait again.
      yield* insert(sql);
      yield* count(sql, "background");
      const waiting = frames();
      assert.isAbove(waiting.log, 0);
      assert.equal(waiting.checkpointed, 0, "finished reads do not ask for a checkpoint");
      const copied = yield* Effect.forkChild(reply({ type: "checkpoint", attempted: true }), {
        startImmediately: true,
      });
      vi.advanceTimersByTime(10_000);
      yield* Fiber.join(copied);
      assert.deepEqual(frames(), { log: waiting.log, checkpointed: waiting.log });
    }),
  ),
);

it.effect("stops the WAL growing behind a long read and resets it once the read ends", () =>
  withServer(({ sql, watchFrames, attempts }) =>
    Effect.gen(function* () {
      const frames = yield* watchFrames;
      const release = yield* pinOwn(sql);
      // 45,000 frames in all, past the 32,768-frame limit.
      const held = yield* Effect.forkChild(attempts(true, 3), { startImmediately: true });
      let written = 0;
      const writer = yield* Effect.forkChild(
        Effect.gen(function* () {
          for (; written < 45; written++) {
            yield* sql`INSERT INTO entries VALUES (zeroblob(${4 * MiB}))`;
          }
        }),
        { startImmediately: true },
      );
      yield* Fiber.join(held);
      assert.isBelow(written, 45);
      const stopped = frames().log;
      assert.isAtLeast(stopped, 32_768);
      assert.isBelow(stopped, 32_768 + 1_100, "only the write that crossed the limit is over it");
      yield* attempts(true, 3);
      assert.equal(frames().log, stopped, "nothing is written while the read holds the WAL");
      yield* release;
      yield* Fiber.join(writer);
      assert.isBelow(frames().log, stopped);
      assert.equal(yield* count(sql, "interactive"), 46);
    }),
  ),
);

it.effect("does not mistake another connection's checkpoint for an outside reader", () => {
  const logs = captureLogs();
  return withServer(({ sql, pinOutside, checkpointOutside, reply, stall }) =>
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
  return withServer(({ sql, attempts, stall }) =>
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

it.effect("needs an uninterrupted second without our readers, writer or copying progress", () => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    const monitor = yield* makeOutsideReaderMonitor;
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
    assert.lengthOf(logs.records, 0, "a lease that opened and closed between samples counts");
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
    assert.lengthOf(logs.records, 0, "copying moved less than a second ago");
    yield* TestClock.adjust("100 millis");
    sample({ checkpointedFrames: 11 });
    assert.deepEqual(logs.levels(), ["Warn"]);
    own = { active: 2, granted: 9 };
    sample({ checkpointedFrames: 11 });
    assert.deepEqual(logs.levels(), ["Warn"], "one warning until copying moves");
    sample({ checkpointedFrames: 12 });
    assert.deepEqual(logs.levels(), ["Warn", "Info"]);
  }).pipe(Effect.provide(logs.layer));
});
