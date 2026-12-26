import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { expect } from "vite-plus/test";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";
import * as OpenCodeServerOwner from "./OpenCodeServerOwner.ts";

const unusedRuntimeMethod = () =>
  Effect.fail(
    new OpenCodeRuntime.OpenCodeRuntimeError({
      operation: "unused",
      detail: "unused test method",
    }),
  );

// A fake process that exits once its scope's cleanup stops it.
const exitOnClose = Effect.gen(function* () {
  const exited = yield* Deferred.make<number>();
  yield* Effect.addFinalizer(() => Deferred.succeed(exited, 0));
  return Deferred.await(exited);
});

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
        const exitCode = yield* exitOnClose;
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
          exitCode,
        };
      }),
    connectToOpenCodeServer: unusedRuntimeMethod,
    runOpenCodeCommand: unusedRuntimeMethod,
    createOpenCodeSdkClient: () => Effect.succeed({} as never),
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

it.effect("closeIdle stops an idle server at once but leaves a borrowed one running", () =>
  Effect.gen(function* () {
    const testRuntime = yield* makeRuntime;
    const release = yield* Deferred.make<void>();
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        const borrowed = yield* owner
          .withServer(() => Deferred.await(release))
          .pipe(Effect.forkChild);
        yield* Deferred.await(testRuntime.started);
        yield* owner.closeIdle;
        expect(yield* Ref.get(testRuntime.closes)).toBe(0);

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(borrowed);
        yield* owner.closeIdle;
        expect(yield* Ref.get(testRuntime.closes)).toBe(1);

        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:2",
        );
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, testRuntime.runtime));
  }),
);

it.effect("a retired server is not lent again and closes on its last release", () =>
  Effect.gen(function* () {
    const testRuntime = yield* makeRuntime;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        const borrowed = yield* owner
          .withServer((server) => owner.retire(server).pipe(Effect.andThen(Effect.never)))
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(testRuntime.started);

        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:2",
        );
        expect(yield* Ref.get(testRuntime.closes)).toBe(0);

        yield* Fiber.interrupt(borrowed);
        expect(yield* owner.isRunning).toBe(true);
        expect(yield* Ref.get(testRuntime.closes)).toBe(1);
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, testRuntime.runtime));
  }),
);

it.effect("waits off-mutex for a retired server's cleanup when the last borrower releases it", () =>
  Effect.gen(function* () {
    const stalling = yield* makeStallingRuntime;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        const entered = yield* Deferred.make<void>();
        const releaseBorrow = yield* Deferred.make<void>();
        const borrowed = yield* owner
          .withServer((server) =>
            owner
              .retire(server)
              .pipe(
                Effect.andThen(Deferred.succeed(entered, undefined)),
                Effect.andThen(Deferred.await(releaseBorrow)),
              ),
          )
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(entered);

        // Releasing the last borrow triggers retirement and waits for cleanup to settle.
        yield* Deferred.succeed(releaseBorrow, undefined);
        yield* Deferred.await(stalling.cleanupStarted);
        yield* TestClock.adjust("4 seconds");
        expect(borrowed.pollUnsafe()).toBeUndefined();

        // The mutex is not held while cleanup stalls, so another caller can reach the fence.
        const borrowing = yield* owner
          .withServer((next) => Effect.succeed(next.url))
          .pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("1 second");
        expect(borrowed.pollUnsafe()).toBeDefined();
        yield* Fiber.join(borrowed);
        yield* TestClock.adjust("4 seconds");
        expect((yield* Fiber.join(borrowing)).operation).toBe("retireOpenCodeServerProcess");
        expect(yield* Ref.get(stalling.starts)).toBe(1);

        yield* stalling.settleFirstProcess;
        expect(yield* owner.withServer((next) => Effect.succeed(next.url))).toBe(
          "http://127.0.0.1:2",
        );
      }).pipe(Effect.ensuring(stalling.settleFirstProcess)),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, stalling.runtime));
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
          const exitCode = yield* exitOnClose;
          yield* Effect.addFinalizer(() => Ref.update(closes, (count) => count + 1));
          return {
            url: `http://127.0.0.1:${index}`,
            version: "1.14.19",
            isRunning: Ref.get(isRunning),
            exitCode,
          };
        }),
      connectToOpenCodeServer: unusedRuntimeMethod,
      runOpenCodeCommand: unusedRuntimeMethod,
      createOpenCodeSdkClient: () => Effect.succeed({} as never),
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
            exitCode: yield* exitOnClose,
          };
        }),
      connectToOpenCodeServer: unusedRuntimeMethod,
      runOpenCodeCommand: unusedRuntimeMethod,
      createOpenCodeSdkClient: () => Effect.succeed({} as never),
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
          ...(retirementKey !== undefined ? { retirementKeys: [retirementKey] } : {}),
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
                const exitCode = yield* exitOnClose;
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
                  exitCode,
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
            exitCode: yield* exitOnClose,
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
        retirementKeys: ["failed-start-fence"],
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

