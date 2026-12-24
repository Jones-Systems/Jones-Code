import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

const MiB = 1024 * 1024;

/** Twice what checkpoints normally leave, so only a log that cannot shrink counts. */
const LARGE_LOG_BYTES = 256 * MiB;

/** Copying the log back can grow the database by as much as the log holds before it shrinks. */
const RESERVE_BYTES = 256 * MiB;

export interface DatabaseLog {
  readonly bytes: number;
  readonly freeBytes: number;
}

/**
 * The database's write-ahead log and the space beside it, while that disk could not take the log
 * back, however large the disk is. Null otherwise, even if some disk is short for another reason.
 */
export const readThreat = (
  fs: Pick<FileSystem.FileSystem, "stat">,
  paths: { readonly dbPath: string; readonly stateDir: string },
  readFreeBytes: (directory: string) => Effect.Effect<{ readonly free: number } | null>,
): Effect.Effect<DatabaseLog | null> =>
  fs.stat(`${paths.dbPath}-wal`).pipe(
    Effect.map(({ size }) => Number(size)),
    Effect.timeoutOption("500 millis"),
    Effect.orElseSucceed(() => Option.none<number>()),
    Effect.flatMap((size) => {
      const bytes = Option.getOrElse(size, () => 0);
      return bytes < LARGE_LOG_BYTES
        ? Effect.succeed(null)
        : Effect.map(readFreeBytes(paths.stateDir), (disk) =>
            disk !== null && disk.free < bytes + RESERVE_BYTES
              ? { bytes, freeBytes: disk.free }
              : null,
          );
    }),
  );
