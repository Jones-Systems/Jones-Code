import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as DesktopConfig from "../../app/DesktopConfig.ts";
import * as DesktopConnectionCatalogStore from "../../app/DesktopConnectionCatalogStore.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../../electron/ElectronSafeStorage.ts";
import * as DesktopSavedEnvironments from "../../settings/DesktopSavedEnvironments.ts";
import { safeStorageKeyIsUsable } from "./catalogKey.ts";

const SAVED =
  '{"schemaVersion":1,"targets":[],"profiles":[],"credentials":[],"remoteDpopTokens":[],"disabledEnvironmentIds":["saved"]}';
const REPLACEMENT = SAVED.replace('"saved"', '"replacement"');

/** The keychain as safe storage sees it: `null` while it is locked or access was refused. */
interface Keychain {
  readonly key: string | null;
  /** Whether Electron still claims encryption is available without a key. */
  readonly reportsAvailable: boolean;
}

const safeStorageFor = (keychain: Ref.Ref<Keychain>) =>
  ElectronSafeStorage.ElectronSafeStorage.of({
    isEncryptionAvailable: Ref.get(keychain).pipe(
      Effect.map(({ key, reportsAvailable }) => key !== null || reportsAvailable),
    ),
    encryptString: (value) =>
      Effect.gen(function* () {
        const { key } = yield* Ref.get(keychain);
        if (key === null)
          return yield* new ElectronSafeStorage.ElectronSafeStorageEncryptError({
            cause: new Error("no key"),
          });
        return new TextEncoder().encode(`${key}:${value}`);
      }),
    decryptString: (value) =>
      Effect.gen(function* () {
        const { key } = yield* Ref.get(keychain);
        const text = new TextDecoder().decode(value);
        if (key === null || !text.startsWith(`${key}:`))
          return yield* new ElectronSafeStorage.ElectronSafeStorageDecryptError({
            cause: new Error("Error while decrypting the ciphertext"),
          });
        return text.slice(key.length + 1);
      }),
    selectedStorageBackend: Effect.succeedNone,
  });

const withSavedCatalog = <A, E, R>(
  use: (context: {
    readonly store: DesktopConnectionCatalogStore.DesktopConnectionCatalogStore["Service"];
    readonly keychain: Ref.Ref<Keychain>;
    readonly files: Effect.Effect<ReadonlyArray<string>>;
    readonly contents: Effect.Effect<string>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "jones-catalog-key-" });
    const keychain = yield* Ref.make<Keychain>({ key: "original", reportsAvailable: false });
    const layerDependencies = Layer.mergeAll(
      DesktopEnvironment.layer({
        dirname: "/repo/apps/desktop/src",
        homeDirectory: baseDir,
        platform: "darwin",
        processArch: "arm64",
        appVersion: "1.2.3",
        appPath: "/repo",
        isPackaged: true,
        resourcesPath: "/missing/resources",
        runningUnderArm64Translation: false,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T3CODE_HOME: baseDir })),
        ),
      ),
      Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, safeStorageFor(keychain)),
      NodeServices.layer,
      NodeCrypto.layer,
    );
    const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
      Effect.provide(
        DesktopConnectionCatalogStore.layer.pipe(
          Layer.provide(DesktopSavedEnvironments.layer.pipe(Layer.provideMerge(layerDependencies))),
        ),
      ),
    );
    const stateDir = path.join(baseDir, "userdata");
    assert.isTrue(yield* store.set(SAVED));
    return yield* use({
      store,
      keychain,
      files: fileSystem.readDirectory(stateDir).pipe(Effect.orDie),
      contents: fileSystem
        .readFileString(path.join(stateDir, "connection-catalog.json"))
        .pipe(Effect.orDie),
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("connection catalog while the keychain is unavailable", () => {
  it.effect.each([false, true])(
    "keeps saved connections when access is refused, encryption reported available=%s",
    (reportsAvailable) =>
      withSavedCatalog(({ store, keychain, files, contents }) =>
        Effect.gen(function* () {
          const original = yield* contents;
          yield* Ref.set(keychain, { key: null, reportsAvailable });

          assert.deepStrictEqual(yield* store.get, Option.none());
          assert.isFalse(yield* store.set(REPLACEMENT));
          assert.deepStrictEqual(yield* files, ["connection-catalog.json"]);
          assert.equal(yield* contents, original);

          // Access returned, but this save still comes from the list read without the key.
          yield* Ref.set(keychain, { key: "original", reportsAvailable: true });
          assert.isFalse(yield* store.set(REPLACEMENT));
          assert.equal(yield* contents, original);

          assert.deepStrictEqual(yield* store.get, Option.some(SAVED));
          assert.isTrue(yield* store.set(REPLACEMENT));
          assert.deepStrictEqual(yield* store.get, Option.some(REPLACEMENT));
          assert.deepStrictEqual(yield* files, ["connection-catalog.json"]);
        }),
      ),
  );

  it.effect("does not replace the catalog when access is lost between reading and saving", () =>
    withSavedCatalog(({ store, keychain, files, contents }) =>
      Effect.gen(function* () {
        const original = yield* contents;
        assert.deepStrictEqual(yield* store.get, Option.some(SAVED));
        yield* Ref.set(keychain, { key: null, reportsAvailable: true });
        assert.isFalse(yield* store.set(REPLACEMENT));
        assert.equal(yield* contents, original);
        assert.deepStrictEqual(yield* files, ["connection-catalog.json"]);
      }),
    ),
  );

  it.effect("recognises a regenerated key as usable", () =>
    Effect.gen(function* () {
      const keychain = yield* Ref.make<Keychain>({ key: "regenerated", reportsAvailable: false });
      const safeStorage = safeStorageFor(keychain);
      assert.isTrue(yield* safeStorageKeyIsUsable(safeStorage));
      yield* Ref.set(keychain, { key: null, reportsAvailable: true });
      assert.isFalse(yield* safeStorageKeyIsUsable(safeStorage));
      yield* Ref.set(keychain, { key: null, reportsAvailable: false });
      assert.isFalse(yield* safeStorageKeyIsUsable(safeStorage));
    }),
  );
});
