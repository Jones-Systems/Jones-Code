// A socket's connection bookkeeping against a real on-disk store, whose single SQLite writer
// these tests hold to reproduce the contention that stalled /ws upgrades.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { makeConnectionBookkeeping } from "./connectionBookkeeping.ts";

const layerServerConfig = (overrides: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      return { ...(yield* ServerConfig.ServerConfig), ...overrides };
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-connection-bookkeeping-" })),
  );

/** Runs `body` against a SessionStore on a file database: one writer worker and a reader. */
const withDiskStore = <A, E>(
  body: Effect.Effect<A, E, SessionStore.SessionStore | SqlClient.SqlClient | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connection-bookkeeping-" });
    const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {
      baseDirIsExplicit: true,
    });
    yield* ServerConfig.ensureServerDirectories(paths);
    const layer = SessionStore.layer.pipe(
      Layer.provideMerge(SqlitePersistence.layerFromPath(paths.dbPath)),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("connection-bookkeeping-test")),
        }),
      ),
      Layer.provide(layerServerConfig({ ...paths, baseDir })),
    );
    return yield* body.pipe(Effect.provide(layer));
  }).pipe(Effect.scoped);

/** Holds the SQLite writer in an open transaction until the returned effect releases it. */
const holdWriter = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const held = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const holder = yield* sql
    .withTransaction(
      Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
    )
    .pipe(Effect.forkScoped);
  yield* Deferred.await(held);
  return Deferred.succeed(release, undefined).pipe(Effect.andThen(Fiber.join(holder)));
});

/**
 * Issues a session while recording every change published after it. Waiting for the session's
 * own issue event proves the subscription is live before the test publishes anything else.
 */
const issueObserved = (subject: string) =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    const changes = yield* Queue.unbounded<SessionStore.SessionCredentialChange>();
    yield* sessions.streamChanges.pipe(
      Stream.runForEach((change) => Queue.offer(changes, change)),
      Effect.forkScoped({ startImmediately: true }),
    );
    const issued = yield* sessions.issue({ subject, method: "bearer-access-token" });
    const next = nextChange(changes, issued.sessionId);
    const created = yield* next;
    assert.strictEqual(created.type, "clientUpserted");
    return { sessionId: issued.sessionId, next, changes };
  });

const changeSessionId = (change: SessionStore.SessionCredentialChange) =>
  change.type === "clientUpserted" ? change.clientSession.sessionId : change.sessionId;

const nextChange = (
  changes: Queue.Queue<SessionStore.SessionCredentialChange>,
  sessionId: AuthSessionId,
) =>
  Effect.gen(function* () {
    while (true) {
      const change = yield* Queue.take(changes);
      if (changeSessionId(change) === sessionId) return change;
    }
  });

const pendingChangeFor = (
  changes: Queue.Queue<SessionStore.SessionCredentialChange>,
  sessionId: AuthSessionId,
) =>
  Effect.map(Queue.clear(changes), (drained) =>
    drained.some((change) => changeSessionId(change) === sessionId),
  );

const listed = (sessionId: AuthSessionId) =>
  Effect.gen(function* () {
    const active = yield* (yield* SessionStore.SessionStore)
      .listActive()
      .pipe(Effect.timeout("5 seconds"));
    return active.find((session) => session.sessionId === sessionId);
  });

const upserted = (change: SessionStore.SessionCredentialChange) => {
  assert.strictEqual(change.type, "clientUpserted");
  if (change.type !== "clientUpserted") throw new Error("unreachable");
  return change.clientSession;
};

