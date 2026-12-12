import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
} from "@t3tools/contracts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import { PROVIDER_SCOPE_CLOSE_TIMEOUT_MS } from "../cloud/shutdownBudget.ts";

export type CredentialBinding = NonNullable<ProviderAuthController["credentialBinding"]>;

export interface ProviderSessionClosureMatch {
  readonly instanceId: ProviderInstanceId;
  readonly credentialBinding?: CredentialBinding | undefined;
}

interface Registration extends ProviderSessionClosureMatch {
  readonly scope: Scope.Closeable;
  readonly providerSessionId: ProviderSessionId | undefined;
  /** Present once native startup may run; done when the session goes live or starts closing. */
  startup: Deferred.Deferred<void> | undefined;
}

interface Closure {
  /** Done after the close exits and, for a registered scope, after its finalizers have run. */
  readonly completion: Deferred.Deferred<void>;
  readonly registration: Registration | undefined;
  started: boolean;
  clearedGenerations?: Map<ProviderThreadId, { generation: string; revision: number }>;
}

export const matchesProviderSessionCredentials = (
  owner: ProviderSessionClosureMatch,
  target: ProviderSessionClosureMatch,
) =>
  target.credentialBinding === undefined
    ? owner.instanceId === target.instanceId && owner.credentialBinding === undefined
    : owner.credentialBinding?.owner === target.credentialBinding.owner &&
      owner.credentialBinding.key === target.credentialBinding.key;

/**
 * One joinable close per provider session scope. A scope is registered when it is created,
 * before native startup, and every teardown path resolves that same completion.
 */
