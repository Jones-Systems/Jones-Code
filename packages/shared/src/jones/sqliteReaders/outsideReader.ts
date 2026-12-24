import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

/** How long copying must stand still, with none of our readers open, before we blame an outside one. */
const OUTSIDE_READER_STALL_MS = 1000;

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
  /** Report every finished checkpoint attempt. */
  readonly sample: (sample: CheckpointSample) => void;
}

export const inertOutsideReaderMonitor: OutsideReaderMonitor = {
  trackOwnReaders: () => {},
  sample: () => {},
};

/**
 * Logs when a reader outside the server appears to block checkpoints. It has no say in who waits:
 * nothing here may be used to admit or hold a read or write.
 */
export const makeOutsideReaderMonitor = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const now = () => Number(clock.monotonicTimeNanosUnsafe()) / 1e6;
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  const log = (effect: Effect.Effect<void>) => {
    try {
      runSync(effect);
    } catch {
      // Diagnostics must not disturb checkpoint handling.
    }
  };

  const ownReaders: Array<() => OwnReaders> = [];
  let checkpointedFrames: number | undefined;
  let stalledSince = 0;
  let quiet: { readonly since: number; readonly granted: number } | undefined;
  let warned = false;

  const sample = (next: CheckpointSample) => {
    const time = now();
    const fields = () => ({
      durationMs: Math.round(time - stalledSince),
      logFrames: next.logFrames,
      checkpointedFrames: next.checkpointedFrames,
    });
    if (!next.blocked || next.checkpointedFrames !== checkpointedFrames) {
      if (warned) {
        log(
          Effect.logInfo("SQLite checkpoints are moving again after an outside reader", fields()),
        );
      }
      warned = false;
      stalledSince = time;
      quiet = undefined;
    }
    checkpointedFrames = next.checkpointedFrames;
    if (!next.blocked || warned) return;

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
    warned = true;
    log(
      Effect.logWarning(
        "A reader outside the server appears to be blocking SQLite checkpoints; reads and writes wait until it closes",
        fields(),
      ),
    );
  };

  return {
    trackOwnReaders: (read) => {
      ownReaders.push(read);
    },
    sample,
  } satisfies OutsideReaderMonitor;
});
