import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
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

const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "jones-pairing-exchange-" });
const layer = EnvironmentAuth.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(Layer.merge(ManagedPolicy.layerTest(), ServerSecretStore.layer)),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provideMerge(configLayer),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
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
