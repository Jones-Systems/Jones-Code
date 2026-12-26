import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PullRequestOperationError } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { ThreadPullRequestWatch } from "@t3tools/contracts/threadPullRequest";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { withControlledSettings } from "../settingsHealth/ControlledWatch.testkit.ts";
import {
  type AwaitedWatch,
  type FreshRead,
  superviseWatches,
  type WatchFailure,
  type WatchLoops,
} from "./watchSupervision.ts";
import {
  captureLogs,
  pass,
  pullRequestDetail,
  rateLimited,
  withWatches,
} from "./watchSupervision.testkit.ts";

const summaries = (wakes: ReadonlyArray<{ readonly summary: string }>) =>
  wakes.map(({ summary }) => summary);

const unreachable = new PullRequestOperationError({
  operation: "detail",
  detail: "unreachable",
  cause: new PullRequestProviderError({
    provider: SourceControlProviderKind.make("github"),
    operation: "detail",
    reason: "failed",
    detail: "unreachable",
  }),
});

describe("the pull request watch loop on real orchestration state", () => {
  it.effect("keeps sweeping and wakes the thread after a host read is interrupted", () =>
    Effect.suspend(() => {
      let checks: "pending" | "success" = "pending";
      let interrupted = false;
      const reads = { answered: 0, interrupted: 0 };
      return withWatches(
        {
          // Another caller sharing a host read can stop, which ends the read interrupted for all.
          watchFingerprint: () =>
            Effect.suspend(() => {
              reads[interrupted ? "interrupted" : "answered"]++;
              return interrupted ? Effect.interrupt : Effect.succeed(null);
            }),
          detail: ({ number }) =>
            Effect.suspend(() =>
              interrupted ? Effect.interrupt : Effect.succeed(pullRequestDetail(number, checks)),
            ),
        },
        ({ reactor, createThread, watch, wakes }, logs) =>
          Effect.gen(function* () {
            const threadId = yield* createThread("interrupted-read");
            yield* watch(threadId, 1);
            yield* reactor.start();
            yield* pass(5);
            assert.isAtLeast(reads.answered, 3, "sweeps every two minutes while reads work");

            interrupted = true;
            yield* pass(2);
            assert.strictEqual(reads.interrupted, 1);

            interrupted = false;
            checks = "success";
            reads.answered = 0;
            yield* pass(6);
            assert.isAtLeast(reads.answered, 2, "sweeps after the interrupted read");
            assert.deepEqual(summaries(yield* wakes(threadId)), ["#1: checks passed"]);
            // The interrupt itself is no longer silent.
            assert.deepEqual(
              logs.problems().map(({ message }) => message),
              ["pull request watch check failed"],
            );
          }),
      );
    }),
  );

  it.effect("a read that hangs and cannot be stopped holds up neither its pass nor the next", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      let checks: "pending" | "success" = "pending";
      let hungReads = 0;
      yield* withWatches(
        {
          detail: ({ number }) =>
            Effect.suspend(() => {
              if (number !== 1) return Effect.succeed(pullRequestDetail(number, checks));
              hungReads++;
              return Effect.uninterruptible(Deferred.await(release)).pipe(
                Effect.as(pullRequestDetail(number, checks)),
              );
            }),
        },
        ({ reactor, createThread, watch, wakes }, logs) =>
          Effect.gen(function* () {
            const stuck = yield* createThread("hung-read");
            const other = yield* createThread("beside-hung-read");
            yield* watch(stuck, 1);
            yield* watch(other, 2);
            yield* reactor.start();
            yield* pass(3);
            checks = "success";
            yield* pass(8);
            assert.isAtLeast(hungReads, 2, "asks again after giving up on the first read");
            assert.deepEqual(summaries(yield* wakes(other)), ["#2: checks passed"]);
            assert.notInclude(
              logs.problems().map(({ message }) => message),
              "reactor loop replaced",
              "a bounded read needs no restart",
            );
            yield* Deferred.succeed(release, undefined);
          }),
      );
    }),
  );

  it.effect("a feed whose cleanup hangs does not hold up the sweeps, and is reported once", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      let checks: "pending" | "success" = "pending";
      let cleanups = 0;
      yield* withWatches(
        {
          detail: ({ number }) => Effect.sync(() => pullRequestDetail(number, checks)),
          changes: ({ number }) =>
            Effect.succeed(
              number === 1
                ? Stream.never.pipe(
                    Stream.ensuring(
                      Effect.suspend(() => {
                        cleanups++;
                        return Deferred.await(release);
                      }),
                    ),
                  )
                : Stream.never,
            ),
        },
        ({ reactor, createThread, watch, unwatch, wakes }, logs) =>
          Effect.gen(function* () {
            const left = yield* createThread("feed-left");
            const waiting = yield* createThread("feed-waiting");
            yield* watch(left, 1);
            yield* watch(waiting, 2);
            yield* reactor.start();
            yield* pass(3);
            yield* unwatch(left, 1);
            yield* pass(4);
            assert.strictEqual(cleanups, 1);
            checks = "success";
            yield* pass(6);
            assert.deepEqual(summaries(yield* wakes(waiting)), ["#2: checks passed"]);
            assert.deepEqual(
              logs.problems().map(({ message }) => message),
              ["pull request watch feed did not stop in time"],
            );
            yield* Deferred.succeed(release, undefined);
          }),
      );
    }),
  );

  it.effect("rereads a pull request its watch keeps skipping, and wakes the thread once", () =>
    Effect.suspend(() => {
      let checks: "pending" | "success" = "pending";
      return withWatches(
        {
          detail: ({ number }) => Effect.sync(() => pullRequestDetail(number, checks)),
          // The host claims nothing changed, so every sweep skips the detail that would tell.
          watchFingerprint: () =>
            Effect.succeed({ status: "same", remarks: "same", coversDetail: true }),
        },
        ({ reactor, createThread, watch, syncSnapshot, linkOf, wakes }, logs) =>
          Effect.gen(function* () {
            const threadId = yield* createThread("missed-finish");
            yield* watch(threadId, 1);
            yield* reactor.start();
            yield* pass(6);
            checks = "success";
            yield* syncSnapshot(threadId, 1, "passing");
            yield* pass(3);
            assert.isTrue((yield* linkOf(threadId, 1))?.watch?.checksPending, "sweeps skip it");
            assert.deepEqual(yield* wakes(threadId), []);

            yield* pass(8);
            assert.deepEqual(summaries(yield* wakes(threadId)), ["#1: checks passed"]);
            assert.deepEqual(
              logs.problems().map(({ message, fields }) => [message, fields.checks]),
              [["pull request watch missed finished checks; reading them again", "passing"]],
            );
            yield* pass(20);
            assert.lengthOf(yield* wakes(threadId), 1);
          }),
      );
    }),
  );

  it.effect("tells each waiting thread once when repair keeps failing, and never again", () =>
    Effect.suspend(() => {
      let broken = false;
      return withWatches(
        {
          detail: ({ number }) =>
            Effect.suspend(() =>
              broken
                ? Effect.fail(unreachable)
                : Effect.succeed(pullRequestDetail(number, "pending")),
            ),
        },
        ({ reactor, createThread, watch, syncSnapshot, linkOf, wakes }, logs) =>
          Effect.gen(function* () {
            const two = yield* createThread("two-watches");
            const one = yield* createThread("one-watch");
            const running = yield* createThread("still-running");
            yield* watch(two, 1);
            yield* watch(two, 2);
            yield* watch(one, 1);
            yield* watch(running, 3);
            yield* reactor.start();
            yield* pass(6);
            broken = true;
            yield* syncSnapshot(two, 1, "passing");
            yield* syncSnapshot(two, 2, "failing");
            yield* syncSnapshot(one, 1, "passing");
            yield* pass(30);

            const told = yield* wakes(two);
            assert.lengthOf(told, 1);
            assert.include(told[0]!.summary, "#1: pull request watcher is not working");
            assert.include(told[0]!.summary, "#2: pull request watcher is not working");
            assert.include(told[0]!.text, "Check the pull request yourself now");
            assert.lengthOf(yield* wakes(one), 1);
            assert.isUndefined((yield* linkOf(one, 1))?.watch);
            // Nothing says this one's checks finished, so its watch goes on.
            assert.deepEqual(yield* wakes(running), []);
            assert.isDefined((yield* linkOf(running, 3))?.watch);
            assert.strictEqual(logs.problems().filter(({ level }) => level === "Error").length, 1);

            // The thread watches again, and that fails too: it already knows.
            yield* watch(one, 1);
            yield* pass(40);
            assert.lengthOf(yield* wakes(one), 1);
            assert.lengthOf(yield* wakes(two), 1);
          }),
      );
    }),
  );

  it.effect("tells a thread about its second pull request when that one fails later", () =>
    Effect.suspend(() => {
      let broken = false;
      return withWatches(
        {
          detail: ({ number }) =>
            Effect.suspend(() =>
              broken
                ? Effect.fail(unreachable)
                : Effect.succeed(pullRequestDetail(number, "pending")),
            ),
        },
        ({ reactor, createThread, watch, syncSnapshot, linkOf, wakes }) =>
          Effect.gen(function* () {
            const two = yield* createThread("later-failure");
            yield* watch(two, 1);
            yield* watch(two, 2);
            yield* reactor.start();
            yield* pass(6);
            broken = true;
            yield* syncSnapshot(two, 1, "passing");
            yield* pass(30);
            const [first, ...none] = yield* wakes(two);
            assert.isEmpty(none);
            assert.include(first!.summary, "#1: pull request watcher is not working");
            assert.isDefined((yield* linkOf(two, 2))?.watch);

            // The first notice said nothing about this one, so the thread still waits on it.
            yield* syncSnapshot(two, 2, "passing");
            yield* pass(30);
            const [, second, ...more] = yield* wakes(two);
            assert.isEmpty(more);
            assert.include(second?.summary, "#2: pull request watcher is not working");
            assert.isUndefined((yield* linkOf(two, 2))?.watch);
          }),
      );
    }),
  );

  it.effect("closing the scope stops everything without a restart or a warning", () =>
    Effect.suspend(() => {
      let reads = 0;
      let hang = false;
      return withWatches(
        {
          detail: ({ number }) =>
            Effect.suspend(() => {
              reads++;
              return hang ? Effect.never : Effect.succeed(pullRequestDetail(number, "pending"));
            }),
        },
        ({ reactor, createThread, watch }, logs) =>
          Effect.gen(function* () {
            yield* watch(yield* createThread("closed-scope"), 1);
            const scope = yield* Scope.make();
            yield* reactor.start().pipe(Scope.provide(scope));
            yield* pass(3);
            // Shutdown finds the loop inside a read.
            hang = true;
            yield* pass(2);
            const before = reads;
            assert.isAtLeast(before, 3);
            yield* Scope.close(scope, Exit.void);
            hang = false;
            yield* pass(40);
            assert.strictEqual(reads, before);
            assert.deepEqual(logs.problems(), []);
          }),
      );
    }),
  );

  it.effect.each([
    // A whole pass fails: each command twice, and two watches together before one by one.
    { fault: "could not be stored", watches: 1, faults: 2 },
    { fault: "could not be stored", watches: 2, faults: 6 },
    { fault: "was stored, but its answer got lost", watches: 1, faults: 1 },
    { fault: "was stored, but its answer got lost", watches: 2, faults: 1 },
    { fault: "was stored, but its pass ran out of time", watches: 1, faults: 1 },
    { fault: "was stored, but its pass ran out of time", watches: 2, faults: 1 },
    { fault: "never arrived and its pass ran out of time", watches: 2, faults: 1 },
  ] as const)(
    "tells a thread once that $watches watches are delayed when the notice $fault",
    ({ fault, watches, faults }) =>
      Effect.suspend(() => {
        const numbers = Array.from({ length: watches }, (_, index) => index + 1);
        let paused = false;
        let sent = 0;
        return withWatches(
          {
            detail: ({ number }) =>
              Effect.suspend(() =>
                paused
                  ? Effect.fail(rateLimited)
                  : Effect.succeed(pullRequestDetail(number, "pending")),
              ),
          },
          ({ reactor, createThread, watch, linkOf, wakes }) =>
            Effect.gen(function* () {
              const thread = yield* createThread("delayed-watch");
              yield* Effect.forEach(numbers, (number) => watch(thread, number));
              yield* reactor.start();
              yield* pass(6);
              paused = true;
              yield* pass(30);

              assert.deepEqual(summaries(yield* wakes(thread)), [
                numbers.map((number) => `#${number}: watch delayed by host rate limit`).join("; "),
              ]);
              for (const number of numbers) {
                assert.isDefined((yield* linkOf(thread, number))?.watch);
              }
            }),
          (command, store) =>
            Effect.suspend(() => {
              if (command.type !== "thread.pull-request-watch.sync" || command.wake === undefined)
                return store(command);
              sent += 1;
              if (sent > faults) return store(command);
              switch (fault) {
                case "could not be stored":
                  return Effect.die(new Error("database is locked"));
                case "was stored, but its answer got lost":
                  return Effect.andThen(store(command), Effect.die(new Error("no answer")));
                case "was stored, but its pass ran out of time":
                  return Effect.andThen(store(command), Effect.never);
                case "never arrived and its pass ran out of time":
                  return Effect.never;
              }
            }),
        );
      }),
  );
});

