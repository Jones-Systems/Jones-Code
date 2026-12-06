import type { ProviderInstanceId, ProviderSessionId } from "@t3tools/contracts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import { PROVIDER_SCOPE_CLOSE_TIMEOUT_MS } from "../cloud/shutdownBudget.ts";

export type CredentialBinding = NonNullable<ProviderAuthController["credentialBinding"]>;

/** Sessions a sign-out must retire: those of the instance or of its credential binding. */
export interface ProviderSessionClosureMatch {
  readonly instanceId: ProviderInstanceId;
  readonly credentialBinding?: CredentialBinding | undefined;
}

interface Registration {
  readonly scope: Scope.Closeable;
  /** Captured before native startup, so a later registry change cannot hide this session. */
  readonly instanceId: ProviderInstanceId;
  readonly credentialBinding: CredentialBinding | undefined;
  /** Present once native startup may run; done when the session goes live or starts closing. */
  startup: Deferred.Deferred<void> | undefined;
  /** Done by the scope's first finalizer, which runs after every finalizer added later. */
  readonly finalized: Deferred.Deferred<void>;
}

interface Closure {
  /** Done after the close exits and, for a registered scope, after its finalizers have run. */
  readonly completion: Deferred.Deferred<Exit.Exit<void>>;
  readonly registration: Registration | undefined;
  started: boolean;
}

const matches = (registration: Registration, match: ProviderSessionClosureMatch) =>
  registration.instanceId === match.instanceId ||
  (match.credentialBinding !== undefined &&
    registration.credentialBinding?.owner === match.credentialBinding.owner &&
    registration.credentialBinding.key === match.credentialBinding.key);

/**
 * One joinable close per provider session scope. A scope is registered when it is created,
 * before native startup, and every teardown path resolves that same completion.
 */
