import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

export function withinStaticRoot(path: Path.Path, root: string, target: string) {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const sameFile = (before: FileSystem.File.Info, after: FileSystem.File.Info) =>
  after.type === "File" &&
  before.dev === after.dev &&
  Option.isSome(before.ino) &&
  before.ino.value !== 0n &&
  Option.isSome(after.ino) &&
  before.ino.value === after.ino.value;

/** Only a missing asset may fall back to the SPA. A rejected path must stay rejected. */
export const openStaticFile = Effect.fn("openStaticFile")(function* (
  root: string,
  candidate: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = yield* Effect.result(fs.realPath(candidate));
  if (resolved._tag === "Failure") {
    return resolved.failure.reason._tag === "NotFound" ? null : ("rejected" as const);
  }
  const target = resolved.success;
  if (!withinStaticRoot(path, root, target)) return "rejected" as const;
  const before = yield* fs.stat(target).pipe(Effect.orElseSucceed(() => null));
  if (before?.type !== "File") return null;
  const file = yield* fs.open(target, { flag: "r" }).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(null) : Effect.fail(error),
    }),
  );
  // Electron ASAR can stat and read a file without opening a descriptor. Keep its
  // canonical path and recheck it after reading, before exposing any bytes.
  const info = yield* file === null ? fs.stat(target) : file.stat;
  if (info.type !== "File" || (file !== null && !sameFile(before, info)))
    return "rejected" as const;
  if ((yield* fs.realPath(target)) !== target) return "rejected" as const;
  if (file !== null && !sameFile(info, yield* fs.stat(target))) return "rejected" as const;
  return { file, info, target };
});
