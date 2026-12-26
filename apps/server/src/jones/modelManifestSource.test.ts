import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ServerSettings from "../serverSettings.ts";

const DRIVER = ProviderDriverKind.make("claudeAgent");

/** An upstream manifest that is newer than the bundle and rates every Claude CLI below 99.0.0 `broken`. */
const UPSTREAM_MANIFEST: ModelManifest.ModelManifestData = {
  ...ModelManifest.BUNDLED_MODEL_MANIFEST,
  updatedAt: "2999-01-01T00:00:00Z",
  compatibility: [
    {
      driver: DRIVER,
      t3CodeRange: ">=0.0.1",
      recommendedRange: ">=99.0.0",
      ranges: [
        { range: ">=99.0.0", status: "supported" },
        { range: "<99.0.0", status: "broken" },
      ],
    },
    ...(ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility ?? []),
  ],
};

const CLAUDE_VERSION = "2.1.301";

describe("Jones model manifest source", () => {
  it.effect("ignores a newer upstream manifest, fetched or cached, and never fetches", () => {
    let fetches = 0;
    const layer = ModelManifest.layer.pipe(
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "jones-model-manifest-source" }),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(ServerSettings.layerTest({})),
      Layer.provideMerge(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            fetches += 1;
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, Response.json(UPSTREAM_MANIFEST)),
            );
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      // A cache written by a build that still fetched upstream's manifest.
      yield* fs.writeFileString(
        path.join(config.stateDir, "model-manifest.json"),
        yield* ModelManifest.encodeManifestCache({ fetchedAtMs: 0, manifest: UPSTREAM_MANIFEST }),
      );
      const service = yield* ModelManifest.ModelManifest;
      const bundled = ModelManifest.providerCompatibility(
        ModelManifest.BUNDLED_MODEL_MANIFEST,
        DRIVER,
        CLAUDE_VERSION,
      );
      // The synthetic upstream manifest would refuse this CLI if it were ever applied.
      assert.strictEqual(
        ModelManifest.providerCompatibility(UPSTREAM_MANIFEST, DRIVER, CLAUDE_VERSION)?.status,
        "broken",
      );
      assert.notStrictEqual(bundled?.status, "broken");

      for (const read of [
        service.current,
        service.refresh,
        service.forceRefresh,
        service.refreshOnDemand,
      ]) {
        const manifest = yield* read;
        assert.deepStrictEqual(manifest, ModelManifest.BUNDLED_MODEL_MANIFEST);
        assert.deepStrictEqual(
          ModelManifest.providerCompatibility(manifest, DRIVER, CLAUDE_VERSION),
          bundled,
        );
      }
      yield* service.refreshInBackground;
      assert.deepStrictEqual(yield* service.current, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.strictEqual(fetches, 0);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });
});