// The production runtime over synthetic processes. Each announces its URL on stdout and exits only
// when killed; the first process's kill stalls until `releaseFirstKill`.
const makeSyntheticProductionRuntime = Effect.gen(function* () {
  const spawns = yield* Ref.make(0);
  const firstKillStarted = yield* Deferred.make<void>();
  const releaseFirstKill = yield* Deferred.make<void>();
  const spawner = ChildProcessSpawner.make(() =>
    Effect.gen(function* () {
      const index = yield* Ref.updateAndGet(spawns, (count) => count + 1);
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const stall =
        index === 1
          ? Deferred.succeed(firstKillStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFirstKill)),
            )
          : Effect.void;
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(40_000 + index),
        exitCode: Deferred.await(exited),
        exitStatus: Deferred.await(exited).pipe(
          Effect.map((code) => ({ _tag: "Exited" as const, code })),
        ),
        isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
        kill: () =>
          stall.pipe(
            Effect.andThen(Deferred.succeed(exited, ChildProcessSpawner.ExitCode(143))),
            Effect.asVoid,
          ),
        stdin: Sink.drain,
        stdout: Stream.make(
          new TextEncoder().encode(`opencode server listening on http://127.0.0.1:${index}\n`),
        ),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
  const runtime = yield* OpenCodeRuntime.OpenCodeRuntime.pipe(
    Effect.provide(
      OpenCodeRuntime.layer.pipe(
        Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        Layer.provide(NodeCrypto.layerSecureRandom),
        Layer.provide(
          Layer.succeed(
            OpenCodeServerLedger.OpenCodeServerLedger,
            OpenCodeServerLedger.OpenCodeServerLedger.of({
              track: () => Effect.succeed(Effect.void),
            }),
          ),
        ),
      ),
    ),
  );
  return { runtime, spawns, firstKillStarted, releaseFirstKill };
});

it.effect("retires a failed production startup's stalled cleanup off the owner lock", () =>
  Effect.gen(function* () {
    const synthetic = yield* makeSyntheticProductionRuntime;
    const verifications = yield* Ref.make(0);
    const makeOwner = (scope: Scope.Scope) =>
      OpenCodeServerOwner.make({
        binaryPath: "/synthetic/opencode",
        directory: "/synthetic/project",
        retirementKeys: ["production-failed-attempt"],
        // The first process starts and announces itself, then fails verification. Its attempt's
        // cleanup, which kills it, is what stalls.
        verify: () =>
          Ref.getAndUpdate(verifications, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 0
                ? Effect.fail(
                    new OpenCodeRuntime.OpenCodeRuntimeError({
                      operation: "verify",
                      detail: "verification failed",
                    }),
                  )
                : Effect.succeed("1.14.19"),
            ),
          ),
      }).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, synthetic.runtime),
      );
    yield* Effect.gen(function* () {
      const ownerScope = yield* Scope.make();
      const owner = yield* makeOwner(ownerScope);

      const failed = yield* owner
        .withServer((server) => Effect.succeed(server.url))
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(synthetic.firstKillStarted);
      // The borrower has its failure while the attempt's kill is still stalled.
      const failure = yield* Fiber.join(failed).pipe(
        Effect.timeoutOption("1 second"),
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      expect(Option.map(yield* Fiber.join(failure), (error) => error.detail)).toEqual(
        Option.some("verification failed"),
      );

      // The owner lock is free: the next borrower reaches the fence instead of queueing.
      const fenced = yield* owner
        .withServer((server) => Effect.succeed(server.url))
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      expect((yield* Fiber.join(fenced)).operation).toBe("retireOpenCodeServerProcess");

      // Shutdown takes the lock at once and reaches its retirement wait, then finishes in bound.
      const closing = yield* Effect.forkChild(Scope.close(ownerScope, Exit.void), {
        startImmediately: true,
      });
      const refused = yield* owner
        .withServer((server) => Effect.succeed(server.url))
        .pipe(Effect.flip, Effect.timeoutOption("1 second"), Effect.forkChild);
      yield* TestClock.adjust("1 second");
      expect(Option.map(yield* Fiber.join(refused), (error) => error.detail)).toEqual(
        Option.some("The OpenCode server owner has closed."),
      );
      expect(closing.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("4 seconds");
      yield* Fiber.join(closing);

      // The stalled process still fences a replacement owner under the same key.
      const replacement = yield* makeOwner(yield* Scope.Scope);
      const waiting = yield* replacement
        .withServer((server) => Effect.succeed(server.url))
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      expect((yield* Fiber.join(waiting)).operation).toBe("retireOpenCodeServerProcess");
      expect(yield* Ref.get(synthetic.spawns)).toBe(1);

      yield* Deferred.succeed(synthetic.releaseFirstKill, undefined);
      expect(yield* replacement.withServer((server) => Effect.succeed(server.url))).toBe(
        "http://127.0.0.1:2",
      );
    }).pipe(
      Effect.ensuring(Deferred.succeed(synthetic.releaseFirstKill, undefined)),
      Effect.scoped,
    );
  }),
);

