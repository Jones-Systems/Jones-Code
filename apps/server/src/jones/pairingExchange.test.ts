import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { isSignedInPerson } from "./ingressProvenance/principal.ts";
import { readerPoolOptions } from "./serverParallelism/persistenceOptions.ts";

const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "jones-pairing-exchange-" });
const layerWithPersistence = <E, R>(persistence: Layer.Layer<SqlClient.SqlClient, E, R>) =>
  EnvironmentAuth.layer.pipe(
    Layer.provideMerge(persistence),
    Layer.provideMerge(Layer.merge(ManagedPolicy.layerTest(), ServerSecretStore.layer)),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
const layer = layerWithPersistence(SqlitePersistence.layerMemory);
const layerWithReader = layerWithPersistence(
  Layer.unwrap(
    Effect.map(ServerConfig.ServerConfig, ({ dbPath }) =>
      SqlitePersistence.layerFromPath(dbPath, readerPoolOptions(2)),
    ),
  ),
);

const client = { deviceType: "desktop" } as const;
const proofKeyThumbprint = "synthetic-connect-proof-key";

const exchangeWith = (
  auth: EnvironmentAuth.EnvironmentAuth["Service"],
  credential: string,
  method: "browser" | "bearer" | "dpop",
) =>
  method === "browser"
    ? auth
        .createBrowserSession(credential, client)
        .pipe(Effect.map((result) => result.sessionToken))
    : auth
        .exchangeBootstrapCredentialForAccessToken(
          credential,
          undefined,
          client,
          method === "dpop" ? { proofKeyThumbprint } : undefined,
        )
        .pipe(Effect.map((result) => result.access_token));

it.effect("publishes a replaced browser session only when the SQLite reader sees the commit", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const sql = yield* SqlClient.SqlClient;
    const previous = yield* sessions.issue({ client });
    const grant = yield* auth.createPairingLink();
    const exchangeFinished = yield* Deferred.make<void>();
    const allowCommit = yield* Deferred.make<void>();
    const pullChange = yield* Stream.toPull(sessions.streamChanges.pipe(Stream.rechunk(1)));
    const firstChange = yield* pullChange.pipe(Effect.forkChild({ startImmediately: true }));
    const exchange = yield* sql
      .withTransaction(
        auth.createBrowserSession(grant.credential, client, previous.token).pipe(
          Effect.tap(() => Deferred.succeed(exchangeFinished, undefined)),
          Effect.tap(() => Deferred.await(allowCommit)),
        ),
      )
      .pipe(Effect.forkChild({ startImmediately: true }));

    yield* Deferred.await(exchangeFinished).pipe(
      Effect.raceFirst(Fiber.join(exchange).pipe(Effect.asVoid)),
    );
    // This read runs outside the writer transaction, through the same reader as socket auth.
    expect((yield* sessions.verify(previous.token)).sessionId).toBe(previous.sessionId);
    expect(firstChange.pollUnsafe()).toBeUndefined();
    yield* Deferred.succeed(allowCommit, undefined);

    expect(yield* Fiber.join(firstChange)).toEqual([
      { type: "clientRemoved", sessionId: previous.sessionId },
    ]);
    expect(yield* Effect.flip(sessions.verify(previous.token))).toMatchObject({
      _tag: "SessionTokenRevokedError",
    });
    const replacement = yield* sessions.verify((yield* Fiber.join(exchange)).sessionToken);
    expect(yield* pullChange).toEqual([
      expect.objectContaining({
        type: "clientUpserted",
        clientSession: expect.objectContaining({ sessionId: replacement.sessionId }),
      }),
    ]);
  }).pipe(Effect.provide(layerWithReader)),
);

it.effect(
  "discards browser re-pair session changes when the enclosing transaction rolls back",
  () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const previous = yield* sessions.issue({ client });
      // The connect's presence update is published after markConnected returns.
      const connected = yield* sessions.streamChanges.pipe(
        Stream.filter(
          (change) =>
            change.type === "clientUpserted" &&
            change.clientSession.sessionId === previous.sessionId &&
            change.clientSession.connected,
        ),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* sessions.markConnected(previous.sessionId);
      yield* Fiber.join(connected);
      const grant = yield* auth.createPairingLink();
      const pullChanges = yield* Stream.toPull(sessions.streamChanges);
      const firstChanges = yield* pullChanges.pipe(Effect.forkChild({ startImmediately: true }));

      const rollback = "synthetic rollback after session replacement";
      expect(
        yield* sql
          .withTransaction(
            auth
              .createBrowserSession(grant.credential, client, previous.token)
              .pipe(Effect.andThen(Effect.fail(rollback))),
          )
          .pipe(Effect.flip),
      ).toBe(rollback);
      expect((yield* sessions.verify(previous.token)).sessionId).toBe(previous.sessionId);
      const standalone = yield* sessions.issue({ client });
      expect(yield* Fiber.join(firstChanges)).toEqual([
        expect.objectContaining({
          type: "clientUpserted",
          clientSession: expect.objectContaining({ sessionId: standalone.sessionId }),
        }),
      ]);
      expect(yield* sessions.listActive()).toContainEqual(
        expect.objectContaining({ sessionId: previous.sessionId, connected: true }),
      );
    }).pipe(Effect.provide(layerWithReader)),
);

