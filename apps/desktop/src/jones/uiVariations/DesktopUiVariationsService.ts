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
  type UiVariationsSnapshot,
} from "@t3tools/contracts/jones/uiVariations";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as DesktopCustomFrontend from "../../app/DesktopCustomFrontend.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";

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

function sortTimestamp(entry: UiVariationEntry): number {
  const createdMs = entry.createdAt !== null ? Date.parse(entry.createdAt) : Number.NaN;
  if (Number.isFinite(createdMs)) return createdMs;
  const updatedMs = Date.parse(entry.updatedAt);
  return Number.isFinite(updatedMs) ? updatedMs : 0;
}

function resolveDesktopUiVariationsDir(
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

export class DesktopUiVariationSelectError extends Schema.TaggedError<DesktopUiVariationSelectError>()(
  "DesktopUiVariationSelectError",
  {
    message: Schema.String,
  },
) {}

export class DesktopUiVariationsService extends Context.Service<
  DesktopUiVariationsService,
  {
    readonly variationsDir: string;
    readonly list: Effect.Effect<UiVariationsSnapshot>;
    readonly select: (
      variationId: UiVariationId | null,
    ) => Effect.Effect<void, DesktopUiVariationSelectError>;
    readonly remove: (
      variationId: UiVariationId,
    ) => Effect.Effect<void, DesktopUiVariationSelectError>;
    readonly openFolder: Effect.Effect<void>;
    readonly refresh: Effect.Effect<void>;
    readonly onChange: (listener: () => void) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/jones/uiVariations/DesktopUiVariationsService") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
  const shell = yield* ElectronShell.ElectronShell;

  const variationsDir = resolveDesktopUiVariationsDir(environment.baseDir, path);
  const listeners = new Set<() => void>();
  const watcherHandle = yield* FiberHandle.make<void>();

  const notify = Effect.sync(() => {
    for (const listener of listeners) listener();
  });

  const onChange = (listener: () => void) =>
    Effect.acquireRelease(
      Effect.sync(() => listeners.add(listener)),
      () => Effect.sync(() => listeners.delete(listener)),
    ).pipe(Effect.asVoid);

  const resolveCandidate = Effect.fn("desktop.jones.uiVariations.resolveCandidate")(function* (
    variationsRoot: string,
    id: UiVariationId,
  ) {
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
    const resolvedMetadata = yield* fs
      .realPath(metadataPath)
      .pipe(Effect.orElseSucceed(() => null));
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

  const scan = Effect.fn("desktop.jones.uiVariations.scan")(function* () {
    const resolvedRoot = yield* fs.realPath(variationsDir).pipe(Effect.orElseSucceed(() => null));
    if (resolvedRoot === null) return [] as ReadonlyArray<UiVariationEntry>;

    const rootStat = yield* fs.stat(resolvedRoot).pipe(Effect.orElseSucceed(() => null));
    if (rootStat?.type !== "Directory") return [] as ReadonlyArray<UiVariationEntry>;

    const names = yield* fs
      .readDirectory(resolvedRoot)
      .pipe(Effect.orElseSucceed(() => [] as string[]));
    const validIds = names.filter(isValidUiVariationId);
    const entries = yield* Effect.forEach(validIds, (id) => resolveCandidate(resolvedRoot, id), {
      concurrency: 8,
    });

    return entries
      .filter((entry): entry is UiVariationEntry => entry !== null)
      .toSorted((left, right) => {
        const timeDiff = sortTimestamp(right) - sortTimestamp(left);
        if (timeDiff !== 0) return timeDiff;
        return left.name.localeCompare(right.name);
      });
  });

  const list: Effect.Effect<UiVariationsSnapshot> = Effect.gen(function* () {
    const variations = yield* scan();
    const current = frontend.current();
    const activeCustomFrontend =
      current === undefined
        ? null
        : "targetOrigin" in current
          ? current.targetOrigin.origin
          : current.assetDirectory;
    const activeEntry =
      current !== undefined && "assetDirectory" in current
        ? variations.find((entry) => entry.directory === current.assetDirectory)
        : undefined;
    return {
      variationsDir,
      activeVariationId: activeEntry?.id ?? null,
      activeCustomFrontend,
      variations,
    };
  }).pipe(Effect.withSpan("desktop.jones.uiVariations.list"));

  const select = Effect.fn("desktop.jones.uiVariations.select")(function* (
    variationId: UiVariationId | null,
  ) {
    if (variationId === null) {
      yield* frontend.restore;
      return;
    }
    const variations = yield* scan();
    const target = variations.find((entry) => entry.id === variationId);
    if (!target) {
      return yield* new DesktopUiVariationSelectError({
        message: `UI variation "${variationId}" was not found in ${variationsDir}.`,
      });
    }
    const error = yield* frontend.choose({ directory: target.directory }, () =>
      Effect.succeed(true),
    );
    if (error) {
      return yield* new DesktopUiVariationSelectError({ message: error });
    }
  });

  const remove = Effect.fn("desktop.jones.uiVariations.remove")(function* (
    variationId: UiVariationId,
  ) {
    if (!isValidUiVariationId(variationId)) {
      return yield* new DesktopUiVariationSelectError({
        message: `Invalid UI variation "${variationId}".`,
      });
    }
    const resolvedRoot = yield* fs.realPath(variationsDir).pipe(Effect.orElseSucceed(() => null));
    if (resolvedRoot === null) {
      return yield* new DesktopUiVariationSelectError({
        message: `UI variation "${variationId}" was not found in ${variationsDir}.`,
      });
    }
    const rawEntryDir = path.join(resolvedRoot, variationId);
    const entryDir = yield* fs.realPath(rawEntryDir).pipe(Effect.orElseSucceed(() => null));
    if (
      entryDir === null ||
      entryDir === resolvedRoot ||
      !isWithinRoot(resolvedRoot, entryDir, path.sep)
    ) {
      return yield* new DesktopUiVariationSelectError({
        message: `UI variation "${variationId}" was not found in ${variationsDir}.`,
      });
    }

    const current = frontend.current();
    if (
      current !== undefined &&
      "assetDirectory" in current &&
      isWithinRoot(entryDir, current.assetDirectory, path.sep)
    ) {
      yield* frontend.restore;
    }

    yield* fs.remove(entryDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopUiVariationSelectError({
            message: `Could not remove UI variation "${variationId}": ${String(cause)}`,
          }),
      ),
    );
    yield* notify;
  });

  const openFolder = Effect.gen(function* () {
    yield* fs.makeDirectory(variationsDir, { recursive: true }).pipe(Effect.ignore);
    yield* shell.showItemInFolder(variationsDir);
  }).pipe(Effect.withSpan("desktop.jones.uiVariations.openFolder"));

  const watchVariations = Effect.gen(function* () {
    const parentDir = path.dirname(variationsDir);
    const folderName = path.basename(variationsDir);
    const parentEvents = fs.watch(parentDir).pipe(
      Stream.filter((event) => event.path === folderName),
      Stream.catch(() => Stream.empty),
    );
    const childEvents = () => fs.watch(variationsDir).pipe(Stream.catch(() => Stream.empty));

    yield* Stream.make(null).pipe(
      Stream.concat(parentEvents),
      Stream.switchMap((event) =>
        event === null ? childEvents() : Stream.make(event).pipe(Stream.concat(childEvents())),
      ),
      Stream.debounce("300 millis"),
      Stream.runForEach(() => notify),
      Effect.ignore,
    );
  });

  yield* frontend.onChange(() => {
    for (const listener of listeners) listener();
  });
  yield* FiberHandle.run(watcherHandle, watchVariations);

  return DesktopUiVariationsService.of({
    variationsDir,
    list,
    select,
    remove,
    openFolder,
    refresh: notify,
    onChange,
  });
});

export const layer = Layer.effect(DesktopUiVariationsService, make);
