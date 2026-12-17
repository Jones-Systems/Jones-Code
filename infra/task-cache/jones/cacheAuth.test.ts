import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { ISSUER, JWKS_URL } from "../vendor/vite-plus-remote-cache-cloudflare/src/auth.ts";
import { encodeEnvelope } from "../vendor/vite-plus-remote-cache-cloudflare/src/cbor.ts";
import { sha256Hex } from "./readerAuth.ts";
import * as Admission from "../src/Admission.ts";
import * as Cache from "../src/Cache.ts";
import * as Savings from "../src/Savings.ts";
import { expansionProject, seedScope } from "./seedScope.ts";
import { seedScopeReader } from "./seedScopeReader.ts";
import {
  applyJonesReaderMigration,
  d1Binding,
  insertReadyGeneration,
  migratedDatabase,
} from "./testDatabase.ts";
import { makeWriterPolicy } from "./writerPolicy.ts";

const token = "fixture-token-012345678901234567890123456789";
const readerDigest = "210eb3d2c67a7207923e1999751300a87a2dd22839b258b80c3d805a6fe64984";
const legacyReaderKeys = JSON.stringify({ "ci-reader": readerDigest });
const endpoint = "https://cache.example/projects/t3code";
const blobId = "12345678-1234-1234-1234-123456789abc";
const blob = `${endpoint}/blob/${blobId}`;
const header = "x-jones-task-cache-read-token";
const context = { waitUntil: () => {} };
const basic = (name: string, secret: string) => `Basic ${btoa(`${name}:${secret}`)}`;

// The Worker's real protocol code runs against a real, migrated and seeded SQLite database.
const worker = Effect.fnUntraced(function* (developerKeys = "{}", expansion = false) {
  const { database, query } = migratedDatabase();
  yield* Effect.addFinalizer(() => Effect.sync(() => database.close()));
  const project = expansionProject("codex-v3");
  yield* Effect.promise(() => seedScope({ query, endpoint }));
  const scopedBlobId = "12345678-1234-1234-1234-123456789abd";
  if (expansion) {
    applyJonesReaderMigration(database);
    yield* Effect.promise(() => seedScope({ query, endpoint: project.endpoint, project }));
    insertReadyGeneration(database, {
      scopeId: project.slug,
      blobId: scopedBlobId,
      blobObject: "priv",
    });
  }
  insertReadyGeneration(database, { scopeId: "t3code", blobId, blobObject: "artifact" });
  const uploads: string[] = [];
  const objects: string[] = [];
  const limits: string[] = [];
  const limit = async ({ key }: { key: string }) => {
    limits.push(key);
    return { success: true };
  };
  const layer = Cache.layer.pipe(
    Layer.provide([
      Layer.succeed(Cache.Bindings, {
        developerKeys,
        readerKeys: legacyReaderKeys,
        INDEX: d1Binding(database),
        ARTIFACTS: {
          get: async (key: string) => {
            objects.push(key);
            return {
              size: 4,
              body: new Blob([
                key.includes(scopedBlobId) || key === "priv" ? "priv" : "data",
              ]).stream(),
            };
          },
          put: async (key: string) => {
            uploads.push(key);
            return {};
          },
          createMultipartUpload: async (key: string) => void uploads.push(key),
        },
        readLimit: { limit },
        storeLimit: { limit },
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
  return { layer, uploads, database, objects, limits, project, query, scopedBlobId };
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
  }).pipe(Effect.scoped),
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
  }).pipe(Effect.scoped),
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
  }).pipe(Effect.scoped),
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
  }).pipe(Effect.scoped),
);