it.effect.each(["browser", "bearer", "dpop"] as const)(
  "retries %s pairing after a failed session write, then consumes the grant",
  (method) =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const grant =
        method === "dpop"
          ? yield* auth.issueConnectCredential({ proofKeyThumbprint, requireApproval: false })
          : yield* auth.createPairingLink();
      const exchange = exchangeWith(auth, grant.credential, method);

      yield* sql`CREATE TEMP TRIGGER fail_session_insert BEFORE INSERT ON auth_sessions
      BEGIN SELECT RAISE(ABORT, 'synthetic session write failure'); END`;
      expect((yield* Effect.flip(exchange))._tag).toBe(
        method === "browser"
          ? "ServerAuthAuthenticatedSessionIssueError"
          : "ServerAuthAuthenticatedAccessTokenIssueError",
      );
      expect(yield* auth.listSessions()).toEqual([]);
      expect(yield* auth.listConnectDevices()).toEqual([]);
      expect(yield* auth.listPairingLinks()).toHaveLength(1);
      yield* sql`DROP TRIGGER fail_session_insert`;

      const token = yield* exchange;
      expect((yield* sessions.verify(token)).method).toBe(
        method === "browser"
          ? "browser-session-cookie"
          : method === "bearer"
            ? "bearer-access-token"
            : "dpop-access-token",
      );
      expect((yield* Effect.flip(exchange))._tag).toBe("ServerAuthInvalidCredentialError");
      expect(yield* auth.listPairingLinks()).toEqual([]);
    }).pipe(Effect.provide(layer)),
);

it.effect("retries a Connect exchange after a failed trust write", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sql = yield* SqlClient.SqlClient;
    const grant = yield* auth.issueConnectCredential({
      proofKeyThumbprint,
      requireApproval: false,
    });
    const exchange = exchangeWith(auth, grant.credential, "dpop");

    yield* sql`CREATE TEMP TRIGGER fail_device_trust BEFORE INSERT ON auth_connect_devices
      BEGIN SELECT RAISE(ABORT, 'synthetic device trust failure'); END`;
    expect((yield* Effect.flip(exchange))._tag).toBe("ServerAuthConnectDevicesError");
    expect(yield* auth.listSessions()).toEqual([]);
    expect(yield* auth.listConnectDevices()).toEqual([]);
    yield* sql`DROP TRIGGER fail_device_trust`;

    yield* exchange;
    expect(yield* auth.listSessions()).toHaveLength(1);
    expect(yield* auth.listConnectDevices()).toHaveLength(1);
    expect((yield* Effect.flip(exchange))._tag).toBe("ServerAuthInvalidCredentialError");
  }).pipe(Effect.provide(layer)),
);

