// Jones-owned follow-through for the shared stalled-retry backstop in ProviderSessionManager.
// The manager owns the retry bookkeeping and the session release; this owns when a stop has
// failed to settle the turn and the session must be replaced.
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

/**
 * How long a stopped retry's turn has to report its terminal event. The stop itself is bounded
 * separately by the session manager's interrupt timeout, so a wedged provider is replaced
 * within that plus this.
 */
export const STALLED_RETRY_SETTLE_GRACE: Duration.Duration = Duration.seconds(30);

/** Why the stalled turn was not settled by its stop. */
export type StalledRetryEscalationReason =
  /** The stop timed out or failed, and no terminal arrived within the grace. */
  | "interrupt_failed"
  /** The provider acknowledged the stop and still reported no terminal within the grace. */
  | "no_terminal";

export interface StalledRetryStop<E, R, E2, R2> {
  readonly interrupt: Effect.Effect<void, E, R>;
  /** Completes once the turn's terminal event has been observed. */
  readonly terminal: Deferred.Deferred<void>;
  readonly onInterruptFailure: (cause: Cause.Cause<E>) => Effect.Effect<void>;
  readonly escalate: (reason: StalledRetryEscalationReason) => Effect.Effect<void, E2, R2>;
  readonly grace?: Duration.Input;
}

/**
 * Sends the stop for a stalled retry, then waits a bounded time for the turn's terminal event.
 * A slow stop that settles within the grace needs nothing more; otherwise `escalate` runs once,
 * so a provider that never ends the turn cannot leave its thread running forever.
 */
export const stopStalledRetry = Effect.fn("StalledRetryEscalation.stop")(function* <E, R, E2, R2>(
  input: StalledRetryStop<E, R, E2, R2>,
) {
  const stop = yield* Effect.exit(input.interrupt);
  if (Exit.isFailure(stop)) yield* input.onInterruptFailure(stop.cause);
  const settled = yield* Deferred.await(input.terminal).pipe(
    Effect.timeoutOption(input.grace ?? STALLED_RETRY_SETTLE_GRACE),
  );
  if (Option.isSome(settled)) return;
  yield* input.escalate(Exit.isFailure(stop) ? "interrupt_failed" : "no_terminal");
});