it.effect.each(["shutdown", "idle", "dead"] as const)(
  "keeps a replacement fenced after a failed termination until the process exits (%s)",
  (trigger) =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<number>();
      const running = yield* Ref.make(true);
      const starts = yield* Ref.make(0);
      const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
        startOpenCodeServerProcess: () =>
          Effect.gen(function* () {
            const index = yield* Ref.updateAndGet(starts, (count) => count + 1);
            if (index === 1) {
              // Termination fails and leaves the process running.
              yield* Effect.addFinalizer(() => Effect.die(new Error("kill failed")));
              return {
                url: `http://127.0.0.1:${index}`,
                version: "1.14.19",
                isRunning: Ref.get(running),
                exitCode: Deferred.await(exited),
              };
            }
            return {
              url: `http://127.0.0.1:${index}`,
              version: "1.14.19",
              isRunning: Effect.succeed(true),
              exitCode: yield* exitOnClose,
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
          retirementKeys: [`failed-termination-${trigger}`],
        }).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
        );
      yield* Effect.gen(function* () {
        const firstScope = yield* Scope.make();
        const first = yield* makeOwner(firstScope);
        yield* first.withServer(Effect.succeed);

        if (trigger === "shutdown") {
          yield* closeOwnerScope(firstScope);
        } else if (trigger === "idle") {
          yield* TestClock.adjust("31 seconds");
        } else {
          yield* Ref.set(running, false);
          const replacing = yield* first
            .withServer((server) => Effect.succeed(server.url))
            .pipe(Effect.flip, Effect.forkChild);
          yield* TestClock.adjust("5 seconds");
          expect((yield* Fiber.join(replacing)).detail).toBe(
            "The retired OpenCode server has not confirmed its exit.",
          );
        }

        const replacement = yield* makeOwner(yield* Scope.Scope);
        const fenced = yield* replacement
          .withServer((server) => Effect.succeed(server.url))
          .pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("5 seconds");
        expect((yield* Fiber.join(fenced)).detail).toBe(
          "The retired OpenCode server has not confirmed its exit.",
        );
        expect(yield* Ref.get(starts)).toBe(1);

        yield* Deferred.succeed(exited, 0);
        expect(yield* replacement.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:2",
        );
        if (trigger !== "shutdown") yield* Scope.close(firstScope, Exit.void);
      }).pipe(Effect.ensuring(Deferred.succeed(exited, 0)), Effect.scoped);
    }),
);

