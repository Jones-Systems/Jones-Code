import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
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
