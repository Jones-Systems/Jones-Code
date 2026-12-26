// oxlint-disable effecttsgo/node-builtin-import -- Run the real standalone publisher against a scoped fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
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
import { readManifest } from "./bundle.ts";

const publisher = NodeURL.fileURLToPath(
  new URL("../../../../../scripts/jones/publish-ui-variation.ts", import.meta.url),
);
const anchor = "a".repeat(40);
const other = "b".repeat(40);

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const root = path.join(baseDir, "ui-variations");
  const source = path.join(baseDir, "source");
  const directory = path.join(root, "demo");
  yield* fs.makeDirectory(source);
  const writeApp = (sha: string) =>
    fs.writeFileString(
      path.join(baseDir, "package.json"),
      JSON.stringify({ jonesSource: { sha } }),
    );
  yield* writeApp(anchor);
  const cli = (...args: string[]) =>
    NodeChildProcess.execFileSync(
      process.execPath,
      [publisher, "--variations-dir", root, ...args],
      {
        stdio: "pipe",
      },
    );
  const publish = (version: string) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(path.join(source, "index.html"), '<script src="/app.js"></script>');
      yield* fs.writeFileString(path.join(source, "app.js"), version);
      yield* fs.writeFileString(path.join(source, "lazy.js"), version);
      cli(
        "--source",
        source,
        "--id",
        "demo",
        "--name",
        "Demo",
        "--commit",
        other,
        "--anchor-commit",
        anchor,
      );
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
    source,
    root,
    cli,
    publish,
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
      yield* f.publish("v1");
      const manifest = yield* Effect.promise(() => readManifest(f.directory));
      assert.equal(manifest.anchorCommit, anchor);
      assert.equal(manifest.sourceCommit, other);
      assert.equal(manifest.commit, other);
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
        yield* f.publish("v2");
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
      f.cli("--rollback", "demo");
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

  it.effect("rejects incomplete updates and damaged bundles without sacrificing rollback", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.publish("v1");
      const first = yield* Effect.promise(() => readManifest(f.directory));
      yield* f.publish("v2");
      yield* f.fs.remove(f.path.join(f.source, "app.js"));
      assert.throws(() => f.cli("--source", f.source, "--id", "demo", "--name", "Demo"));
      const lazy = f.path.join(f.directory, "lazy.js");
      assert.equal(yield* f.fs.readFileString(lazy), "v2");
      yield* f.fs.writeFileString(lazy, "xx");
      assert.deepStrictEqual(
        yield* f.boot({ directory: f.directory, variationAppCommit: anchor }),
        {
          active: false,
          saved: null,
        },
      );
      yield* f.publish("v3");
      f.cli("--rollback", "demo");
      assert.equal(yield* f.fs.readFileString(lazy), "v1");
      const restored = yield* Effect.promise(() => readManifest(f.directory));
      assert.equal(restored.createdAt, first.createdAt);
      assert.notEqual(restored.updatedAt, first.updatedAt);
      yield* f.fs.writeFileString(f.path.join(f.root, ".previous-demo", "index.html"), "corrupt");
      assert.throws(() => f.cli("--rollback", "demo"));
      assert.equal(yield* f.fs.readFileString(lazy), "v1");
      yield* f.fs.writeFileString(f.path.join(f.directory, "variation.json"), "{");
      assert.deepStrictEqual(
        yield* f.boot({ directory: f.directory, variationAppCommit: anchor }),
        {
          active: false,
          saved: null,
        },
      );
      f.cli("--remove", "demo");
      assert.deepStrictEqual(yield* f.fs.readDirectory(f.root), []);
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