const pendingWatch: ThreadPullRequestWatch = {
  startedAt: "1970-01-01T00:00:00.000Z",
  headSha: "abc1234def",
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: "1970-01-01T00:00:00.000Z",
  remarkIds: [],
  conflicting: false,
  wakes: 0,
  checksPending: true,
};

const awaitedWatch = (
  overrides: Partial<Pick<AwaitedWatch, "watch">> & { readonly finishedAt?: number } = {},
): AwaitedWatch => ({
  key: "thread-a github.com/acme/widgets#1 start",
  groupKey: "project github.com/acme/widgets#1",
  pullRequest: "github.com/acme/widgets#1",
  threadId: ThreadId.make("thread-a"),
  watch: overrides.watch ?? pendingWatch,
  snapshot:
    overrides.finishedAt === undefined
      ? null
      : {
          state: "open",
          title: "Watched pull request",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: DateTime.formatIso(DateTime.makeUnsafe(overrides.finishedAt)),
          checksState: "passing",
        },
});

/** Supervises loops the test scripts, on a clock whose wall time it can jump as a sleep does. */
const withLoops = <E>(
  loops: Partial<WatchLoops<never>>,
  use: (seen: {
    readonly sweeps: () => number;
    readonly freshReads: () => number;
    readonly gaveUp: ReadonlyArray<WatchFailure>;
    readonly logs: ReturnType<typeof captureLogs>;
    readonly machineSleeps: (minutes: number) => void;
  }) => Effect.Effect<void, E>,
) =>
  Effect.suspend(() => {
    const logs = captureLogs();
    return superviseScripted(loops, use, logs).pipe(Effect.scoped, Effect.provide(logs.layer));
  });

