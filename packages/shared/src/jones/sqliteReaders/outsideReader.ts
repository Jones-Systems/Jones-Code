// oxlint-disable-next-line effecttsgo/node-builtin-import -- Checkpoint admission is synchronous, so its callbacks start these reads and take the answer later.
import * as NodeFSP from "node:fs/promises";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

/** How long copying must stand still, with none of our readers open, before we blame an outside one. */
const OUTSIDE_READER_STALL_MS = 1000;

/**
 * Largest WAL we grow while an outside reader blocks checkpoints. Past it, writes wait again: a
 * full disk would fail this server and everything else on the machine, a paused write resumes.
 */
const OUTSIDE_READER_WAL_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Free space to keep beyond the WAL's own size. Copying the WAL back can grow the database by as
 * much as the WAL holds before any of it is given back.
 */
const FREE_SPACE_RESERVE_BYTES = 256 * 1024 * 1024;

const FALLBACK_RETRY_MS = 1000;

export interface OutsideReaderLimits {
  readonly walLimitBytes?: number | undefined;
  /** Free bytes on the database's file system. */
  readonly readFreeBytes?: (() => Promise<number>) | undefined;
}

/** Leases open now, and how many were ever granted, so a short lease between samples still shows. */
export interface OwnReaders {
  readonly active: number;
  readonly granted: number;
}

interface CheckpointSample {
  readonly logFrames: number;
  readonly checkpointedFrames: number;
  /** The WAL is over its limit and this attempt could not reset it. */
  readonly blocked: boolean;
  /** SQLite let this attempt copy. False while another connection was checkpointing. */
  readonly attempted: boolean;
  /** No statement of our own writer overlapped this attempt. */
  readonly writerIdle: boolean;
}

export interface OutsideReaderMonitor {
  readonly trackOwnReaders: (read: () => OwnReaders) => void;
  /** Report every finished checkpoint attempt, before publishing the state it leads to. */
  readonly sample: (sample: CheckpointSample) => void;
  /** An outside reader is why the WAL cannot shrink, so holding our own reads cannot help. */
  readonly active: () => boolean;
  /**
   * As `active`, while the disk has room for one more write. Only ask for a waiting write: each
   * write needs a new disk reading, which this starts and `onDiskRead` announces.
   */
  readonly admitsWrites: () => boolean;
  /** Report every admitted write: the last disk reading no longer describes the WAL. */
  readonly wrote: () => void;
  readonly onDiskRead: (listener: () => void) => void;
  /**
   * The same limits once no checkpoint worker reports attempts. `copiesEverything` is a passive
   * checkpoint on the writer; a WAL that it can empty is blocked by nobody.
   */
  readonly awaitRoom: (copiesEverything: Effect.Effect<boolean>) => Effect.Effect<void>;
}

export const inertOutsideReaderMonitor: OutsideReaderMonitor = {
  trackOwnReaders: () => {},
  sample: () => {},
  active: () => false,
  admitsWrites: () => false,
  wrote: () => {},
  onDiskRead: () => {},
  awaitRoom: () => Effect.void,
};

/**
 * Decides only who waits; SQLite's locks still decide what may be copied or reset. The verdict lasts
 * while the copied frame count stands still: readers admitted since start at newer frames, so any
 * movement means the outside snapshot is gone and normal gating must resume.
 */
