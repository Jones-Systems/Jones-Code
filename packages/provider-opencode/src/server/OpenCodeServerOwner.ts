import * as OpenCodeCreationPolicy from "./jones/OpenCodeCreationPolicy.ts";
import * as Context from "effect/Context";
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

interface ActiveServer {
  readonly server: OpenCodeRuntime.OpenCodeServerProcess;
  readonly scope: Scope.Closeable;
}

/**
 * A process detached from the active slot. Its scope cleanup and exit wait run in `settled`,
 * outside the owner lock; no replacement starts until it settles.
 */
interface Retirement {
  readonly server: OpenCodeRuntime.OpenCodeServerProcess;
  readonly settled: Fiber.Fiber<void>;
}

interface OpenCodeServerOwnerState {
  // Invariant: a server is active only while no retirement is pending.
  active: ActiveServer | null;
  retiring: Retirement | null;
  borrowers: number;
  idleCloseFiber: Fiber.Fiber<void, never> | null;
  closed: boolean;
}

type Lease =
  | { readonly _tag: "Lent"; readonly server: OpenCodeRuntime.OpenCodeServerProcess }
  | { readonly _tag: "Retiring"; readonly retirement: Retirement };

export class OpenCodeServerOwner extends Context.Service<
  OpenCodeServerOwner,
  {
    readonly withServer: <A, E, R>(
      use: (server: OpenCodeRuntime.OpenCodeServerProcess) => Effect.Effect<A, E, R>,
      creationHooks?: OpenCodeCreationPolicy.OpenCodeCreationHooks,
      consumerKind?: "models" | "inventory" | "session" | "other",
    ) => Effect.Effect<A, E | OpenCodeRuntime.OpenCodeRuntimeError, R>;
  }
>()("@t3tools/provider-opencode/server/OpenCodeServerOwner") {}

export const make = Effect.fn("OpenCodeServerOwner.make")(function* (input: {
  readonly authority?: OpenCodeCreationPolicy.OpenCodeQualifiedAuthority;
  readonly binaryPath: string;
  readonly directory: string;
  readonly serverPassword?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly verify?: (url: string) => Effect.Effect<string, OpenCodeRuntime.OpenCodeRuntimeError>;
}) {
  const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const ownerScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  const mutex = yield* Semaphore.make(1);
  const state: OpenCodeServerOwnerState = {
    active: null,
    retiring: null,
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

  // Callers hold the owner lock, which never waits for process cleanup or exit: this only moves
  // the active slot into a detached retirement. Closing the scope stops the process group and
  // waits for its leader. A process that stopped answering or exited on its own settles only
  // once its own exit signal also arrives.
  const retireActive = Effect.fn("OpenCodeServerOwner.retireActive")(function* (
    expected: OpenCodeRuntime.OpenCodeServerProcess | undefined,
    settlement: "cleanup" | "cleanupAndExit",
  ) {
    const active = state.active;
    if (active === null || (expected !== undefined && active.server !== expected)) return;
    state.active = null;
    state.borrowers = 0;
    const settled = yield* Scope.close(active.scope, Exit.void).pipe(
      Effect.exit,
      Effect.andThen(
        settlement === "cleanup" ? Effect.void : Effect.asVoid(active.server.exitCode),
      ),
      Effect.forkDetach,
    );
    state.retiring = { server: active.server, settled };
  });

  // Callers hold the owner lock. A settled retirement no longer quarantines replacements.
  const pendingRetirement = () => {
    if (state.retiring !== null && state.retiring.settled.pollUnsafe() !== undefined) {
      state.retiring = null;
    }
    return state.retiring;
  };

  // Waits without the owner lock. An unsettled retirement stays in place, so later borrowers
  // keep waiting for the same process instead of starting beside it.
  const awaitRetirement = (retirement: Retirement) =>
    Fiber.await(retirement.settled).pipe(
      Effect.timeoutOption(OPENCODE_SERVER_RETIREMENT_TIMEOUT),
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
            yield* retireActive(server, "cleanupAndExit");
          }
          const retiring = pendingRetirement();
          return retiring?.server === server ? retiring : null;
        }).pipe(Effect.uninterruptible),
      )
      .pipe(
        Effect.flatMap((retirement) =>
          retirement === null ? Effect.void : awaitRetirement(retirement),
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
        yield* retireActive(server, "cleanupAndExit");
      }).pipe(Effect.uninterruptible),
    );
  });

  const startServer = (creationHooks?: OpenCodeCreationPolicy.OpenCodeCreationHooks) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const serverScope = yield* Scope.make();
        const hooks = input.authority?.creationHooks ?? creationHooks;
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
              })
              .pipe(Effect.provideService(Scope.Scope, serverScope)),
          ),
        );
        if (Exit.isFailure(started)) {
          // The runtime already closed each failed attempt's scope; nothing it owns remains here.
          yield* Scope.close(serverScope, Exit.void).pipe(Effect.ignore);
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
    if (retiring !== null) {
      return { _tag: "Retiring", retirement: retiring };
    }
    const active = state.active;
    if (active !== null) {
      if (yield* active.server.isRunning) {
        state.borrowers += 1;
        return { _tag: "Lent", server: active.server };
      }
      yield* retireActive(active.server, "cleanup");
      return yield* lendOrStart(creationHooks);
    }
    return { _tag: "Lent", server: yield* startServer(creationHooks) };
  });

  const acquireServer = Effect.fn("OpenCodeServerOwner.acquireServer")(function* (
    creationHooks?: OpenCodeCreationPolicy.OpenCodeCreationHooks,
  ) {
    for (;;) {
      const lease = yield* mutex.withPermit(lendOrStart(creationHooks));
      if (lease._tag === "Lent") return lease.server;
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
                yield* retireActive(server, "cleanup");
              }).pipe(Effect.uninterruptible),
            ),
          ),
          Effect.forkIn(ownerScope),
        );
      }),
    );

  // The owner does not finish closing until its last process settles, so a replacement owner
  // cannot start beside it; past the bound, the unconfirmed cleanup is reported instead.
  yield* Effect.addFinalizer(() =>
    mutex
      .withPermit(
        Effect.gen(function* () {
          state.closed = true;
          yield* cancelIdleClose();
          yield* retireActive(undefined, "cleanup");
          return pendingRetirement();
        }).pipe(Effect.uninterruptible),
      )
      .pipe(
        Effect.flatMap((retirement) =>
          retirement === null
            ? Effect.void
            : awaitRetirement(retirement).pipe(
                Effect.catch((error) =>
                  Effect.logWarning(error.detail).pipe(
                    Effect.annotateLogs({ openCodeServerUrl: retirement.server.url }),
                  ),
                ),
              ),
        ),
      ),
  );

  const service = OpenCodeServerOwner.of({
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
