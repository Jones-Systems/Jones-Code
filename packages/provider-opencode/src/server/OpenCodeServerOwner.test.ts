import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerOwner from "./OpenCodeServerOwner.ts";

const unusedRuntimeMethod = () =>
  Effect.fail(
    new OpenCodeRuntime.OpenCodeRuntimeError({
      operation: "unused",
      detail: "unused test method",
    }),
  );

const makeRuntime = Effect.gen(function* () {
  const starts = yield* Ref.make(0);
  const closes = yield* Ref.make(0);
  const failNextStart = yield* Ref.make(false);
  const started = yield* Deferred.make<void>();
  const closed = yield* Deferred.make<void>();
  const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
    startOpenCodeServerProcess: () =>
      Effect.gen(function* () {
        if (yield* Ref.getAndSet(failNextStart, false)) {
          return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "startOpenCodeServerProcess",
            detail: "start failed",
          });
        }
        const index = yield* Ref.updateAndGet(starts, (count) => count + 1);
        yield* Deferred.succeed(started, undefined).pipe(Effect.ignore);
        yield* Effect.addFinalizer(() =>
          Ref.update(closes, (count) => count + 1).pipe(
            Effect.andThen(Deferred.succeed(closed, undefined)),
            Effect.ignore,
          ),
        );
        return {
          url: `http://127.0.0.1:${index}`,
          version: "1.14.19",
          isRunning: Effect.succeed(true),
          exitCode: Effect.never,
        };
      }),
    connectToOpenCodeServer: unusedRuntimeMethod,
    runOpenCodeCommand: unusedRuntimeMethod,
    createOpenCodeSdkClient: () => ({}) as never,
    loadOpenCodeInventory: unusedRuntimeMethod,
    loadOpenCodeSkills: unusedRuntimeMethod,
  };
  return { runtime, starts, closes, failNextStart, started, closed };
});

// The first process's cleanup waits for `releaseCleanup`, and it exits only on `exited`.
const makeStallingRuntime = Effect.gen(function* () {
  const testRuntime = yield* makeRuntime;
  const cleanupStarted = yield* Deferred.make<void>();
  const releaseCleanup = yield* Deferred.make<void>();
  const exited = yield* Deferred.make<number>();
  const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
    ...testRuntime.runtime,
    startOpenCodeServerProcess: (input) =>
      testRuntime.runtime.startOpenCodeServerProcess(input).pipe(
        Effect.flatMap((server) =>
          Effect.gen(function* () {
            if ((yield* Ref.get(testRuntime.starts)) !== 1) return server;
            yield* Effect.addFinalizer(() =>
              Deferred.succeed(cleanupStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseCleanup)),
              ),
            );
            return { ...server, exitCode: Deferred.await(exited) };
          }),
        ),
      ),
  };
  const settleFirstProcess = Deferred.succeed(releaseCleanup, undefined).pipe(
    Effect.andThen(Deferred.succeed(exited, 0)),
    Effect.asVoid,
  );
  return { ...testRuntime, runtime, cleanupStarted, releaseCleanup, exited, settleFirstProcess };
});

// Closes an owner past its shutdown bound, so a failed assertion cannot leave the test waiting.
const closeOwnerScope = (scope: Scope.Closeable) =>
  Effect.gen(function* () {
    const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void), {
      startImmediately: true,
    });
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(closing);
  });

it.effect("shares concurrent borrowers and closes after the idle TTL", () =>
  Effect.gen(function* () {
    const testRuntime = yield* makeRuntime;
    const release = yield* Deferred.make<void>();
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        const useServer = owner.withServer((server) =>
          Deferred.await(release).pipe(Effect.as(server.url)),
        );
        const fibers = yield* Effect.all([useServer, useServer], {
          concurrency: "unbounded",
        }).pipe(Effect.forkChild);
        yield* Deferred.await(testRuntime.started);
        expect(yield* Ref.get(testRuntime.starts)).toBe(1);
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(fibers)).toEqual(["http://127.0.0.1:1", "http://127.0.0.1:1"]);
        yield* TestClock.adjust(Duration.seconds(31));
        yield* Deferred.await(testRuntime.closed);
        expect(yield* Ref.get(testRuntime.closes)).toBe(1);
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, testRuntime.runtime));
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("retries a failed start and closes on owner scope shutdown", () =>
  Effect.gen(function* () {
    const testRuntime = yield* makeRuntime;
    yield* Ref.set(testRuntime.failNextStart, true);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        expect(
          (yield* Effect.exit(owner.withServer((server) => Effect.succeed(server.url))))._tag,
        ).toBe("Failure");
        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:1",
        );
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, testRuntime.runtime));
    expect(yield* Ref.get(testRuntime.starts)).toBe(1);
    expect(yield* Ref.get(testRuntime.closes)).toBe(1);
  }),
);

