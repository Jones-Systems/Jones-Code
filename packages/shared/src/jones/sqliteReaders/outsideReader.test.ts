// oxlint-disable effecttsgo/node-builtin-import -- A real second process must hold the SQLite snapshot, and its WAL is measured on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeSqlite from "node:sqlite";
import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import * as SqliteClient from "../../nodeSqliteClient.ts";
import { withReadPriority } from "../sqliteReadPriority.ts";
import {
  checkpointTraffic,
  eventLoopTurn,
  holdMessage,
  isMessage,
  observeWorker,
  receipt,
} from "../sqliteWriterAdmission.fixture.ts";
import {
  makeOutsideReaderMonitor,
  watchWalSpace,
  type OwnReaders,
  type WalSpaceOptions,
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

const captureLogs = (about = "outside") => {
  const records: Array<{ level: string; text: string }> = [];
  const waiters = new Set<() => void>();
  const logger = Logger.make(({ logLevel, message }) => {
    const text = JSON.stringify(message);
    if (!text.includes(about)) return;
    records.push({ level: logLevel, text });
    for (const wake of Array.from(waiters)) wake();
  });
  return {
    records,
    /** Waits until this many matching records were logged. */
    logged: (total: number) =>
      Effect.callback<void>((resume) => {
        const wake = () => {
          if (records.length < total) return;
          waiters.delete(wake);
          resume(Effect.void);
        };
        waiters.add(wake);
        wake();
        return Effect.sync(() => waiters.delete(wake));
      }),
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
  readonly checkpointWorker: NodeWorkerThreads.Worker;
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

const serverLayer = (filename: string, walSpace?: WalSpaceOptions) =>
  SqliteClient.layer({
    filename,
    readerWorker: true,
    readerFailureMode: "fail",
    checkpointWorker: true,
    writerWorker: true,
    walSpace,
    readerPool: {
      size: 2,
      interactiveQueueCapacity: 64,
      backgroundQueueCapacity: 64,
      interactiveQueueTimeoutMs: 3_000,
      backgroundQueueTimeoutMs: 3_000,
      leaseWatchdogMs: 60_000,
    },
  });

const withServer = <A, E>(
  use: (server: Server) => Effect.Effect<A, E, Scope.Scope>,
  existing?: string,
  walSpace?: WalSpaceOptions,
) =>
  Effect.gen(function* () {
    const filename = existing ?? (yield* temporaryDatabase);
    const { workers } = yield* recordWorkers;
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (existing === undefined) {
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
        yield* sql`INSERT INTO entries VALUES ('first')`;
        yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
      }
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
          checkpointWorker: workers[1]!,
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
    }).pipe(Effect.provide(serverLayer(filename, walSpace)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const count = (sql: SqlClient.SqlClient, priority: "interactive" | "background") =>
  sql<{ count: number }>`SELECT COUNT(*) AS count FROM entries`.pipe(
    Effect.map((rows) => rows[0]!.count),
    SqliteClient.readOnly,
    withReadPriority(priority),
  );

const insert = (sql: SqlClient.SqlClient) => sql`INSERT INTO entries VALUES (${payload})`;

it.effect.each(["before the newest frames", "at the newest frame"] as const)(
  "keeps serving while another process pins the WAL %s",
  (pinned) => {
    const logs = captureLogs();
    return withServer(({ sql, walSize, pinOutside, attempts, stall }) =>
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
        assert.equal(yield* count(sql, "background"), 2);
        for (let write = 0; write < 20; write++) yield* insert(sql);
        yield* sql.batch(Array.from({ length: 20 }, () => insert(sql)));
        assert.equal(yield* count(sql, "interactive"), 42);
        assert.isAbove(walSize(), 40 * payload.length);
        assert.deepEqual(logs.levels(), ["Warn"], "one warning per blockage");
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
        assert.equal(yield* count(sql, "interactive"), 43);
      }),
    ).pipe(Effect.provide(logs.layer));
  },
);

it.effect("keeps serving when a second outside reader arrives before the first leaves", () => {
  const logs = captureLogs();
  return withServer(({ sql, walSize, pinOutside, attempts, stall }) =>
    Effect.gen(function* () {
      const first = yield* pinOutside;
      yield* sql`PRAGMA journal_size_limit = 1024`;
      yield* insert(sql);
      yield* stall;
      yield* insert(sql);
      const second = yield* pinOutside;
      yield* insert(sql);
      yield* first.close;
      yield* attempts(true, 3);
      // The clock stands still, so any new diagnosis would hold these for good.
      for (let write = 0; write < 5; write++) yield* insert(sql);
      assert.equal(yield* count(sql, "interactive"), 9);
      assert.equal(yield* count(sql, "background"), 9);
      assert.deepEqual(logs.levels(), ["Warn"], "one blockage, whoever causes it");
      const reset = yield* Effect.forkChild(attempts(false), { startImmediately: true });
      yield* second.close;
      yield* Fiber.join(reset);
      assert.equal(walSize(), 0);
    }),
  ).pipe(Effect.provide(logs.layer));
});

it.effect("notices when one of our own readers takes over from the outside one", () => {
  const logs = captureLogs();
  return withServer(({ sql, walSize, pinOutside, attempts, stall }) =>
    Effect.gen(function* () {
      yield* insert(sql);
      const outside = yield* pinOutside;
      yield* sql`PRAGMA journal_size_limit = 1024`;
      yield* stall;
      assert.deepEqual(logs.levels(), ["Warn"]);

      // Our snapshot shares the newest frame with the outside reader, then a write moves past both.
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
      yield* insert(sql);
      yield* outside.close;
      yield* attempts(true, 3);
      yield* TestClock.adjust("1 second");
      yield* attempts(true, 3);
      const held = yield* Effect.forkChild(insert(sql), { startImmediately: true });
      yield* stall;
      assert.isUndefined(held.pollUnsafe(), "our own reader holds writes as usual");
      assert.deepEqual(logs.levels(), ["Warn", "Info"], "and is not blamed on an outside one");

      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(own);
      yield* Fiber.join(held);
      yield* sql`PRAGMA journal_size_limit`;
      assert.equal(yield* count(sql, "interactive"), 4);
      assert.isBelow(walSize(), 64 * 1024);
    }),
  ).pipe(Effect.provide(logs.layer));
});

it.effect("checks the disk more often while an outside reader blocks", () => {
  let checks = 0;
  let blocked = false;
  let waiter = receipt();
  let expected = Infinity;
  const checked = (total: number) =>
    Effect.suspend(() => {
      waiter = receipt();
      expected = checks + total;
      return waiter.wait;
    });
  return Effect.gen(function* () {
    let ticks = 0;
    yield* watchWalSpace(
      yield* temporaryDatabase,
      () => {
        ticks++;
        return blocked;
      },
      {
        intervalMs: 50,
        blockedIntervalMs: 1,
        readFreeBytes: async () => {
          if (++checks >= expected) waiter.complete();
          return 1024 * 1024 * MiB;
        },
      },
    );
    yield* checked(3);
    assert.isAtLeast(ticks, 50 * checks - 100);
    blocked = true;
    const from = ticks;
    yield* checked(20);
    assert.isBelow(ticks - from, 500, "every tick checks unless the last check still runs");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
});

it.effect("keeps writing after the checkpoint worker dies during a blockage", () =>
  withServer(({ sql, pinOutside, checkpointWorker, stall }) =>
    Effect.gen(function* () {
      yield* pinOutside;
      yield* sql`PRAGMA journal_size_limit = 1024`;
      yield* insert(sql);
      yield* stall;
      yield* Effect.promise(() => checkpointWorker.terminate());
      for (let write = 0; write < 5; write++) yield* insert(sql);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* Effect.all([insert(sql), insert(sql)], { concurrency: "unbounded" });
          yield* insert(sql);
        }),
      );
      assert.equal(yield* count(sql, "interactive"), 10);
    }),
  ),
);

it.effect("keeps serving and warning when the checkpoint worker cannot start", () => {
  const logs = captureLogs("storage");
  const threads = process.getBuiltinModule("node:worker_threads");
  const { Worker } = threads;
  const failCheckpointWorker = Effect.acquireRelease(
    Effect.sync(() => {
      Object.assign(threads, {
        Worker: new Proxy(Worker, {
          construct(target, [source, workerOptions]: [string, NodeWorkerThreads.WorkerOptions]) {
            if (source.includes("wal_checkpoint(TRUNCATE)")) throw new Error("no more threads");
            return new target(source, workerOptions);
          },
        }),
      });
      NodeModule.syncBuiltinESMExports();
    }),
    () =>
      Effect.sync(() => {
        Object.assign(threads, { Worker });
        NodeModule.syncBuiltinESMExports();
      }),
  );
  return Effect.gen(function* () {
    const filename = yield* temporaryDatabase;
    const { workers } = yield* recordWorkers;
    yield* failCheckpointWorker;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* holdOutside(filename);
      for (let write = 0; write < 40; write++) yield* insert(sql);
      yield* logs.logged(1);
      assert.match(logs.records[0]!.text, /WAL is unusually large/);
      yield* insert(sql);
      assert.equal(workers.length, 1, "only the writer worker started");
      assert.equal(yield* count(sql, "interactive"), 41);
    }).pipe(
      Effect.provide(
        serverLayer(filename, { intervalMs: 5, blockedIntervalMs: 5, walWarnBytes: 256 * 1024 }),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, logs.layer)));
});

it.effect("never holds an open transaction for a reset requested during it", () =>
  withServer(({ sql, pinOutside, reply }) =>
    Effect.gen(function* () {
      const fill = (bytes: number) => sql`INSERT INTO entries VALUES (zeroblob(${bytes}))`;
      yield* sql`PRAGMA journal_size_limit = ${sql.literal(String(8 * MiB))}`;
      const outside = yield* pinOutside;
      const retrying = yield* Effect.forkChild(reply({ type: "checkpoint", blocked: false }), {
        startImmediately: true,
      });
      yield* fill(5 * MiB);
      yield* Fiber.join(retrying);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* fill(12 * MiB);
          const requested = yield* Effect.forkChild(reply({ type: "truncate-request" }), {
            startImmediately: true,
          });
          yield* outside.close;
          yield* Fiber.join(requested);
          const started = yield* Effect.forkChild(reply({ type: "truncate-start" }), {
            startImmediately: true,
          });
          yield* Effect.forEach([1, 2, 3, 4, 5, 6], () => insert(sql), {
            concurrency: 2,
          });
          assert.isUndefined(started.pollUnsafe(), "the reset waits for the transaction");
          yield* Fiber.interrupt(started);
        }),
      );
      assert.equal(yield* count(sql, "interactive"), 9);
    }),
  ),
);