const superviseScripted = <E>(
  loops: Partial<WatchLoops<never>>,
  use: Parameters<typeof withLoops<E>>[1],
  logs: ReturnType<typeof captureLogs>,
) =>
  Effect.gen(function* () {
    const gaveUp: Array<WatchFailure> = [];
    let sweeps = 0;
    let freshReads = 0;
    let slept = 0;
    const clock = yield* Clock.Clock;
    const wall = {
      ...clock,
      sleep: (duration: Parameters<typeof clock.sleep>[0]) => clock.sleep(duration),
      currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + slept,
      currentTimeMillis: Effect.sync(() => clock.currentTimeMillisUnsafe() + slept),
    };
    yield* Effect.gen(function* () {
      const supervision = yield* superviseWatches({
        follow: Effect.void,
        awaited: Effect.succeed([]),
        wasRead: () => false,
        setSweepIssue: () => Effect.void,
        ...loops,
        sweep: Effect.suspend(() => {
          sweeps++;
          return loops.sweep ?? Effect.succeed(true);
        }),
        readFresh: (watches) => {
          freshReads++;
          return loops.readFresh?.(watches) ?? Effect.succeed(new Map());
        },
        giveUp: (failures) =>
          Effect.sync(() => {
            gaveUp.push(...failures.values());
            return new Set([ThreadId.make("thread-a")]);
          }),
      });
      yield* supervision.start;
    }).pipe(Effect.provideService(Clock.Clock, wall));
    yield* use({
      sweeps: () => sweeps,
      freshReads: () => freshReads,
      gaveUp,
      logs,
      machineSleeps: (minutes) => void (slept += minutes * 60_000),
    });
  });

