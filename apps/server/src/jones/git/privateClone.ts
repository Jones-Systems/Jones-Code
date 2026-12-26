// oxlint-disable effecttsgo/node-builtin-import -- Effect's file system has no call that removes only an empty folder.
import * as NodeFSP from "node:fs/promises";
import {
  SourceControlProviderKind,
  SourceControlRepositoryError,
} from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";

/*
 * Every clone attempt writes to a folder of its own, beside the destination, and moves the finished
 * clone into place. That folder is the only thing an attempt ever deletes. What is in the
 * destination may be someone's work, and nothing on disk can prove that it is not.
 */

const refuse = (detail: string) => (cause: unknown) =>
  new SourceControlRepositoryError({
    operation: "cloneRepository",
    provider: SourceControlProviderKind.make("unknown"),
    detail,
    cause,
  });

const MOVE_REFUSED =
  "The clone finished but could not be moved to its destination, because something else is there now. It was left as it is. Choose another folder and clone again.";

/**
 * Runs `clone` with a path inside a private folder, then moves what it made to `destinationPath`.
 * `onPlaced` runs in the same step as the move, so a caller that is interrupted can tell whether
 * the clone is in place.
 */
export const cloneThroughPrivateFolder = Effect.fn("cloneThroughPrivateFolder")(function* <A, E, R>(
  destinationPath: string,
  clone: (path: string) => Effect.Effect<A, E, R>,
  onPlaced: Effect.Effect<void> = Effect.void,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  // The destination itself can be a link to an empty folder, which a move would not follow.
  const resolveTarget = fileSystem
    .realPath(destinationPath)
    .pipe(
      Effect.catch(() =>
        fileSystem
          .realPath(path.dirname(destinationPath))
          .pipe(Effect.map((parent) => path.join(parent, path.basename(destinationPath)))),
      ),
    );

  const target = yield* resolveTarget.pipe(
    Effect.mapError(refuse("The clone destination could not be read.")),
  );
  const parent = path.dirname(target);
  const deviceOf = (folder: string) =>
    fileSystem.stat(folder).pipe(
      Effect.map((info) => info.dev),
      Effect.orElseSucceed(() => null),
    );
  const targetDevice = yield* deviceOf(target);
  if (targetDevice !== null && targetDevice !== (yield* deviceOf(parent))) {
    return yield* refuse(
      "The destination is the root of another drive. Choose a folder inside it.",
    )(undefined);
  }

  const place = (from: string) =>
    resolveTarget.pipe(
      Effect.flatMap((to) =>
        // Atomic, and refused by the system unless nothing or an empty folder is there.
        fileSystem.rename(from, to).pipe(
          Effect.catch(() =>
            // Windows also refuses an empty folder. This removes one, and nothing else.
            Effect.tryPromise({ try: () => NodeFSP.rmdir(to), catch: refuse(MOVE_REFUSED) }).pipe(
              Effect.andThen(fileSystem.rename(from, to)),
            ),
          ),
        ),
      ),
      Effect.mapError(refuse(MOVE_REFUSED)),
      Effect.andThen(onPlaced),
      Effect.uninterruptible,
    );

  return yield* Effect.acquireUseRelease(
    fileSystem
      .makeTempDirectory({ directory: parent, prefix: `.${path.basename(target)}.clone-` })
      .pipe(
        Effect.mapError(refuse(`Cloning needs to create a folder in ${parent}, and could not.`)),
      ),
    (folder) => {
      const made = path.join(folder, path.basename(target));
      return clone(made).pipe(Effect.tap(() => place(made)));
    },
    (folder) =>
      fileSystem.remove(folder, { recursive: true, force: true }).pipe(
        // An interrupted git can still be closing its files.
        Effect.retry({ schedule: Schedule.spaced("200 millis"), times: 5 }),
        Effect.ignoreCause({ log: true }),
      ),
  );
});
