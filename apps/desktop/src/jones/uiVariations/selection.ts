import {
  isValidUiVariationId,
  UI_VARIATIONS_DIR_NAME,
  UI_VARIATIONS_ENV_VAR,
} from "@t3tools/contracts/jones/uiVariations";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type { DesktopEnvironment } from "../../app/DesktopEnvironment.ts";
import type { CustomFrontend } from "../../settings/DesktopAppSettings.ts";
import { fullCommit, inspectBundle, readManifest } from "./bundle.ts";

export function resolveDesktopUiVariationsDir(baseDir: string, path: Path.Path): string {
  const override = process.env[UI_VARIATIONS_ENV_VAR]?.trim();
  return override ? path.resolve(override) : path.join(baseDir, UI_VARIATIONS_DIR_NAME);
}

const decodePackage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      jonesSource: Schema.optionalKey(Schema.Struct({ sha: Schema.String })),
      t3codeCommitHash: Schema.optionalKey(Schema.String),
    }),
  ),
);

export const openVariation = Effect.fn("desktop.jones.openVariation")(function* (
  environment: DesktopEnvironment["Service"],
  fs: FileSystem.FileSystem,
  path: Path.Path,
  selection: Extract<CustomFrontend, { directory: string }>,
) {
  const { baseDir, appRoot } = environment;
  const directory = selection.directory;
  const root = yield* fs
    .realPath(resolveDesktopUiVariationsDir(baseDir, path))
    .pipe(Effect.orElseSucceed(() => null));
  const entry =
    root && path.dirname(directory) !== root && path.basename(directory) === "dist"
      ? path.dirname(directory)
      : directory;
  if (!root || path.dirname(entry) !== root || !isValidUiVariationId(path.basename(entry))) {
    return selection.variationAppCommit ? null : undefined;
  }
  const installed = yield* fs.readFileString(path.join(appRoot, "package.json")).pipe(
    Effect.flatMap(decodePackage),
    Effect.map((pkg) => pkg.jonesSource?.sha ?? pkg.t3codeCommitHash),
    Effect.orElseSucceed(() => undefined),
  );
  const commit = installed && fullCommit.test(installed) ? installed.toLowerCase() : undefined;
  if (selection.variationAppCommit && selection.variationAppCommit !== commit) return null;
  const metadata = yield* Effect.tryPromise({
    try: () => readManifest(entry),
    catch: () => "InvalidManifest" as const,
  });
  if (metadata.anchorCommit !== undefined && String(metadata.anchorCommit).toLowerCase() !== commit)
    return null;

  // The publisher can replace or remove the entire directory between any two asset requests.
  // Keep the approved path in settings and serve a private copy until the next explicit switch.
  const scope = yield* Scope.make();
  const cancel = Scope.close(scope, Exit.void);
  return yield* Effect.gen(function* () {
    const temp = yield* fs
      .makeTempDirectoryScoped({ prefix: "jones-ui-" })
      .pipe(Scope.provide(scope));
    const assetDirectory = yield* fs.realPath(temp);
    yield* Effect.tryPromise({
      try: () => inspectBundle(directory, metadata, assetDirectory),
      catch: () => "InvalidBundle" as const,
    });
    return {
      source: {
        assetDirectory,
        variationDirectory: directory,
        variationUpdatedAt: typeof metadata.updatedAt === "string" ? metadata.updatedAt : null,
      },
      selection: { directory, ...(commit ? { variationAppCommit: commit } : {}) },
      cancel,
      watch: Effect.never.pipe(Effect.ensuring(cancel)),
    };
  }).pipe(Effect.onError(() => cancel));
});
