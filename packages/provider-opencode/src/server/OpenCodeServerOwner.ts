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
  /**
   * Owners that replace one another, such as one provider instance rebuilt by the registry,
   * share this key: no owner starts a process while another's retired process under the same
   * key is unsettled, even after that owner has closed. Without one, only this owner is fenced.
   */
  readonly retirementKey?: string;
}) {
  const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const retirementKey: RetirementFence.RetirementKey =
    input.retirementKey ?? Symbol("OpenCodeServerOwner");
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

  // Callers hold the owner lock, which never waits for cleanup or exit. Clearing the active slot,
  // fencing replacements and forking cleanup are one uninterruptible step on every path. A process
  // that stopped answering or exited on its own settles only once its exit signal also arrives.
  const retireActive = (
    expected: OpenCodeRuntime.OpenCodeServerProcess | undefined,
    settlement: "cleanup" | "cleanupAndExit",
  ): Effect.Effect<Retirement | undefined> =>
    Effect.suspend(() => {
      const active = state.active;
      if (active === null || (expected !== undefined && active.server !== expected)) {
        return Effect.undefined;
      }
      return RetirementFence.retire({
        key: retirementKey,
        scope: active.scope,
        server: active.server,
        settle: settlement === "cleanup" ? Effect.void : Effect.asVoid(active.server.exitCode),
        detach: () => {
          state.active = null;
          state.borrowers = 0;
        },
      });
    }).pipe(Effect.uninterruptible);

  // A settled retirement no longer quarantines replacements.
  const pendingRetirement = () =>
    RetirementFence.pendingRetirement<OpenCodeRuntime.OpenCodeServerProcess>(retirementKey);

  // Waits without the owner lock. An unsettled retirement stays in place, so later borrowers
  // keep waiting for the same process instead of starting beside it.
  const awaitRetirement = (retirement: Retirement) =>
    Deferred.await(retirement.settled).pipe(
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
            return yield* retireActive(server, "cleanupAndExit");
          }
          return RetirementFence.retirementOf(retirementKey, server);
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
          // The runtime closes each failed attempt's own scope, but anything left in this one
          // still cleans up outside the owner lock, and fences the next start until it does.
          yield* RetirementFence.retire({
            key: retirementKey,
            scope: serverScope,
            server: undefined,
            settle: Effect.void,
          });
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
      const retirement = yield* retireActive(active.server, "cleanup");
      if (retirement !== undefined) return { _tag: "Retiring", retirement };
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

  // Waits for every unsettled retirement under this owner's key, including a failed start's.
  const awaitRetirementsSettled = (): Effect.Effect<void> =>
    Effect.suspend(() => {
      const retirement = pendingRetirement();
      return retirement === undefined
        ? Effect.void
        : Deferred.await(retirement.settled).pipe(Effect.andThen(awaitRetirementsSettled));
    });

  // Shutdown starts no process and waits, within the bound, for its retired processes to settle.
  // Past the bound it reports the unconfirmed cleanup and finishes, but the retirement stays
  // fenced under the owner's key, so a replacement owner still cannot start beside it.
  yield* Effect.addFinalizer(() =>
    mutex
      .withPermit(
        Effect.gen(function* () {
          state.closed = true;
          yield* cancelIdleClose();
          yield* retireActive(undefined, "cleanup");
        }).pipe(Effect.uninterruptible),
      )
      .pipe(
        Effect.andThen(
          awaitRetirementsSettled().pipe(Effect.timeoutOption(OPENCODE_SERVER_RETIREMENT_TIMEOUT)),
        ),
        Effect.flatMap((settled) => {
          const retirement = pendingRetirement();
          return Option.isSome(settled) || retirement === undefined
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
