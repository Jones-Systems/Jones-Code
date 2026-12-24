import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { migrationManifest, runMigrations } from "../../persistence/Migrations.ts";
import { jonesMigrationEntries } from "../persistence/JonesMigrations.ts";
import * as Timing from "./migrationTiming.ts";
import { migrationTimingCommand } from "./migrationTimingCli.ts";

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const plan = { pendingUpstream: [127, 128, 133, 134], pendingJones: [133], previewRepairs: [] };
it("uses size-specific priors and the median of comparable committed steps only", () => {
  const initial = Timing.predictMigrations(plan, "large", []);
  expect(initial.steps.map(({ source }) => source)).toEqual([
    "unclassified",
    "unclassified",
    "large-laptop",
    "large-laptop",
    "unclassified",
  ]);
  expect(Timing.forecastMs(initial.steps)).toBeNull();
  const known = { pendingUpstream: [133, 134], pendingJones: [], previewRepairs: [] };
  expect(Timing.forecastMs(Timing.predictMigrations(known, "large", []).steps)).toBe(198_000);
  expect(Timing.forecastMs(Timing.predictMigrations(plan, "new", []).steps)).toBe(10);
  expect(initial.steps[4]).toMatchObject({ confidence: "unknown", source: "unclassified" });
  expect(Timing.predictMigrations(plan, "small", []).steps[2]?.source).toBe("unclassified");
  const sample = (ms: number) => ({
    startedAtMs: 0,
    databaseSize: "large" as const,
    outcome: "success" as const,
    predictedMs: 1_000,
    actualMs: ms,
    steps: [
      { ...initial.steps[0]!, actualMs: ms, errorMs: ms - 1_000, outcome: "success" as const },
    ],
  });
  const next = Timing.predictMigrations(plan, "large", [
    sample(150),
    sample(12_000),
    sample(75),
    { ...sample(5), databaseSize: "medium" },
    { ...sample(3), steps: [{ ...sample(3).steps[0]!, outcome: "failed" }] },
    { ...sample(4), steps: [{ ...sample(4).steps[0]!, outcome: "rolled-back" }] },
  ]);
  expect(next.steps[0]).toMatchObject({
    predictedMs: 150,
    samples: 3,
    source: "local-id",
    confidence: "medium",
  });
  expect(next.steps[1]).toMatchObject({ predictedMs: 150, samples: 3, source: "local-class" });
  expect(next.steps[2]).toMatchObject({ predictedMs: 149_000, samples: 0 });
  // A calibrated step keeps its forecast and signed error in the report.
  const measured = { ...next.steps[0]!, actualMs: 100, errorMs: -50, outcome: "success" as const };
  expect(Timing.reportRun({ ...sample(100), steps: [measured] })).toMatchObject({
    predictedMs: 150,
    steps: [{ predictedMs: 150, actualMs: 100, errorMs: -50 }],
  });
});

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "jones-migration-timing-" });
  const filename = path.join(home, "statev2.sqlite");
  const runtime = path.join(home, "runtime");
  const file = path.join(runtime, "jones-migration-timing.json");
  const timing = Timing.layer(home, filename);
  const sql = NodeSqliteClient.layer({ filename, readerWorker: false, checkpointWorker: false });
  return { home, runtime, file, fs, timing, database: Layer.merge(timing, sql) };
});

