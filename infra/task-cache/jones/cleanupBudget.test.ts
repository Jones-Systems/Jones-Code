import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Admission from "../src/Admission.ts";
import * as Cache from "../src/Cache.ts";
import * as Cleanup from "../src/Cleanup.ts";
import * as Savings from "../src/Savings.ts";
import { seedScope } from "./seedScope.ts";
import { insertReadyGeneration, migratedDatabase } from "./testDatabase.ts";

const runCleanup = (jonesMode: boolean, generations: number) =>
  Effect.gen(function* () {
    const { database, query } = migratedDatabase();
    yield* Effect.addFinalizer(() => Effect.sync(() => database.close()));
    yield* Effect.promise(() =>
      seedScope({ query, endpoint: "https://cache.example/projects/t3code" }),
    );
    for (let index = 0; index < generations; index++) {
      insertReadyGeneration(database, {
        scopeId: "t3code",
        blobId: String(index),
        blobObject: `blob-${index}`,
      });
    }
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
    return { selectsAndClaims, deletes, sweeps, sweepStatements, remaining };
  }).pipe(Effect.scoped);

it.effect("keeps a full Jones cleanup invocation below the Workers Free query limit", () =>
  Effect.gen(function* () {
    const result = yield* runCleanup(true, 64);
    expect(result).toEqual({
      selectsAndClaims: 2,
      deletes: 16,
      sweeps: 1,
      sweepStatements: 2,
      remaining: 48,
    });
    expect(result.selectsAndClaims + result.deletes + result.sweeps).toBeLessThan(50);
  }),
);

it.effect("keeps the upstream default of three 256-generation batches", () =>
  Effect.gen(function* () {
    expect(yield* runCleanup(false, 769)).toEqual({
      selectsAndClaims: 6,
      deletes: 768,
      sweeps: 3,
      sweepStatements: 6,
      remaining: 1,
    });
  }),
);