it.effect("keeps fencing after a failed start's cleanup fails without confirming an exit", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
      startOpenCodeServerProcess: () =>
        Effect.gen(function* () {
          const attempt = yield* Ref.updateAndGet(attempts, (count) => count + 1);
          if (attempt === 1) {
            yield* Effect.addFinalizer(() => Effect.die(new Error("cleanup defect")));
            return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
              operation: "startOpenCodeServerProcess",
              detail: "start failed",
            });
          }
          return {
            url: `http://127.0.0.1:${attempt}`,
            version: "1.14.19",
            isRunning: Effect.succeed(true),
            exitCode: yield* exitOnClose,
          };
        }),
      connectToOpenCodeServer: unusedRuntimeMethod,
      runOpenCodeCommand: unusedRuntimeMethod,
      createOpenCodeSdkClient: () => ({}) as never,
      loadOpenCodeInventory: unusedRuntimeMethod,
      loadOpenCodeSkills: unusedRuntimeMethod,
    };
    const makeOwner = OpenCodeServerOwner.make({
      binaryPath: "opencode",
      directory: "/project",
      retirementKeys: ["unconfirmed-cleanup"],
    }).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));
    yield* Effect.gen(function* () {
      const owner = yield* makeOwner;
      expect(
        (yield* owner.withServer((server) => Effect.succeed(server.url)).pipe(Effect.flip)).detail,
      ).toBe("start failed");

      // Neither this owner nor a replacement starts beside whatever the failed cleanup left.
      const unconfirmed =
        "The retired OpenCode server's cleanup failed before it confirmed its exit.";
      expect(
        (yield* owner.withServer((server) => Effect.succeed(server.url)).pipe(Effect.flip)).detail,
      ).toBe(unconfirmed);
      const replacement = yield* makeOwner;
      yield* TestClock.adjust("1 minute");
      expect(
        (yield* replacement.withServer((server) => Effect.succeed(server.url)).pipe(Effect.flip))
          .detail,
      ).toBe(unconfirmed);
      expect(yield* Ref.get(attempts)).toBe(1);
    }).pipe(Effect.scoped);
  }),
);

it.effect("retries a locked database only after the failed attempt retires, off the lock", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const releaseCleanup = yield* Deferred.make<void>();
    const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
      startOpenCodeServerProcess: () =>
        Effect.gen(function* () {
          const attempt = yield* Ref.updateAndGet(attempts, (count) => count + 1);
          if (attempt === 1) {
            yield* Effect.addFinalizer(() => Deferred.await(releaseCleanup));
            return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
              operation: "startOpenCodeServerProcess",
              detail: "database is locked",
              reason: "databaseLocked",
            });
          }
          return {
            url: `http://127.0.0.1:${attempt}`,
            version: "1.14.19",
            isRunning: Effect.succeed(true),
            exitCode: yield* exitOnClose,
          };
        }),
      connectToOpenCodeServer: unusedRuntimeMethod,
      runOpenCodeCommand: unusedRuntimeMethod,
      createOpenCodeSdkClient: () => ({}) as never,
      loadOpenCodeInventory: unusedRuntimeMethod,
      loadOpenCodeSkills: unusedRuntimeMethod,
    };
    yield* Effect.gen(function* () {
      const ownerScope = yield* Scope.make();
      const owner = yield* OpenCodeServerOwner.make({
        binaryPath: "opencode",
        directory: "/project",
      }).pipe(
        Effect.provideService(Scope.Scope, ownerScope),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
      );
      const borrowing = yield* owner
        .withServer((server) => Effect.succeed(server.url))
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("250 millis");
      // The retry waits for the failed attempt's cleanup without holding the owner lock.
      expect(borrowing.pollUnsafe()).toBeUndefined();
      expect(yield* Ref.get(attempts)).toBe(1);
      const closing = yield* Effect.forkChild(Scope.close(ownerScope, Exit.void), {
        startImmediately: true,
      });
      const refused = yield* owner
        .withServer((server) => Effect.succeed(server.url))
        .pipe(Effect.flip);
      expect(refused.detail).toBe("The OpenCode server owner has closed.");

      yield* Deferred.succeed(releaseCleanup, undefined);
      yield* Fiber.join(closing);
      expect((yield* Fiber.join(borrowing).pipe(Effect.flip)).detail).toBe(
        "The OpenCode server owner has closed.",
      );
      expect(yield* Ref.get(attempts)).toBe(1);
    }).pipe(Effect.ensuring(Deferred.succeed(releaseCleanup, undefined)), Effect.scoped);
  }),
);

