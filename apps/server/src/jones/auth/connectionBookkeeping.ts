import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";

/**
 * Runs a socket's connection writes off its upgrade path: they wait for the single SQLite writer.
 * `settle` waits for a session's unfinished runs, so a disconnect publishes after its connect.
 * Runs stop when the scope that made this closes.
 */
export const makeConnectionBookkeeping = Effect.gen(function* () {
  const runs = yield* FiberSet.make<void>();
  // At most one entry per connecting socket, removed when its run ends.
  const pending = new Map<AuthSessionId, Set<Fiber.Fiber<void>>>();

  const start = (sessionId: AuthSessionId, bookkeeping: Effect.Effect<void>) =>
    // Not started inline, so the caller returns before any bookkeeping runs.
    FiberSet.run(runs, bookkeeping, { startImmediately: false }).pipe(
      Effect.map((run) => {
        const forSession = pending.get(sessionId) ?? new Set<Fiber.Fiber<void>>();
        pending.set(sessionId, forSession);
        forSession.add(run);
        // Called at once for a run that has already ended, such as one refused by a closed set.
        run.addObserver(() => {
          forSession.delete(run);
          if (forSession.size === 0 && pending.get(sessionId) === forSession) {
            pending.delete(sessionId);
          }
        });
      }),
    );

  const settle = (sessionId: AuthSessionId) =>
    Effect.suspend(() => {
      const forSession = pending.get(sessionId);
      return forSession === undefined
        ? Effect.void
        : Effect.asVoid(Fiber.awaitAll(Array.from(forSession)));
    });

  return {
    start,
    settle,
    /** Unfinished runs for a session, for tests. */
    pendingFor: (sessionId: AuthSessionId) => pending.get(sessionId)?.size ?? 0,
  };
});
