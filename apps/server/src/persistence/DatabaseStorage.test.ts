/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases in this upstream suite were written with service mocks before this rule */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import * as DatabaseStorage from "./DatabaseStorage.ts";
import * as Sqlite from "./Sqlite.ts";
import * as DateTime from "effect/DateTime";

const freePages = Effect.map(
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`,
  ),
  (rows) => rows[0]?.freelist_count ?? 0,
);

// ProjectionMaintenance reads and prunes the event and projection stores, so tests that use the real
// maintenance service also provide the real stores over the same database.
const projectionMaintenanceLayer = ProjectionMaintenance.layer.pipe(
  Layer.provide(Layer.merge(EventStore.layer, ProjectionStore.layer)),
);

const testConfig = ServerConfig.layerTest(process.cwd(), { prefix: "database-storage-" });

// Upstream paces reclaim between batches and also runs it over a file database.
const fileStorageLayer = (file: boolean) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(projectionMaintenanceLayer),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(file ? Sqlite.layerConfig : Sqlite.layerMemory),
    Layer.provideMerge(testConfig),
    Layer.provide(NodeServices.layer),
  );

it.effect.each([false, true])("returns freed pages online without losing data (file=%s)", (file) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* DatabaseStorage.DatabaseStorage;
    assert.deepEqual(yield* sql`PRAGMA auto_vacuum`, [{ auto_vacuum: 2 }]);
    yield* sql`CREATE TABLE retained (value TEXT)`;
    yield* sql`INSERT INTO retained VALUES ('keep')`;
    yield* sql`CREATE TABLE discarded (value BLOB)`;
    yield* sql`INSERT INTO discarded VALUES (zeroblob(6291456))`;
    yield* sql`DROP TABLE discarded`;
    const initial = yield* freePages;
    assert.lengthOf(yield* sql`PRAGMA incremental_vacuum(8)`, 8);
    const before = yield* freePages;
    assert.equal(initial - before, 8);
    assert.isAbove(before, 1024);
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const reclaim = storage.reclaim.pipe(
      Effect.provideService(Clock.Clock, { ...(yield* Clock.Clock), sleep: () => Effect.yieldNow }),
      Effect.withTracer(tracer),
      Effect.withTracerEnabled(true),
    );
    yield* reclaim;
    assert.equal(before - (yield* freePages), 1024);
    assert.deepEqual(
      spans.map((span) => span.name),
      ["DatabaseStorage.reclaim"],
    );
    assert.equal(spans[0]?.attributes.get("db.reclaimed_pages"), 1024);
    yield* reclaim;
    assert.equal(yield* freePages, 0);
    assert.equal(spans[1]?.attributes.get("db.reclaimed_pages"), before - 1024);
    assert.deepEqual(yield* sql`SELECT value FROM retained`, [{ value: "keep" }]);
  }).pipe(Effect.provide(fileStorageLayer(file))),
);

const compactionLayer = (
  pruneEventStore: ProjectionMaintenance.ProjectionMaintenanceV2["Service"]["pruneEventStore"],
) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(
      Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({
        pruneEventStore,
        purgeDeletedThread: () => Effect.succeed(0),
      }),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(Sqlite.layerMemory),
  );

const minute = 60_000;
const startupTime = Date.UTC(2026, 9, 19);
const emptyCompaction = {
  deletedEventCount: 0,
  deletedReceiptCount: 0,
  purgedRowCount: 0,
  reclaimableBytes: 0,
};

it.effect("remembers completion only after the paced pass finishes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startupTime);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const timestampPath = path.join(path.dirname(config.dbPath), "compacted-at-v2");
    const betweenPagesReached = yield* Deferred.make<void>();
    const completed = yield* Deferred.make<void>();
    const timestampWritten = yield* Deferred.make<void>();
    const compact = (betweenPages: Effect.Effect<void> = Effect.void) =>
      Effect.gen(function* () {
        yield* Effect.sleep(30);
        yield* Deferred.succeed(betweenPagesReached, undefined);
        yield* betweenPages;
        yield* Deferred.succeed(completed, undefined);
        return emptyCompaction;
      });
    yield* Effect.gen(function* () {
      yield* TestClock.adjust(minute);
      yield* TestClock.adjust(30);
      yield* Deferred.await(betweenPagesReached);
      assert.isFalse(yield* Deferred.isDone(completed));
      assert.isFalse(yield* fs.exists(timestampPath));
      yield* TestClock.adjust(269);
      assert.isFalse(yield* Deferred.isDone(completed));
      assert.isFalse(yield* fs.exists(timestampPath));
      yield* TestClock.adjust(1);
      yield* Deferred.await(timestampWritten);
      assert.isTrue(yield* Deferred.isDone(completed));
      assert.equal(Number(yield* fs.readFileString(timestampPath)), startupTime + minute + 300);
    }).pipe(
      Effect.provide(compactionLayer(compact)),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        writeFileString: (file, content, options) =>
          fs
            .writeFileString(file, content, options)
            .pipe(Effect.ensuring(Deferred.succeed(timestampWritten, undefined))),
      }),
    );
  }).pipe(Effect.provide(testConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

// Sqlite.layerMemory applies every migration, so the preflight reads real state; `rewind` then puts
// the database back where an install from before the settlement proofs would be.
const provenCompactionLayer = (
  pruneEventStore: ProjectionMaintenance.ProjectionMaintenanceV2["Service"]["pruneEventStore"],
  rewind: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>,
) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({ pruneEventStore })),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(Layer.effectDiscard(rewind).pipe(Layer.provideMerge(Sqlite.layerMemory))),
  );

const beforeSettlementProofs = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE jones_workstreams_settlement_proofs`;
  yield* sql`DELETE FROM jones_sql_migrations WHERE migration_id = 107`;
});