it.effect("quarantines a retiring process whose scope finalizer is still waiting for exit", () =>
  Effect.gen(function* () {
    const testRuntime = yield* makeRuntime;
    const finalizing = yield* Deferred.make<void>();
    const exited = yield* Deferred.make<number>();
    const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
      ...testRuntime.runtime,
      startOpenCodeServerProcess: (input) =>
        testRuntime.runtime.startOpenCodeServerProcess(input).pipe(
          Effect.flatMap((server) =>
            Effect.gen(function* () {
              if ((yield* Ref.get(testRuntime.starts)) !== 1) return server;
              yield* Effect.addFinalizer(() =>
                Deferred.succeed(finalizing, undefined).pipe(
                  Effect.andThen(Deferred.await(exited)),
                ),
              );
              return { ...server, exitCode: Deferred.await(exited) };
            }),
          ),
        ),
    };
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        const server = yield* owner.withServer(Effect.succeed);
        const retiring = yield* owner.retire(server).pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(finalizing);
        const borrowing = yield* owner
          .withServer((next) => Effect.succeed(next.url))
          .pipe(Effect.flip, Effect.forkChild);

        yield* TestClock.adjust("5 seconds");
        expect(retiring.pollUnsafe()).toBeDefined();
        expect((yield* Fiber.join(retiring)).operation).toBe("retireOpenCodeServerProcess");
        yield* TestClock.adjust("5 seconds");
        expect(borrowing.pollUnsafe()).toBeDefined();
        expect((yield* Fiber.join(borrowing)).operation).toBe("retireOpenCodeServerProcess");
        expect(yield* Ref.get(testRuntime.starts)).toBe(1);

        yield* Deferred.succeed(exited, 0);
        expect(yield* owner.withServer((next) => Effect.succeed(next.url))).toBe(
          "http://127.0.0.1:2",
        );
      }).pipe(Effect.ensuring(Deferred.succeed(exited, 0))),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("does not hold the owner lock while an exited process's cleanup stalls", () =>
  Effect.gen(function* () {
    const stalling = yield* makeStallingRuntime;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        const server = yield* owner.withServer(Effect.succeed);
        yield* Deferred.succeed(stalling.exited, 0);
        // The exit watcher has detached the process and its cleanup is now stalled.
        yield* Deferred.await(stalling.cleanupStarted);
        const retiring = yield* owner.retire(server).pipe(Effect.flip, Effect.forkChild);
        const borrowing = yield* owner
          .withServer((next) => Effect.succeed(next.url))
          .pipe(Effect.flip, Effect.forkChild);

        yield* TestClock.adjust("5 seconds");
        expect(retiring.pollUnsafe()).toBeDefined();
        expect(borrowing.pollUnsafe()).toBeDefined();
        expect((yield* Fiber.join(retiring)).operation).toBe("retireOpenCodeServerProcess");
        expect((yield* Fiber.join(borrowing)).operation).toBe("retireOpenCodeServerProcess");
        expect(yield* Ref.get(stalling.starts)).toBe(1);

        yield* Deferred.succeed(stalling.releaseCleanup, undefined);
        expect(yield* owner.withServer((next) => Effect.succeed(next.url))).toBe(
          "http://127.0.0.1:2",
        );
      }).pipe(Effect.ensuring(stalling.settleFirstProcess)),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, stalling.runtime));
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect.each([true, false])(
  "does not finish closing while a retired process is unsettled (it exits: %s)",
  (processExits) =>
    Effect.gen(function* () {
      const stalling = yield* makeStallingRuntime;
      const ownerScope = yield* Scope.make();
      const makeOwner = (scope: Scope.Scope) =>
        OpenCodeServerOwner.make({ binaryPath: "opencode", directory: "/project" }).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, stalling.runtime),
        );
      const owner = yield* makeOwner(ownerScope);
      const server = yield* owner.withServer(Effect.succeed);
      const retiring = yield* owner.retire(server).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(stalling.cleanupStarted);

      const closing = yield* Effect.forkChild(Scope.close(ownerScope, Exit.void), {
        startImmediately: true,
      });
      yield* TestClock.adjust("4 seconds");
      expect(closing.pollUnsafe()).toBeUndefined();
      // The closing owner never starts a process beside the one it retired.
      const refused = yield* owner.withServer((next) => Effect.succeed(next.url)).pipe(Effect.flip);
      expect(refused.detail).toMatch(/owner has closed/);

      if (processExits) {
        yield* stalling.settleFirstProcess;
        yield* Fiber.join(closing);
        expect(Exit.isSuccess(yield* Fiber.join(retiring))).toBe(true);
      } else {
        // Past the bound, shutdown reports the unconfirmed cleanup instead of hanging.
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(closing);
        expect(Exit.isFailure(yield* Fiber.join(retiring))).toBe(true);
      }
      expect(yield* Ref.get(stalling.starts)).toBe(1);

      yield* stalling.settleFirstProcess;
      const replacement = yield* makeOwner(yield* Scope.Scope);
      expect(yield* replacement.withServer((next) => Effect.succeed(next.url))).toBe(
        "http://127.0.0.1:2",
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect("replaces a dead cached process before its exit watcher runs", () =>
  Effect.gen(function* () {
    const starts = yield* Ref.make(0);
    const closes = yield* Ref.make(0);
    const processRunning: Array<Ref.Ref<boolean>> = [];
    const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
      startOpenCodeServerProcess: () =>
        Effect.gen(function* () {
          const index = yield* Ref.updateAndGet(starts, (count) => count + 1);
          const isRunning = yield* Ref.make(true);
          processRunning.push(isRunning);
          yield* Effect.addFinalizer(() => Ref.update(closes, (count) => count + 1));
          return {
            url: `http://127.0.0.1:${index}`,
            version: "1.14.19",
            isRunning: Ref.get(isRunning),
            exitCode: Effect.never,
          };
        }),
      connectToOpenCodeServer: unusedRuntimeMethod,
      runOpenCodeCommand: unusedRuntimeMethod,
      createOpenCodeSdkClient: () => ({}) as never,
      loadOpenCodeInventory: unusedRuntimeMethod,
      loadOpenCodeSkills: unusedRuntimeMethod,
    };

    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:1",
        );
        yield* Ref.set(processRunning[0]!, false);

        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:2",
        );
        expect(yield* Ref.get(starts)).toBe(2);
        expect(yield* Ref.get(closes)).toBe(1);
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));
  }),
);

