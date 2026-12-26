// oxlint-disable-next-line effecttsgo/node-builtin-import -- The watch runs outside any request, on file sizes only.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- An unreferenced timer must not keep the process alive.
import * as NodeTimers from "node:timers";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

/** How long copying must stand still, with none of our readers open, before we blame an outside one. */
const OUTSIDE_READER_STALL_MS = 1000;

/** Leases open now, and how many were ever granted, so a short lease between samples still shows. */
export interface OwnReaders {
  readonly active: number;
  readonly granted: number;
  /** Which grant the longest-open lease was; 0 when a reader cannot be proved stopped. */
  readonly oldest: number | undefined;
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
  /** An outside reader is why the WAL cannot shrink, so holding our own work cannot help. */
  readonly active: () => boolean;
}

export const inertOutsideReaderMonitor: OutsideReaderMonitor = {
  trackOwnReaders: () => {},
  sample: () => {},
  active: () => false,
};

/**
 * It may only admit work that would otherwise wait, never hold any: a growing database is better
 * than a stopped server. Readers admitted since start at newer frames, so the verdict ends when
 * copying moves, or when a reader of ours that may share the outside reader's frame stays open.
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
  let blocking = false;
  let fullyCopied = false;
  /** When copying last started to move after standing still for the whole delay. */
  let movingSince: number | undefined;
  /** Grants so far when a write first left frames uncopied: only those leases can have taken over. */
  let takeover: { readonly since: number; readonly granted: ReadonlyArray<number> } | undefined;

  const sample = (next: CheckpointSample) => {
    const time = now();
    const fields = () => ({
      durationMs: Math.round(time - stalledSince),
      logFrames: next.logFrames,
      checkpointedFrames: next.checkpointedFrames,
    });
    const own = ownReaders.map((read) => read());
    const checkForTakeover = () => {
      takeover = { since: time, granted: own.map((readers) => readers.granted) };
    };
    if (!next.blocked || next.checkpointedFrames !== checkpointedFrames) {
      movingSince ??= time;
      if (blocking && next.blocked && time - movingSince < OUTSIDE_READER_STALL_MS) {
        // Often the next outside reader is already there. Unless copying keeps moving or one of
        // our own readers is what stops it now, writes need not pause for a second diagnosis.
        checkForTakeover();
        stalledSince = time;
      } else if (blocking) {
        log(
          Effect.logInfo("SQLite checkpoints are moving again after an outside reader", fields()),
        );
        blocking = false;
      }
      if (!blocking) {
        stalledSince = time;
        quiet = undefined;
        takeover = undefined;
      }
    } else if (next.attempted && time - stalledSince >= OUTSIDE_READER_STALL_MS) {
      // A shorter stop is one of our own reads passing through, not another outside reader.
      movingSince = undefined;
    }
    checkpointedFrames = next.checkpointedFrames;
    const wasFullyCopied = fullyCopied;
    fullyCopied = next.logFrames === next.checkpointedFrames;
    if (!next.blocked) return;

    if (blocking) {
      // From a fully copied WAL our reader can take over from the outside one without any copying.
      if (wasFullyCopied && !fullyCopied) checkForTakeover();
      const candidates = takeover;
      if (candidates === undefined) return;
      const open = own.some(
        ({ oldest }, index) => oldest !== undefined && oldest <= candidates.granted[index]!,
      );
      if (open && time - candidates.since < OUTSIDE_READER_STALL_MS) return;
      takeover = undefined;
      // Ordinary short reads are always passing through; only one that stays can hold copying back.
      if (!open) return;
      blocking = false;
      quiet = undefined;
      log(
        Effect.logInfo(
          "SQLite checkpoints may now wait for one of our own readers instead of an outside one; checking the cause again",
          fields(),
        ),
      );
      return;
    }
    const granted = own.reduce((total, readers) => total + readers.granted, 0);
    if (!next.attempted || !next.writerIdle || own.some((readers) => readers.active > 0)) {
      quiet = undefined;
      return;
    }
    if (quiet === undefined || quiet.granted !== granted) {
      quiet = { since: time, granted };
      return;
    }
    if (time - quiet.since < OUTSIDE_READER_STALL_MS) return;
    blocking = true;
    log(
      Effect.logWarning(
        "A reader outside the server appears to be blocking SQLite checkpoints; reads and writes continue while the WAL grows",
        fields(),
      ),
    );
  };

  return {
    trackOwnReaders: (read) => {
      ownReaders.push(read);
    },
    sample,
    active: () => blocking,
  } satisfies OutsideReaderMonitor;
});

