import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  UI_VARIATIONS_COOKIE_NAME,
  UI_VARIATIONS_LIST_ROUTE,
  UI_VARIATIONS_REMOVE_ROUTE,
  UI_VARIATIONS_RESTORE_QUERY_PARAM,
  UI_VARIATIONS_SELECT_ROUTE,
  type UiVariationsSnapshot,
} from "@t3tools/contracts/jones/uiVariations";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerHttp from "../../http.ts";
import * as UiVariationsHttp from "./http.ts";
import {
  removeUiVariationDirectory,
  resolveUiVariationDirectory,
  scanUiVariations,
} from "./UiVariationsService.ts";

describe("UiVariationsService", () => {
  it.effect(
    "scans named variations, falls back to humanized names, and skips invalid folders",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "jones-ui-variations-" });

        const composerDir = path.join(root, "composer-1709");
        yield* fs.makeDirectory(composerDir, { recursive: true });
        yield* fs.writeFileString(path.join(composerDir, "index.html"), "<html>composer</html>");
        yield* fs.writeFileString(
          path.join(composerDir, "variation.json"),
          JSON.stringify({
            name: "Compact Model Picker",
            description: "Fits High effort width and separates mic from Send.",
            createdAt: "2026-12-13T20:00:00.000Z",
            updatedAt: "2026-12-15T05:00:00.000Z",
            branch: "t3/fix-model-spacing-and-composer-controls",
            commit: "48feb77170",
            source: "PR #1709",
          }),
        );

        const nestedDistDir = path.join(root, "ui-switcher-demo");
        yield* fs.makeDirectory(path.join(nestedDistDir, "dist"), { recursive: true });
        yield* fs.writeFileString(
          path.join(nestedDistDir, "dist", "index.html"),
          "<html>switcher</html>",
        );
        yield* fs.writeFileString(
          path.join(nestedDistDir, "variation.json"),
          JSON.stringify({
            createdAt: "2026-12-14T01:00:00.000Z",
          }),
        );

        // Missing index.html and hidden directories are ignored.
        yield* fs.makeDirectory(path.join(root, "empty-folder"), { recursive: true });
        yield* fs.makeDirectory(path.join(root, ".hidden-folder"), { recursive: true });
        yield* fs.writeFileString(path.join(root, ".hidden-folder", "index.html"), "<html></html>");

        // Symlink escaping variationsDir is ignored.
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "jones-ui-outside-" });
        yield* fs.writeFileString(path.join(outside, "index.html"), "<html>outside</html>");
        yield* fs.symlink(outside, path.join(root, "escaped-link"));

        const entries = yield* scanUiVariations(root);
        assert.strictEqual(entries.length, 2);
        assert.strictEqual(entries[0]?.id, "ui-switcher-demo");
        assert.strictEqual(entries[0]?.name, "UI Switcher Demo");
        assert.strictEqual(
          entries[0]?.directory,
          yield* fs.realPath(path.join(nestedDistDir, "dist")),
        );

        assert.strictEqual(entries[1]?.id, "composer-1709");
        assert.strictEqual(entries[1]?.name, "Compact Model Picker");
        assert.strictEqual(
          entries[1]?.description,
          "Fits High effort width and separates mic from Send.",
        );
        assert.strictEqual(entries[1]?.source, "PR #1709");
        assert.strictEqual(entries[1]?.updatedAt, "2026-12-15T05:00:00.000Z");

        assert.strictEqual(yield* resolveUiVariationDirectory(root, "escaped-link"), null);
        assert.strictEqual(yield* resolveUiVariationDirectory(root, "../composer-1709"), null);
        assert.strictEqual(
          yield* resolveUiVariationDirectory(root, "composer-1709"),
          yield* fs.realPath(composerDir),
        );

        // Removing refuses escaped symlinks and traversal, and deletes valid variation folders.
        assert.strictEqual(yield* removeUiVariationDirectory(root, "escaped-link"), false);
        assert.strictEqual(yield* removeUiVariationDirectory(root, "../composer-1709"), false);
        assert.strictEqual(yield* removeUiVariationDirectory(root, "composer-1709"), true);
        assert.strictEqual(yield* resolveUiVariationDirectory(root, "composer-1709"), null);
        assert.strictEqual(yield* fs.exists(outside), true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("UiVariations HTTP and static override", () => {
  it.effect(
    "lists variations, selects a variation cookie, serves its index, and restores default",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "jones-ui-http-" });
        const bundledDir = path.join(baseDir, "bundled");
        const variationDir = path.join(baseDir, "ui-variations", "composer-1709");
        yield* fs.makeDirectory(bundledDir, { recursive: true });
        yield* fs.makeDirectory(variationDir, { recursive: true });
        yield* fs.writeFileString(path.join(bundledDir, "index.html"), "<html>BUNDLED</html>");
        yield* fs.writeFileString(path.join(variationDir, "index.html"), "<html>VARIATION</html>");
        yield* fs.writeFileString(
          path.join(variationDir, "variation.json"),
          JSON.stringify({ name: "Compact Composer" }),
        );

        const baseConfig = yield* ServerConfig.ServerConfig.pipe(
          Effect.provide(ServerConfig.layerTest(baseDir, baseDir)),
        );
        const authStub = Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
          authenticateHttpRequest: (request: HttpServerRequest.HttpServerRequest) =>
            request.headers.authorization === "Bearer test-token"
              ? Effect.succeed({
                  sessionId: "session-1",
                  subject: "owner",
                  method: "bearer-access-token",
                  scopes: [],
                })
              : Effect.fail({ _tag: "ServerAuthCredentialError" }),
        } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);

        const routerLayer = Layer.mergeAll(
          UiVariationsHttp.routeLayer,
          ServerHttp.layerStaticAndDevRoute,
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              authStub,
              HttpServer.layerServices,
              ServerConfig.layer({ ...baseConfig, staticDir: bundledDir }),
              NodeServices.layer,
            ),
          ),
        );
        const { handler } = yield* Effect.acquireRelease(
          Effect.sync(() => HttpRouter.toWebHandler(routerLayer, { disableLogger: true })),
          ({ dispose }) => Effect.promise(dispose),
        );

        const unauth = yield* Effect.promise(() =>
          handler(new Request(`http://127.0.0.1${UI_VARIATIONS_LIST_ROUTE}`)),
        );
        assert.strictEqual(unauth.status, 401);

        const listRes = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1${UI_VARIATIONS_LIST_ROUTE}`, {
              headers: { authorization: "Bearer test-token" },
            }),
          ),
        );
        assert.strictEqual(listRes.status, 200);
        const listBody = (yield* Effect.promise(() => listRes.json())) as UiVariationsSnapshot;
        assert.strictEqual(listBody.activeVariationId, null);
        assert.strictEqual(listBody.variations.length, 1);
        assert.strictEqual(listBody.variations[0]?.name, "Compact Composer");

        const selectRes = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1${UI_VARIATIONS_SELECT_ROUTE}`, {
              method: "POST",
              headers: {
                authorization: "Bearer test-token",
                "content-type": "application/json",
              },
              body: JSON.stringify({ variationId: "composer-1709" }),
            }),
          ),
        );
        assert.strictEqual(selectRes.status, 200);
        const cookieHeader = selectRes.headers.get("set-cookie") ?? "";
        assert.include(cookieHeader, `${UI_VARIATIONS_COOKIE_NAME}=composer-1709`);

        const defaultIndex = yield* Effect.promise(() => handler(new Request("http://127.0.0.1/")));
        assert.strictEqual(
          yield* Effect.promise(() => defaultIndex.text()),
          "<html>BUNDLED</html>",
        );

        const variationIndex = yield* Effect.promise(() =>
          handler(
            new Request("http://127.0.0.1/", {
              headers: { cookie: `${UI_VARIATIONS_COOKIE_NAME}=composer-1709` },
            }),
          ),
        );
        assert.strictEqual(
          yield* Effect.promise(() => variationIndex.text()),
          "<html>VARIATION</html>",
        );

        const restoreRedirect = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1/?${UI_VARIATIONS_RESTORE_QUERY_PARAM}=1`, {
              headers: { cookie: `${UI_VARIATIONS_COOKIE_NAME}=composer-1709` },
            }),
          ),
        );
        assert.strictEqual(restoreRedirect.status, 302);
        assert.include(
          restoreRedirect.headers.get("set-cookie") ?? "",
          `${UI_VARIATIONS_COOKIE_NAME}=; Path=/; Max-Age=0`,
        );

        const removeRes = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1${UI_VARIATIONS_REMOVE_ROUTE}`, {
              method: "POST",
              headers: {
                authorization: "Bearer test-token",
                "content-type": "application/json",
                cookie: `${UI_VARIATIONS_COOKIE_NAME}=composer-1709`,
              },
              body: JSON.stringify({ variationId: "composer-1709" }),
            }),
          ),
        );
        assert.strictEqual(removeRes.status, 200);
        assert.include(
          removeRes.headers.get("set-cookie") ?? "",
          `${UI_VARIATIONS_COOKIE_NAME}=; Path=/; Max-Age=0`,
        );
        const afterRemove = (yield* Effect.promise(() => removeRes.json())) as UiVariationsSnapshot;
        assert.strictEqual(afterRemove.variations.length, 0);
        assert.strictEqual(afterRemove.activeVariationId, null);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
