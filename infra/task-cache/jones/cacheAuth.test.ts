import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Admission from "../src/Admission.ts";
import * as Cache from "../src/Cache.ts";
import * as Savings from "../src/Savings.ts";
import { seedScope } from "./seedScope.ts";
import { d1Binding, insertReadyGeneration, migratedDatabase } from "./testDatabase.ts";
import { makeWriterPolicy } from "./writerPolicy.ts";

const token = "fixture-token-012345678901234567890123456789";
const readerDigest = "210eb3d2c67a7207923e1999751300a87a2dd22839b258b80c3d805a6fe64984";
const endpoint = "https://cache.example/projects/t3code";
const blobId = "12345678-1234-1234-1234-123456789abc";
const blob = `${endpoint}/blob/${blobId}`;
const header = "x-jones-task-cache-read-token";
const context = { waitUntil: () => {} };
const basic = (name: string, secret: string) => `Basic ${btoa(`${name}:${secret}`)}`;

// The Worker's real protocol code runs against a real, migrated and seeded SQLite database.
const worker = Effect.fnUntraced(function* (developerKeys = "{}") {
  const { database, query } = migratedDatabase();
  yield* Effect.promise(() => seedScope({ query, endpoint }));
  insertReadyGeneration(database, { scopeId: "t3code", blobId, blobObject: "artifact" });
  const uploads: string[] = [];
  const layer = Cache.layer.pipe(
    Layer.provide([
      Layer.succeed(Cache.Bindings, {
        developerKeys,
        readerKeys: JSON.stringify({ "ci-reader": readerDigest }),
        INDEX: d1Binding(database),
        ARTIFACTS: {
          get: async () => ({ size: 4, body: new Blob(["data"]).stream() }),
          put: async (key: string) => void uploads.push(key),
          createMultipartUpload: async (key: string) => void uploads.push(key),
        },
        readLimit: { limit: async () => ({ success: true }) },
        storeLimit: { limit: async () => ({ success: true }) },
        writerPolicy: makeWriterPolicy(
          "Jones-Systems/Jones-Code/.github/workflows/ci.yml@refs/heads/main",
        ),
      } as unknown as Cache.Bindings["Service"]),
      Admission.layer,
      Layer.succeed(Savings.Savings, {
        record: () => Effect.void,
        emitTotals: () => Effect.void,
        cleanup: Effect.void,
      }),
    ]),
  );
  return { layer, uploads, database };
});

const handle = (url: string, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const cache = yield* Cache.Cache;
    return (yield* cache.handle(new Request(url, init), context)).status;
  });

it.effect("downloads with the read-token header alone, with the secret out of the URL", () =>
  Effect.gen(function* () {
    const { layer } = yield* worker();
    yield* Effect.gen(function* () {
      expect(yield* handle(blob, { headers: { [header]: token } })).toBe(200);
      expect(yield* handle(blob)).toBe(401);
      expect(yield* handle(blob, { headers: { [header]: `${token}x` } })).toBe(403);
      expect(yield* handle(blob, { headers: { [header]: "short" } })).toBe(403);
      expect(yield* handle(blob, { headers: { [header]: "" } })).toBe(403);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps Basic reader credentials working beside the header", () =>
  Effect.gen(function* () {
    const { layer } = yield* worker();
    yield* Effect.gen(function* () {
      expect(yield* handle(blob, { headers: { authorization: basic("ci-reader", token) } })).toBe(
        200,
      );
      // A rejected Basic credential is never rescued by a valid header.
      expect(
        yield* handle(blob, {
          headers: { authorization: basic("ci-reader", "wrong"), [header]: token },
        }),
      ).toBe(403);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("never lets the read-token header authorize an upload or telemetry", () =>
  Effect.gen(function* () {
    const { layer, uploads, database } = yield* worker();
    yield* Effect.gen(function* () {
      for (const operation of ["store", "telemetry"]) {
        const url = `${endpoint}/${operation}`;
        // No Authorization header: rejected before admission, scope lookup or any write.
        expect(yield* handle(url, { method: "POST", headers: { [header]: token } })).toBe(401);
        // A reader Basic credential is not a writer either, with or without the header.
        expect(
          yield* handle(url, {
            method: "POST",
            headers: { authorization: basic("ci-reader", token), [header]: token },
          }),
        ).toBe(403);
      }
    }).pipe(Effect.provide(layer));
    expect(uploads).toEqual([]);
    expect(database.prepare("SELECT count(*) AS n FROM generations").get()).toEqual({ n: 1 });
  }),
);

it.effect("rejects Basic writes even when a valid developer credential is bound", () =>
  Effect.gen(function* () {
    const { layer, uploads, database } = yield* worker(JSON.stringify({ maria: readerDigest }));
    const headers = { authorization: basic("maria", token) };
    yield* Effect.gen(function* () {
      // The credential really matches the bound digest.
      expect(yield* handle(blob, { headers })).toBe(200);
      for (const operation of ["store", "telemetry"]) {
        expect(yield* handle(`${endpoint}/${operation}`, { method: "POST", headers })).toBe(403);
      }
    }).pipe(Effect.provide(layer));
    expect(uploads).toEqual([]);
    expect(database.prepare("SELECT count(*) AS n FROM generations").get()).toEqual({ n: 1 });
  }),
);

it.effect("reports an unknown artifact only to an authorized header reader", () =>
  Effect.gen(function* () {
    const { layer } = yield* worker();
    yield* Effect.gen(function* () {
      const missing = `${endpoint}/blob/00000000-0000-0000-0000-000000000000`;
      expect(yield* handle(missing, { headers: { [header]: token } })).toBe(404);
      expect(yield* handle(missing)).toBe(401);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("still rejects unknown routes and methods for header requests", () =>
  Effect.gen(function* () {
    const { layer } = yield* worker();
    yield* Effect.gen(function* () {
      expect(yield* handle(`${endpoint}/unknown`, { headers: { [header]: token } })).toBe(404);
      expect(
        yield* handle("https://cache.example/other/fetch", { headers: { [header]: token } }),
      ).toBe(404);
      expect(yield* handle(blob, { method: "POST", headers: { [header]: token } })).toBe(404);
    }).pipe(Effect.provide(layer));
  }),
);
