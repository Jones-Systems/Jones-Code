import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as DesktopCustomFrontend from "../../app/DesktopCustomFrontend.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";
import * as DesktopUiVariationsService from "./DesktopUiVariationsService.ts";
import { buildUiVariationsMenuItem } from "./menuItems.ts";

describe("DesktopUiVariationsService", () => {
  it.effect(
    "lists variations from <baseDir>/ui-variations, selects one without prompts, and restores default",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* realFs.makeTempDirectoryScoped({ prefix: "desktop-ui-variations-" });
        const variationsRoot = path.join(baseDir, "ui-variations");
        const composerDir = path.join(variationsRoot, "composer-1709");
        yield* realFs.makeDirectory(composerDir, { recursive: true });
        yield* realFs.writeFileString(
          path.join(composerDir, "index.html"),
          "<html>composer</html>",
        );
        yield* realFs.writeFileString(
          path.join(composerDir, "variation.json"),
          JSON.stringify({
            name: "Compact Model Picker",
            description: "Fits High effort width.",
            createdAt: "2026-12-14T00:00:00.000Z",
            source: "PR #1709",
          }),
        );

        let activeSource: DesktopCustomFrontend.CustomFrontendSource | undefined;
        const listeners = new Set<() => void>();
        const openedFolders = yield* Ref.make<ReadonlyArray<string>>([]);

        const frontendStub = Layer.succeed(DesktopCustomFrontend.DesktopCustomFrontend, {
          current: () => activeSource,
          start: Effect.void,
          choose: (input, approve) =>
            Effect.gen(function* () {
              if (!("directory" in input)) return "expected directory";
              const resolved = yield* realFs.realPath(input.directory);
              const approved = yield* approve({ directory: resolved });
              assert.strictEqual(approved, true);
              activeSource = { assetDirectory: resolved };
              for (const listener of listeners) listener();
              return undefined;
            }).pipe(Effect.orDie),
          restore: Effect.sync(() => {
            activeSource = undefined;
            for (const listener of listeners) listener();
          }),
          onChange: (listener) =>
            Effect.acquireRelease(
              Effect.sync(() => listeners.add(listener)),
              () => Effect.sync(() => listeners.delete(listener)),
            ).pipe(Effect.asVoid),
        });

        const layer = DesktopUiVariationsService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(FileSystem.FileSystem, {
                ...realFs,
                watch: () => Stream.never,
              }),
              frontendStub,
              Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
                baseDir,
              } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
              Layer.succeed(ElectronShell.ElectronShell, {
                openExternal: () => Effect.succeed(true),
                openSystemSettings: () => Effect.succeed(true),
                copyText: () => Effect.void,
                showItemInFolder: (target) =>
                  Ref.update(openedFolders, (items) => [...items, target]),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* DesktopUiVariationsService.DesktopUiVariationsService;
          const initial = yield* service.list;
          assert.strictEqual(initial.variations.length, 1);
          assert.strictEqual(initial.activeVariationId, null);
          assert.strictEqual(initial.variations[0]?.name, "Compact Model Picker");

          yield* service.select("composer-1709");
          const afterSelect = yield* service.list;
          assert.strictEqual(afterSelect.activeVariationId, "composer-1709");
          assert.strictEqual(afterSelect.activeCustomFrontend, yield* realFs.realPath(composerDir));

          const menuItem = buildUiVariationsMenuItem({
            snapshot: afterSelect,
            isDevelopment: false,
            onSelect: () => {},
            onOpenFolder: () => {},
            onRefresh: () => {},
          });
          assert.strictEqual(menuItem.label, "UI Variations");
          const submenu = Array.isArray(menuItem.submenu) ? menuItem.submenu : [];
          const checkedLabels = submenu
            .filter((item) => item.checked === true)
            .map((item) => item.label);
          assert.deepStrictEqual(checkedLabels, ["Compact Model Picker"]);

          yield* service.select(null);
          const afterRestore = yield* service.list;
          assert.strictEqual(afterRestore.activeVariationId, null);
          assert.strictEqual(afterRestore.activeCustomFrontend, null);

          yield* service.openFolder;
          assert.deepStrictEqual(yield* Ref.get(openedFolders), [variationsRoot]);

          // Removing an active variation restores bundled UI and deletes its directory.
          yield* service.select("composer-1709");
          yield* service.remove("composer-1709");
          const afterRemove = yield* service.list;
          assert.strictEqual(afterRemove.activeVariationId, null);
          assert.strictEqual(afterRemove.activeCustomFrontend, null);
          assert.strictEqual(afterRemove.variations.length, 0);
          assert.strictEqual(yield* realFs.exists(composerDir), false);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