it.effect("retries a start that met a locked database until it succeeds", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
      startOpenCodeServerProcess: () =>
        Effect.gen(function* () {
          const attempt = yield* Ref.updateAndGet(attempts, (count) => count + 1);
          if (attempt <= 2) {
            return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
              operation: "startOpenCodeServerProcess",
              detail: "database is locked",
              reason: "databaseLocked",
            });
          }
          return {
            url: `http://127.0.0.1:${attempt}`,
            version: "1.14.19",
            isRunning: Effect.succeed(true),
            exitCode: yield* exitOnClose,
          };
        }),
      connectToOpenCodeServer: unusedRuntimeMethod,
      runOpenCodeCommand: unusedRuntimeMethod,
      createOpenCodeSdkClient: () => ({}) as never,
      loadOpenCodeInventory: unusedRuntimeMethod,
      loadOpenCodeSkills: unusedRuntimeMethod,
    };
    yield* Effect.gen(function* () {
      const owner = yield* OpenCodeServerOwner.make({
        binaryPath: "opencode",
        directory: "/project",
      }).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));
      const borrowing = yield* owner
        .withServer((server) => Effect.succeed(server.url))
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("250 millis");
      yield* TestClock.adjust("250 millis");
      expect(yield* Fiber.join(borrowing)).toBe("http://127.0.0.1:3");
    }).pipe(Effect.scoped);
  }),
);

