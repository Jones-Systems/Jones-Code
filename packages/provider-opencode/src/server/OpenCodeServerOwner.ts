import * as OpenCodeCreationPolicy from "./jones/OpenCodeCreationPolicy.ts";
import * as RetirementFence from "./jones/serverRetirementFence.ts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";

const OPENCODE_SERVER_IDLE_TTL = "30 seconds";
// How long a borrower, a retirement or owner shutdown waits for a retired process to settle.
const OPENCODE_SERVER_RETIREMENT_TIMEOUT = "5 seconds";
// Another process's hold on the shared opencode.db is transient; a start that met it retries.
const OPENCODE_DATABASE_LOCK_RETRIES = 3;
const OPENCODE_DATABASE_LOCK_RETRY_DELAY = "250 millis";

interface ActiveServer {
  readonly server: OpenCodeRuntime.OpenCodeServerProcess;
  readonly scope: Scope.Closeable;
}

type Retirement = RetirementFence.Retirement<OpenCodeRuntime.OpenCodeServerProcess>;

interface OpenCodeServerOwnerState {
  // Invariant: a server is active only while no retirement under the owner's key is pending.
  active: ActiveServer | null;
  borrowers: number;
  idleCloseFiber: Fiber.Fiber<void, never> | null;
  closed: boolean;
}

type Lease =
  | { readonly _tag: "Lent"; readonly server: OpenCodeRuntime.OpenCodeServerProcess }
  | { readonly _tag: "Retiring"; readonly retirement: Retirement }
  | { readonly _tag: "DatabaseLocked" };

export class OpenCodeServerOwner extends Context.Service<
  OpenCodeServerOwner,
  {
    readonly withServer: <A, E, R>(
      use: (server: OpenCodeRuntime.OpenCodeServerProcess) => Effect.Effect<A, E, R>,
      creationHooks?: OpenCodeCreationPolicy.OpenCodeCreationHooks,
      consumerKind?: "models" | "inventory" | "session" | "other",
    ) => Effect.Effect<A, E | OpenCodeRuntime.OpenCodeRuntimeError, R>;
    /** Stops a server no one is borrowing now instead of waiting out its idle TTL. */
    readonly closeIdle: Effect.Effect<void>;
  }
>()("@t3tools/provider-opencode/server/OpenCodeServerOwner") {}

