import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestWatchUnavailableIssue } from "@t3tools/contracts/jones/pullRequestCheckObservation";
import type { OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";
import type {
  ThreadPullRequestSnapshot,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { QUIET_SYNC_INTERVAL_MS } from "../../orchestration-v2/PullRequestSyncReactor.ts";
import * as ReactorRegistry from "../liveness/ReactorRegistry.ts";
import { bounded } from "./bounded.ts";

const MINUTE = 60_000;
/** Checks take minutes; faster sweeps waste the account's shared host quota. */
const SWEEP_EVERY_MS = 2 * MINUTE;
/** Reading stops here so the wakes a pass already found are still sent. */
export const READS_LIMIT_MS = 4 * MINUTE;
/** A pass that lasts this long is abandoned, which frees the next one. */
export const PASS_LIMIT_MS = 5 * MINUTE;
const FEED_CLEANUP_LIMIT_MS = 10_000;

/**
 * A healthy loop completes a sweep at most `SWEEP_EVERY_MS + PASS_LIMIT_MS` (7 minutes) after the
 * last. The registry calls a loop stale after three of these without one, so past 9 minutes.
 */
const BEAT_EVERY_MS = 3 * MINUTE;
/**
 * Longer than a pass can last, so a restarted loop has had its chance by the next check, and short
 * enough that a stall ends in minutes. A healthy check reads memory and the local database only.
 */
const CHECK_EVERY_MS = 5 * MINUTE;
/** A check waits on one pass in flight and one of its own; anything longer is itself hung. */
const CHECK_LIMIT_MS = 3 * PASS_LIMIT_MS;
/** Restarts, or fresh reads of one pull request, before its waiting threads are told. */
const REPAIR_TRIES = 3;
/** Once they are told, a loop that stays broken is restarted every this many checks. */
const LATER_RESTART_CHECKS = 6;
/** How long finished checks may sit in the link's snapshot unseen by the watch: two sweeps. */
const MISSED_AFTER_MS = 2 * SWEEP_EVERY_MS;
/** A host that confirms checks still run, against the snapshot, is asked again this much later. */
const CONFIRMED_FOR_MS = 30 * MINUTE;

/**
 * How often the wall clock is looked at, and how late that look must be to mean the machine slept.
 * Time slept is no sign of a stalled loop.
 */
const CLOCK_EVERY_MS = 30_000;
const SLEPT_AFTER_MS = 60_000;

const SWEEP_LOOP = ReactorRegistry.ReactorId.make("pull-request-watch.sweep");
const CHECK_LOOP = ReactorRegistry.ReactorId.make("pull-request-watch.check");
const CLOCK_LOOP = ReactorRegistry.ReactorId.make("pull-request-watch.clock");

const sweepUnavailableIssue: PullRequestWatchUnavailableIssue = {
  kind: "pull-request-watch.unavailable",
  message:
    "The pull request watcher could not recover after repeated restarts. Check and merge notifications may be delayed.",
};

/** A watch whose thread waits to hear about checks. */
export interface AwaitedWatch {
  /** The watch, distinct from an earlier or later one on the same thread and pull request. */
  readonly key: string;
  /** The project's view of the pull request, which reads and pauses are kept by. */
  readonly groupKey: string;
  readonly pullRequest: string;
  readonly threadId: ThreadId;
  readonly watch: ThreadPullRequestWatch;
  readonly snapshot: ThreadPullRequestSnapshot | null;
}

/** `paused` is a host rate limit, which the watch reports itself. */
export type FreshRead = "read" | "paused" | "failed";

export interface WatchFailure {
  readonly minutes: number;
  /** The checks the link's own sync saw finish, or null when the whole loop is down. */
  readonly finished: string | null;
}

export interface WatchLoops<E> {
  /** One sweep; false when it did not complete. */
  readonly sweep: Effect.Effect<boolean>;
  /** Runs after each sweep. */
  readonly follow: Effect.Effect<void>;
  /** Wraps each sweep with what follows it, so both can share what they read. */
  readonly together?: <A, E2, R>(effect: Effect.Effect<A, E2, R>) => Effect.Effect<A, E2, R>;
  /** The watches waiting on checks, from the local database. */
  readonly awaited: Effect.Effect<ReadonlyArray<AwaitedWatch>, E>;
  /** Reads the named pull requests from the host whatever is remembered about them. */
  readonly readFresh: (
    watches: ReadonlyArray<AwaitedWatch>,
  ) => Effect.Effect<ReadonlyMap<string, FreshRead>>;
  /** Whether the last read of the watch's pull request succeeded. */
  readonly wasRead: (watch: AwaitedWatch) => boolean;
  /** Sets or clears the environment's sweep issue. The publisher coalesces equal reports. */
  readonly setSweepIssue: (issue: PullRequestWatchUnavailableIssue | null) => Effect.Effect<void>;
  /** Ends the watches with one wake for each thread, and returns the threads woken. */
  readonly giveUp: (
    watches: ReadonlyMap<string, WatchFailure>,
  ) => Effect.Effect<ReadonlySet<ThreadId>>;
}

interface Missed {
  /** The watch's own answer. A new head or a push changes it, and the snapshot may lag behind. */
  readonly answer: string;
  readonly answeredAt: { readonly wall: number; readonly awake: number };
  /** The finished snapshot the watch has not caught up with, and when it was first noticed. */
  readonly finished: { readonly snapshot: string; readonly awake: number } | null;
  readonly tries: number;
  readonly confirmedAt: number | null;
}

/** The checks a snapshot shows finished, or null while any may still run. */
const finishedChecks = (snapshot: ThreadPullRequestSnapshot | null): string | null =>
  snapshot === null
    ? null
    : snapshot.state !== "open"
      ? snapshot.state
      : snapshot.checksState === "passing" || snapshot.checksState === "failing"
        ? snapshot.checksState
        : null;

const toMinutes = (ms: number) => Math.max(0, Math.round(ms / MINUTE));

/**
 * Restarts the watch loop when it ends or stops completing sweeps, and rereads a pull request whose
 * thread still waits on checks `PullRequestSyncReactor` saw finish. When that does not help, the
 * waiting threads are told once and their watches end, so a later recovery cannot wake them twice.
 */
export const superviseWatches = Effect.fn("PullRequestWatch.supervise")(function* <E>(
  loops: WatchLoops<E>,
) {
  // Its own registry, like every supervised loop so far: nothing reads a shared one yet.
  const registry = yield* ReactorRegistry.make();
  const spec = (id: ReactorRegistry.ReactorId, beatEveryMs: number) =>
    ({
      id,
      serves: ["pr_checks", "pr_merge"],
      mode: "sweep",
      beatEveryMs,
      restart: "supervised",
    }) satisfies ReactorRegistry.ReactorSpec;

  let restarts = 0;
  let clockSeenAt = yield* Clock.currentTimeMillis;
  /** On the clock that leaves out time slept, as is every span reported or judged below. */
  let lastSweepAwake = clockSeenAt;
  /** Wall time the machine slept: in all, and since the sweep loop last started or completed one. */
  let slept = 0;
  let sleptSinceBeat = 0;
  let sleptSinceCheck = false;
  let nudge = Deferred.makeUnsafe<void>();

  /** Notices a sleep or a clock change, and asks for a sweep at once after one. */
  const lookAtClock = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const elapsed = now - clockSeenAt;
    clockSeenAt = now;
    if (elapsed >= 0 && elapsed <= CLOCK_EVERY_MS + SLEPT_AFTER_MS) return now;
    const jump = elapsed - (elapsed < 0 ? 0 : CLOCK_EVERY_MS);
    slept += jump;
    sleptSinceBeat += jump;
    sleptSinceCheck = true;
    yield* Deferred.succeed(nudge, undefined);
    return now;
  });

  const waitForNextSweep = Effect.suspend(() => {
    nudge = Deferred.makeUnsafe<void>();
    return Deferred.await(nudge).pipe(Effect.timeoutOption(SWEEP_EVERY_MS));
  });
  const sweepAndFollow = Effect.gen(function* () {
    if (yield* loops.sweep) {
      lastSweepAwake = (yield* lookAtClock) - slept;
      yield* registry.beat(SWEEP_LOOP);
      sleptSinceBeat = 0;
      restarts = 0;
      yield* loops.setSweepIssue(null);
    }
    yield* loops.follow;
  });
  const sweepLoop = Effect.gen(function* () {
    yield* lookAtClock;
    sleptSinceBeat = 0;
    while (true) {
      yield* loops.together?.(sweepAndFollow) ?? sweepAndFollow;
      yield* waitForNextSweep;
    }
  });

  const missed = new Map<string, Missed>();
  /**
   * The pull requests each thread was told the watch failed, until a read of one works again. By
   * pull request, since a notice names only its own and the thread still waits on the others.
   */
  const told = new Set<string>();
  const toldKey = ({ threadId, pullRequest }: AwaitedWatch) => `${threadId} ${pullRequest}`;

  const giveUp = Effect.fnUntraced(function* (
    watches: ReadonlyArray<AwaitedWatch>,
    failureOf: (watch: AwaitedWatch) => WatchFailure,
  ) {
    const untold = watches.filter((watch) => !told.has(toldKey(watch)));
    if (untold.length === 0) return;
    const woken = yield* loops.giveUp(
      new Map(untold.map((watch) => [watch.key, failureOf(watch)])),
    );
    for (const watch of untold) if (woken.has(watch.threadId)) told.add(toldKey(watch));
    yield* Effect.logError("pull request watch could not be repaired", {
      threads: [...woken],
      notReached: [...new Set(untold.map(({ threadId }) => threadId))].filter(
        (threadId) => !woken.has(threadId),
      ),
      pullRequests: [...new Set(untold.map(({ pullRequest }) => pullRequest))],
    });
  });

  /** Restarts a sweep loop that stopped completing sweeps, whether it hangs or keeps failing. */
  const checkLoop = Effect.fnUntraced(function* (
    now: number,
    justSlept: boolean,
    awaited: ReadonlyArray<AwaitedWatch>,
  ) {
    const health = (yield* registry.health(now - sleptSinceBeat)).find(
      ({ id }) => id === SWEEP_LOOP,
    );
    const stale = health?.state === "stale" && health.missedBeats > 0;
    // The first restart is judged again at the next check, not after another whole stale window.
    if (!stale && restarts === 0) return true;
    // A sleep can cut short the sweep a restart began, which is no evidence against it.
    if (justSlept) return false;
    const minutes = toMinutes(now - slept - lastSweepAwake);
    if (restarts >= REPAIR_TRIES) {
      yield* loops.setSweepIssue(sweepUnavailableIssue);
      yield* giveUp(awaited, () => ({ minutes, finished: null }));
    }
    restarts += 1;
    if (restarts <= REPAIR_TRIES || (restarts - REPAIR_TRIES) % LATER_RESTART_CHECKS === 0) {
      yield* registry.restart(
        SWEEP_LOOP,
        `No pull request watch sweep completed for ${minutes} minutes (restart ${restarts})`,
      );
    }
    return false;
  });

  /** Rereads pull requests whose checks finished without the watch noticing, whatever the reason. */
  const checkMissed = Effect.fnUntraced(function* (
    now: number,
    awaited: ReadonlyArray<AwaitedWatch>,
  ) {
    const awake = now - slept;
    const present = new Set(awaited.map(({ key }) => key));
    for (const key of missed.keys()) if (!present.has(key)) missed.delete(key);
    const due = awaited.filter(({ key, watch, snapshot }) => {
      const answer = `${watch.headSha} ${watch.checksPending}`;
      const previous = missed.get(key);
      const same = previous?.answer === answer ? previous : undefined;
      const answeredAt = same?.answeredAt ?? { wall: now, awake };
      const checks = finishedChecks(snapshot);
      const seen = checks === null ? null : `${checks} ${snapshot!.syncedAt}`;
      const finished =
        seen === null
          ? null
          : same?.finished?.snapshot === seen
            ? same.finished
            : { snapshot: seen, awake };
      const next: Missed = {
        answer,
        answeredAt,
        finished,
        tries: finished === null ? 0 : (same?.tries ?? 0),
        confirmedAt: finished === null ? null : (same?.confirmedAt ?? null),
      };
      missed.set(key, next);
      if (finished === null) return false;
      if (next.confirmedAt !== null && awake - next.confirmedAt < CONFIRMED_FOR_MS) return false;
      // A snapshot from before the watch's answer can show an older head's checks. The sync reads
      // an open pull request at least every QUIET_SYNC_INTERVAL_MS, so one unchanged for longer is
      // about this head.
      const current = Date.parse(snapshot!.syncedAt) >= answeredAt.wall;
      return (
        awake - finished.awake >= MISSED_AFTER_MS &&
        (current || awake - answeredAt.awake >= QUIET_SYNC_INTERVAL_MS + MISSED_AFTER_MS)
      );
    });
    if (due.length === 0) return;
    const minutesOf = ({ key }: AwaitedWatch) =>
      toMinutes(awake - (missed.get(key)?.finished?.awake ?? awake));
    for (const watch of due) {
      yield* Effect.logWarning("pull request watch missed finished checks; reading them again", {
        threadId: watch.threadId,
        pullRequest: watch.pullRequest,
        checks: finishedChecks(watch.snapshot),
        minutes: minutesOf(watch),
        attempt: (missed.get(watch.key)?.tries ?? 0) + 1,
      });
    }
    const reads = yield* loops.readFresh(due);
    const failed: Array<AwaitedWatch> = [];
    for (const watch of due) {
      const state = missed.get(watch.key);
      const read = reads.get(watch.groupKey) ?? "failed";
      if (state === undefined || read === "paused") continue;
      if (read === "read") {
        missed.set(watch.key, { ...state, tries: 0, confirmedAt: awake });
        continue;
      }
      missed.set(watch.key, { ...state, tries: state.tries + 1 });
      if (state.tries + 1 >= REPAIR_TRIES) failed.push(watch);
    }
    if (failed.length === 0) return;
    // A fresh read that ended the watch, as a merge does, also leaves nothing remembered.
    const waiting = new Set((yield* loops.awaited).map(({ key }) => key));
    yield* giveUp(
      failed.filter(({ key }) => waiting.has(key)),
      (watch) => ({ minutes: minutesOf(watch), finished: finishedChecks(watch.snapshot) }),
    );
  });

  const check = Effect.gen(function* () {
    const now = yield* lookAtClock;
    const justSlept = sleptSinceCheck;
    sleptSinceCheck = false;
    const awaited = yield* loops.awaited;
    const healthy = yield* checkLoop(now, justSlept, awaited);
    if (healthy) {
      for (const watch of awaited) if (loops.wasRead(watch)) told.delete(toldKey(watch));
    }
    yield* checkMissed(now, awaited);
  }).pipe(Effect.withSpan("PullRequestWatch.check"));

  const checkLoopForever = Effect.sleep(CHECK_EVERY_MS).pipe(
    Effect.andThen(bounded(check, CHECK_LIMIT_MS)),
    Effect.flatMap((done) =>
      Option.isSome(done) ? Effect.void : Effect.logWarning("pull request watch check timed out"),
    ),
    Effect.catchCause((cause) => Effect.logWarning("pull request watch check failed", { cause })),
    Effect.andThen(registry.beat(CHECK_LOOP)),
    Effect.forever,
  );
  const clockLoop = Effect.sleep(CLOCK_EVERY_MS).pipe(
    Effect.andThen(lookAtClock),
    Effect.andThen(registry.beat(CLOCK_LOOP)),
    Effect.forever,
  );

  /** Restarts the loop whenever it ends. A quiet event stream is healthy, so nothing expects beats. */
  const keepRunning = <E2, R>(name: string, loop: Effect.Effect<unknown, E2, R>) =>
    registry
      .fork(
        {
          ...spec(ReactorRegistry.ReactorId.make(`pull-request-watch.${name}`), 24 * 60 * MINUTE),
          mode: "event",
        },
        loop,
      )
      .pipe(Effect.orDie);

  const start = Effect.gen(function* () {
    clockSeenAt = yield* Clock.currentTimeMillis;
    lastSweepAwake = clockSeenAt;
    yield* registry.fork(spec(SWEEP_LOOP, BEAT_EVERY_MS), sweepLoop);
    yield* registry.fork(spec(CLOCK_LOOP, CLOCK_EVERY_MS), clockLoop);
    yield* registry.fork(spec(CHECK_LOOP, CHECK_EVERY_MS), checkLoopForever);
  }).pipe(Effect.orDie);

  return { keepRunning, start };
});