const replaced = (logs: ReturnType<typeof captureLogs>) =>
  logs.problems().filter(({ message }) => message === "reactor loop replaced");

describe("superviseWatches", () => {
  it.effect("restarts a loop that ends anyway, and says why", () =>
    Effect.suspend(() => {
      let ends = 1;
      return withLoops(
        { sweep: Effect.suspend(() => (ends-- > 0 ? Effect.interrupt : Effect.succeed(true))) },
        ({ sweeps, logs }) =>
          Effect.gen(function* () {
            yield* pass(1);
            assert.strictEqual(sweeps(), 2);
            yield* pass(20);
            assert.deepEqual(
              logs.problems().map(({ message, fields }) => [message, fields.reason]),
              [["reactor loop ended", "Reactor loop was interrupted"]],
            );
          }),
      );
    }),
  );

  it.effect("restarts a hung loop once, saying how long it was stale", () =>
    Effect.suspend(() => {
      let hang = false;
      let hung = 0;
      return withLoops(
        {
          sweep: Effect.suspend(() => {
            if (!hang) return Effect.succeed(true);
            hang = false;
            hung++;
            // Not even its own interrupt ends it.
            return Effect.uninterruptible(Effect.never);
          }),
        },
        ({ sweeps, gaveUp, logs }) =>
          Effect.gen(function* () {
            yield* pass(5);
            hang = true;
            yield* pass(16);
            assert.strictEqual(hung, 1);
            const [restart, ...more] = replaced(logs);
            assert.isEmpty(more);
            assert.match(
              String(restart?.fields.reason),
              /No pull request watch sweep completed for (9|1\d) minutes \(restart 1\)/,
            );
            const after = sweeps();
            yield* pass(20);
            assert.isAtLeast(sweeps() - after, 9, "sweeps on schedule again");
            assert.lengthOf(logs.problems(), 1);
            assert.isEmpty(gaveUp);
          }),
      );
    }),
  );

  it.effect("gives up once on a loop no restart repairs, and keeps trying slowly", () =>
    withLoops(
      { sweep: Effect.succeed(false), awaited: Effect.succeed([awaitedWatch()]) },
      ({ gaveUp, logs }) =>
        Effect.gen(function* () {
          yield* pass(22);
          assert.isEmpty(gaveUp);
          yield* pass(10);
          assert.lengthOf(gaveUp, 1);
          assert.isNull(gaveUp[0]!.finished);
          assert.isAtLeast(gaveUp[0]!.minutes, 20);
          assert.lengthOf(replaced(logs), 3);
          yield* pass(120);
          assert.lengthOf(gaveUp, 1);
          assert.isAtMost(replaced(logs).length, 8);
        }),
    ),
  );

  it.effect("reports an environment outage with no waiting threads and clears it on recovery", () =>
    Effect.suspend(() => {
      let healthy = false;
      const issues: Array<{ readonly kind: string; readonly message: string } | null> = [];
      const loops = {
        sweep: Effect.sync(() => healthy),
        setSweepIssue: (issue: (typeof issues)[number]) =>
          Effect.sync(() => {
            // The config issue publisher emits only changes in its current issue.
            if (issue !== (issues.at(-1) ?? null)) issues.push(issue);
          }),
      };
      return withLoops(loops, ({ gaveUp, logs }) =>
        Effect.gen(function* () {
          yield* pass(22);
          assert.isEmpty(issues);
          yield* pass(10);
          assert.lengthOf(replaced(logs), 3);
          assert.isEmpty(gaveUp);
          assert.lengthOf(issues, 1);
          const outage = issues[0];
          assert.strictEqual(outage?.kind, "pull-request-watch.unavailable");
          yield* pass(40);
          assert.deepEqual(issues, [outage]);

          healthy = true;
          yield* pass(5);
          assert.deepEqual(issues, [outage, null]);

          healthy = false;
          yield* pass(32);
          assert.deepEqual(issues, [outage, null, outage]);
          assert.isEmpty(gaveUp);
        }),
      );
    }),
  );

  it.effect(
    "keeps sweeping and escalates failed repair while the settings write lock is held",
    () =>
      withControlledSettings(({ service }) =>
        Effect.gen(function* () {
          const locked = yield* Deferred.make<void>();
          yield* service
            .withSettingsSnapshot(() =>
              Deferred.succeed(locked, undefined).pipe(Effect.andThen(Effect.never)),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(locked);

          let healthy = true;
          let follows = 0;
          yield* withLoops(
            {
              sweep: Effect.sync(() => healthy),
              follow: Effect.sync(() => {
                follows++;
              }),
              awaited: Effect.succeed([awaitedWatch()]),
              setSweepIssue: service.setPullRequestWatchIssue!,
            },
            ({ gaveUp, logs }) =>
              Effect.gen(function* () {
                yield* pass(5);
                assert.isAtLeast(follows, 2, "successive sweeps with the warning already clear");
                assert.deepEqual(yield* service.issues!, []);

                healthy = false;
                yield* pass(32);
                assert.lengthOf(gaveUp, 1);
                assert.lengthOf(replaced(logs), 3);
                assert.deepEqual(
                  (yield* service.issues!).map(({ kind }) => kind),
                  ["pull-request-watch.unavailable"],
                );

                healthy = true;
                yield* pass(5);
                assert.deepEqual(yield* service.issues!, []);
              }),
          );
        }),
      ).pipe(Effect.scoped),
  );

  it.effect("takes a machine that slept for neither a stalled loop nor missed checks", () =>
    Effect.suspend(() => {
      let snapshotAt: number | undefined;
      return withLoops(
        {
          awaited: Effect.suspend(() =>
            Effect.succeed([
              awaitedWatch(snapshotAt === undefined ? {} : { finishedAt: snapshotAt }),
            ]),
          ),
          readFresh: () => Effect.succeed(new Map()),
        },
        ({ sweeps, freshReads, gaveUp, logs, machineSleeps }) =>
          Effect.gen(function* () {
            yield* pass(9.5);
            // The checks finish just before the lid closes.
            snapshotAt = 9.5 * 60_000;
            yield* pass(1);
            const before = sweeps();
            machineSleeps(8 * 60);
            yield* pass(1);
            assert.isAtLeast(sweeps(), before + 1, "sweeps soon after waking");
            assert.strictEqual(freshReads(), 0, "the first sweep awake gets to see them first");
            snapshotAt = undefined;
            // A night of short wakes.
            for (let nap = 0; nap < 20; nap++) {
              machineSleeps(47);
              yield* pass(1);
            }
            yield* pass(20);
            assert.deepEqual(logs.problems(), []);
            assert.isEmpty(gaveUp);
          }),
      );
    }),
  );

  it.effect("still notices a loop that hangs as the machine sleeps", () =>
    Effect.suspend(() => {
      let hang = false;
      return withLoops(
        {
          sweep: Effect.suspend(() => {
            if (!hang) return Effect.succeed(true);
            hang = false;
            return Effect.never;
          }),
        },
        ({ logs, machineSleeps }) =>
          Effect.gen(function* () {
            yield* pass(5);
            hang = true;
            machineSleeps(8 * 60);
            yield* pass(20);
            const [restart, ...more] = replaced(logs);
            assert.isEmpty(more);
            // The night asleep is not part of the outage.
            assert.match(String(restart?.fields.reason), /for (9|1\d) minutes/);
          }),
      );
    }),
  );

  it.effect("does not act on a snapshot the sync has not refreshed since the head changed", () =>
    Effect.suspend(() => {
      let current = awaitedWatch({ finishedAt: 0 });
      return withLoops(
        {
          awaited: Effect.suspend(() => Effect.succeed([current])),
          readFresh: (watches) =>
            Effect.succeed(new Map(watches.map(({ groupKey }) => [groupKey, "read" as const]))),
        },
        ({ freshReads, logs }) =>
          Effect.gen(function* () {
            for (let push = 1; push <= 6; push++) {
              yield* pass(5);
              current = awaitedWatch({
                finishedAt: 0,
                watch: { ...pendingWatch, headSha: `head-${push}` },
              });
            }
            assert.strictEqual(freshReads(), 0);
            assert.deepEqual(logs.problems(), []);
            // Unchanged through a sync of every cadence, it is about this head after all.
            yield* pass(16);
            assert.strictEqual(freshReads(), 1);
            // The host confirmed the checks still run, so it is not asked at every check.
            yield* pass(20);
            assert.strictEqual(freshReads(), 1);
          }),
      );
    }),
  );

  it.effect.each<[FreshRead, number]>([
    ["paused", 0],
    ["failed", 1],
  ])("a fresh read that is %s tells the thread %i times", ([outcome, notices]) =>
    withLoops(
      {
        awaited: Effect.succeed([awaitedWatch({ finishedAt: 0 })]),
        readFresh: (watches) =>
          Effect.succeed(new Map(watches.map(({ groupKey }) => [groupKey, outcome]))),
      },
      ({ freshReads, gaveUp }) =>
        Effect.gen(function* () {
          yield* pass(60);
          assert.isAtLeast(freshReads(), 3);
          assert.lengthOf(gaveUp, notices);
        }),
    ),
  );
});