const onlineCompactionWith = (
  rewind: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    // The clock is set before the layer starts the passes, so its wake-ups stay near the epoch.
    yield* TestClock.setTime(startupTime);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const timestampPath = path.join(path.dirname(config.dbPath), "compacted-at-v2");
    const settled = yield* Deferred.make<void>();
    const warnings: Array<string> = [];
    let prunes = 0;
    const pruneEventStore = () =>
      Effect.sync(() => {
        prunes += 1;
        return emptyCompaction;
      });
    const logger = Logger.make(({ message, logLevel }) => {
      if (logLevel === "Warn") warnings.push(String(message));
      if (String(message).includes("compaction skipped before pruning")) {
        Deferred.doneUnsafe(settled, Effect.void);
      }
    });
    yield* Effect.gen(function* () {
      yield* TestClock.adjust(minute);
      yield* Deferred.await(settled);
    }).pipe(
      Effect.provide(provenCompactionLayer(pruneEventStore, rewind)),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        writeFileString: (file, content, options) =>
          fs
            .writeFileString(file, content, options)
            .pipe(
              Effect.tap(() =>
                file === timestampPath ? Deferred.succeed(settled, undefined) : Effect.void,
              ),
            ),
      }),
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
    return { prunes, warnings, timestampWritten: yield* fs.exists(timestampPath) };
  }).pipe(Effect.provide(testConfig.pipe(Layer.provideMerge(NodeServices.layer))));

it.effect("online compaction refuses to prune until settlement proofs are preserved", () =>
  Effect.gen(function* () {
    // A database from before settlement proofs (Jones migration 107), as an old install leaves it.
    const result = yield* onlineCompactionWith(beforeSettlementProofs);
    assert.equal(result.prunes, 0);
    assert.isFalse(result.timestampWritten, "a skipped pass is not remembered as completed");
    assert.isTrue(
      result.warnings.some((warning) => warning.includes("compaction skipped before pruning")),
    );
  }),
);

it.effect("online compaction prunes once settlement proofs are preserved", () =>
  Effect.gen(function* () {
    const result = yield* onlineCompactionWith(Effect.void);
    assert.equal(result.prunes, 1);
    assert.isTrue(result.timestampWritten);
    assert.deepEqual(result.warnings, []);
  }),
);

