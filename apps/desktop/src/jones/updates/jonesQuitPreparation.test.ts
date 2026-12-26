// oxlint-disable effecttsgo/node-builtin-import -- Each fixture owns and closes its loopback HTTP server.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../../backend/DesktopLocalEnvironmentAuth.ts";
import { prepareAndStopAllPoolInstances } from "../../app/DesktopApp.ts";
import { prepareLocalBackendsForQuit } from "./jonesQuitPreparation.ts";

// The primary backend reuses the desktop's local session; others derive a credential through `Mac`.
const layerTest = (instances: Parameters<typeof DesktopBackendPool.layerTest>[0]) => {
  let cachedToken: string | null = "fixture-local-session";
  const getBearerToken = Effect.sync(() => {
    cachedToken ??= "fixture-local-session";
    return cachedToken;
  });
  return Layer.mergeAll(
    DesktopBackendPool.layerTest(instances),
    NodeCrypto.layerMac,
    Layer.succeed(DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth, {
      getBearerToken,
      forgetBearerToken: (token) =>
        Effect.sync(() => {
          if (cachedToken === token) cachedToken = null;
        }),
      getCurrentBearerToken: getBearerToken,
    }),
  );
};

function makeInstance(input: {
  readonly id: string;
  readonly listener: string;
  readonly ready?: boolean;
  readonly hasConfig?: boolean;
  readonly stop?: DesktopBackendPool.DesktopBackendInstance["stop"];
}): DesktopBackendPool.DesktopBackendInstance {
  return {
    id: DesktopBackendPool.BackendInstanceId(input.id),
    label: Effect.succeed(input.id),
    start: Effect.void,
    stop: input.stop ?? (() => Effect.void),
    snapshot: Effect.succeed({
      desiredRunning: true,
      ready: input.ready ?? true,
      activePid: Option.none(),
      restartAttempt: 0,
      restartScheduled: false,
    }),
    currentConfig: Effect.succeed(
      input.hasConfig === false
        ? Option.none()
        : Option.some({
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
            httpBaseUrl: new URL(input.listener),
            captureOutput: false,
            preflightFailure: Option.none(),
          }),
    ),
    waitForReady: () => Effect.succeed(input.ready ?? true),
  };
}

function withBackend<E, R>(
  status: number,
  body: (listener: string, paths: string[]) => Effect.Effect<void, E, R>,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const paths: string[] = [];
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeHttp.createServer((request, response) => {
            request.resume();
            request.on("end", () => {
              paths.push(request.url ?? "");
              response.setHeader("content-type", "application/json");
              if (request.url === "/oauth/token") {
                response.end(JSON.stringify({ access_token: "fixture-access" }));
              } else {
                response.statusCode = status;
                response.end(JSON.stringify({ prepared: true, threadCount: 1 }));
              }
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
      yield* body(`http://127.0.0.1:${address.port}`, paths);
    }),
  );
}

it.live("prepares every ready owned loopback backend without requiring installer state", () =>
  withBackend(200, (listener, paths) =>
    Effect.gen(function* () {
      const instances = ["primary", "wsl"].map((id) => makeInstance({ id, listener }));
      yield* prepareLocalBackendsForQuit().pipe(Effect.provide(layerTest(instances)));
      expect(paths.filter((path) => path === "/api/jones-updates/prepare-quit")).toHaveLength(2);
      // Only the non-primary backend mints a session; the primary keeps the renderer's.
      expect(paths.filter((path) => path === "/oauth/token")).toHaveLength(1);
    }),
  ),
);

it.live("skips not-ready, unconfigured, non-loopback and non-http instances", () =>
  withBackend(200, (listener, paths) =>
    Effect.gen(function* () {
      const instances = [
        makeInstance({ id: "not-ready", listener, ready: false }),
        makeInstance({ id: "unconfigured", listener, hasConfig: false }),
        makeInstance({ id: "remote", listener: listener.replace("127.0.0.1", "192.0.2.1") }),
        makeInstance({ id: "https", listener: listener.replace("http:", "https:") }),
      ];
      yield* prepareLocalBackendsForQuit().pipe(Effect.provide(layerTest(instances)));
      expect(paths).toEqual([]);
    }),
  ),
);

it.live.each([200, 404, 500])("prepares before stop and still stops after HTTP %s", (status) =>
  withBackend(status, (listener, paths) =>
    Effect.gen(function* () {
      const instance = makeInstance({
        id: "primary",
        listener,
        stop: (options) =>
          Effect.sync(() => {
            expect(options).toBeUndefined();
            expect(paths).toEqual(["/api/jones-updates/prepare-quit"]);
            paths.push("stop");
          }),
      });
      // Exercise the actual app hook in an uninterruptible finalizer.
      yield* Effect.scoped(Effect.addFinalizer(() => prepareAndStopAllPoolInstances())).pipe(
        Effect.provide(layerTest([instance])),
      );
      expect(paths.at(-1)).toBe("stop");
    }),
  ),
);

it.live("tolerates a refused connection and still stops", () =>
  Effect.gen(function* () {
    let listener = "";
    yield* withBackend(200, (value) =>
      Effect.sync(() => {
        listener = value;
      }),
    );
    let stopped = false;
    const instance = makeInstance({
      id: "primary",
      listener,
      stop: () =>
        Effect.sync(() => {
          stopped = true;
        }),
    });
    yield* prepareAndStopAllPoolInstances().pipe(Effect.provide(layerTest([instance])));
    expect(stopped).toBe(true);
  }),
);

it.effect("bounds even an uninterruptible finalizer's preparation wait at three seconds", () =>
  Effect.gen(function* () {
    let stopped = false;
    const instance = makeInstance({
      id: "pending",
      listener: "http://127.0.0.1:3773",
      stop: () =>
        Effect.sync(() => {
          stopped = true;
        }),
    });
    const fiber = yield* Effect.scoped(
      Effect.addFinalizer(() => prepareAndStopAllPoolInstances()),
    ).pipe(Effect.provide(layerTest([{ ...instance, snapshot: Effect.never }])), Effect.forkChild);
    yield* TestClock.adjust("2999 millis");
    expect(stopped).toBe(false);
    yield* TestClock.adjust("1 millis");
    yield* Fiber.join(fiber);
    expect(stopped).toBe(true);
  }),
);
