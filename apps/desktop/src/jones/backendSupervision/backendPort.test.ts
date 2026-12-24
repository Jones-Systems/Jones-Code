/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { assert, it } from "@effect/vitest";
import * as Net from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopConfig from "../../app/DesktopConfig.ts";
import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import * as DesktopNetworkInterfaces from "../../backend/DesktopNetworkInterfaces.ts";
import * as DesktopServerExposure from "../../backend/DesktopServerExposure.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import {
  refreshBackendPort,
  reloadAfterBackendPortChange,
  selectBackendPort,
} from "./backendPort.ts";

const exposureLayer = DesktopServerExposure.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      DesktopConfig.layerTest({ T3CODE_DESKTOP_LAN_HOST: "192.0.2.10" }),
      DesktopManagedPolicy.layerTest(),
      DesktopAppSettings.layerTest({
        ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        serverExposureMode: "network-accessible",
      }),
      Layer.succeed(DesktopNetworkInterfaces.DesktopNetworkInterfaces, {
        read: Effect.succeed({}),
      }),
      Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              description: "Tailscale fixture unavailable",
            }),
          ),
        ),
      ),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unexpected request")),
      ),
    ),
  ),
);

it.effect("republishes exposure and refreshes the renderer when an automatic port changes", () =>
  Effect.gen(function* () {
    let occupiedPort: number | undefined;
    const net = Layer.mock(Net.NetService, {
      canListenOnHost: (port, host) =>
        Effect.sync(() => port !== occupiedPort || host !== "0.0.0.0"),
    });

    yield* Effect.gen(function* () {
      const exposure = yield* DesktopServerExposure.DesktopServerExposure;
      const configuredPort = Option.none<number>();
      const initial = yield* selectBackendPort(configuredPort);
      yield* exposure.configureFromSettings(initial);
      const firstConfig = yield* refreshBackendPort(configuredPort, exposure);
      assert.equal(firstConfig.port, 3773);

      occupiedPort = firstConfig.port;
      const restartedConfig = yield* refreshBackendPort(configuredPort, exposure);
      assert.equal(restartedConfig.port, 3774);
      assert.equal(restartedConfig.httpBaseUrl.origin, "http://127.0.0.1:3774");
      assert.equal(restartedConfig.bindHost, "0.0.0.0");
      assert.equal((yield* exposure.getState).endpointUrl, "http://192.0.2.10:3774");
      const advertised = yield* exposure.getAdvertisedEndpoints;
      assert.deepEqual(
        advertised.map((endpoint) => new URL(endpoint.httpBaseUrl).origin),
        ["http://127.0.0.1:3774", "http://192.0.2.10:3774"],
      );

      // Prefer the replacement once it is published, even if the old port becomes available.
      occupiedPort = undefined;
      assert.equal((yield* refreshBackendPort(configuredPort, exposure)).port, 3774);

      let reloads = 0;
      yield* reloadAfterBackendPortChange({
        initialPort: initial.port,
        readyPorts: Stream.make(firstConfig.port, restartedConfig.port, restartedConfig.port),
        reload: Effect.sync(() => {
          reloads += 1;
        }),
      });
      assert.equal(reloads, 1);
    }).pipe(Effect.provide(Layer.merge(net, exposureLayer)));
  }),
);