it.effect("waits longer between passes that reach the page limit, until one does not", () =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    // Each maintenance loop reports here when it starts waiting for a minute, so after its pass.
    const waiting = yield* Queue.unbounded<void>();
    // Rests inside a pass take no time.
    const restless = {
      ...clock,
      monotonicTimeNanos: Effect.succeed(0n),
      sleep: (duration: Duration.Duration) =>
        Duration.toMillis(duration) < 1000
          ? Effect.yieldNow
          : Duration.toMillis(duration) === 60_000
            ? Effect.andThen(Queue.offer(waiting, undefined), clock.sleep(duration))
            : clock.sleep(duration),
    };
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // The compaction loop and the reclaim loop.
      yield* Queue.take(waiting);
      yield* Queue.take(waiting);
      const leaveFreePages = Effect.gen(function* () {
        yield* sql`CREATE TABLE discarded (value BLOB)`;
        yield* sql`INSERT INTO discarded VALUES (zeroblob(14680064))`;
        yield* sql`DROP TABLE discarded`;
      });
      const freedEachMinute = Effect.fnUntraced(function* (minutes: number) {
        const freed: Array<number> = [];
        for (let minute = 0; minute < minutes; minute++) {
          const before = yield* freePages;
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(waiting);
          freed.push(before - (yield* freePages));
        }
        return freed;
      });
      yield* leaveFreePages;
      const free = yield* freePages;
      const rest = free - 3 * 1024;
      assert.isAbove(rest, 0);
      assert.isBelow(rest, 1024);
      assert.deepEqual(yield* freedEachMinute(11), [1024, 0, 1024, 0, 0, 0, 1024, 0, 0, 0, rest]);
      yield* leaveFreePages;
      assert.deepEqual(yield* freedEachMinute(1), [1024]);
    }).pipe(Effect.provide(fileStorageLayer(false)), Effect.provideService(Clock.Clock, restless));
  }),
);

it.effect("ends a pass on a slow disk after its time budget", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* DatabaseStorage.DatabaseStorage;
    yield* sql`CREATE TABLE discarded (value BLOB)`;
    yield* sql`INSERT INTO discarded VALUES (zeroblob(6291456))`;
    yield* sql`DROP TABLE discarded`;
    const before = yield* freePages;
    let nanos = 0n;
    yield* storage.reclaim.pipe(
      Effect.provideService(Clock.Clock, {
        ...(yield* Clock.Clock),
        // Each reading is 10 ms after the last, so every batch looks slow.
        monotonicTimeNanos: Effect.sync(() => (nanos += 10_000_000n)),
        sleep: () => Effect.yieldNow,
      }),
    );
    const freed = before - (yield* freePages);
    assert.isAbove(freed, 0);
    assert.isBelow(freed, 1024);
    assert.equal(freed % 4, 0);
  }).pipe(Effect.provide(fileStorageLayer(false))),
);