it.effect("cleans up an interrupted startup and allows a retry", () =>
  Effect.gen(function* () {
    const starts = yield* Ref.make(0);
    const firstStartEntered = yield* Deferred.make<void>();
    const firstStartClosed = yield* Deferred.make<void>();
    const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
      startOpenCodeServerProcess: () =>
        Effect.gen(function* () {
          const index = yield* Ref.updateAndGet(starts, (count) => count + 1);
          yield* Effect.addFinalizer(() =>
            index === 1
              ? Deferred.succeed(firstStartClosed, undefined).pipe(Effect.ignore)
              : Effect.void,
          );
          if (index === 1) {
            yield* Deferred.succeed(firstStartEntered, undefined);
            return yield* Effect.never;
          }
          return {
            url: `http://127.0.0.1:${index}`,
            version: "1.14.19",
            isRunning: Effect.succeed(true),
            exitCode: Effect.never,
          };
        }),
      connectToOpenCodeServer: unusedRuntimeMethod,
      runOpenCodeCommand: unusedRuntimeMethod,
      createOpenCodeSdkClient: () => ({}) as never,
      loadOpenCodeInventory: unusedRuntimeMethod,
      loadOpenCodeSkills: unusedRuntimeMethod,
    };

    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        const firstBorrower = yield* owner
          .withServer((server) => Effect.succeed(server.url))
          .pipe(Effect.forkChild);
        yield* Deferred.await(firstStartEntered);
        yield* Fiber.interrupt(firstBorrower);
        yield* Deferred.await(firstStartClosed);
        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:2",
        );
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));
  }),
);

