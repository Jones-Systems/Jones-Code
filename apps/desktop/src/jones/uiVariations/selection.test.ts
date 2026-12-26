import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as DesktopCustomFrontend from "../../app/DesktopCustomFrontend.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import { inspectBundle } from "./bundle.ts";

const anchor = "a".repeat(40);
const other = "b".repeat(40);

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const root = path.join(baseDir, "ui-variations");
  const directory = path.join(root, "demo");
  yield* fs.makeDirectory(root);
  const writeApp = (sha: string) =>
    fs.writeFileString(
      path.join(baseDir, "package.json"),
      JSON.stringify({ jonesSource: { sha } }),
    );
  yield* writeApp(anchor);
  const replaceBuild = (version: string) =>
    Effect.gen(function* () {
      const staging = path.join(baseDir, "staging");
      yield* fs.makeDirectory(staging);
      yield* fs.writeFileString(
        path.join(staging, "index.html"),
        '<script src="/app.js"></script>',
      );
      yield* fs.writeFileString(path.join(staging, "app.js"), version);
      yield* fs.writeFileString(path.join(staging, "lazy.js"), version);
      const { bundleSha256 } = yield* Effect.promise(() => inspectBundle(staging, {}));
      yield* fs.writeFileString(
        path.join(staging, "variation.json"),
        JSON.stringify({ anchorCommit: anchor, sourceCommit: other, bundleSha256 }),
      );
      yield* fs.remove(directory, { recursive: true, force: true });
      yield* fs.rename(staging, directory);
    });
  let reloads = 0;
  const layer = (saved: DesktopAppSettings.CustomFrontend | null = null) =>
    DesktopCustomFrontend.layer.pipe(
      Layer.provideMerge(
        DesktopAppSettings.layerTest({
          ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
          customFrontend: saved,
        }),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            baseDir,
            appRoot: baseDir,
          } as DesktopEnvironment.DesktopEnvironment["Service"]),
          ElectronDialog.layer,
          Layer.succeed(DesktopWindow.DesktopWindow, {
            runMainContentsCommand: () =>
              Effect.sync(() => {
                reloads += 1;
              }),
          } as unknown as DesktopWindow.DesktopWindow["Service"]),
        ),
      ),
    );
  const boot = (saved: DesktopAppSettings.CustomFrontend) =>
    Effect.gen(function* () {
      const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
      yield* frontend.start;
      const settings = yield* DesktopAppSettings.DesktopAppSettings;
      return {
        active: frontend.current() !== undefined,
        saved: (yield* settings.get).customFrontend,
      };
    }).pipe(Effect.provide(layer(saved)));
  return {
    fs,
    path,
    directory,
    replaceBuild,
    writeApp,
    layer,
    boot,
    reloads: () => reloads,
  };
});

describe("named desktop builds", () => {
  it.effect("pins lazy chunks until a click, survives loss, and forgets a stale install", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.replaceBuild("v1");
      const saved = yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const choose = frontend.choose({ directory: f.directory }, () => Effect.succeed(true));
        assert.isUndefined(yield* choose);
        const active = () => {
          const current = frontend.current();
          if (!current || !("assetDirectory" in current)) throw new Error("expected active build");
          return current.assetDirectory;
        };
        const first = active();
        yield* f.replaceBuild("v2");
        assert.equal(f.reloads(), 1);
        assert.equal(yield* f.fs.readFileString(f.path.join(active(), "lazy.js")), "v1");
        assert.isUndefined(yield* choose);
        assert.equal(f.reloads(), 2);
        assert.equal(yield* f.fs.exists(first), false);
        const selected = (yield* settings.get).customFrontend;
        assert.deepStrictEqual(selected, { directory: f.directory, variationAppCommit: anchor });
        yield* f.fs.remove(f.directory, { recursive: true });
        assert.equal(yield* f.fs.readFileString(f.path.join(active(), "lazy.js")), "v2");
        yield* frontend.restore;
        assert.isUndefined(frontend.current());
        return selected;
      }).pipe(Effect.provide(f.layer()));
      if (!saved) throw new Error("missing selection");
      assert.deepStrictEqual(yield* f.boot(saved), { active: false, saved: null });
      yield* f.replaceBuild("v1");
      assert.isTrue((yield* f.boot(saved)).active);
      yield* f.writeApp(other);
      assert.deepStrictEqual(yield* f.boot(saved), { active: false, saved: null });
      assert.isFalse((yield* f.boot({ directory: f.directory })).active);
      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const error = yield* frontend.choose({ directory: f.directory }, () =>
          Effect.succeed(true),
        );
        assert.isString(error);
        assert.isUndefined(frontend.current());
      }).pipe(Effect.provide(f.layer()));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("falls back to bundled on a changed lazy chunk or unreadable manifest", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const saved = { directory: f.directory, variationAppCommit: anchor };
      yield* f.replaceBuild("v1");
      yield* f.fs.writeFileString(f.path.join(f.directory, "lazy.js"), "xx");
      assert.deepStrictEqual(yield* f.boot(saved), { active: false, saved: null });
      yield* f.replaceBuild("v2");
      yield* f.fs.writeFileString(f.path.join(f.directory, "variation.json"), "{");
      assert.deepStrictEqual(yield* f.boot(saved), { active: false, saved: null });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("binds a legacy dist folder on first boot and resets it on upgrade", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const directory = f.path.join(f.directory, "dist");
      yield* f.fs.makeDirectory(directory, { recursive: true });
      yield* f.fs.writeFileString(f.path.join(directory, "index.html"), "<html>legacy</html>");
      const first = yield* f.boot({ directory });
      assert.isTrue(first.active);
      assert.deepStrictEqual(first.saved, { directory, variationAppCommit: anchor });
      yield* f.writeApp(other);
      if (!first.saved) throw new Error("missing selection");
      assert.deepStrictEqual(yield* f.boot(first.saved), { active: false, saved: null });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
