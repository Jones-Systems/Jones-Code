import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

/**
 * A process scope detached from its owner. Its cleanup runs in a detached fiber, never under the
 * owner lock; until it settles, no owner with the same key starts a replacement process.
 */
export interface Retirement<Server> {
  /** Absent for a scope whose startup failed before it produced a server. */
  readonly server: Server | undefined;
  readonly settled: Deferred.Deferred<void>;
}

/** Owners that replace one another share a key; a unique key fences only its own owner. */
export type RetirementKey = string | symbol;

// Process-wide, so a fence outlives an owner that finished closing past its bound: the provider
// registry's replacement owner for the same key still waits for the earlier process to settle.
const pending = new Map<RetirementKey, Set<Retirement<unknown>>>();

const remove = (key: RetirementKey, retirement: Retirement<unknown>) => {
  const retirements = pending.get(key);
  if (retirements === undefined) return;
  retirements.delete(retirement);
  if (retirements.size === 0) pending.delete(key);
};

/** Any retirement under `key` whose cleanup or exit has not settled. */
export const pendingRetirement = <Server>(key: RetirementKey): Retirement<Server> | undefined => {
  for (const retirement of pending.get(key) ?? []) {
    if (!Deferred.isDoneUnsafe(retirement.settled)) return retirement as Retirement<Server>;
  }
  return undefined;
};

/** The unsettled retirement of exactly `server` under `key`. */
export const retirementOf = <Server>(
  key: RetirementKey,
  server: Server,
): Retirement<Server> | undefined => {
  for (const retirement of pending.get(key) ?? []) {
    if (retirement.server === server && !Deferred.isDoneUnsafe(retirement.settled)) {
      return retirement as Retirement<Server>;
    }
  }
  return undefined;
};

/**
 * Runs `detach`, records the retirement and forks the scope's cleanup as one uninterruptible step,
 * without waiting for that cleanup. It settles once the scope has closed and `settle` (such as the
 * process's exit signal) completes.
 */
export const retire = <Server>(input: {
  readonly key: RetirementKey;
  readonly scope: Scope.Closeable;
  readonly server: Server | undefined;
  readonly settle: Effect.Effect<void>;
  readonly detach?: () => void;
}): Effect.Effect<Retirement<Server>> =>
  Effect.uninterruptible(
    Effect.suspend(() => {
      input.detach?.();
      const retirement: Retirement<Server> = {
        server: input.server,
        settled: Deferred.makeUnsafe<void>(),
      };
      const retirements = pending.get(input.key) ?? new Set();
      retirements.add(retirement);
      pending.set(input.key, retirements);
      return Scope.close(input.scope, Exit.void).pipe(
        Effect.exit,
        Effect.andThen(input.settle),
        Effect.ensuring(
          Effect.sync(() => {
            remove(input.key, retirement);
            Deferred.doneUnsafe(retirement.settled, Exit.void);
          }),
        ),
        // Nothing may cut a cleanup short: an interrupted one would lift the fence early.
        Effect.forkDetach({ uninterruptible: true }),
        Effect.as(retirement),
      );
    }),
  );