it.effect("fences a replacement owner under the same key until the retired process settles", () =>
  Effect.gen(function* () {
    const stalling = yield* makeStallingRuntime;
    yield* Effect.gen(function* () {
      const makeOwner = (scope: Scope.Scope, retirementKey?: string) =>
        OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
          ...(retirementKey !== undefined ? { retirementKey } : {}),
        }).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, stalling.runtime),
        );
      const firstScope = yield* Scope.make();
      const first = yield* makeOwner(firstScope, "replacement-fence");
      yield* first.withServer(Effect.succeed);
      const closing = yield* Effect.forkChild(Scope.close(firstScope, Exit.void), {
        startImmediately: true,
      });
      yield* Deferred.await(stalling.cleanupStarted);
      // Past the bound, the first owner finishes closing while its process is still unsettled.
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(closing);

      const replacement = yield* makeOwner(yield* Scope.Scope, "replacement-fence");
      const fenced = yield* replacement
        .withServer((next) => Effect.succeed(next.url))
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      expect((yield* Fiber.join(fenced)).operation).toBe("retireOpenCodeServerProcess");
      expect(yield* Ref.get(stalling.starts)).toBe(1);

      // The fence is keyed: an unrelated owner is not held back by that process.
      const unrelated = yield* makeOwner(yield* Scope.Scope, "unrelated-fence");
      expect(yield* unrelated.withServer((next) => Effect.succeed(next.url))).toBe(
        "http://127.0.0.1:2",
      );

      yield* stalling.settleFirstProcess;
      expect(yield* replacement.withServer((next) => Effect.succeed(next.url))).toBe(
        "http://127.0.0.1:3",
      );
    }).pipe(Effect.ensuring(stalling.settleFirstProcess), Effect.scoped);
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect(
  "never orphans a dead process's scope when the borrower replacing it is interrupted",
  () =>
    Effect.gen(function* () {
      // Every borrower step yields, so each sweep step interrupts the borrower at a later point,
      // until one finds the dead process already detached and its cleanup running.
      let reachedRetirement = false;
      for (let step = 0; !reachedRetirement; step += 1) {
        expect(step).toBeLessThan(5_000);
        const releaseCleanup = yield* Deferred.make<void>();
        const ownerScope = yield* Scope.make();
        reachedRetirement = yield* Effect.gen(function* () {
          const starts = yield* Ref.make(0);
          const closes = yield* Ref.make(0);
          const firstRunning = yield* Ref.make(true);
          const cleanupStarted = yield* Deferred.make<void>();
          const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
            startOpenCodeServerProcess: () =>
              Effect.gen(function* () {
                const index = yield* Ref.updateAndGet(starts, (count) => count + 1);
                yield* Effect.addFinalizer(() =>
                  (index === 1
                    ? Deferred.succeed(cleanupStarted, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseCleanup)),
                      )
                    : Effect.void
                  ).pipe(Effect.andThen(Ref.update(closes, (count) => count + 1))),
                );
                return {
                  url: `http://127.0.0.1:${index}`,
                  version: "1.14.19",
                  isRunning: index === 1 ? Ref.get(firstRunning) : Effect.succeed(true),
                  exitCode: Effect.never,
                };
              }),
            connectToOpenCodeServer: unusedRuntimeMethod,
            runOpenCodeCommand: unusedRuntimeMethod,
            createOpenCodeSdkClient: () => ({}) as never,
            loadOpenCodeInventory: unusedRuntimeMethod,
            loadOpenCodeSkills: unusedRuntimeMethod,
          };
          const owner = yield* OpenCodeServerOwner.make({
            binaryPath: "opencode",
            directory: "/project",
          }).pipe(
            Effect.provideService(Scope.Scope, ownerScope),
            Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
          );
          yield* owner.withServer(Effect.succeed);
          yield* Ref.set(firstRunning, false);

          const borrower = yield* owner
            .withServer((next) => Effect.succeed(next.url))
            .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1), Effect.forkChild);
          for (let yields = 0; yields < step; yields += 1) {
            yield* Effect.yieldNow;
          }
          const detachedBeforeInterrupt = yield* Deferred.isDone(cleanupStarted);
          yield* Fiber.interrupt(borrower);

          // Whatever point the interrupt reached, the dead process is still owned or is retiring
          // under the fence: its cleanup runs before any replacement starts.
          const next = yield* owner
            .withServer((server) => Effect.succeed(server.url))
            .pipe(Effect.forkChild);
          const firstOutcome = yield* Effect.raceFirst(
            Deferred.await(cleanupStarted).pipe(Effect.as("cleanup" as const)),
            Fiber.join(next).pipe(Effect.as("replacement" as const)),
          );
          expect(firstOutcome).toBe("cleanup");
          expect(yield* Ref.get(starts)).toBe(1);

          yield* Deferred.succeed(releaseCleanup, undefined);
          expect(yield* Fiber.join(next)).toBe("http://127.0.0.1:2");
          expect(yield* Ref.get(closes)).toBe(1);
          return detachedBeforeInterrupt;
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(releaseCleanup, undefined).pipe(
              Effect.andThen(closeOwnerScope(ownerScope)),
            ),
          ),
        );
      }
    }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("cleans up a failed start outside the owner lock and fences the next start", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const cleanupStarted = yield* Deferred.make<void>();
    const releaseCleanup = yield* Deferred.make<void>();
    const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
      startOpenCodeServerProcess: () =>
        Effect.gen(function* () {
          const attempt = yield* Ref.updateAndGet(attempts, (count) => count + 1);
          if (attempt === 1) {
            // The failed startup leaves a finalizer in the process scope that stalls.
            yield* Effect.addFinalizer(() =>
              Deferred.succeed(cleanupStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseCleanup)),
              ),
            );
            return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
              operation: "startOpenCodeServerProcess",
              detail: "start failed",
            });
          }
          return {
            url: `http://127.0.0.1:${attempt}`,
            version: "1.14.19",
            isRunning: Effect.succeed(true),
            exitCode: Effect.never,
          };
        }),
      connectToOpenCodeServer: unusedRuntimeMethod,
      runOpenCodeCommand: unusedRuntimeMethod,
      createOpenCodeSdkClient: () => ({}) as never,
      loadOpenCodeInventory: unusedRuntimeMethod,
      loadOpenCodeSkills: unusedRuntimeMethod,
    };
    const makeOwner = (scope: Scope.Scope) =>
      OpenCodeServerOwner.make({
        binaryPath: "opencode",
        directory: "/project",
        retirementKey: "failed-start-fence",
      }).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
      );
    yield* Effect.gen(function* () {
      const ownerScope = yield* Scope.make();
      const owner = yield* makeOwner(ownerScope);

      // The failed borrower has its error while the cleanup it left behind is still stalled.
      const failed = yield* owner
        .withServer((server) => Effect.succeed(server.url))
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(cleanupStarted);
      // Bounded on the test clock, so a borrower stuck behind the cleanup fails fast.
      const failure = yield* Fiber.join(failed).pipe(
        Effect.timeoutOption("1 second"),
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      expect(Option.map(yield* Fiber.join(failure), (error) => error.detail)).toEqual(
        Option.some("start failed"),
      );

      // The lock is free: the next borrower reaches the fence instead of queueing behind cleanup.
      const fenced = yield* owner
        .withServer((server) => Effect.succeed(server.url))
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      expect((yield* Fiber.join(fenced)).operation).toBe("retireOpenCodeServerProcess");

      // Shutdown reaches its retirement path and finishes within the bound.
      const closing = yield* Effect.forkChild(Scope.close(ownerScope, Exit.void), {
        startImmediately: true,
      });
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(closing);

      // The stalled cleanup still fences a replacement owner under the same key.
      const replacement = yield* makeOwner(yield* Scope.Scope);
      const waiting = yield* replacement
        .withServer((server) => Effect.succeed(server.url))
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      expect((yield* Fiber.join(waiting)).operation).toBe("retireOpenCodeServerProcess");
      expect(yield* Ref.get(attempts)).toBe(1);

      yield* Deferred.succeed(releaseCleanup, undefined);
      expect(yield* replacement.withServer((server) => Effect.succeed(server.url))).toBe(
        "http://127.0.0.1:2",
      );
    }).pipe(Effect.ensuring(Deferred.succeed(releaseCleanup, undefined)), Effect.scoped);
  }).pipe(Effect.provide(TestClock.layer())),
);