it.layer(Layer.merge(NodeServices.layer, TestConsole.layer))("local migration timing", (it) => {
  it.effect("publishes the forecast before work, preserves signed error and reads it offline", () =>
    Effect.gen(function* () {
      const { home, fs, timing, file } = yield* fixture;
      const cli = Command.runWith(migrationTimingCommand, { version: "0.0.0" })([
        "--base-dir",
        home,
        "--json",
      ]);
      yield* cli;
      expect(yield* fs.readDirectory(home)).toEqual([]);
      yield* Command.runWith(migrationTimingCommand, { version: "0.0.0" })(["--base-dir", home]);
      expect(yield* decodeJson(String((yield* TestConsole.logLines).at(-1)))).toEqual({
        schema: 1,
        runs: [],
      });
      const service = yield* Timing.MigrationTiming.pipe(Effect.provide(timing));
      const observer = yield* service.begin(plan);
      expect((yield* service.read)?.runs[0]).toMatchObject({
        outcome: "planned",
        actualMs: null,
        steps: [...plan.pendingUpstream, ...plan.pendingJones].map((id) => ({
          id,
          outcome: "planned",
          actualMs: null,
        })),
      });
      yield* observer!.measure("upstream", 127, TestClock.adjust(125));
      yield* observer!.finish(Exit.succeed(undefined));
      const before = yield* fs.readFileString(file);
      yield* cli;
      const output = String((yield* TestConsole.logLines).at(-1));
      const stored = (yield* service.read)!;
      expect(yield* decodeJson(output)).toEqual({
        schema: 1,
        runs: stored.runs.map(Timing.reportRun),
      });
      // An unclassified step has no forecast to miss, and neither does its run.
      expect(Timing.reportRun(stored.runs[0]!)).toMatchObject({ predictedMs: null });
      expect(Timing.reportRun(stored.runs[0]!).steps[0]).toMatchObject({
        outcome: "success",
        actualMs: 125,
        errorMs: null,
        predictedMs: null,
      });
      expect(output).not.toContain(home);
      expect(yield* fs.readFileString(file)).toEqual(before);
      expect(yield* fs.readDirectory(home)).toEqual(["runtime"]);
    }),
  );

  it.effect(
    "records actual preview repairs and leaves a current database and history untouched",
    () =>
      Effect.gen(function* () {
        const { database, fs, file } = yield* fixture;
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const service = yield* Timing.MigrationTiming;
          yield* runMigrations({ toMigrationInclusive: 52 });
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (53, 'OrchestrationV2')`;
          expect(yield* runMigrations({ toMigrationInclusive: 55 })).toEqual(
            migrationManifest.slice(52, 54),
          );
          const run = (yield* service.read)?.runs[0];
          expect(run?.steps.map(({ id, preview, outcome }) => [id, preview, outcome])).toEqual([
            [53, true, "success"],
            [54, true, "success"],
          ]);
          const before = yield* fs.readFileString(file);
          yield* sql`PRAGMA query_only = ON`;
          expect(yield* runMigrations({ toMigrationInclusive: 55 })).toEqual([]);
          expect(yield* fs.readFileString(file)).toBe(before);
        }).pipe(Effect.provide(database));
      }),
  );

  it.effect("distinguishes a failed upstream step from an unattempted one and bounds retries", () =>
    Effect.gen(function* () {
      const { database } = yield* fixture;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* Timing.MigrationTiming;
        yield* sql`CREATE TABLE orchestration_events (missing_columns TEXT)`;
        for (let attempt = 0; attempt < 9; attempt++) {
          const exit = yield* Effect.exit(runMigrations({ toMigrationInclusive: 2 }));
          expect(Exit.isFailure(exit)).toBe(true);
        }
        const history = (yield* service.read)!;
        expect(history.runs).toHaveLength(8);
        expect(history.runs[0]?.steps).toMatchObject([
          { id: 1, outcome: "failed", actualMs: expect.any(Number), samples: 0 },
          { id: 2, outcome: "not-run", actualMs: null, errorMs: null },
        ]);
      }).pipe(Effect.provide(database));
    }),
  );

  it.effect("keeps upstream commits and excludes rolled-back Jones work from calibration", () =>
    Effect.gen(function* () {
      const { database, fs, file } = yield* fixture;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* Timing.MigrationTiming;
        yield* runMigrations({ toMigrationInclusive: 134 });
        yield* sql`CREATE TABLE jones_sql_migrations (
          migration_id INTEGER PRIMARY KEY, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, name TEXT
        )`;
        for (const [id, name] of jonesMigrationEntries) {
          if (id < 193)
            yield* sql`INSERT INTO jones_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
        }
        yield* sql`CREATE TABLE jones_linked_send_rejections (private_payload TEXT)`;
        expect(Exit.isFailure(yield* Effect.exit(runMigrations()))).toBe(true);
        expect(
          yield* sql`SELECT migration_id FROM effect_sql_migrations WHERE migration_id = 135`,
        ).toEqual([{ migration_id: 135 }]);
        expect(
          yield* sql`SELECT migration_id FROM jones_sql_migrations WHERE migration_id >= 193`,
        ).toEqual([]);
        expect(
          yield* sql`SELECT name FROM sqlite_master WHERE name = 'jones_linked_send_origins'`,
        ).toEqual([]);
        const history = (yield* service.read)!;
        expect(history.runs[0]?.outcome).toBe("failed");
        expect(
          history.runs[0]?.steps.filter(({ id, owner }) =>
            owner === "upstream" ? id === 135 : id === 193 || id === 194,
          ),
        ).toMatchObject([
          { id: 135, owner: "upstream", outcome: "success" },
          { id: 193, owner: "jones", outcome: "rolled-back" },
          { id: 194, owner: "jones", outcome: "failed" },
        ]);
        const retry = Timing.predictMigrations(
          { pendingUpstream: [135], pendingJones: [193, 194], previewRepairs: [] },
          history.runs[0]!.databaseSize,
          history.runs,
        );
        expect(retry.steps.map((row) => row.samples)).toEqual([1, 0, 0]);
        expect(yield* fs.readFileString(file)).not.toMatch(
          /private_payload|linked_send|CREATE TABLE|SqlError/,
        );
      }).pipe(Effect.provide(database));
    }),
  );

  it.effect("ignores malformed and unwritable history without changing migration results", () =>
    Effect.gen(function* () {
      const { database, file, fs, runtime } = yield* fixture;
      yield* fs.makeDirectory(runtime, { mode: 0o700 });
      yield* fs.writeFileString(file, "{invalid", { mode: 0o600 });
      yield* Effect.gen(function* () {
        const service = yield* Timing.MigrationTiming;
        expect(yield* service.read).toBeNull();
        expect(yield* runMigrations({ toMigrationInclusive: 1 })).toEqual(
          migrationManifest.slice(0, 1),
        );
        expect(yield* fs.readFileString(file)).toBe("{invalid");
        yield* fs.remove(file);
        yield* fs.makeDirectory(file);
        expect(yield* runMigrations({ toMigrationInclusive: 2 })).toEqual(
          migrationManifest.slice(1, 2),
        );
        expect(yield* service.read).toBeNull();
      }).pipe(Effect.provide(database));
    }),
  );
});
