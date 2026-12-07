// Jones-owned bounds on how long the ACP MCP bridge and its terminal fallback may linger after
// their caller is done. The bridge calls these where it waits on requests or ends a session.
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

/**
 * How long in-flight requests get to finish once the caller closes stdin. The caller is
 * exiting by then, so a request still open after this is abandoned rather than kept alive.
 */
export const ACP_MCP_BRIDGE_DRAIN_GRACE: Duration.Duration = Duration.seconds(5);

/** How long ending an MCP session may take once its tool result has been returned. */
export const ACP_MCP_SESSION_TERMINATE_TIMEOUT: Duration.Duration = Duration.seconds(5);

/** Waits for the in-flight requests, then interrupts any still open so their fetches abort. */
export const drainInFlightRequests = (
  running: Iterable<Fiber.Fiber<void>>,
  grace: Duration.Input = ACP_MCP_BRIDGE_DRAIN_GRACE,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    const fibers = Array.from(running);
    return Fiber.awaitAll(fibers).pipe(
      Effect.timeoutOption(grace),
      Effect.flatMap(
        Option.match({
          onNone: () => Fiber.interruptAll(fibers),
          onSome: () => Effect.void,
        }),
      ),
    );
  });

/**
 * Ending the session is best effort, so a server that never answers its DELETE cannot hold a
 * finished call open. The wrapped effect is interrupted at the bound, which aborts its fetch.
 */
export const boundSessionTermination = <E, R>(
  terminate: Effect.Effect<void, E, R>,
  timeout: Duration.Input = ACP_MCP_SESSION_TERMINATE_TIMEOUT,
): Effect.Effect<void, never, R> => terminate.pipe(Effect.timeoutOption(timeout), Effect.ignore);