describe("makeConnectionBookkeeping", () => {
  const first = AuthSessionId.make("bookkeeping-first");
  const second = AuthSessionId.make("bookkeeping-second");

  it.effect("waits only for a session's unfinished runs and forgets finished ones", () =>
    Effect.gen(function* () {
      const bookkeeping = yield* makeConnectionBookkeeping;
      const finishFirst = yield* Deferred.make<void>();
      yield* bookkeeping.start(first, Deferred.await(finishFirst));
      yield* bookkeeping.start(second, Effect.void);

      yield* bookkeeping.settle(second);
      assert.strictEqual(bookkeeping.pendingFor(second), 0);
      assert.strictEqual(bookkeeping.pendingFor(first), 1);

      const settled = yield* bookkeeping
        .settle(first)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      assert.isUndefined(settled.pollUnsafe());
      yield* Deferred.succeed(finishFirst, undefined);
      yield* Fiber.join(settled);
      assert.strictEqual(bookkeeping.pendingFor(first), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("stops unfinished runs with its scope without stranding a settle", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const bookkeeping = yield* makeConnectionBookkeeping.pipe(Scope.provide(scope));
      yield* bookkeeping.start(first, Effect.never);
      const settled = yield* bookkeeping
        .settle(first)
        .pipe(Effect.forkScoped({ startImmediately: true }));

      yield* Scope.close(scope, Exit.void);
      yield* Fiber.join(settled);
      assert.strictEqual(bookkeeping.pendingFor(first), 0);
      // A closed set refuses new runs, which settle as already ended.
      yield* bookkeeping.start(first, Effect.never);
      yield* bookkeeping.settle(first);
      assert.strictEqual(bookkeeping.pendingFor(first), 0);
    }).pipe(Effect.scoped),
  );
});

// Real time: the store's SQLite workers run on their own threads.
it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer), { excludeTestServices: true })(
  "SessionStore connection bookkeeping",
  (it) => {
    describe("while the SQLite writer is busy", () => {
      it.effect("counts the socket and serves presence reads without waiting for the writer", () =>
        withDiskStore(
          Effect.gen(function* () {
            const sessions = yield* SessionStore.SessionStore;
            const { sessionId, next, changes } = yield* issueObserved("busy-writer-connect");
            const release = yield* holdWriter;

            yield* sessions
              .markConnected(sessionId, { surface: "mobile", appVersion: "9.9.9" })
              .pipe(Effect.timeout("5 seconds"));
            assert.isTrue((yield* listed(sessionId))?.connected);
            // Its client hints need the writer, so nothing about the socket is published yet.
            assert.isFalse(yield* pendingChangeFor(changes, sessionId));

            yield* release;
            const connected = upserted(yield* next);
            assert.isTrue(connected.connected);
            assert.isNotNull(connected.lastConnectedAt);
            assert.deepInclude(connected.client, { surface: "mobile", appVersion: "9.9.9" });

            yield* sessions.markDisconnected(sessionId);
            const disconnected = upserted(yield* next);
            assert.isFalse(disconnected.connected);
            assert.deepInclude(disconnected.client, { surface: "mobile", appVersion: "9.9.9" });
            assert.isFalse((yield* listed(sessionId))?.connected);
          }),
        ),
      );

      it.effect("publishes a disconnect only after the connect it follows", () =>
        withDiskStore(
          Effect.gen(function* () {
            const sessions = yield* SessionStore.SessionStore;
            const { sessionId, next, changes } = yield* issueObserved("busy-writer-flap");
            const release = yield* holdWriter;

            yield* sessions
              .markConnected(sessionId, { surface: "desktop" })
              .pipe(Effect.timeout("5 seconds"));
            const disconnect = yield* sessions
              .markDisconnected(sessionId)
              .pipe(Effect.forkScoped({ startImmediately: true }));
            // The connect's bookkeeping is queued behind the writer, and the disconnect waits for it.
            const early = yield* Fiber.join(disconnect).pipe(Effect.timeoutOption("250 millis"));
            assert.isTrue(Option.isNone(early));
            assert.isFalse(yield* pendingChangeFor(changes, sessionId));
            assert.isFalse((yield* listed(sessionId))?.connected);

            yield* release;
            yield* Fiber.join(disconnect);
            // Both publications follow the release, and the last one leaves the session disconnected.
            const afterConnect = upserted(yield* next);
            const afterDisconnect = upserted(yield* next);
            assert.deepInclude(afterConnect.client, { surface: "desktop" });
            assert.isFalse(afterDisconnect.connected);
            assert.isNotNull(afterDisconnect.lastConnectedAt);
            assert.isFalse(yield* pendingChangeFor(changes, sessionId));
          }),
        ),
      );
    });

    it.effect("keeps a session connected until its last concurrent socket closes", () =>
      withDiskStore(
        Effect.gen(function* () {
          const sessions = yield* SessionStore.SessionStore;
          const { sessionId } = yield* issueObserved("concurrent-sockets");

          yield* Effect.all(
            [sessions.markConnected(sessionId, {}), sessions.markConnected(sessionId, {})],
            { concurrency: "unbounded" },
          );
          assert.isTrue((yield* listed(sessionId))?.connected);
          yield* sessions.markDisconnected(sessionId);
          assert.isTrue((yield* listed(sessionId))?.connected);
          yield* sessions.markDisconnected(sessionId);
          const closed = yield* listed(sessionId);
          assert.isFalse(closed?.connected);
          assert.isNotNull(closed?.lastConnectedAt);
        }),
      ),
    );

    it.effect("records nothing for a session revoked before its socket is counted", () =>
      withDiskStore(
        Effect.gen(function* () {
          const sessions = yield* SessionStore.SessionStore;
          const sql = yield* SqlClient.SqlClient;
          const { sessionId, next } = yield* issueObserved("revoked-before-upgrade");
          yield* sessions.revoke(sessionId);
          assert.strictEqual((yield* next).type, "clientRemoved");

          yield* sessions.markConnected(sessionId, { surface: "mobile" });
          yield* sessions.markDisconnected(sessionId);
          // The connect publishes nothing for a revoked session; the disconnect reports its removal.
          assert.deepStrictEqual(yield* next, { type: "clientRemoved", sessionId });
          assert.isUndefined(yield* listed(sessionId));
          assert.deepStrictEqual(
            yield* sql`SELECT session_id FROM jones_auth_session_client_metadata WHERE session_id = ${sessionId}`,
            [],
          );
        }),
      ),
    );
  },
);