export const makeProviderSessionClosures = Effect.fnUntraced(function* (
  beforeWait: Effect.Effect<void>,
) {
  const instances = yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry);
  const closures = new WeakMap<Scope.Closeable, Closure>();
  // Registered closures stay listed until their scope has finished closing.
  const registered = new Set<Closure>();
  const getClosure = (scope: Scope.Closeable) => {
    const existing = closures.get(scope);
    if (existing !== undefined) return existing;
    const closure: Closure = {
      completion: Deferred.makeUnsafe<Exit.Exit<void>>(),
      registration: undefined,
      started: false,
    };
    closures.set(scope, closure);
    return closure;
  };
  const begin = (closure: Closure) => {
    closure.started = true;
    const startup = closure.registration?.startup;
    if (startup !== undefined) Deferred.doneUnsafe(startup, Exit.void);
  };
  const finish = (closure: Closure, exit: Exit.Exit<void>) =>
    Effect.sync(() => registered.delete(closure)).pipe(
      Effect.andThen(Deferred.succeed(closure.completion, exit)),
      Effect.asVoid,
    );

  const start = (scope: Scope.Closeable, close: Effect.Effect<void>) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const closure = getClosure(scope);
        if (!closure.started) {
          begin(closure);
          const finalized = closure.registration?.finalized;
          yield* close.pipe(
            Effect.exit,
            // Scope.close returns at once when another closer runs the finalizers. Join them.
            Effect.tap(() => (finalized === undefined ? Effect.void : Deferred.await(finalized))),
            Effect.flatMap((exit) => finish(closure, exit)),
            Effect.forkDetach({ startImmediately: true }),
          );
        }
        return closure.completion;
      }),
    );

  return {
    /** Registers a new session scope with the owner it will use for native startup. */
    register: Effect.fnUntraced(function* (scope: Scope.Closeable, instanceId: ProviderInstanceId) {
      const credentialBinding = Option.isSome(instances)
        ? (yield* instances.value.getInstance(instanceId))?.auth?.credentialBinding
        : undefined;
      yield* Effect.uninterruptible(
        Effect.suspend(() => {
          const registration: Registration = {
            scope,
            instanceId,
            credentialBinding,
            startup: undefined,
            finalized: Deferred.makeUnsafe<void>(),
          };
          const closure: Closure = {
            completion: Deferred.makeUnsafe<Exit.Exit<void>>(),
            registration,
            started: false,
          };
          closures.set(scope, closure);
          registered.add(closure);
          return Scope.addFinalizer(
            scope,
            Effect.suspend(() => {
              Deferred.doneUnsafe(registration.finalized, Exit.void);
              if (closure.started) return Effect.void;
              // An unmanaged close, such as the parent's at server shutdown, still settles.
              begin(closure);
              return finish(closure, Exit.void);
            }),
          );
        }),
      );
    }),
    /** Marks that native startup may begin using the captured credentials. */
    beginStartup: (scope: Scope.Closeable) =>
      Effect.sync(() => {
        const closure = closures.get(scope);
        if (closure?.registration === undefined || closure.started) return;
        closure.registration.startup ??= Deferred.makeUnsafe<void>();
      }),
    markLive: (scope: Scope.Closeable) =>
      Effect.sync(() => {
        const startup = closures.get(scope)?.registration?.startup;
        if (startup !== undefined) Deferred.doneUnsafe(startup, Exit.void);
      }),
    owns: (scope: Scope.Closeable, match: ProviderSessionClosureMatch) => {
      const registration = closures.get(scope)?.registration;
      return registration !== undefined && matches(registration, match);
    },
    start,
    /**
     * Waits until no session matching the captured owner can still hold its credentials.
     * Startups settle first; any session that went live is released before its close is joined.
     */
    retire: Effect.fnUntraced(function* <E>(
      match: ProviderSessionClosureMatch,
      releaseLive: Effect.Effect<void, E>,
      isLive: (scope: Scope.Closeable) => Effect.Effect<boolean>,
    ) {
      for (;;) {
        yield* releaseLive;
        let releaseAgain = false;
        const pending: Array<{
          readonly scope: Scope.Closeable;
          readonly startup: Deferred.Deferred<void>;
          readonly completion: Closure["completion"];
        }> = [];
        for (const { registration, completion } of registered) {
          // A scope that never began native startup holds no credentials.
          if (registration?.startup === undefined || !matches(registration, match)) continue;
          const { scope, startup } = registration;
          if (yield* isLive(scope)) releaseAgain = true;
          else pending.push({ scope, startup, completion });
        }
        const wentLive = yield* Effect.forEach(
          pending,
          ({ scope, startup, completion }) =>
            Deferred.await(startup).pipe(
              Effect.andThen(isLive(scope)),
              Effect.flatMap((live) =>
                live
                  ? Effect.succeed(true)
                  : Deferred.await(completion).pipe(Effect.flatten, Effect.as(false)),
              ),
            ),
          { concurrency: "unbounded" },
        );
        if (!releaseAgain && !wentLive.includes(true)) return;
      }
    }),
    closeWithin: Effect.fnUntraced(function* (
      scope: Scope.Closeable,
      close: Effect.Effect<void>,
      annotations: { readonly providerSessionId?: ProviderSessionId; readonly reason: string },
    ) {
      const completion = yield* start(scope, close);
      yield* beforeWait;
      const result = yield* Deferred.await(completion).pipe(
        Effect.timeoutOption(PROVIDER_SCOPE_CLOSE_TIMEOUT_MS),
      );
      if (Option.isSome(result)) return result;
      yield* Effect.logWarning("orchestration-v2.provider-session-scope-close-timeout", {
        ...annotations,
        timeoutMs: PROVIDER_SCOPE_CLOSE_TIMEOUT_MS,
      });
      yield* Deferred.await(completion).pipe(
        Effect.flatMap((exit) =>
          Exit.isFailure(exit)
            ? Effect.logWarning("orchestration-v2.provider-session-scope-close-failed", {
                ...annotations,
                cause: exit.cause,
              })
            : Effect.logInfo(
                "orchestration-v2.provider-session-scope-close-completed-late",
                annotations,
              ),
        ),
        Effect.forkDetach,
      );
      return result;
    }),
  };
});
