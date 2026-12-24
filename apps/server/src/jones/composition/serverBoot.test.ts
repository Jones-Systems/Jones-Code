/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- The boot check fakes the process edges.
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import type * as WorkerCommand from "../serverCompute/workerCommand.ts";
import { missingBootWorkers } from "./bootWorkers.testkit.ts";

// Builds the real serverStartup.ts root with fakes only at the edges: temporary home and state, a loopback
// listener, a PATH without provider CLIs, loopback-only fetch, and the server-compute child
// command. That command names the server's entry file, which a test runner lacks; children spawn
// on first use, so booting only resolves it.
vi.mock("../serverCompute/workerCommand.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof WorkerCommand>()),
  resolveWorkerCommand: async (): Promise<WorkerCommand.WorkerCommand> => ({
    file: process.execPath,
    args: ["--eval", "process.exit(1)"],
    env: {},
    build: "0".repeat(64),
  }),
}));

// The server reads HOME, PATH and fetch when it uses them, so stubbing before the build suffices.
const isolateProcessEdges = (home: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      vi.stubEnv("HOME", home);
      vi.stubEnv("XDG_CONFIG_HOME", NodePath.join(home, ".config"));
      vi.stubEnv("XDG_DATA_HOME", NodePath.join(home, ".local", "share"));
      vi.stubEnv("XDG_STATE_HOME", NodePath.join(home, ".local", "state"));
      vi.stubEnv("XDG_CACHE_HOME", NodePath.join(home, ".cache"));
      vi.stubEnv("PATH", "/usr/bin:/bin");
      const fetch = globalThis.fetch;
      vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return fetch(input, init);
        return Promise.reject(
          new TypeError(`The boot check refuses network access to ${url.host}`),
        );
      });
    }),
    () =>
      Effect.sync(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
      }),
  );

describe("server composition root", () => {
  it.live("starts every declared Jones boot worker", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* isolateProcessEdges(
        yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "jones-boot-home-" })),
      );
      const config = yield* ServerConfig.ServerConfig;
      const { serverLayer } = yield* Effect.promise(() => import("../../serverStartup.ts"));
      const missing = yield* missingBootWorkers(serverLayer).pipe(
        Effect.provideService(ServerConfig.ServerConfig, {
          ...config,
          host: "127.0.0.1",
          shellEnvironmentPrepared: true,
        }),
      );
      assert.deepStrictEqual(missing, [], "declared boot workers that server.ts did not start");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "jones-boot-state-" }).pipe(
          // The runtime the CLI gives runServer.
          Layer.provideMerge(
            Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer),
          ),
        ),
      ),
    ),
  );
});