export const makeOutsideReaderMonitor = Effect.fnUntraced(function* (
  filename: string,
  limits: OutsideReaderLimits = {},
) {
  const walLimitBytes = limits.walLimitBytes ?? OUTSIDE_READER_WAL_LIMIT_BYTES;
  const readFreeBytes =
    limits.readFreeBytes ??
    (async () => {
      const { bavail, bsize } = await NodeFSP.statfs(filename);
      return bavail * bsize;
    });
  const clock = yield* Clock.Clock;
  const now = () => Number(clock.monotonicTimeNanosUnsafe()) / 1e6;
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  const log = (effect: Effect.Effect<void>) => {
    try {
      runSync(effect);
    } catch {
      // Diagnostics must not change admission.
    }
  };

  const ownReaders: Array<() => OwnReaders> = [];
  let checkpointedFrames: number | undefined;
  let logFrames = 0;
  let stalledSince = 0;
  let quiet: { readonly since: number; readonly granted: number } | undefined;
  let episode:
    | { readonly stalledSince: number; writes: "unread" | "reading" | "admitted" | "held" }
    | undefined;
  let holdLogged = false;
  let diskRead = () => {};

  const fields = (since: number) => ({
    durationMs: Math.round(now() - since),
    logFrames,
    checkpointedFrames: checkpointedFrames ?? 0,
  });

  const readWalBytes = async () => {
    try {
      return (await NodeFSP.stat(`${filename}-wal`)).size;
    } catch (cause) {
      if (Predicate.hasProperty(cause, "code") && cause.code === "ENOENT") return 0;
      throw cause;
    }
  };

  /** Why no more may be written while something blocks checkpoints, from the disk as it is now. */
  const readHoldReason = async (): Promise<string | undefined> => {
    try {
      const walBytes = await readWalBytes();
      if (walBytes >= walLimitBytes) return "the WAL reached its size limit";
      const freeBytes = await readFreeBytes();
      return freeBytes >= walBytes + FREE_SPACE_RESERVE_BYTES
        ? undefined
        : "the disk is nearly full";
    } catch {
      // Unknown growth is not bounded growth.
      return "the WAL size or free disk space cannot be read";
    }
  };

  const logHold = (reason: string, since: number) => {
    if (holdLogged) return;
    holdLogged = true;
    log(
      Effect.logError(
        `SQLite writes are paused: ${reason} while a reader outside the server appears to be blocking checkpoints. Writes resume when that reader closes or there is room again`,
        { ...fields(since), walLimitBytes },
      ),
    );
  };

  const sample = (next: CheckpointSample) => {
    const time = now();
    const moved = next.checkpointedFrames !== checkpointedFrames;
    const previous = episode;
    if (!next.blocked || moved) {
      if (previous !== undefined) {
        episode = undefined;
        holdLogged = false;
        logFrames = next.logFrames;
        checkpointedFrames = next.checkpointedFrames;
        log(
          Effect.logInfo(
            "SQLite checkpoints are moving again after an outside reader",
            fields(previous.stalledSince),
          ),
        );
      }
      stalledSince = time;
      quiet = undefined;
    }
    logFrames = next.logFrames;
    checkpointedFrames = next.checkpointedFrames;
    if (episode?.writes === "held") episode.writes = "unread"; // Space may be back: read again.
    if (!next.blocked || episode !== undefined) return;

    let active = 0;
    let granted = 0;
    for (const read of ownReaders) {
      const own = read();
      active += own.active;
      granted += own.granted;
    }
    if (!next.attempted || !next.writerIdle || active > 0) {
      quiet = undefined;
      return;
    }
    if (quiet === undefined || quiet.granted !== granted) {
      quiet = { since: time, granted };
      return;
    }
    if (time - quiet.since < OUTSIDE_READER_STALL_MS) return;
    episode = { stalledSince, writes: "unread" };
    log(
      Effect.logWarning(
        "A reader outside the server appears to be blocking SQLite checkpoints; reads and writes continue while the WAL grows",
        { ...fields(stalledSince), walLimitBytes },
      ),
    );
  };

  return {
    trackOwnReaders: (read) => {
      ownReaders.push(read);
    },
    sample,
    active: () => episode !== undefined,
    admitsWrites: () => {
      const current = episode;
      if (current?.writes === "unread") {
        current.writes = "reading";
        void readHoldReason().then((reason) => {
          if (episode !== current) return;
          current.writes = reason === undefined ? "admitted" : "held";
          if (reason !== undefined) logHold(reason, current.stalledSince);
          diskRead();
        });
      }
      return current?.writes === "admitted";
    },
    wrote: () => {
      if (episode?.writes === "admitted") episode.writes = "unread";
    },
    onDiskRead: (listener) => {
      diskRead = listener;
    },
    awaitRoom: Effect.fnUntraced(function* (copiesEverything) {
      const since = now();
      while (true) {
        const reason = yield* Effect.promise(readHoldReason);
        if (reason === undefined || (yield* copiesEverything)) {
          holdLogged = false;
          return;
        }
        logHold(reason, since);
        yield* Effect.sleep(FALLBACK_RETRY_MS);
      }
    }),
  } satisfies OutsideReaderMonitor;
});
