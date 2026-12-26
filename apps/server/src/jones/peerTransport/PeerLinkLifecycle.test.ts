/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases written with service mocks before this rule;
   migrate them to Story or real in-memory layers before adding cases. */
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import { traceSqlRouting, layerReaderDatabase } from "../../persistence/testkit/SqliteRouting.ts";
import * as HistoryMirrorSignals from "../historyMirror/signals.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as InFlight from "./InFlight.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../../peer/PeerLinks.testkit.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";

const target = descriptorOf("coalesced-0", "Peer");
const fixture = (http: HttpClient.HttpClient) =>
  PeerLinks.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(
      Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: () => Effect.succeedSome(new TextEncoder().encode("synthetic-token")),
      }),
    ),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("source")),
        getDescriptor: Effect.succeed(descriptorOf("source", "Source")),
      }),
    ),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-lifecycle-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );

const insert = (sql: SqlClient.SqlClient, environmentId: string, url: string) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    yield* sql`
      INSERT INTO jones_peer_environment_links (
        environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
        last_reached_at, last_error, fenced
      ) VALUES (
        ${environmentId}, ${`generation-${environmentId}`}, ${environmentId}, ${JSON.stringify([url])},
        'auto', ${DateTime.formatIso(now)}, ${DateTime.formatIso(DateTime.add(now, { days: 1 }))},
        NULL, NULL, 1
      )
    `;
  });

it.effect(
  "descriptor sharing is in-flight only, normalizes origins, and keeps each identity check",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let gets = 0;
        const origins: Array<string> = [];
        const http = HttpClient.make((request, url) =>
          Effect.gen(function* () {
            gets++;
            origins.push(url.origin);
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            return HttpClientResponse.fromWeb(request, Response.json(target));
          }),
        );
        const context = yield* fixture(http).pipe(Layer.build);
        const links = Context.get(context, PeerLinks.PeerLinks);
        const sql = Context.get(context, SqlClient.SqlClient);
        for (let index = 0; index < 8; index++) {
          yield* insert(sql, `coalesced-${index}`, `https://peer.invalid/path-${index}`);
        }
        const listing = yield* links.list.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Deferred.succeed(release, undefined);
        const results = yield* Fiber.join(listing);
        expect(gets).toBe(1);
        expect(results.map((link) => link.status)).toEqual([
          "reachable",
          ...Array(7).fill("unreachable"),
        ]);
        expect(origins).toEqual(["https://peer.invalid"]);
        // A completed descriptor is never an identity cache, including after a wrong identity.
        yield* links.resolve(EnvironmentId.make("coalesced-0"));
        expect(gets).toBe(2);
        expect(
          (yield* links.resolve(EnvironmentId.make("coalesced-1")).pipe(Effect.flip)).reason,
        ).toBe("unreachable");
        expect(gets).toBe(3);
      }),
    ),
);

it.effect("both old-generation outcome writes are ignored after replacement or unlink", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const http = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(target))),
      );
      const context = yield* fixture(http).pipe(Layer.build);
      const links = Context.get(context, PeerLinks.PeerLinks);
      const sql = Context.get(context, SqlClient.SqlClient);
      const environmentId = target.environmentId;
      yield* insert(sql, environmentId, "https://peer.invalid");
      const resolved = yield* links.resolve(environmentId);
      expect(yield* links.currentGeneration(environmentId)).toEqual(
        Option.some(resolved.generation),
      );
      yield* sql`UPDATE jones_peer_environment_links SET secret_name = 'replacement', last_error = 'current failure', last_reached_at = NULL`;
      yield* links.recordOutcome(environmentId, resolved.generation, { error: null });
      yield* links.recordOutcome(environmentId, resolved.generation, { error: "obsolete failure" });
      const [row] = yield* sql<{
        last_error: string | null;
        last_reached_at: string | null;
      }>`SELECT last_error, last_reached_at FROM jones_peer_environment_links`;
      expect(row).toEqual({ last_error: "current failure", last_reached_at: null });
      yield* links.recordOutcome(environmentId, "replacement", { error: null });
      expect(Option.getOrThrow(yield* links.get(environmentId)).lastError).toBeNull();
      yield* sql`DELETE FROM jones_peer_environment_links WHERE environment_id = ${environmentId}`;
      yield* links.recordOutcome(environmentId, "replacement", { error: "after unlink" });
      expect(yield* links.currentGeneration(environmentId)).toEqual(Option.none());
    }),
  ),
);