it.effect("does not block a new borrow when a replaced server's teardown stalls", () =>
  Effect.gen(function* () {
    const stalling = yield* makeStallingRuntime;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        const entered = yield* Deferred.make<void>();
        const releaseBorrow = yield* Deferred.make<void>();
        const borrowed = yield* owner
          .withServer((server) =>
            owner
              .retire(server)
              .pipe(
                Effect.andThen(Deferred.succeed(entered, undefined)),
                Effect.andThen(Deferred.await(releaseBorrow)),
              ),
          )
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(entered);

        // Replacing the retired borrowed server moves server 1 into `replaced` and activates server 2.
        expect(yield* owner.withServer((next) => Effect.succeed(next.url))).toBe(
          "http://127.0.0.1:2",
        );

        // Releasing server 1's last borrow starts its stalled teardown off the owner lock.
        yield* Deferred.succeed(releaseBorrow, undefined);
        yield* Deferred.await(stalling.cleanupStarted);

        // A new borrow must not be blocked by server 1's stalled teardown.
        const nextBorrow = yield* owner
          .withServer((next) => Effect.succeed(next.url))
          .pipe(Effect.timeoutOption("1 second"), Effect.forkChild);
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(nextBorrow)).toEqual(Option.some("http://127.0.0.1:2"));

        // Release finishes within the retirement timeout even while cleanup remains stalled.
        yield* TestClock.adjust("4 seconds");
        expect(borrowed.pollUnsafe()).toBeDefined();
        yield* Fiber.join(borrowed);

        // Once server 2 is closed, starting a third process stays fenced until server 1 settles.
        yield* owner.closeIdle;
        const fenced = yield* owner
          .withServer((next) => Effect.succeed(next.url))
          .pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("5 seconds");
        expect((yield* Fiber.join(fenced)).operation).toBe("retireOpenCodeServerProcess");
        expect(yield* Ref.get(stalling.starts)).toBe(2);

        yield* stalling.settleFirstProcess;
        expect(yield* owner.withServer((next) => Effect.succeed(next.url))).toBe(
          "http://127.0.0.1:3",
        );
      }).pipe(Effect.ensuring(stalling.settleFirstProcess)),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, stalling.runtime));
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("retires a replaced server immediately when retire is called on it", () =>
  Effect.gen(function* () {
    const stalling = yield* makeStallingRuntime;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        const firstServer = yield* Deferred.make<OpenCodeRuntime.OpenCodeServerProcess>();
        const releaseBorrow = yield* Deferred.make<void>();
        const borrowed = yield* owner
          .withServer((server) =>
            owner
              .retire(server)
              .pipe(
                Effect.andThen(Deferred.succeed(firstServer, server)),
                Effect.andThen(Deferred.await(releaseBorrow)),
              ),
          )
          .pipe(Effect.forkChild({ startImmediately: true }));
        const replaced = yield* Deferred.await(firstServer);

        // Move server 1 into `replaced` while its first borrower still holds it.
        expect(yield* owner.withServer((next) => Effect.succeed(next.url))).toBe(
          "http://127.0.0.1:2",
        );

        // Calling retire on the now-replaced server runs retireImmediately through the fence.
        const retiring = yield* owner.retire(replaced).pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(stalling.cleanupStarted);
        expect(retiring.pollUnsafe()).toBeUndefined();

        // Borrowing server 2 still succeeds while server 1's immediate retirement waits off-mutex.
        const activeBorrow = yield* owner
          .withServer((next) => Effect.succeed(next.url))
          .pipe(Effect.timeoutOption("1 second"), Effect.forkChild);
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(activeBorrow)).toEqual(Option.some("http://127.0.0.1:2"));

        yield* TestClock.adjust("4 seconds");
        expect((yield* Fiber.join(retiring)).operation).toBe("retireOpenCodeServerProcess");

        yield* stalling.settleFirstProcess;
        yield* Deferred.succeed(releaseBorrow, undefined);
        yield* Fiber.join(borrowed);
        expect(yield* Ref.get(stalling.closes)).toBe(1);
      }).pipe(Effect.ensuring(stalling.settleFirstProcess)),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, stalling.runtime));
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("waits for and fences replaced servers during owner shutdown", () =>
  Effect.gen(function* () {
    const stalling = yield* makeStallingRuntime;
    const makeOwner = (scope: Scope.Scope) =>
      OpenCodeServerOwner.make({
        binaryPath: "opencode",
        directory: "/project",
        retirementKeys: ["replaced-shutdown-fence"],
      }).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, stalling.runtime),
      );
    yield* Effect.gen(function* () {
      const firstScope = yield* Scope.make();
      const first = yield* makeOwner(firstScope);
      const entered = yield* Deferred.make<void>();
      const releaseBorrow = yield* Deferred.make<void>();
      const borrowed = yield* first
        .withServer((server) =>
          first
            .retire(server)
            .pipe(
              Effect.andThen(Deferred.succeed(entered, undefined)),
              Effect.andThen(Deferred.await(releaseBorrow)),
            ),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(entered);

      // Server 1 is in `replaced` (still borrowed) while server 2 is active.
      expect(yield* first.withServer((next) => Effect.succeed(next.url))).toBe(
        "http://127.0.0.1:2",
      );

      // Shutdown retires both active and replaced servers, waits within the bound, and finishes.
      const closing = yield* Effect.forkChild(Scope.close(firstScope, Exit.void), {
        startImmediately: true,
      });
      yield* Deferred.await(stalling.cleanupStarted);
      yield* TestClock.adjust("4 seconds");
      expect(closing.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(closing);

      // A replacement owner sharing the key stays fenced until the replaced server settles.
      const replacement = yield* makeOwner(yield* Scope.Scope);
      const fenced = yield* replacement
        .withServer((next) => Effect.succeed(next.url))
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      expect((yield* Fiber.join(fenced)).operation).toBe("retireOpenCodeServerProcess");
      expect(yield* Ref.get(stalling.starts)).toBe(2);

      yield* stalling.settleFirstProcess;
      expect(yield* replacement.withServer((next) => Effect.succeed(next.url))).toBe(
        "http://127.0.0.1:3",
      );

      yield* Deferred.succeed(releaseBorrow, undefined);
      yield* Fiber.join(borrowed);
    }).pipe(Effect.ensuring(stalling.settleFirstProcess), Effect.scoped);
  }).pipe(Effect.provide(TestClock.layer())),
);
