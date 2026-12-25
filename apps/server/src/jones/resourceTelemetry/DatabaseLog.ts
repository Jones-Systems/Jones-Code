// oxlint-disable-next-line effecttsgo/node-builtin-import -- Only splits a local path; the sampler runs without a Path service.
import * as NodePath from "node:path";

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
  fs: Pick<FileSystem.FileSystem, "realPath" | "stat">,
  dbPath: string,
  readFreeBytes: (directory: string) => Effect.Effect<{ readonly free: number } | null>,
): Effect.Effect<DatabaseLog | null> =>
  // SQLite keeps the log beside the resolved file, not beside a symlink to it.
  fs.realPath(dbPath).pipe(
    Effect.orElseSucceed(() => dbPath),
    Effect.flatMap((file) =>
      Effect.map(fs.stat(`${file}-wal`), ({ size }) => ({
        bytes: Number(size),
        directory: NodePath.dirname(file),
      })),
    ),
    Effect.timeoutOption("500 millis"),
    Effect.orElseSucceed(() => Option.none()),
    Effect.flatMap((log) => {
      if (Option.isNone(log) || log.value.bytes < LARGE_LOG_BYTES) return Effect.succeed(null);
      const { bytes, directory } = log.value;
      return Effect.map(readFreeBytes(directory), (disk) =>
        disk !== null && disk.free < bytes + RESERVE_BYTES ? { bytes, freeBytes: disk.free } : null,
      );
    }),
  );
