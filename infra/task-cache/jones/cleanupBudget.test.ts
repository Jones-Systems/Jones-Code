import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Admission from "../src/Admission.ts";
import * as Cache from "../src/Cache.ts";
import * as Cleanup from "../src/Cleanup.ts";
import * as Savings from "../src/Savings.ts";
import { expansionProject, seedScope } from "./seedScope.ts";
import {
  applyJonesReaderMigration,
  insertReadyGeneration,
  migratedDatabase,
} from "./testDatabase.ts";

const runCleanup = (jonesMode: boolean, generations: number) =>
  Effect.gen(function* () {
    const { database, query } = migratedDatabase();
    yield* Effect.addFinalizer(() => Effect.sync(() => database.close()));
    yield* Effect.promise(() =>
      seedScope({ query, endpoint: "https://cache.example/projects/t3code" }),
    );
    const project = expansionProject("codex-v3");
    if (jonesMode) {
      applyJonesReaderMigration(database);
      yield* Effect.promise(() => seedScope({ query, endpoint: project.endpoint, project }));
      for (const scopeId of ["t3code", project.slug]) {
        insertReadyGeneration(database, {
          scopeId,
          blobId: `active-${scopeId}`,
          blobObject: `active-blob-${scopeId}`,
        });
        database
          .prepare("UPDATE generations SET gc_after = expires_at WHERE scope_id = ?")
          .run(scopeId);
      }
    }
    for (let index = 0; index < generations; index++) {
      insertReadyGeneration(database, {
        scopeId: jonesMode && index % 2 === 0 ? project.slug : "t3code",
        blobId: String(index),
        blobObject: `blob-${index}`,
      });
    }
    // Ready generations with expired TTL model entries eligible for the global cleanup claim.
    database.prepare("UPDATE generations SET expires_at = 1 WHERE gc_after = 0").run();
    let selectsAndClaims = 0;
    let deletes = 0;
    let sweeps = 0;
    let sweepStatements = 0;
    const INDEX = {
      prepare: (sql: string) => ({
        bind: (...params: (string | number | ArrayBuffer)[]) => {
          const args = params.map((param) =>
            param instanceof ArrayBuffer ? new Uint8Array(param) : param,
          );
          const execute = () => database.prepare(sql).run(...args);
          return {
            all: async () => {
              selectsAndClaims++;
              return { results: database.prepare(sql).all(...args) };
            },
            run: async () => {
              deletes++;
              return execute();
            },
            execute,
          };
        },
      }),
      batch: async (statements: readonly { execute: () => unknown }[]) => {
        sweeps++;
        sweepStatements += statements.length;
        return statements.map((statement) => statement.execute());
      },
    };
    const budget = Cleanup.budget(jonesMode);
    yield* Cleanup.run(budget.batches).pipe(
      Effect.provide(
        Cache.layer.pipe(
          Layer.provide([
            Layer.succeed(Cache.Bindings, {
              INDEX,
              GC_BATCH_SIZE: String(budget.batchSize),
              ARTIFACTS: { delete: async () => {} },
            } as unknown as Cache.Bindings["Service"]),
            Admission.layer,
            Layer.succeed(Savings.Savings, {
              record: () => Effect.void,
              emitTotals: () => Effect.void,
              cleanup: Effect.void,
            }),
          ]),
        ),
      ),
    );
    const remaining = database.prepare("SELECT count(*) AS n FROM generations").get()?.n;
    const active = database
      .prepare("SELECT scope_id FROM generations WHERE gc_after = expires_at ORDER BY scope_id")
      .all();
    const remainingByScope = database
      .prepare(
        "SELECT scope_id, count(*) AS n FROM generations GROUP BY scope_id ORDER BY scope_id",
      )
      .all();
    return {
      selectsAndClaims,
      deletes,
      sweeps,
      sweepStatements,
      remaining,
      active,
      remainingByScope,
    };
  }).pipe(Effect.scoped);

it.effect("keeps a full Jones cleanup invocation below the Workers Free query limit", () =>
  Effect.gen(function* () {
    const result = yield* runCleanup(true, 64);
    expect(result).toMatchObject({
      selectsAndClaims: 2,
      deletes: 16,
      sweeps: 1,
      sweepStatements: 2,
      remaining: 50,
      active: [{ scope_id: "codex-v3" }, { scope_id: "t3code" }],
      remainingByScope: [
        { scope_id: "codex-v3", n: 25 },
        { scope_id: "t3code", n: 25 },
      ],
    });
    expect(result.selectsAndClaims + result.deletes + result.sweeps).toBeLessThanOrEqual(19);
    expect(result.selectsAndClaims + result.deletes + result.sweepStatements).toBeLessThanOrEqual(
      20,
    );
  }),
);

it.effect("keeps the upstream default of three 256-generation batches", () =>
  Effect.gen(function* () {
    expect(yield* runCleanup(false, 769)).toMatchObject({
      selectsAndClaims: 6,
      deletes: 768,
      sweeps: 3,
      sweepStatements: 6,
      remaining: 1,
    });
  }),
);