export interface WalSpaceOptions {
  readonly intervalMs?: number | undefined;
  /** The interval while something outside the server keeps the WAL growing. */
  readonly blockedIntervalMs?: number | undefined;
  readonly walWarnBytes?: number | undefined;
  /** Free bytes on the database's file system. */
  readonly readFreeBytes?: (() => Promise<number>) | undefined;
}

const WAL_SPACE_INTERVAL_MS = 30_000;
const WAL_SPACE_BLOCKED_INTERVAL_MS = 2000;
const WAL_WARN_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Free space to want beyond the WAL's own size. Copying the WAL back can grow the database by as
 * much as the WAL holds before any of it is given back.
 */
const FREE_SPACE_RESERVE_BYTES = 256 * 1024 * 1024;

/** Runs now and then repeatedly, without keeping the process alive. */
const repeatUnreferenced = (run: () => void, intervalMs: number) => {
  run();
  // oxlint-disable-next-line effecttsgo/global-timers -- Effect timers keep the process alive; this one is unreferenced.
  const timer = NodeTimers.setInterval(run, intervalMs);
  timer.unref();
  return () => NodeTimers.clearInterval(timer);
};

/** Logs once when the WAL or the disk needs attention, and once when it no longer does. */
export const watchWalSpace = Effect.fnUntraced(function* (
  filename: string,
  /** Whether an outside reader blocks checkpoints now, when the WAL can only grow. */
  blocked: () => boolean,
  options: WalSpaceOptions = {},
) {
  const walWarnBytes = options.walWarnBytes ?? WAL_WARN_BYTES;
  const readFreeBytes =
    options.readFreeBytes ??
    (async () => {
      const { bavail, bsize } = await NodeFSP.statfs(filename);
      return bavail * bsize;
    });
  const readWalBytes = async () => {
    try {
      return (await NodeFSP.stat(`${filename}-wal`)).size;
    } catch (cause) {
      if (Predicate.hasProperty(cause, "code") && cause.code === "ENOENT") return 0;
      throw cause;
    }
  };
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  let closed = false;
  let checking = false;
  const reported = new Set<string>();
  const report = (problem: string, present: boolean, fields: Record<string, number>) => {
    if (closed || present === reported.has(problem)) return;
    if (present) reported.add(problem);
    else reported.delete(problem);
    runFork(
      present
        ? Effect.logError(`SQLite storage needs attention: ${problem}. Writes continue`, fields)
        : Effect.logInfo(
            `SQLite storage no longer needs attention: resolved that ${problem}`,
            fields,
          ),
    );
  };
  const check = async () => {
    if (checking) return;
    checking = true;
    try {
      const walBytes = await readWalBytes();
      report("the WAL is unusually large", walBytes >= walWarnBytes, { walBytes });
      const freeBytes = await readFreeBytes();
      report("the disk is nearly full", freeBytes < walBytes + FREE_SPACE_RESERVE_BYTES, {
        walBytes,
        freeBytes,
      });
      report("the WAL size or free disk space cannot be read", false, {});
    } catch {
      report("the WAL size or free disk space cannot be read", true, {});
    } finally {
      checking = false;
    }
  };
  const blockedIntervalMs = options.blockedIntervalMs ?? WAL_SPACE_BLOCKED_INTERVAL_MS;
  const ticks = Math.max(
    1,
    Math.round((options.intervalMs ?? WAL_SPACE_INTERVAL_MS) / blockedIntervalMs),
  );
  let tick = 0;
  const checkWhenDue = () => {
    if (blocked() || tick % ticks === 0) void check();
    tick++;
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => repeatUnreferenced(checkWhenDue, blockedIntervalMs)),
    (stop) =>
      Effect.sync(() => {
        closed = true;
        stop();
      }),
  );
});