it.effect("read-only sharing cancels only after its final waiter and then opens a fresh read", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const reads = yield* InFlight.make<string, never>({ cancelWhenUnused: true });
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      let opens = 0;
      const open = Effect.gen(function* () {
        opens++;
        yield* Deferred.succeed(started, undefined);
        return yield* Effect.never;
      }).pipe(
        Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid)),
      );
      const first = yield* reads.run("origin", open).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const second = yield* reads.run("origin", open).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(first);
      expect(opens).toBe(1);
      expect(yield* Deferred.isDone(interrupted)).toBe(false);
      yield* Fiber.interrupt(second);
      yield* Deferred.await(interrupted);
      expect(
        yield* reads.run(
          "origin",
          Effect.sync(() => {
            opens++;
            return "fresh";
          }),
        ),
      ).toBe("fresh");
      expect(opens).toBe(2);
    }),
  ),
);

/* oxlint-enable t3code/no-mock-soup-in-tests */

describe("Peer status", () => {
  const source = descriptorOf("source", "Source");
  const target = descriptorOf("target", "Target");
  const id = target.environmentId;

  it.effect(
    "only listings reuse recent success, and failed calls, expiry and relinks invalidate it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const peer = yield* servePeer(target, Layer.empty);
          const context = yield* Layer.build(layerLinkingEnvironment(source));
          const links = Context.get(context, PeerLinks.PeerLinks);
          const sql = Context.get(context, SqlClient.SqlClient);
          yield* linkTo(links, peer);
          const generation = Option.getOrThrow(yield* links.currentGeneration(id));
          yield* Ref.set(peer.probes, 0);
          const status = links.list.pipe(Effect.map((rows) => rows[0]?.status));
          expect(yield* Effect.all([status, status], { concurrency: "unbounded" })).toEqual([
            "reachable",
            "reachable",
          ]);
          yield* TestClock.adjust("2 seconds");
          expect(yield* status).toBe("reachable");
          expect(yield* Ref.get(peer.probes)).toBe(1);
          yield* TestClock.adjust("1 second");
          expect(yield* status).toBe("reachable");
          expect(yield* Ref.get(peer.probes)).toBe(2);

          yield* Ref.set(peer.descriptor, source);
          expect((yield* links.resolve(id).pipe(Effect.flip)).reason).toBe("unreachable");
          expect(yield* status).toBe("unreachable");
          yield* Ref.set(peer.descriptor, target);
          expect(yield* status).toBe("reachable");
          yield* links.recordOutcome(id, generation, { error: "lost connection" });
          yield* Ref.set(peer.descriptor, source);
          expect(yield* status).toBe("unreachable");
          yield* Ref.set(peer.descriptor, target);
          expect(yield* status).toBe("reachable");
          yield* linkTo(links, peer);
          yield* Ref.set(peer.descriptor, source);
          expect(yield* status).toBe("unreachable");
          yield* Ref.set(peer.descriptor, target);
          expect(yield* status).toBe("reachable");
          yield* sql`UPDATE jones_peer_environment_links SET expires_at = linked_at, last_reached_at = NULL`;
          expect(yield* status).toBe("expired");
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("a late listing cannot publish a healthy result over a call failure", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const hold = yield* Ref.make(false);
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const gate = HttpRouter.middleware(
          (request) =>
            Effect.gen(function* () {
              if (yield* Ref.get(hold)) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return yield* request;
            }),
          { global: true },
        );
        const peer = yield* servePeer(target, gate);
        const context = yield* Layer.build(layerLinkingEnvironment(source));
        const links = Context.get(context, PeerLinks.PeerLinks);
        yield* linkTo(links, peer);
        const generation = Option.getOrThrow(yield* links.currentGeneration(id));
        yield* Ref.set(hold, true);
        const pending = yield* links.list.pipe(Effect.forkScoped);
        yield* Deferred.await(entered);
        yield* links.recordOutcome(id, generation, { error: "offline" });
        yield* Deferred.succeed(release, undefined);
        expect((yield* Fiber.join(pending))[0]?.status).toBe("unreachable");
        yield* Ref.set(peer.descriptor, source);
        expect((yield* links.list)[0]?.status).toBe("unreachable");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("rechecks the winning route and falls back on mismatch or a silent winner", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Count the initial race's losing probe before resetting the counter for the next resolve.
        const alternateProbed = yield* Deferred.make<void>();
        const linked = yield* Ref.make(false);
        const waitForAlternate = HttpRouter.middleware(
          (request) =>
            Effect.gen(function* () {
              if (yield* Ref.get(linked)) yield* Deferred.await(alternateProbed);
              return yield* request;
            }),
          { global: true },
        );
        const signalProbe = HttpRouter.middleware(
          (request) => request.pipe(Effect.tap(() => Deferred.succeed(alternateProbed, undefined))),
          { global: true },
        );
        const first = yield* servePeer(target, waitForAlternate);
        const otherServer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
        const second = yield* servePeer(source, signalProbe).pipe(
          Effect.provideContext(otherServer),
        );
        const links = Context.get(
          yield* Layer.build(layerLinkingEnvironment(source)),
          PeerLinks.PeerLinks,
        );
        const pairing = yield* first.auth.issuePairingCredential();
        yield* links.link({
          url: first.url,
          alternateUrls: [second.url],
          pairingCode: pairing.credential,
          access: "auto",
        });
        yield* Ref.set(linked, true);
        expect((yield* links.resolve(id)).url).toBe(first.url);
        yield* Ref.set(second.probes, 0);
        expect((yield* links.resolve(id)).url).toBe(first.url);
        expect(yield* Ref.get(second.probes)).toBe(0);
        yield* Ref.set(first.descriptor, source);
        yield* Ref.set(second.descriptor, target);
        expect((yield* links.resolve(id)).url).toBe(second.url);
        yield* Ref.set(first.descriptor, target);
        yield* Ref.set(second.asleep, true);
        const listing = yield* links.list.pipe(Effect.forkScoped);
        yield* Queue.take(second.unanswered);
        yield* TestClock.adjust("250 millis");
        expect((yield* Fiber.join(listing))[0]?.status).toBe("reachable");
        expect((yield* links.resolve(id)).url).toBe(first.url);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("reads generations on a reader except inside a writer transaction", () =>
    Effect.gen(function* () {
      const context = yield* Layer.build(
        layerLinkingEnvironment(source, ServerSecretStore.layer, layerReaderDatabase),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const sql = Context.get(context, SqlClient.SqlClient);
      const { trace, queries } = traceSqlRouting();
      expect(yield* links.currentGeneration(id).pipe(trace)).toEqual(Option.none());
      expect(queries.find(({ query }) => query.includes("SELECT secret_name"))?.connection).toBe(
        "reader",
      );
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO jones_peer_environment_links (environment_id, secret_name, label, urls_json, access, linked_at, expires_at, fenced)
          VALUES (${id}, 'pending', 'Target', '[]', 'auto', '2026-01-01', '2027-01-01', 1)`;
          expect(yield* links.currentGeneration(id)).toEqual(Option.some("pending"));
        }),
      );
    }),
  );

  it.effect(
    "steady successes skip writer work and mirror wakes while recovery is immediate and generation fenced",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const peer = yield* servePeer(target, Layer.empty);
          const context = yield* Layer.build(
            layerLinkingEnvironment(source).pipe(Layer.provideMerge(HistoryMirrorSignals.layer)),
          );
          const links = Context.get(context, PeerLinks.PeerLinks);
          const { queue } = Context.get(context, HistoryMirrorSignals.HistoryMirrorSignals);
          yield* linkTo(links, peer);
          const generation = Option.getOrThrow(yield* links.currentGeneration(id));
          const success = links.recordOutcome(id, generation, { error: null });
          const failure = links.recordOutcome(id, generation, { error: "offline" });
          const { trace, queries } = traceSqlRouting();
          yield* success.pipe(trace);
          expect(queries.filter(({ query }) => query.includes("UPDATE"))).toHaveLength(0);
          yield* TestClock.adjust("1 minute");
          yield* success.pipe(trace);
          const reached = DateTime.formatIso(yield* DateTime.now);
          yield* TestClock.adjust("1 second");
          yield* success.pipe(trace);
          expect(queries.filter(({ query }) => query.includes("UPDATE"))).toHaveLength(1);
          expect(yield* Queue.size(queue)).toBe(1);
          expect(DateTime.formatIso(Option.getOrThrow(yield* links.get(id)).lastReachedAt!)).toBe(
            reached,
          );
          yield* failure;
          expect(Option.getOrThrow(yield* links.get(id)).lastError).toBe("offline");
          yield* success;
          expect(Option.getOrThrow(yield* links.get(id)).lastError).toBeNull();
          expect(yield* Queue.size(queue)).toBe(2);
          yield* TestClock.adjust("1 minute");
          yield* Effect.all([success, success], { concurrency: "unbounded" });
          expect(yield* Queue.size(queue)).toBe(3);
          // A queued error must retire the checkpoint that committed while it waited.
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holdError: Statement.Transformer = (statement) =>
            statement.compile()[0].includes("SET last_error")
              ? Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(statement),
                )
              : Effect.succeed(statement);
          const delayed = yield* failure.pipe(
            Effect.provideService(Statement.CurrentTransformer, holdError),
            Effect.forkScoped,
          );
          yield* Deferred.await(entered);
          yield* TestClock.adjust("1 minute");
          yield* success;
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(delayed);
          expect(Option.getOrThrow(yield* links.get(id)).lastError).toBe("offline");
          yield* success;
          expect(Option.getOrThrow(yield* links.get(id)).lastError).toBeNull();
          expect(yield* Queue.size(queue)).toBe(5);
          yield* linkTo(links, peer);
          yield* TestClock.adjust("1 minute");
          yield* success;
          expect(yield* Queue.size(queue)).toBe(5);
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );
});