/** Stops a host feed without waiting on a cleanup that hangs, such as an unsubscribe request. */
export const makeFeedStopper = () => {
  const stuck = new Set<string>();
  return (feeds: Iterable<string>, stop: (feed: string) => Effect.Effect<void>) =>
    Effect.suspend(() => {
      const names = [...feeds];
      for (const feed of stuck) if (!names.includes(feed)) stuck.delete(feed);
      return Effect.forEach(
        names.filter((feed) => !stuck.has(feed)),
        (feed) =>
          bounded(stop(feed), FEED_CLEANUP_LIMIT_MS).pipe(
            Effect.flatMap((stopped) => {
              if (Option.isSome(stopped)) return Effect.void;
              stuck.add(feed);
              return Effect.logWarning("pull request watch feed did not stop in time", {
                pullRequest: feed,
              });
            }),
          ),
        { concurrency: "unbounded", discard: true },
      );
    });
};

export function watchFailedMessage(input: {
  readonly number: number;
  readonly url: string;
  readonly failure: WatchFailure;
}): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const { minutes, finished } = input.failure;
  const problem =
    finished === null
      ? `it has not completed a check for ${minutes} minutes, and restarting it did not help`
      : `this pull request's checks appear to have finished (${finished}) at least ${minutes} minutes ago, and it could not read the result`;
  return {
    text: [
      `T3 Code's pull request watcher is not working on this server: ${problem}.`,
      `It stopped watching pull request #${input.number} (${input.url}), so it will not wake you about it.`,
      "Check the pull request yourself now, and tell the user that the watcher is not working.",
      "If its checks are still running, check again yourself later: a new watch may not wake you either.",
    ].join(" "),
    notification: {
      source: { kind: "monitor" },
      outcome: "failed",
      summary: `#${input.number}: pull request watcher is not working`,
    },
  };
}
