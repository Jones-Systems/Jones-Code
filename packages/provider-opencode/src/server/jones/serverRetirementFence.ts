import type * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

/** A retired scope's cleanup failed, and no exit signal confirmed that its process is gone. */
// oxlint-disable-next-line effecttsgo/prefer-schema-tagged-error -- module-private failure that carries a Cause and never crosses an encoded boundary.
class UnconfirmedRetirement extends Data.TaggedError("UnconfirmedRetirement")<{
  readonly cause: Cause.Cause<unknown>;
}> {}

/**
 * A process scope detached from its owner. Its cleanup runs in a detached fiber, never under the
 * owner lock; until it settles, no owner sharing any of its keys starts a replacement process.
 */
export interface Retirement<Server> {
  /** Absent for a scope whose startup failed before it produced a server. */
  readonly server: Server | undefined;
  /**
   * Succeeds once the scope has closed and the process's exit signal, when it has one, has
   * resolved. Fails when the cleanup failed and no exit signal confirmed the process is gone:
   * that retirement keeps fencing its keys for the life of this server process.
   */
  readonly settled: Deferred.Deferred<void, UnconfirmedRetirement>;
}

/** Owners that replace one another, or share state on disk, share a key. */
export type RetirementKey = string | symbol;

// Process-wide, so a fence outlives an owner that finished closing past its bound: the provider
// registry's replacement owner for the same key still waits for the earlier process to settle.
// Holds every retirement that has not settled successfully, including unconfirmed ones.
const fencing = new Map<RetirementKey, Set<Retirement<unknown>>>();
const fencingRetirements = new Set<Retirement<unknown>>();

const lift = (keys: ReadonlyArray<RetirementKey>, retirement: Retirement<unknown>) => {
  fencingRetirements.delete(retirement);
  for (const key of keys) {
    const retirements = fencing.get(key);
    if (retirements === undefined) continue;
    retirements.delete(retirement);
    if (retirements.size === 0) fencing.delete(key);
  }
};

/** Whether `retirement` still fences its keys: it is unsettled or its cleanup is unconfirmed. */
export const isFencing = (retirement: Retirement<unknown>): boolean =>
  fencingRetirements.has(retirement);

/** Any retirement under one of `keys` that still fences. */
export const pendingRetirement = <Server>(
  keys: ReadonlyArray<RetirementKey>,
): Retirement<Server> | undefined => {
  for (const key of keys) {
    for (const retirement of fencing.get(key) ?? []) return retirement as Retirement<Server>;
  }
  return undefined;
};

/** The fencing retirement of exactly `server` under one of `keys`. */
export const retirementOf = <Server>(
  keys: ReadonlyArray<RetirementKey>,
  server: Server,
): Retirement<Server> | undefined => {
  for (const key of keys) {
    for (const retirement of fencing.get(key) ?? []) {
      if (retirement.server === server) return retirement as Retirement<Server>;
    }
  }
  return undefined;
};

/**
 * Runs `detach`, records the retirement under every key and forks the scope's cleanup as one
 * uninterruptible step, without waiting for that cleanup. With an `exit` signal, the fence lifts
 * only once the scope has closed and that signal has resolved, whether or not the cleanup
 * succeeded. Without one, a failed cleanup leaves the fence in place, unconfirmed.
 */
export const retire = <Server>(input: {
  readonly keys: ReadonlyArray<RetirementKey>;
  readonly scope: Scope.Closeable;
  readonly server: Server | undefined;
  readonly exit: Effect.Effect<unknown> | undefined;
  readonly detach?: () => void;
}): Effect.Effect<Retirement<Server>> =>
  Effect.uninterruptible(
    Effect.suspend(() => {
      input.detach?.();
      const retirement: Retirement<Server> = {
        server: input.server,
        settled: Deferred.makeUnsafe<void, UnconfirmedRetirement>(),
      };
      fencingRetirements.add(retirement);
      for (const key of input.keys) {
        const retirements = fencing.get(key) ?? new Set();
        retirements.add(retirement);
        fencing.set(key, retirements);
      }
      const settle = Effect.gen(function* () {
        const closed = yield* Effect.exit(Scope.close(input.scope, Exit.void));
        // Only the process's own exit confirms it is gone; a cleanup that failed to stop it, or
        // that swallowed a failed kill, has not.
        const confirmed =
          input.exit === undefined ? closed : yield* Effect.exit(Effect.asVoid(input.exit));
        if (Exit.isSuccess(confirmed)) {
          lift(input.keys, retirement);
          Deferred.doneUnsafe(retirement.settled, Exit.void);
          return;
        }
        Deferred.doneUnsafe(
          retirement.settled,
          Exit.fail(new UnconfirmedRetirement({ cause: confirmed.cause })),
        );
        yield* Effect.logWarning(
          "A retired server's cleanup failed before it confirmed its exit; its replacements stay fenced.",
          confirmed.cause,
        );
      });
      return settle.pipe(
        // Nothing may cut a cleanup short: an interrupted one would lift the fence early.
        Effect.forkDetach({ uninterruptible: true }),
        Effect.as(retirement),
      );
    }),
  );
