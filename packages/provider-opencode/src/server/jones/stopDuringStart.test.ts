import { CurrentRevalidation } from "@t3tools/provider-core/server/jones/StartAdmission";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import { OPENCODE_PROVIDER } from "../adapter.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "../OpenCodeServerLedger.ts";

it.effect.each(["launch", "authorization"] as const)(
  "honors Stop before spawning a managed OpenCode server during %s",
  (phase) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-stop-" });
      const binaryPath = path.join(tempDir, "opencode");
      const receivedPath = path.join(tempDir, "received");
      yield* fs.writeFileString(
        binaryPath,
        [
          "#!/bin/sh",
          `printf started > "${receivedPath}"`,
          'echo "opencode server listening on http://127.0.0.1:4096"',
          "",
        ].join("\n"),
      );
      yield* fs.chmod(binaryPath, 0o755);

      let stopped = phase === "launch";
      const abandoned: string[] = [];
      const result = yield* OpenCodeRuntime.OpenCodeRuntime.pipe(
        Effect.flatMap((runtime) =>
          runtime.startOpenCodeServerProcess({
            ...(phase === "launch"
              ? {}
              : {
                  creationHooks: {
                    reserveGeneration: Effect.succeed("generation"),
                    authorize: () =>
                      Effect.sync(() => {
                        stopped = true;
                      }),
                    abandonGeneration: (id) =>
                      Effect.sync(() => {
                        abandoned.push(id);
                      }),
                  },
                }),
            binaryPath,
            directory: tempDir,
            port: 4096,
            environment: { PATH: process.env.PATH, OPENCODE_SERVER_PASSWORD: "" },
            verify: () => Effect.succeed("1.0.0"),
          }),
        ),
        Effect.provideService(
          CurrentRevalidation,
          Effect.suspend(() =>
            stopped
              ? Effect.fail(
                  new ProviderAdapterProtocolError({
                    driver: OPENCODE_PROVIDER,
                    detail: "Start stopped",
                  }),
                )
              : Effect.void,
          ),
        ),
        Effect.result,
        Effect.provide(
          OpenCodeRuntime.layer.pipe(
            Layer.provide(
              Layer.succeed(
                OpenCodeServerLedger.OpenCodeServerLedger,
                OpenCodeServerLedger.OpenCodeServerLedger.of({
                  track: () => Effect.succeed(Effect.void),
                }),
              ),
            ),
          ),
        ),
      );

      expect(yield* fs.exists(receivedPath)).toBe(false);
      expect(abandoned).toEqual(phase === "launch" ? [] : ["generation"]);
      expect(result._tag).toBe("Failure");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