it.effect("stops shrinking while the WAL is over its limit, then carries on", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    let walBytes = Sqlite.WAL_SIZE_LIMIT_BYTES + 1;
    const pinned = FileSystem.FileSystem.of({
      ...fs,
      stat: (target) =>
        fs
          .stat(target)
          .pipe(
            Effect.map((info) =>
              target.endsWith("-wal") ? { ...info, size: ByteSize.bytes(walBytes) } : info,
            ),
          ),
    });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storage = yield* DatabaseStorage.DatabaseStorage;
      yield* sql`CREATE TABLE discarded (value BLOB)`;
      yield* sql`INSERT INTO discarded VALUES (zeroblob(1048576))`;
      yield* sql`DROP TABLE discarded`;
      const reclaim = storage.reclaim.pipe(
        Effect.provideService(Clock.Clock, {
          ...(yield* Clock.Clock),
          sleep: () => Effect.yieldNow,
        }),
      );
      const before = yield* freePages;
      yield* reclaim;
      assert.equal(before - (yield* freePages), 4);
      walBytes = Sqlite.WAL_SIZE_LIMIT_BYTES;
      yield* reclaim;
      assert.equal(yield* freePages, 0);
    }).pipe(
      Effect.provide(
        DatabaseStorage.layer.pipe(
          Layer.provide(Layer.succeed(FileSystem.FileSystem, pinned)),
          // Jones: the maintenance service also needs the real stores over the same database.
          Layer.provide(projectionMaintenanceLayer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provideMerge(Sqlite.layerConfig),
          Layer.provideMerge(testConfig),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

// NONE is a database from before automatic shrinking, which the repair converts.
const reclaimLayer = (
  restart: Effect.Effect<void> | null,
  autoVacuum: "NONE" | "FULL" | "INCREMENTAL" = "NONE",
) =>
  DatabaseStorage.layer.pipe(
    // Jones: the maintenance service also needs the real stores over the same database.
    Layer.provide(projectionMaintenanceLayer),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(Layer.succeed(DatabaseStorage.ServerRestart, restart)),
    Layer.provide(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql.unsafe(`PRAGMA auto_vacuum = ${autoVacuum}`);
          yield* sql`VACUUM`;
        }),
      ).pipe(Layer.provideMerge(Sqlite.layerConfig)),
    ),
  );

it.effect(
  "a reclaim from Settings saves its request, then restarts the server after replying",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const failure = DatabaseMaintenance.reclaimFailurePath(path, config.dbPath);
      const restarted = yield* Deferred.make<void>();
      const restart = Deferred.succeed(restarted, undefined).pipe(Effect.asVoid);
      const replied = yield* Deferred.make<void>();

      const server = Effect.gen(function* () {
        const request = Effect.flatMap(
          DatabaseStorage.DatabaseStorage,
          (storage) => storage.requestReclaim,
        );
        const unsupervised = yield* request.pipe(Effect.flip, Effect.provide(reclaimLayer(null)));
        assert.equal(unsupervised._tag, "DatabaseReclaimError");
        for (const autoVacuum of ["FULL", "INCREMENTAL"] as const) {
          const refused = yield* request.pipe(
            Effect.flip,
            Effect.provide(reclaimLayer(restart, autoVacuum)),
          );
          assert.include(refused.reason, "shrinks on its own");
        }
        yield* fs.writeFileString(failure, "an earlier failure");
        return yield* Effect.gen(function* () {
          const storage = yield* DatabaseStorage.DatabaseStorage;
          const shownFailure = storage.status.pipe(
            Stream.filter((status) => status !== null),
            Stream.runHead,
            Effect.map((status) => Option.getOrThrow(status)?.reclaimFailure),
          );
          assert.equal(yield* shownFailure, "an earlier failure");
          yield* storage.requestReclaim;
          assert.isUndefined(yield* shownFailure);
          yield* Deferred.succeed(replied, undefined);
          return yield* Effect.never;
        }).pipe(Effect.provide(reclaimLayer(restart)));
      });
      const run = yield* DatabaseMaintenance.withReclaimOnExit(config, server).pipe(
        Effect.forkChild,
      );
      yield* Effect.raceFirst(Deferred.await(replied), Fiber.join(run));
      assert.isFalse(yield* fs.exists(failure));
      assert.isFalse(yield* Deferred.isDone(restarted), "the reply must go out before the restart");
      yield* TestClock.adjust(500);
      yield* Fiber.join(run);
      assert.isTrue(yield* Deferred.isDone(restarted));
      const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
      assert.equal((yield* maintenance.inspect(config.dbPath)).autoVacuum, 2);
    }).pipe(
      Effect.provide(
        Layer.merge(testConfig, DatabaseMaintenance.layer).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "purges threads deleted before upgrading without waiting for the next six-hour pass",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startupTime);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(path.dirname(config.dbPath), { recursive: true });
      // The previous version compacted a minute ago, but never purged deleted threads.
      yield* fs.writeFileString(
        path.join(path.dirname(config.dbPath), "compacted-at"),
        String(startupTime - minute),
      );
      const contentRows = Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages
        WHERE thread_id = 'thread:deleted-before-upgrade'
      `,
      ).pipe(Effect.map((rows) => rows[0]?.count ?? 0));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const at = DateTime.formatIso(DateTime.makeUnsafe(startupTime - 2 * minute));
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, deleted_at, payload_json
        ) VALUES (
          'thread:deleted-before-upgrade', 'project:upgrade', 'private title', 'codex',
          'full-access', 'default', ${at}, ${at}, ${at}, '{"title":"private title"}'
        )
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          'message:deleted-before-upgrade', 'thread:deleted-before-upgrade', 'user', 0,
          ${at}, ${at}, '{"text":"private message"}'
        )
      `;
        assert.equal(yield* contentRows, 1);
        yield* DatabaseStorage.DatabaseStorage;

        yield* TestClock.adjust(5 * minute);

        assert.equal(yield* contentRows, 0);
      }).pipe(
        Effect.provide(
          DatabaseStorage.layer.pipe(
            Layer.provide(ProjectionMaintenance.layer),
            Layer.provide(Layer.merge(EventStore.layer, ProjectionStore.layer)),
            Layer.provide(ServerSettings.layerTest()),
            Layer.provideMerge(Sqlite.layerMemory),
          ),
        ),
      );
    }).pipe(Effect.provide(testConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);
