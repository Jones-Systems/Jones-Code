import {
  humanizeUiVariationId,
  isValidUiVariationId,
  UI_VARIATIONS_DIR_NAME,
  UI_VARIATIONS_ENV_VAR,
  UI_VARIATIONS_MANIFEST_FILE,
  UiVariationMetadataSchema,
  type UiVariationEntry,
  type UiVariationId,
  type UiVariationMetadata,
} from "@t3tools/contracts/jones/uiVariations";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../../config.ts";

const decodeMetadataJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(UiVariationMetadataSchema),
);

function trimToNull(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function parseIsoMs(value: string | undefined): number | null {
  const trimmed = trimToNull(value);
  if (trimmed === null) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function isWithinRoot(root: string, candidate: string, sep: string): boolean {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate === root || candidate.startsWith(prefix);
}

export function resolveUiVariationsDir(
  baseDir: string,
  path: Path.Path,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const override = env[UI_VARIATIONS_ENV_VAR]?.trim();
  if (override && override.length > 0) {
    return path.resolve(override);
  }
  return path.join(baseDir, UI_VARIATIONS_DIR_NAME);
}

const resolveVariationCandidate = Effect.fn("jones.uiVariations.resolveCandidate")(function* (
  variationsRoot: string,
  id: UiVariationId,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rawEntryDir = path.join(variationsRoot, id);
  const entryDir = yield* fs.realPath(rawEntryDir).pipe(Effect.orElseSucceed(() => null));
  if (entryDir === null || !isWithinRoot(variationsRoot, entryDir, path.sep)) return null;

  const entryStat = yield* fs.stat(entryDir).pipe(Effect.orElseSucceed(() => null));
  if (entryStat?.type !== "Directory") return null;

  let assetDir: string | null = null;
  let indexMtimeMs: number | null = null;
  for (const candidateDir of [entryDir, path.join(entryDir, "dist")]) {
    const resolvedDir = yield* fs.realPath(candidateDir).pipe(Effect.orElseSucceed(() => null));
    if (resolvedDir === null || !isWithinRoot(entryDir, resolvedDir, path.sep)) continue;
    const indexPath = yield* fs
      .realPath(path.join(resolvedDir, "index.html"))
      .pipe(Effect.orElseSucceed(() => null));
    if (indexPath === null || !isWithinRoot(resolvedDir, indexPath, path.sep)) continue;
    const indexStat = yield* fs.stat(indexPath).pipe(Effect.orElseSucceed(() => null));
    if (indexStat?.type === "File") {
      assetDir = resolvedDir;
      indexMtimeMs = Option.getOrUndefined(indexStat.mtime)?.getTime() ?? null;
      break;
    }
  }
  if (assetDir === null) return null;

  const metadataPath = path.join(entryDir, UI_VARIATIONS_MANIFEST_FILE);
  const resolvedMetadata = yield* fs.realPath(metadataPath).pipe(Effect.orElseSucceed(() => null));
  let metadata: UiVariationMetadata | null = null;
  if (resolvedMetadata !== null && isWithinRoot(entryDir, resolvedMetadata, path.sep)) {
    metadata = yield* fs.readFileString(resolvedMetadata).pipe(
      Effect.flatMap(decodeMetadataJson),
      Effect.orElseSucceed(() => null),
    );
  }

  const createdAt = trimToNull(metadata?.createdAt);
  const nowMs = yield* Clock.currentTimeMillis;
  const updatedMs =
    parseIsoMs(metadata?.updatedAt) ??
    indexMtimeMs ??
    Option.getOrUndefined(entryStat.mtime)?.getTime() ??
    nowMs;
  const entry: UiVariationEntry = {
    id,
    name: trimToNull(metadata?.name) ?? humanizeUiVariationId(id),
    description: trimToNull(metadata?.description),
    directory: assetDir,
    createdAt,
    updatedAt: DateTime.formatIso(DateTime.makeUnsafe(updatedMs)),
    branch: trimToNull(metadata?.branch),
    commit: trimToNull(metadata?.commit),
    source: trimToNull(metadata?.source),
  };
  return entry;
});

function sortTimestamp(entry: UiVariationEntry): number {
  const createdMs = entry.createdAt !== null ? Date.parse(entry.createdAt) : Number.NaN;
  if (Number.isFinite(createdMs)) return createdMs;
  const updatedMs = Date.parse(entry.updatedAt);
  return Number.isFinite(updatedMs) ? updatedMs : 0;
}

export const scanUiVariations = Effect.fn("jones.uiVariations.scan")(function* (
  variationsDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const resolvedRoot = yield* fs.realPath(variationsDir).pipe(Effect.orElseSucceed(() => null));
  if (resolvedRoot === null) return [] as ReadonlyArray<UiVariationEntry>;

  const rootStat = yield* fs.stat(resolvedRoot).pipe(Effect.orElseSucceed(() => null));
  if (rootStat?.type !== "Directory") return [] as ReadonlyArray<UiVariationEntry>;

  const names = yield* fs
    .readDirectory(resolvedRoot)
    .pipe(Effect.orElseSucceed(() => [] as string[]));
  const validIds = names.filter(isValidUiVariationId);
  const entries = yield* Effect.forEach(
    validIds,
    (id) => resolveVariationCandidate(resolvedRoot, id),
    { concurrency: 8 },
  );

  return entries
    .filter((entry): entry is UiVariationEntry => entry !== null)
    .toSorted((left, right) => {
      const timeDiff = sortTimestamp(right) - sortTimestamp(left);
      if (timeDiff !== 0) return timeDiff;
      return left.name.localeCompare(right.name);
    });
});

export const resolveUiVariationDirectory = Effect.fn("jones.uiVariations.resolveDirectory")(
  function* (variationsDir: string, id: string) {
    if (!isValidUiVariationId(id)) return null;
    const fs = yield* FileSystem.FileSystem;
    const resolvedRoot = yield* fs.realPath(variationsDir).pipe(Effect.orElseSucceed(() => null));
    if (resolvedRoot === null) return null;
    const entry = yield* resolveVariationCandidate(resolvedRoot, id);
    return entry?.directory ?? null;
  },
);

export const removeUiVariationDirectory = Effect.fn("jones.uiVariations.removeDirectory")(
  function* (variationsDir: string, id: string) {
    if (!isValidUiVariationId(id)) return false;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const resolvedRoot = yield* fs.realPath(variationsDir).pipe(Effect.orElseSucceed(() => null));
    if (resolvedRoot === null) return false;
    const rawEntryDir = path.join(resolvedRoot, id);
    const entryDir = yield* fs.realPath(rawEntryDir).pipe(Effect.orElseSucceed(() => null));
    if (
      entryDir === null ||
      entryDir === resolvedRoot ||
      !isWithinRoot(resolvedRoot, entryDir, path.sep)
    ) {
      return false;
    }
    return yield* fs.remove(entryDir, { recursive: true }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  },
);

export class UiVariationsService extends Context.Service<
  UiVariationsService,
  {
    readonly variationsDir: string;
    readonly list: Effect.Effect<ReadonlyArray<UiVariationEntry>>;
    readonly resolveAssetDirectory: (id: string) => Effect.Effect<string | null>;
    readonly remove: (id: string) => Effect.Effect<boolean>;
  }
>()("t3/jones/uiVariations/UiVariationsService") {}

export const layer = Layer.effect(
  UiVariationsService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const variationsDir = resolveUiVariationsDir(config.baseDir, path);

    const provide = <A>(effect: Effect.Effect<A, never, FileSystem.FileSystem | Path.Path>) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );

    return UiVariationsService.of({
      variationsDir,
      list: provide(scanUiVariations(variationsDir)),
      resolveAssetDirectory: Effect.fn("UiVariationsService.resolveAssetDirectory")((id: string) =>
        provide(resolveUiVariationDirectory(variationsDir, id)),
      ),
      remove: Effect.fn("UiVariationsService.remove")((id: string) =>
        provide(removeUiVariationDirectory(variationsDir, id)),
      ),
    });
  }),
);
