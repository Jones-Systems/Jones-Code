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

interface OpenCodeServerOwnerState {
  server: OpenCodeRuntime.OpenCodeServerProcess | null;
  serverScope: Scope.Closeable | null;
  retiring: {
    readonly server: OpenCodeRuntime.OpenCodeServerProcess;
    readonly closing: Fiber.Fiber<void>;
  } | null;
  borrowers: number;
  idleCloseFiber: Fiber.Fiber<void, never> | null;
}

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
    server: null,
    serverScope: null,
    retiring: null,
    borrowers: 0,
    idleCloseFiber: null,
  };

  const cancelIdleClose = Effect.fn("OpenCodeServerOwner.cancelIdleClose")(function* () {
    const fiber = state.idleCloseFiber;
    state.idleCloseFiber = null;
    if (fiber !== null) {
      yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
    }
  });

  const detachServer = () => {
    const scope = state.serverScope;
    state.server = null;
    state.serverScope = null;
    return scope === null ? Effect.void : Scope.close(scope, Exit.void).pipe(Effect.ignore);
  };

  const closeServer = Effect.fn("OpenCodeServerOwner.closeServer")(function* (
    expected?: OpenCodeRuntime.OpenCodeServerProcess,
  ) {
    if (expected === undefined || state.server === expected) {
      yield* detachServer();
    }
  });

  const confirmRetirement = Effect.fn("OpenCodeServerOwner.confirmRetirement")(function* () {
    const retiring = state.retiring;
    if (retiring === null) return;
    const exited = yield* Fiber.join(retiring.closing).pipe(
      Effect.andThen(retiring.server.exitCode),
      Effect.timeoutOption("5 seconds"),
    );
    if (Option.isNone(exited)) {
      return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
        operation: "retireOpenCodeServerProcess",
        detail: "The retired OpenCode server has not confirmed its exit.",
      });
    }
    state.retiring = null;
  });

  const retire = (server: OpenCodeRuntime.OpenCodeServerProcess) =>
    mutex.withPermit(
      Effect.gen(function* () {
        if (state.server === server) {
          yield* cancelIdleClose();
          // Keep the detached process quarantined while its finalizers run outside the owner lock.
          const closing = yield* Effect.forkDetach(detachServer());
          state.retiring = { server, closing };
        }
        if (state.retiring?.server === server) yield* confirmRetirement();
      }).pipe(Effect.uninterruptible),
    );

  const watchServerExit = Effect.fn("OpenCodeServerOwner.watchServerExit")(function* (
    server: OpenCodeRuntime.OpenCodeServerProcess,
  ) {
    yield* server.exitCode;
    yield* mutex.withPermit(
      Effect.gen(function* () {
        if (state.server !== server) {
          return;
        }
        yield* cancelIdleClose();
        yield* closeServer(server);
      }),
    );
  });

  const acquireServer = (creationHooks?: OpenCodeCreationPolicy.OpenCodeCreationHooks) =>
    mutex.withPermit(
      Effect.gen(function* () {
        yield* cancelIdleClose();
        yield* confirmRetirement();
        if (state.server !== null) {
          if (yield* state.server.isRunning) {
            state.borrowers += 1;
            return state.server;
          }
          yield* closeServer(state.server);
        }

        return yield* Effect.uninterruptibleMask((restore) =>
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
                        state.server === server
                          ? raw.ownedProcess!.isCurrent
                          : Effect.succeed(false),
                      ),
                    }),
                  };
            state.server = server;
            state.serverScope = serverScope;
            state.borrowers = 1;
            yield* watchServerExit(server).pipe(Effect.forkIn(ownerScope));
            return server;
          }),
        );
      }),
    );

  const releaseServer = (server: OpenCodeRuntime.OpenCodeServerProcess) =>
    mutex.withPermit(
      Effect.gen(function* () {
        if (state.server !== server) {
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
                if (state.server !== server || state.borrowers > 0) {
                  return;
                }
                state.idleCloseFiber = null;
                yield* closeServer(server);
              }),
            ),
          ),
          Effect.forkIn(ownerScope),
        );
      }),
    );

  yield* Effect.addFinalizer(() =>
    mutex.withPermit(
      Effect.gen(function* () {
        yield* cancelIdleClose();
        state.borrowers = 0;
        yield* closeServer();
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