it.effect("rolls back a Connect exchange when SQLite rejects the commit", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const sql = yield* SqlClient.SqlClient;
    const grant = yield* auth.issueConnectCredential({
      proofKeyThumbprint,
      requireApproval: false,
    });
    const exchange = exchangeWith(auth, grant.credential, "dpop");

    yield* sql`PRAGMA foreign_keys = ON`;
    yield* sql`CREATE TEMP TABLE pairing_parent (id INTEGER PRIMARY KEY)`;
    yield* sql`CREATE TEMP TABLE pairing_child (
      parent_id INTEGER REFERENCES pairing_parent(id) DEFERRABLE INITIALLY DEFERRED
    )`;
    yield* sql`CREATE TEMP TRIGGER fail_session_commit AFTER INSERT ON auth_sessions
      BEGIN INSERT INTO pairing_child (parent_id) VALUES (1); END`;
    expect((yield* Effect.flip(exchange))._tag).toBe(
      "ServerAuthAuthenticatedAccessTokenIssueError",
    );
    expect(yield* auth.listSessions()).toEqual([]);
    expect(yield* auth.listConnectDevices()).toEqual([]);
    yield* sql`DROP TRIGGER fail_session_commit`;

    expect((yield* sessions.verify(yield* exchange)).proofKeyThumbprint).toBe(proofKeyThumbprint);
    expect((yield* Effect.flip(exchange))._tag).toBe("ServerAuthInvalidCredentialError");
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  ["browser", "browser"],
  ["bearer", "bearer"],
  ["browser", "bearer"],
  ["dpop", "dpop"],
] as const)("allows exactly one concurrent %j exchange", ([first, second]) =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    const issuing = yield* Deferred.make<void>();
    const finishIssuance = yield* Deferred.make<void>();
    const auth = yield* EnvironmentAuth.make.pipe(
      Effect.provideService(SessionStore.SessionStore, {
        ...sessions,
        issue: (input) =>
          Deferred.succeed(issuing, undefined).pipe(
            Effect.andThen(Deferred.await(finishIssuance)),
            Effect.andThen(sessions.issue(input)),
          ),
      }),
    );
    const grant =
      first === "dpop"
        ? yield* auth.issueConnectCredential({ proofKeyThumbprint, requireApproval: false })
        : yield* auth.createPairingLink();
    const firstExchange = yield* exchangeWith(auth, grant.credential, first).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.await(issuing);
    const secondExchange = yield* exchangeWith(auth, grant.credential, second).pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.succeed(finishIssuance, undefined);

    expect(yield* Fiber.join(firstExchange)).toBeTruthy();
    expect((yield* Fiber.join(secondExchange))._tag).toBe("ServerAuthInvalidCredentialError");
    expect(yield* auth.listSessions()).toHaveLength(1);
    expect(yield* auth.listPairingLinks()).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["browser", "bearer"] as const)(
  "issues no %s session to an exchange overtaken by revoke all others",
  (method) =>
    Effect.gen(function* () {
      const grants = yield* PairingGrantStore.PairingGrantStore;
      const revoking = yield* Deferred.make<void>();
      const finishRevocation = yield* Deferred.make<void>();
      const auth = yield* EnvironmentAuth.make.pipe(
        Effect.provideService(PairingGrantStore.PairingGrantStore, {
          ...grants,
          revokeConnectDevicesExcept: (keep) =>
            Deferred.succeed(revoking, undefined).pipe(
              Effect.andThen(Deferred.await(finishRevocation)),
              Effect.andThen(grants.revokeConnectDevicesExcept(keep)),
            ),
        }),
      );
      const owner = yield* auth.issueSession();
      const grant = yield* auth.createPairingLink();
      const revocation = yield* auth
        .revokeOtherClientSessions(owner.sessionId)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(revoking);
      const exchange = yield* exchangeWith(auth, grant.credential, method).pipe(
        Effect.flip,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(finishRevocation, undefined);
      yield* Fiber.join(revocation);

      expect((yield* Fiber.join(exchange))._tag).toBe("ServerAuthInvalidCredentialError");
      expect((yield* auth.listSessions()).map((session) => session.sessionId)).toEqual([
        owner.sessionId,
      ]);
      expect(yield* auth.listPairingLinks()).toEqual([]);
      expect((yield* exchangeWith(auth, grant.credential, method).pipe(Effect.flip))._tag).toBe(
        "ServerAuthInvalidCredentialError",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["expiry", "revocation"] as const)(
  "rejects retries after %s of a grant with a failed exchange",
  (end) =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const sql = yield* SqlClient.SqlClient;
      const grant = yield* auth.createPairingLink({ ttl: Duration.minutes(1) });
      const exchange = exchangeWith(auth, grant.credential, "browser");

      yield* sql`CREATE TEMP TRIGGER fail_session_insert BEFORE INSERT ON auth_sessions
        BEGIN SELECT RAISE(ABORT, 'synthetic session write failure'); END`;
      expect((yield* Effect.flip(exchange))._tag).toBe("ServerAuthAuthenticatedSessionIssueError");
      yield* sql`DROP TRIGGER fail_session_insert`;
      if (end === "expiry") {
        yield* TestClock.adjust("1 minute");
      } else {
        expect(yield* auth.revokePairingLink(grant.id)).toBe(true);
      }

      expect((yield* Effect.flip(exchange))._tag).toBe("ServerAuthInvalidCredentialError");
      expect(yield* auth.listSessions()).toEqual([]);
    }).pipe(Effect.provide(layer)),
);

it.effect("tells a person who opened a startup link from a command line that names the link", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const openStartupLink = Effect.fn("PairingExchangeTest.openStartupLink")(function* (
      method: "browser" | "bearer" | "dpop",
    ) {
      const { credential } = yield* auth.issueStartupPairingCredential();
      return yield* sessions.verify(yield* exchangeWith(auth, credential, method));
    });
    const browser = yield* openStartupLink("browser");
    expect(browser.subject).toBe(EnvironmentAuth.INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT);
    expect(isSignedInPerson(browser)).toBe(true);
    expect(isSignedInPerson(yield* openStartupLink("dpop"))).toBe(true);

    // `t3 auth session issue --subject` can name the startup link, and its token looks like this one.
    const commandLine = yield* auth.issueSession({ subject: browser.subject });
    expect(isSignedInPerson(yield* sessions.verify(commandLine.token))).toBe(false);
    expect(isSignedInPerson(yield* openStartupLink("bearer"))).toBe(false);
  }).pipe(Effect.provide(layer)),
);