export const make = Effect.fn("OpenCodeServerOwner.make")(function* (input: {
  readonly authority?: OpenCodeCreationPolicy.OpenCodeQualifiedAuthority;
  readonly binaryPath: string;
  readonly directory: string;
  readonly serverPassword?: string;
  readonly environment?: NodeJS.ProcessEnv | Effect.Effect<NodeJS.ProcessEnv>;
  readonly verify?: (url: string) => Effect.Effect<string, OpenCodeRuntime.OpenCodeRuntimeError>;
  /**
   * Owners that replace one another, such as one provider instance rebuilt by the registry, or
   * that share OpenCode's files on disk, share a key: no owner starts a process while another's
   * retired process under any of its keys is unsettled, even after that owner has closed.
   * Without keys, only this owner is fenced.
   */
  readonly retirementKeys?: ReadonlyArray<string>;
}) {
  const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const retirementKeys: ReadonlyArray<RetirementFence.RetirementKey> =
    input.retirementKeys !== undefined && input.retirementKeys.length > 0
      ? [...input.retirementKeys]
      : [Symbol("OpenCodeServerOwner")];
  // This owner's retirements that still fence, which its shutdown waits for.
  const ownRetirements = new Set<Retirement>();
  const ownerScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  const mutex = yield* Semaphore.make(1);
  const state: OpenCodeServerOwnerState = {
    active: null,
    borrowers: 0,
    idleCloseFiber: null,
    closed: false,
  };

  const cancelIdleClose = Effect.fn("OpenCodeServerOwner.cancelIdleClose")(function* () {
    const fiber = state.idleCloseFiber;
    state.idleCloseFiber = null;
    if (fiber !== null) {
      yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
    }
  });

  const retireScope = (retiring: {
    readonly scope: Scope.Closeable;
    readonly server: OpenCodeRuntime.OpenCodeServerProcess | undefined;
    readonly exit: Effect.Effect<unknown> | undefined;
    readonly detach?: () => void;
  }) =>
    RetirementFence.retire({ keys: retirementKeys, ...retiring }).pipe(
      Effect.tap((retirement) =>
        Effect.sync(() => {
          for (const settled of ownRetirements) {
            if (!RetirementFence.isFencing(settled)) ownRetirements.delete(settled);
          }
          ownRetirements.add(retirement);
        }),
      ),
      Effect.uninterruptible,
    );

  // Callers hold the owner lock, which never waits for cleanup or exit. Clearing the active slot,
  // fencing replacements and forking cleanup are one uninterruptible step on every path. Every
  // retired process settles only once its scope has closed and its exit signal has arrived.
  const retireActive = (
    expected: OpenCodeRuntime.OpenCodeServerProcess | undefined,
  ): Effect.Effect<Retirement | undefined> =>
    Effect.suspend(() => {
      const active = state.active;
      if (active === null || (expected !== undefined && active.server !== expected)) {
        return Effect.undefined;
      }
      return retireScope({
        scope: active.scope,
        server: active.server,
        exit: active.server.exitCode,
        detach: () => {
          state.active = null;
          state.borrowers = 0;
        },
      });
    }).pipe(Effect.uninterruptible);

  // A settled retirement no longer quarantines replacements; an unconfirmed one always does.
  const pendingRetirement = () =>
    RetirementFence.pendingRetirement<OpenCodeRuntime.OpenCodeServerProcess>(retirementKeys);

  // Waits without the owner lock. An unsettled retirement stays in place, so later borrowers
  // keep waiting for the same process instead of starting beside it.
  const awaitRetirement = (retirement: Retirement) =>
    Deferred.await(retirement.settled).pipe(
      Effect.timeoutOption(OPENCODE_SERVER_RETIREMENT_TIMEOUT),
      Effect.catchTags({
        UnconfirmedRetirement: (failure) =>
          Effect.fail(
            new OpenCodeRuntime.OpenCodeRuntimeError({
              operation: "retireOpenCodeServerProcess",
              detail: "The retired OpenCode server's cleanup failed before it confirmed its exit.",
              cause: failure.cause,
            }),
          ),
      }),
      Effect.flatMap((settled) =>
        Option.isSome(settled)
          ? Effect.void
          : Effect.fail(
              new OpenCodeRuntime.OpenCodeRuntimeError({
                operation: "retireOpenCodeServerProcess",
                detail: "The retired OpenCode server has not confirmed its exit.",
              }),
            ),
      ),
    );

  const retire = (server: OpenCodeRuntime.OpenCodeServerProcess) =>
    mutex
      .withPermit(
        Effect.gen(function* () {
          if (state.active?.server === server) {
            yield* cancelIdleClose();
            return yield* retireActive(server);
          }
          return RetirementFence.retirementOf(retirementKeys, server);
        }).pipe(Effect.uninterruptible),
      )
      .pipe(
        Effect.flatMap((retirement) =>
          retirement === undefined ? Effect.void : awaitRetirement(retirement),
        ),
      );

  const watchServerExit = Effect.fn("OpenCodeServerOwner.watchServerExit")(function* (
    server: OpenCodeRuntime.OpenCodeServerProcess,
  ) {
    yield* server.exitCode;
    yield* mutex.withPermit(
      Effect.gen(function* () {
        if (state.active?.server !== server) {
          return;
        }
        yield* cancelIdleClose();
        yield* retireActive(server);
      }).pipe(Effect.uninterruptible),
    );
  });

  const startServer = (creationHooks?: OpenCodeCreationPolicy.OpenCodeCreationHooks) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const serverScope = yield* Scope.make();
        const hooks = input.authority?.creationHooks ?? creationHooks;
        const failed: { attempt?: OpenCodeRuntime.FailedOpenCodeServerAttempt } = {};
        const started = yield* Effect.exit(
          restore(
            runtime
              .startOpenCodeServerProcess({
                binaryPath: input.binaryPath,
                directory: input.directory,
                ...(hooks !== undefined ? { creationHooks: hooks } : {}),
                ...(input.serverPassword !== undefined
                  ? { serverPassword: input.serverPassword }
                  : {}),
                ...(input.environment ? { environment: input.environment } : {}),
                ...(input.verify ? { verify: input.verify } : {}),
                // The runtime leaves the attempt's cleanup to the retirement below, so a stalled
                // finalizer never holds the owner lock.
                retireFailedAttempt: (attempt) =>
                  Effect.sync(() => {
                    failed.attempt = attempt;
                  }),
              })
              .pipe(Effect.provideService(Scope.Scope, serverScope)),
          ),
        );
        if (Exit.isFailure(started)) {
          // The failed attempt's scope is a child of this one. Its cleanup runs outside the owner
          // lock and fences the next start until it has closed and any process it spawned exited.
          yield* retireScope({ scope: serverScope, server: undefined, exit: failed.attempt?.exit });
          return yield* Effect.failCause(started.cause);
        }

        const raw = started.value;
        const server: OpenCodeRuntime.OpenCodeServerProcess =
          raw.ownedProcess === undefined
            ? raw
            : {
                ...raw,
                ownedProcess: Object.freeze({
                  incarnation: raw.ownedProcess.incarnation,
                  isCurrent: Effect.suspend(() =>
                    state.active?.server === server
                      ? raw.ownedProcess!.isCurrent
                      : Effect.succeed(false),
                  ),
                }),
              };
        state.active = { server, scope: serverScope };
        state.borrowers = 1;
        yield* watchServerExit(server).pipe(Effect.forkIn(ownerScope));
        return server;
      }),
    );

  // Runs under the owner lock. Startup stays serialized here; retirement waits do not.
  const lendOrStart = Effect.fn("OpenCodeServerOwner.lendOrStart")(function* (
    creationHooks?: OpenCodeCreationPolicy.OpenCodeCreationHooks,
  ): Effect.fn.Return<Lease, OpenCodeRuntime.OpenCodeRuntimeError> {
    if (state.closed) {
      return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
        operation: "startOpenCodeServerProcess",
        detail: "The OpenCode server owner has closed.",
      });
    }
    yield* cancelIdleClose();
    const retiring = pendingRetirement();
    if (retiring !== undefined) {
      return { _tag: "Retiring", retirement: retiring };
    }
    const active = state.active;
    if (active !== null) {
      if (yield* active.server.isRunning) {
        state.borrowers += 1;
        return { _tag: "Lent", server: active.server };
      }
      const retirement = yield* retireActive(active.server);
      if (retirement !== undefined) return { _tag: "Retiring", retirement };
      return yield* lendOrStart(creationHooks);
    }
    return { _tag: "Lent", server: yield* startServer(creationHooks) };
  });

      const environment = Effect.isEffect(input.environment)
        ? yield* input.environment
        : input.environment;
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const serverScope = yield* Scope.make();
          const started = yield* Effect.exit(
            restore(
              runtime
                .startOpenCodeServerProcess({
                  binaryPath: input.binaryPath,
                  directory: input.directory,
                  ...(input.serverPassword !== undefined
                    ? { serverPassword: input.serverPassword }
                    : {}),
                  ...(environment ? { environment } : {}),
                  ...(input.verify ? { verify: input.verify } : {}),
                })
                .pipe(Effect.provideService(Scope.Scope, serverScope)),
            ),
          );
          if (Exit.isFailure(started)) {
            yield* Scope.close(serverScope, Exit.void).pipe(Effect.ignore);
            return yield* Effect.failCause(started.cause);
          }

          const server = started.value;
          state.server = server;
          state.serverScope = serverScope;
          state.borrowers = 1;
          yield* watchServerExit(server).pipe(Effect.forkIn(ownerScope));
          return server;
        }),
      );
      if (lease._tag === "Lent") return lease.server;
      if (lease._tag === "DatabaseLocked") {
        // Off the lock; the next pass waits for the failed attempt's retirement as well.
        databaseLockRetries += 1;
        yield* Effect.sleep(OPENCODE_DATABASE_LOCK_RETRY_DELAY);
        continue;
      }
      yield* awaitRetirement(lease.retirement);
    }
  });

  const releaseServer = (server: OpenCodeRuntime.OpenCodeServerProcess) =>
    mutex.withPermit(
      Effect.gen(function* () {
        if (state.active?.server !== server) {
          return;
        }
        state.borrowers = Math.max(0, state.borrowers - 1);
        if (state.borrowers > 0) {
          return;
        }
        yield* cancelIdleClose();
        state.idleCloseFiber = yield* Effect.sleep(OPENCODE_SERVER_IDLE_TTL).pipe(
          Effect.andThen(
            mutex.withPermit(
              Effect.gen(function* () {
                if (state.active?.server !== server || state.borrowers > 0) {
                  return;
                }
                state.idleCloseFiber = null;
                yield* retireActive(server);
              }).pipe(Effect.uninterruptible),
            ),
          ),
          Effect.forkIn(ownerScope),
        );
      }),
    );

  // Waits for every retirement this owner made, including a failed start's, to settle or fail.
  // A closed owner makes no more.
  const awaitOwnRetirements = Effect.suspend(() =>
    Effect.forEach(
      [...ownRetirements],
      (retirement) => Deferred.await(retirement.settled).pipe(Effect.exit),
      { concurrency: "unbounded", discard: true },
    ),
  );

  // Shutdown starts no process and waits, within the bound, for its retired processes to settle.
  // Past the bound, or after a cleanup that failed unconfirmed, it reports that and finishes, but
  // the retirement stays fenced under the owner's keys, so a replacement cannot start beside it.
  yield* Effect.addFinalizer(() =>
    mutex
      .withPermit(
        Effect.gen(function* () {
          state.closed = true;
          yield* cancelIdleClose();
          yield* retireActive(undefined);
        }).pipe(Effect.uninterruptible),
      )
      .pipe(
        Effect.andThen(
          awaitOwnRetirements.pipe(Effect.timeoutOption(OPENCODE_SERVER_RETIREMENT_TIMEOUT)),
        ),
        Effect.flatMap(() => {
          const retirement = [...ownRetirements].find(RetirementFence.isFencing);
          return retirement === undefined
            ? Effect.void
            : Effect.logWarning(
                "The retired OpenCode server has not confirmed its exit; its replacement stays fenced until it does.",
              ).pipe(
                Effect.annotateLogs(
                  retirement.server === undefined
                    ? {}
                    : { openCodeServerUrl: retirement.server.url },
                ),
              );
        }),
      ),
  );

  // Retires a server no one is borrowing now instead of waiting out its idle TTL, then waits,
  // within the retirement bound, for it to settle. An unconfirmed exit stays fenced.
  const closeIdle = mutex
    .withPermit(
      Effect.gen(function* () {
        if (state.borrowers > 0) {
          return undefined;
        }
        yield* cancelIdleClose();
        return yield* retireActive(undefined);
      }).pipe(Effect.uninterruptible),
    )
    .pipe(
      Effect.flatMap((retirement) =>
        retirement === undefined
          ? Effect.void
          : Deferred.await(retirement.settled).pipe(
              Effect.timeoutOption(OPENCODE_SERVER_RETIREMENT_TIMEOUT),
              Effect.ignore,
            ),
      ),
    );

  const service = OpenCodeServerOwner.of({
    closeIdle,
    withServer: Effect.fn("OpenCodeServerOwner.withServer")(function (
      use,
      creationHooks,
      consumerKind = "other",
    ) {
      return Effect.uninterruptibleMask((restore) =>
        restore(acquireServer(creationHooks)).pipe(
          Effect.flatMap((server) =>
            restore(
              OpenCodeCreationPolicy.authorizeConsumption(
                server.ownedProcess,
                input.authority,
                consumerKind,
              ).pipe(
                Effect.andThen(() => use(server)),
                Effect.tap(() =>
                  input.authority === undefined
                    ? Effect.void
                    : OpenCodeCreationPolicy.requireCurrent(server.ownedProcess),
                ),
              ),
            ).pipe(Effect.ensuring(releaseServer(server))),
          ),
        ),
      );
    }),
  });
  return { ...service, retire };
});

/** @public */
export const layer = (input: {
  readonly authority?: OpenCodeCreationPolicy.OpenCodeQualifiedAuthority;
  readonly binaryPath: string;
  readonly directory: string;
  readonly serverPassword?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly verify?: (url: string) => Effect.Effect<string, OpenCodeRuntime.OpenCodeRuntimeError>;
}) => Layer.effect(OpenCodeServerOwner, make(input));
