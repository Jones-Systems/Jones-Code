// oxlint-disable-next-line effecttsgo/node-builtin-import -- Checkpoint admission is synchronous, so the WAL ceiling is read with a synchronous stat.
import * as NodeFS from "node:fs";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

/** How long copying must stand still, with none of our readers open, before we blame an outside one. */
const OUTSIDE_READER_STALL_MS = 1000;

/**
 * Largest WAL we grow while an outside reader blocks checkpoints. Past it, writes wait again: a
 * full disk would fail this server and everything else on the machine, a paused write resumes.
 */
const OUTSIDE_READER_WAL_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;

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
  /** No statement of our own writer overlapped this attempt. */
  readonly writerIdle: boolean;
}

export interface OutsideReaderMonitor {
  readonly trackOwnReaders: (read: () => OwnReaders) => void;
  /** Report every finished checkpoint attempt, before publishing the state it leads to. */
  readonly sample: (sample: CheckpointSample) => void;
  /** An outside reader is why the WAL cannot shrink, so holding our own reads cannot help. */
  readonly active: () => boolean;
  /** As `active`, until the WAL reaches its ceiling. */
  readonly admitsWrites: () => boolean;
}

export const inertOutsideReaderMonitor: OutsideReaderMonitor = {
  trackOwnReaders: () => {},
  sample: () => {},
  active: () => false,
  admitsWrites: () => false,
};

/**
 * Decides only who waits; SQLite's locks still decide what may be copied or reset. The verdict lasts
 * while the copied frame count stands still: readers admitted since start at newer frames, so any
 * movement means the outside snapshot is gone and normal gating must resume.
 */
export const makeOutsideReaderMonitor = Effect.fnUntraced(function* (
  filename: string,
  walLimitBytes = OUTSIDE_READER_WAL_LIMIT_BYTES,
) {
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
  let episode: { readonly stalledSince: number; writesHeld: boolean } | undefined;

  const fields = (since: number) => ({
    durationMs: Math.round(now() - since),
    logFrames,
    checkpointedFrames: checkpointedFrames ?? 0,
  });

  const walAtLimit = () => {
    try {
      return NodeFS.statSync(`${filename}-wal`).size >= walLimitBytes;
    } catch {
      // Unknown growth is not bounded growth.
      return true;
    }
  };

  const sample = (next: CheckpointSample) => {
    const time = now();
    const moved = next.checkpointedFrames !== checkpointedFrames;
    const previous = episode;
    if (!next.blocked || moved) {
      if (previous !== undefined) {
        episode = undefined;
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
    if (!next.blocked || episode !== undefined) return;

    let active = 0;
    let granted = 0;
    for (const read of ownReaders) {
      const own = read();
      active += own.active;
      granted += own.granted;
    }
    if (!next.writerIdle || active > 0) {
      quiet = undefined;
      return;
    }
    if (quiet === undefined || quiet.granted !== granted) {
      quiet = { since: time, granted };
      return;
    }
    if (time - quiet.since < OUTSIDE_READER_STALL_MS) return;
    episode = { stalledSince, writesHeld: false };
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
      if (episode === undefined) return false;
      if (!episode.writesHeld && walAtLimit()) {
        // Latched: the WAL cannot shrink before this episode ends.
        episode.writesHeld = true;
        log(
          Effect.logError(
            "SQLite writes are paused: the WAL reached its size limit while a reader outside the server appears to be blocking checkpoints. Writes resume when that reader closes",
            { ...fields(episode.stalledSince), walLimitBytes },
          ),
        );
      }
      return !episode.writesHeld;
    },
  } satisfies OutsideReaderMonitor;
});
