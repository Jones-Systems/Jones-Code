// oxlint-disable effecttsgo/node-builtin-import -- Each fixture owns and closes its loopback HTTP server.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { expect } from "vite-plus/test";

import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../../backend/DesktopLocalEnvironmentAuth.ts";
import { jonesPrimaryNativeInstallPreparation } from "../updates/jonesNativePreparation.ts";
import { prepareLocalBackendsForQuit } from "../updates/jonesQuitPreparation.ts";

/**
 * Models the server rule that makes a second desktop session dangerous: every desktop-bootstrap
 * exchange revokes the desktop sessions issued before it.
 */
interface FakeBackend {
  readonly listener: string;
  readonly active: Set<string>;
  readonly exchanges: () => number;
  readonly requests: Array<{ readonly path: string; readonly authorization?: string }>;
  sessionStatus: number;
}

const descriptor = {
  policy: "desktop-managed-local",
  bootstrapMethods: ["desktop-bootstrap"],
  sessionMethods: ["bearer-access-token"],
  sessionCookieName: "t3_session",
};

const withFakeBackend = <A, E, R>(body: (backend: FakeBackend) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      let issued = 0;
      const backend: FakeBackend = {
        listener: "",
        active: new Set(),
        exchanges: () => issued,
        requests: [],
        sessionStatus: 200,
      };
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeHttp.createServer((request, response) => {
            request.resume();
            request.on("end", () => {
              const path = request.url ?? "";
              const authorization = request.headers.authorization;
              backend.requests.push({ path, ...(authorization ? { authorization } : {}) });
              const bearer = authorization?.replace(/^Bearer /, "");
              const reply = (status: number, body: unknown) => {
                response.statusCode = status;
                response.setHeader("content-type", "application/json");
                response.end(JSON.stringify(body));
              };
              if (path === "/oauth/token") {
                issued += 1;
                const token = `desktop-session-${issued}`;
                backend.active.clear();
                backend.active.add(token);
                return reply(200, {
                  access_token: token,
                  issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
                  token_type: "Bearer",
                  expires_in: 2_592_000,
                  scope: "orchestration:operate",
                });
              }
              if (path === "/api/auth/session") {
                if (backend.sessionStatus !== 200) return reply(backend.sessionStatus, {});
                return reply(
                  200,
                  bearer !== undefined && backend.active.has(bearer)
                    ? {
                        authenticated: true,
                        auth: descriptor,
                        sessionMethod: "bearer-access-token",
                      }
                    : { authenticated: false, auth: descriptor },
                );
              }
              if (bearer === undefined || !backend.active.has(bearer)) return reply(401, {});
              if (path === "/api/jones-updates/prepare-native") {
                return reply(200, { phase: "blocked", message: "A thread is running." });
              }
              if (path === "/api/jones-updates/prepare-quit") {
                return reply(200, { prepared: true, threadCount: 1 });
              }
              return reply(404, {});
            });
          }),
        ),
        (server) =>
          Effect.callback<void>((resume) => {
            server.close(() => resume(Effect.void));
            server.closeAllConnections();
          }),
      );
      yield* Effect.callback<void>((resume) => {
        server.once("error", (error) => resume(Effect.die(error)));
        server.listen(0, "127.0.0.1", () => resume(Effect.void));
      });
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("Missing fixture listener.");
      return yield* body({ ...backend, listener: `http://127.0.0.1:${address.port}` });
    }),
  );

function primaryInstance(listener: string): DesktopBackendPool.DesktopBackendInstance {
  return {
    id: DesktopBackendPool.PRIMARY_INSTANCE_ID,
    label: Effect.succeed("primary"),
    start: Effect.void,
    stop: () => Effect.void,
    snapshot: Effect.succeed({
      desiredRunning: true,
      ready: true,
      activePid: Option.none(),
      restartAttempt: 0,
      restartScheduled: false,
    }),
    currentConfig: Effect.succeedSome({
      executablePath: "/fixture/electron",
      entryPath: "/fixture/server.mjs",
      args: [],
      cwd: "/fixture",
      env: {},
      extendEnv: false,
      bootstrap: {
        mode: "desktop",
        noBrowser: true,
        port: 3773,
        t3Home: "/fixture",
        host: "127.0.0.1",
        desktopBootstrapToken: "fixture-bootstrap",
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      },
      bootstrapDelivery: "stdin",
      httpBaseUrl: new URL(listener),
      captureOutput: false,
      preflightFailure: Option.none(),
    }),
    waitForReady: () => Effect.succeed(true),
  };
}