it.effect("reports an unknown artifact only to an authorized header reader", () =>
  Effect.gen(function* () {
    const { layer } = yield* worker();
    yield* Effect.gen(function* () {
      const missing = `${endpoint}/blob/00000000-0000-0000-0000-000000000000`;
      expect(yield* handle(missing, { headers: { [header]: token } })).toBe(404);
      expect(yield* handle(missing)).toBe(401);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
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
  }).pipe(Effect.scoped),
);

it.effect("isolates matching fetch keys and blob reads across authenticated scopes", () =>
  Effect.gen(function* () {
    const { layer, project, database, query, scopedBlobId, objects, limits } = yield* worker(
      "{}",
      true,
    );
    const scopedToken = "new-project-reader-secret-with-32-bytes";
    const digest = yield* Effect.promise(() => sha256Hex(scopedToken));
    yield* Effect.promise(() =>
      seedScopeReader({
        query,
        project,
        keyId: "ci",
        change: { action: "add", digest, legacyReaderKeys, expiresAt: null },
      }),
    );

    const key = Uint8Array.of(1, 2, 3);
    for (const [slug, id] of [
      ["t3code", blobId],
      [project.slug, scopedBlobId],
    ]) {
      database
        .prepare("INSERT INTO entries (scope_id, key, generation_id, seq) VALUES (?, ?, ?, 1)")
        .run(slug!, key, `generation-${id}`);
    }
    // Workers' stream is a TransformStream with an additional byte-count contract.
    vi.stubGlobal("FixedLengthStream", function FixedLengthStream(length: number) {
      return new TransformStream(undefined, { highWaterMark: length });
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));

    yield* Effect.gen(function* () {
      const cache = yield* Cache.Cache;
      const fetch = (target: string, secret: string) =>
        cache.handle(
          new Request(`${target}/fetch`, {
            method: "POST",
            headers: { "content-type": "application/cbor", [header]: secret },
            body: encodeEnvelope({ key, secondary_key: Uint8Array.of(4) }),
          }),
          context,
        );
      const fetchLegacy = yield* fetch(endpoint, token);
      expect(fetchLegacy.status).toBe(200);
      expect(yield* Effect.promise(() => fetchLegacy.text())).toContain(blobId);
      const fetchScoped = yield* fetch(project.endpoint, scopedToken);
      expect(fetchScoped.status).toBe(200);
      expect(yield* Effect.promise(() => fetchScoped.text())).toContain(scopedBlobId);
      expect((yield* fetch(project.endpoint, token)).status).toBe(403);
      expect((yield* fetch(endpoint, scopedToken)).status).toBe(403);

      const scopedBlob = `${project.endpoint}/blob/${scopedBlobId}`;
      expect(yield* handle(blob, { headers: { [header]: token } })).toBe(200);
      expect(yield* handle(scopedBlob, { headers: { [header]: scopedToken } })).toBe(200);
      expect(yield* handle(blob, { headers: { [header]: scopedToken } })).toBe(403);
      expect(yield* handle(scopedBlob, { headers: { [header]: token } })).toBe(403);
      expect(
        yield* handle(scopedBlob, { headers: { authorization: basic("ci-reader", token) } }),
      ).toBe(401);
      expect(
        yield* handle(scopedBlob, { headers: { authorization: basic("ci", scopedToken) } }),
      ).toBe(401);
      expect(
        yield* handle(`${project.endpoint}/blob/${blobId}`, { headers: { [header]: scopedToken } }),
      ).toBe(404);
      expect(
        yield* handle(`${endpoint}/blob/${scopedBlobId}`, { headers: { [header]: token } }),
      ).toBe(404);
    }).pipe(Effect.provide(layer));
    expect(objects).toEqual([`value-${blobId}`, `value-${scopedBlobId}`, "artifact", "priv"]);
    expect(new Set(limits)).toEqual(
      new Set(["t3code:fetch", "codex-v3:fetch", "t3code:blob", "codex-v3:blob"]),
    );
  }).pipe(Effect.scoped),
);

it.effect("requires an allowlisted route and a matching enabled scope", () =>
  Effect.gen(function* () {
    const { layer, database, project, scopedBlobId } = yield* worker("{}", true);
    const scopedBlob = `${project.endpoint}/blob/${scopedBlobId}`;
    const headers = { [header]: token };
    yield* Effect.gen(function* () {
      for (const path of ["telemetry", "native-clients/ios/development/abcdef"]) {
        expect(yield* handle(`${project.endpoint}/${path}`, { method: "POST", headers })).toBe(404);
      }
      expect(
        yield* handle(project.endpoint.replace(project.slug, "hq") + "/fetch", {
          method: "POST",
          headers,
        }),
      ).toBe(404);
      expect(
        yield* handle(project.endpoint.replace(project.slug, "foreign") + "/fetch", {
          method: "POST",
          headers,
        }),
      ).toBe(404);
      expect(yield* handle(scopedBlob + "?token=ignored", { headers })).toBe(404);
      expect(yield* handle(scopedBlob, { headers })).toBe(403);
      expect(yield* handle(`${project.endpoint}/store`, { method: "POST", headers })).toBe(401);
      expect(
        yield* handle(`${project.endpoint}/store`, {
          method: "POST",
          headers: { authorization: basic("ci-reader", token) },
        }),
      ).toBe(401);
      for (const [field, wrong, original] of [
        ["enabled", 0, 1],
        ["pull_requests", 1, 0],
        ["repository_id", "11", String(project.repositoryId)],
        ["repository_owner_id", "11", String(project.repositoryOwnerId)],
        ["branch", "refs/heads/feature", project.branch],
        ["endpoint", `${project.endpoint}/`, project.endpoint],
      ] as const) {
        const update = database.prepare(`UPDATE scopes SET ${field} = ? WHERE scope_id = ?`);
        update.run(wrong, project.slug);
        expect(yield* handle(scopedBlob, { headers })).toBe(404);
        update.run(original, project.slug);
      }
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("expires readers and supports overlapping keys during rotation", () =>
  Effect.gen(function* () {
    const { layer, project, database, query, scopedBlobId } = yield* worker("{}", true);
    const scopedBlob = `${project.endpoint}/blob/${scopedBlobId}`;
    const oldToken = "first-project-reader-token-with-32-bytes";
    const newToken = "replacement-project-reader-with-32-bytes";
    const add = (keyId: string, value: string) =>
      Effect.promise(() => sha256Hex(value)).pipe(
        Effect.flatMap((digest) =>
          Effect.promise(() =>
            seedScopeReader({
              query,
              project,
              keyId,
              change: { action: "add", digest, legacyReaderKeys, expiresAt: null },
            }),
          ),
        ),
      );
    yield* add("old", oldToken);
    yield* add("new", newToken);
    const read = (value: string) => handle(scopedBlob, { headers: { [header]: value } });
    yield* Effect.gen(function* () {
      expect(yield* read(oldToken)).toBe(200);
      expect(yield* read(newToken)).toBe(200);
      yield* Effect.promise(() =>
        seedScopeReader({ query, project, keyId: "old", change: { action: "revoke" } }),
      );
      expect(yield* read(oldToken)).toBe(403);
      expect(yield* read(newToken)).toBe(200);
      database
        .prepare(
          "UPDATE jones_scope_reader_tokens SET expires_at = unixepoch() WHERE key_id = 'new'",
        )
        .run();
      expect(yield* read(newToken)).toBe(403);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("routes signed OIDC stores to the correct scope and R2 prefix", () =>
  Effect.gen(function* () {
    const { layer, project, database, uploads, limits } = yield* worker("{}", true);
    const { publicKey, privateKey } = yield* Effect.promise(() => generateKeyPair("RS256"));
    const jwk = yield* Effect.promise(() => exportJWK(publicKey));
    vi.stubGlobal("fetch", async (url: string) => {
      expect(String(url)).toBe(JWKS_URL);
      return Response.json({ keys: [{ ...jwk, kid: "fixture", alg: "RS256" }] });
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const { now } = database.prepare("SELECT unixepoch() AS now").get() as { now: number };
    const form = new FormData();
    form.append(
      "metadata",
      new Blob(
        [
          encodeEnvelope({
            key: Uint8Array.of(42),
            secondary_key: Uint8Array.of(43),
            value: new Uint8Array([1, 2, 3, 4]),
          }),
        ],
        { type: "application/cbor" },
      ),
    );
    form.append("blob", new Blob(["data"], { type: "application/octet-stream" }));
    const multipart = new Response(form);
    const body = yield* Effect.promise(() => multipart.arrayBuffer());
    yield* Effect.gen(function* () {
      for (const [target, repositoryId, visibility, workflowRef] of [
        [
          endpoint,
          "1394424242",
          "public",
          "Jones-Systems/Jones-Code/.github/workflows/ci.yml@refs/heads/main",
        ],
        [
          project.endpoint,
          String(project.repositoryId),
          project.visibility,
          project.allowedWriterWorkflowRefs[0],
        ],
      ]) {
        const signed = yield* Effect.promise(() =>
          new SignJWT({
            repository_id: repositoryId,
            repository_owner_id: "320115260",
            repository_visibility: visibility,
            ref: "refs/heads/main",
            ref_type: "branch",
            event_name: "push",
            workflow_ref: workflowRef,
          })
            .setProtectedHeader({ alg: "RS256", kid: "fixture" })
            .setIssuer(ISSUER)
            .setAudience(target!)
            .setIssuedAt(now)
            .setNotBefore(now)
            .setExpirationTime(now + 600)
            .sign(privateKey),
        );
        const cache = yield* Cache.Cache;
        const response = yield* cache.handle(
          new Request(`${target}/store`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${signed}`,
              [header]: token,
              "content-type": multipart.headers.get("content-type")!,
              "content-length": String(body.byteLength),
            },
            body,
          }),
          context,
        );
        expect(response.status, `${target}: ${yield* Effect.promise(() => response.text())}`).toBe(
          200,
        );
        expect(
          yield* handle(`${target}/telemetry`, {
            method: "POST",
            headers: { authorization: `Bearer ${signed}` },
            body: JSON.stringify({
              id: "a".repeat(64),
              recordedAt: now * 1000,
              host: "fixture",
              platform: "linux",
              arch: "x64",
              ci: true,
              runId: "1",
              tasks: [],
            }),
          }),
        ).toBe(target === endpoint ? 204 : 404);
      }
    }).pipe(Effect.provide(layer));
    expect(uploads).toEqual([
      expect.stringMatching(/^t3code\/[0-9a-f-]{36}\/value$/),
      expect.stringMatching(/^t3code\/[0-9a-f-]{36}\/blob$/),
      expect.stringMatching(/^codex-v3\/[0-9a-f-]{36}\/value$/),
      expect.stringMatching(/^codex-v3\/[0-9a-f-]{36}\/blob$/),
    ]);
    expect(database.prepare("SELECT scope_id FROM entries ORDER BY scope_id").all()).toEqual([
      { scope_id: "codex-v3" },
      { scope_id: "t3code" },
    ]);
    expect(limits).toEqual(["t3code:store", "t3code:telemetry", "codex-v3:store"]);
  }).pipe(Effect.scoped),
);