it.effect("finishes shutdown writes during a blockage and serves again after a restart", () => {
  const finished: Array<string> = [];
  return Effect.gen(function* () {
    const filename = yield* temporaryDatabase;
    const setup = new NodeSqlite.DatabaseSync(filename);
    setup.exec("PRAGMA journal_mode = WAL; CREATE TABLE entries(name TEXT NOT NULL)");
    setup.exec("INSERT INTO entries VALUES ('first')");
    setup.close();
    const outside = yield* holdOutside(filename);
    yield* withServer(
      ({ sql, stall }) =>
        Effect.gen(function* () {
          yield* sql`PRAGMA journal_size_limit = 1024`;
          // Like shutdown reconciliation: uninterruptible guarded writes in a finalizer.
          const closing = yield* Scope.make();
          yield* Scope.addFinalizer(
            closing,
            Effect.forEach(["cancel", "requeue"], (step) =>
              sql
                .withTransaction(insert(sql))
                .pipe(Effect.tap(() => Effect.sync(() => finished.push(step)))),
            ).pipe(Effect.orDie),
          );
          yield* insert(sql);
          // The blockage is not recognized yet, so the first of these writes must outwait that.
          const shutdown = yield* Effect.forkChild(Scope.close(closing, Exit.void), {
            startImmediately: true,
          });
          yield* stall;
          yield* Fiber.join(shutdown);
          assert.deepEqual(finished, ["cancel", "requeue"]);
        }),
      filename,
    );
    yield* withServer(
      ({ sql, stall }) =>
        Effect.gen(function* () {
          assert.equal(yield* count(sql, "interactive"), 4, "shutdown writes survive");
          yield* sql`PRAGMA journal_size_limit = 1024`;
          const write = yield* Effect.forkChild(insert(sql), { startImmediately: true });
          yield* stall;
          yield* Fiber.join(write);
          yield* insert(sql);
          assert.equal(yield* count(sql, "interactive"), 6);
          yield* outside.close;
        }),
      filename,
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
});

it.effect("warns once about WAL size and disk space, and never holds a write", () => {
  const logs = captureLogs("storage");
  let free = async (): Promise<number> => {
    throw new Error("statfs failed");
  };
  const { logged } = logs;
  return withServer(
    ({ sql, checkpointWorker }) =>
      Effect.gen(function* () {
        yield* logged(1);
        assert.match(logs.records[0]!.text, /cannot be read/);
        yield* insert(sql);
        free = async () => 100 * MiB;
        yield* logged(3);
        assert.match(logs.records.map(({ text }) => text).join(), /disk is nearly full/);
        yield* insert(sql);
        // The watch does not depend on the checkpoint worker.
        yield* Effect.promise(() => checkpointWorker.terminate());
        for (let write = 0; write < 40; write++) yield* insert(sql);
        yield* logged(4);
        assert.match(logs.records[3]!.text, /WAL is unusually large/);
        free = async () => 100 * 1024 * MiB;
        yield* logged(5);
        assert.equal(yield* count(sql, "interactive"), 43);
        const checkedAgain = receipt();
        let checks = 0;
        free = async () => {
          if (++checks === 3) checkedAgain.complete();
          return 100 * 1024 * MiB;
        };
        yield* checkedAgain.wait;
        assert.deepEqual(logs.levels(), ["Error", "Error", "Info", "Error", "Info"]);
      }),
    undefined,
    { intervalMs: 5, blockedIntervalMs: 5, walWarnBytes: 256 * 1024, readFreeBytes: () => free() },
  ).pipe(Effect.provide(logs.layer));
});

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
  withServer(({ sql, watchFrames, checkpointWorker, reply }) =>
    Effect.gen(function* () {
      const frames = yield* watchFrames;
      yield* sql`INSERT INTO entries VALUES (zeroblob(${3.5 * MiB}))`;
      const pinned = frames().log;
      assert.isBelow(pinned, 1_000);
      const release = yield* pinOwn(sql);
      const partial = yield* Effect.acquireRelease(
        Effect.sync(() =>
          holdMessage(
            checkpointWorker,
            (message) =>
              message.type === "checkpoint" &&
              message.attempted === true &&
              message.checkpointed === pinned,
          ),
        ),
        (hold) => Effect.sync(hold.release),
      );
      yield* sql`INSERT INTO entries VALUES (zeroblob(${MiB}))`;
      yield* partial.ready;
      const { log } = frames();
      assert.isAtLeast(log, 1_000);
      assert.equal(frames().checkpointed, pinned);
      // SQLite has copied the first part. The parent still regards the check as in flight.
      yield* release;
      const traffic = yield* Effect.acquireRelease(
        Effect.sync(() => checkpointTraffic(checkpointWorker)),
        (held) => Effect.sync(held.release),
      );
      partial.release();
      assert.include(traffic.next(), { type: "check", force: true });
      const copied = yield* Effect.forkChild(
        reply({ type: "checkpoint", log, checkpointed: log }),
        {
          startImmediately: true,
        },
      );
      traffic.release();
      yield* Fiber.join(copied);
      assert.deepEqual(frames(), { log, checkpointed: log });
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
    let own: OwnReaders = { active: 0, granted: 0, oldest: undefined };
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
    own = { active: 1, granted: 1, oldest: 1 };
    sample();
    own = { active: 0, granted: 1, oldest: undefined };
    yield* almost;
    sample();
    yield* almost;
    own = { active: 0, granted: 2, oldest: undefined };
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
    assert.isTrue(monitor.active());
    own = { active: 2, granted: 9, oldest: 8 };
    sample({ checkpointedFrames: 11 });
    assert.deepEqual(logs.levels(), ["Warn"], "one warning until copying moves");
    sample({ checkpointedFrames: 12 });
    assert.isTrue(monitor.active(), "another outside reader may already hold the next frame");
    yield* almost;
    sample({ checkpointedFrames: 13 });
    assert.isTrue(monitor.active());
    yield* TestClock.adjust("100 millis");
    sample({ checkpointedFrames: 14 });
    assert.deepEqual(logs.levels(), ["Warn", "Info"]);
    assert.isFalse(monitor.active(), "copying that keeps moving restores normal gating");
  }).pipe(Effect.provide(logs.layer));
});

it.effect("keeps the verdict through short reads and rechecks it only for one that stays", () => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    const monitor = yield* makeOutsideReaderMonitor;
    let own: OwnReaders = { active: 0, granted: 0, oldest: undefined };
    monitor.trackOwnReaders(() => own);
    const sample = (logFrames: number, checkpointedFrames = 10) =>
      monitor.sample({
        logFrames,
        checkpointedFrames,
        blocked: true,
        attempted: true,
        writerIdle: true,
      });
    sample(10);
    yield* TestClock.adjust("1 second");
    sample(10);
    assert.isTrue(monitor.active());

    // Some read is open at every sample, but never the same one for long.
    own = { active: 2, granted: 2, oldest: 1 };
    sample(12);
    for (let granted = 3; granted < 12; granted++) {
      yield* TestClock.adjust("300 millis");
      own = { active: 2, granted, oldest: granted - 1 };
      sample(granted + 10);
    }
    assert.isTrue(monitor.active(), "passing reads cannot hold copying back");
    assert.deepEqual(logs.levels(), ["Warn"]);

    // A read opened at the fully copied frame and still open a second later may be the cause.
    sample(10);
    own = { active: 1, granted: 12, oldest: 12 };
    sample(12);
    yield* TestClock.adjust("900 millis");
    own = { active: 2, granted: 13, oldest: 12 };
    sample(13);
    assert.isTrue(monitor.active());
    yield* TestClock.adjust("100 millis");
    sample(13);
    assert.isFalse(monitor.active());
    assert.deepEqual(logs.levels(), ["Warn", "Info"]);

    // It closed and the WAL is still stuck, so the outside reader is to blame after all.
    own = { active: 0, granted: 13, oldest: undefined };
    sample(13);
    yield* TestClock.adjust("1 second");
    sample(13);
    assert.isTrue(monitor.active());
    assert.deepEqual(logs.levels(), ["Warn", "Info", "Warn"]);

    // It leaves while one of our reads is open, and copying stops again at that read.
    own = { active: 1, granted: 14, oldest: 14 };
    sample(14, 12);
    assert.isTrue(monitor.active());
    yield* TestClock.adjust("1 second");
    sample(14, 12);
    assert.isFalse(monitor.active(), "our own reader holds work as usual");
  }).pipe(Effect.provide(logs.layer));
});

it.effect("ends the verdict when copying alternates while two of our short reads overlap", () => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    const monitor = yield* makeOutsideReaderMonitor;
    let own: OwnReaders = { active: 0, granted: 0, oldest: undefined };
    monitor.trackOwnReaders(() => own);
    const sample = (checkpointedFrames: number) =>
      monitor.sample({
        logFrames: checkpointedFrames + 5,
        checkpointedFrames,
        blocked: true,
        attempted: true,
        writerIdle: true,
      });
    sample(10);
    yield* TestClock.adjust("1 second");
    sample(10);
    assert.isTrue(monitor.active());

    // The outside reader is gone. Every other attempt copies nothing, held up by a passing read.
    for (let step = 1; step <= 10; step++) {
      own = { active: 2, granted: step + 1, oldest: step };
      sample(10 + Math.ceil(step / 2));
      yield* TestClock.adjust("120 millis");
    }
    sample(16);
    assert.isFalse(monitor.active(), "writes must be held again, or the log never resets");
    assert.deepEqual(logs.levels(), ["Warn", "Info"]);
  }).pipe(Effect.provide(logs.layer));
});