export const makeProviderSessionClosures = Effect.fnUntraced(function* (
  beforeWait: Effect.Effect<void>,
) {
  const closures = yield* Effect.sync(() => new WeakMap<Scope.Closeable, Closure>());
  // Keep failures for subsequent sign-outs. A failed finalizer cannot prove retirement.
  const registered = new Map<Scope.Closeable, Closure>();
  let closingAll = false;
  const getClosure = (scope: Scope.Closeable) => {
    const existing = closures.get(scope);
    if (existing !== undefined) return existing;
    const closure: Closure = {
      completion: Deferred.makeUnsafe<void>(),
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
  const start = (scope: Scope.Closeable, close: Effect.Effect<void>) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const closure = getClosure(scope);
        if (!closure.started) {
          begin(closure);
          yield* close.pipe(
            Effect.exit,
            Effect.tap((exit) =>
              Effect.sync(() => {
                if (Exit.isSuccess(exit)) registered.delete(scope);
                Deferred.doneUnsafe(closure.completion, exit);
              }),
            ),
            Effect.forkDetach({ startImmediately: true }),
          );
        }
        return closure.completion;
      }),
    );

  return {
    register: (
      scope: Scope.Closeable,
      owner: ProviderSessionClosureMatch,
      providerSessionId?: ProviderSessionId,
    ) =>
      Effect.suspend(() => {
        if (closingAll) return Effect.interrupt;
        const closure: Closure = {
          completion: Deferred.makeUnsafe<void>(),
          registration: {
            instanceId: owner.instanceId,
            credentialBinding: owner.credentialBinding,
            scope,
            providerSessionId,
            startup: undefined,
          },
          started: false,
        };
        closures.set(scope, closure);
        registered.set(scope, closure);
        return Effect.void;
      }),
    /** Marks that native startup may begin using the captured credentials. */
    beginStartup: (scope: Scope.Closeable) =>
      Effect.suspend(() => {
        const closure = closures.get(scope);
        if (closure?.registration === undefined || closure.started) return Effect.interrupt;
        closure.registration.startup ??= Deferred.makeUnsafe<void>();
        return Effect.void;
      }),
    markLive: (scope: Scope.Closeable) =>
      Effect.sync(() => {
        const startup = closures.get(scope)?.registration?.startup;
        if (startup !== undefined) Deferred.doneUnsafe(startup, Exit.void);
      }),
    start,
    // A finalizer can clear its own generation. Only its committed boundary write
    // proves which generation the resulting identity revision retired.
    recordGenerationClear(
      scope: Scope.Closeable,
      generation: string,
      event: OrchestrationV2DomainEvent | undefined,
    ) {
      const closure = closures.get(scope);
      if (
        !closure?.started ||
        Deferred.isDoneUnsafe(closure.completion) ||
        event?.type !== "provider-thread.updated"
      )
        return;
      const identity = event.payload.runtimeIdentity;
      if (identity?.runtimeGeneration !== undefined || identity?.evidenceRevision === undefined)
        return;
      closure.clearedGenerations ??= new Map();
      closure.clearedGenerations.set(event.payload.id, {
        generation,
        revision: identity.evidenceRevision,
      });
    },
    clearedGeneration(
      scope: Scope.Closeable,
      generation: string,
      current: OrchestrationV2ProviderThread,
    ) {
      const cleared = closures.get(scope)?.clearedGenerations?.get(current.id);
      return (
        current.runtimeIdentity?.runtimeGeneration === undefined &&
        cleared?.generation === generation &&
        cleared.revision === current.runtimeIdentity?.evidenceRevision
      );
    },
    // Subscriber drains can finish before close even starts. Only a timed-out
    // releaser needs to wait for the original finalizers, without starting another close.
    closedSuccessfully: Effect.fnUntraced(function* (
      scope: Scope.Closeable,
      options?: { readonly wait: true },
    ) {
      const closure = closures.get(scope);
      if (!closure?.started || (!options?.wait && !Deferred.isDoneUnsafe(closure.completion))) {
        return false;
      }
      return Exit.isSuccess(yield* Effect.exit(Deferred.await(closure.completion)));
    }),
    /** Parent shutdown starts the same joinable close for children that still need a closer. */
    closeAll: Effect.fnUntraced(function* (close: (scope: Scope.Closeable) => Effect.Effect<void>) {
      closingAll = true;
      const scopes = [...registered].filter(([, closure]) => !closure.started);
      const completions = yield* Effect.forEach(scopes, ([scope]) => start(scope, close(scope)));
      const exits = yield* Effect.forEach(completions, (completion) =>
        Deferred.await(completion).pipe(Effect.exit),
      );
      yield* Exit.asVoidAll(exits);
    }),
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
        for (const { registration, completion } of registered.values()) {
          // A scope that never began native startup holds no credentials.
          if (
            registration?.startup === undefined ||
            !matchesProviderSessionCredentials(registration, match)
          )
            continue;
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
                live ? Effect.succeed(true) : Deferred.await(completion).pipe(Effect.as(false)),
              ),
            ),
          { concurrency: "unbounded" },
        );
        if (!releaseAgain && !wentLive.includes(true)) return;
      }
    }),
    /**
     * Joins the closes of one session whose captured owner matches, including a close that a
     * concurrent release owns but has not started yet. A failed close fails the join. A startup
     * that goes live instead is left to retirement.
     */
    joinReleased: Effect.fnUntraced(function* (
      providerSessionId: ProviderSessionId,
      match: ProviderSessionClosureMatch,
      isLive: (scope: Scope.Closeable) => Effect.Effect<boolean>,
    ) {
      const pending = [...registered.values()].flatMap(({ registration, completion }) =>
        registration?.providerSessionId === providerSessionId &&
        registration.startup !== undefined &&
        matchesProviderSessionCredentials(registration, match)
          ? [{ scope: registration.scope, startup: registration.startup, completion }]
          : [],
      );
      yield* Effect.forEach(
        pending,
        ({ scope, startup, completion }) =>
          Deferred.await(startup).pipe(
            Effect.andThen(isLive(scope)),
            Effect.flatMap((live) => (live ? Effect.void : Deferred.await(completion))),
          ),
        { concurrency: "unbounded", discard: true },
      );
    }),
    closeWithin: Effect.fnUntraced(function* (
      scope: Scope.Closeable,
      close: Effect.Effect<void>,
      annotations: { readonly providerSessionId?: ProviderSessionId; readonly reason: string },
    ) {
      const completion = yield* start(scope, close);
      yield* beforeWait;
      const result = yield* Deferred.await(completion).pipe(
        Effect.exit,
        Effect.timeoutOption(PROVIDER_SCOPE_CLOSE_TIMEOUT_MS),
      );
      if (Option.isSome(result)) return result;
      yield* Effect.logWarning("orchestration-v2.provider-session-scope-close-timeout", {
        ...annotations,
        timeoutMs: PROVIDER_SCOPE_CLOSE_TIMEOUT_MS,
      });
      yield* Deferred.await(completion).pipe(
        Effect.exit,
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