const layerDesktop = (instance: DesktopBackendPool.DesktopBackendInstance) =>
  DesktopLocalEnvironmentAuth.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        DesktopBackendPool.layerTest([instance]),
        NodeHttpClient.layerUndici,
        NodeCrypto.layerMac,
      ),
    ),
  );

const active = {
  protocol: 1,
  owner: "desktop",
  generation: "previous",
  transactionId: "bootstrap",
  home: "/fixture",
  databasePath: "/fixture/userdata/statev2.sqlite",
  profile: "/fixture/profile",
  environmentId: "fixture-environment",
  appPath: "/fixture/Jones.app",
  executablePath: "/fixture/Jones.app/Jones",
  version: "1.0.0",
  sourceSha: "c".repeat(40),
  sourceTree: "d".repeat(40),
} as const;

it.live("re-exchanges when the cached session was revoked", () =>
  withFakeBackend((backend) =>
    Effect.gen(function* () {
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
      const first = yield* auth.getCurrentBearerToken;
      expect(backend.active.has(first)).toBe(true);
      // "Revoke other sessions" from another device, or the 30-day expiry.
      backend.active.clear();
      const second = yield* auth.getCurrentBearerToken;
      expect(second).not.toBe(first);
      expect(backend.active.has(second)).toBe(true);
      expect(yield* auth.getBearerToken).toBe(second);
      expect(backend.exchanges()).toBe(2);
    }).pipe(Effect.provide(layerDesktop(primaryInstance(backend.listener)))),
  ),
);

it.live("keeps the cached session when the backend cannot answer the check", () =>
  withFakeBackend((backend) =>
    Effect.gen(function* () {
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
      const first = yield* auth.getCurrentBearerToken;
      backend.sessionStatus = 503;
      expect(yield* auth.getCurrentBearerToken).toBe(first);
      expect(backend.exchanges()).toBe(1);
    }).pipe(Effect.provide(layerDesktop(primaryInstance(backend.listener)))),
  ),
);

it.live("a blocked install preparation leaves the renderer's bearer valid", () =>
  withFakeBackend((backend) =>
    Effect.gen(function* () {
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
      const pool = yield* DesktopBackendPool.DesktopBackendPool;
      const renderer = yield* auth.getCurrentBearerToken;
      // The exact closure DesktopUpdates hands the Jones controller as `prepareNative`.
      const prepareNative = jonesPrimaryNativeInstallPreparation({
        pool,
        localAuth: Option.some(auth),
      });
      const state = yield* Effect.promise(() =>
        prepareNative("a".repeat(64), "b".repeat(64), active),
      );
      expect(backend.requests).toContainEqual({
        path: "/api/jones-updates/prepare-native",
        authorization: `Bearer ${renderer}`,
      });
      expect(state.phase).toBe("blocked");
      expect(backend.active.has(renderer)).toBe(true);
      expect(backend.exchanges()).toBe(1);
    }).pipe(Effect.provide(layerDesktop(primaryInstance(backend.listener)))),
  ),
);

it.live("feature-flag restart preparation keeps the local session", () =>
  withFakeBackend((backend) => {
    const instance = primaryInstance(backend.listener);
    return Effect.gen(function* () {
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
      const renderer = yield* auth.getCurrentBearerToken;
      // DesktopApp's feature-flag restart prepares only the backend it restarts: the primary.
      yield* prepareLocalBackendsForQuit();
      expect(backend.requests).toContainEqual({
        path: "/api/jones-updates/prepare-quit",
        authorization: `Bearer ${renderer}`,
      });
      expect(backend.active.has(renderer)).toBe(true);
      expect(backend.exchanges()).toBe(1);
    }).pipe(Effect.provide(layerDesktop(instance)));
  }),
);
