// How often the desktop asks whether an environment shares this machine's loopback. The probe
// dials the environment's tunnel route, so an unbounded retry against an environment that can
// never answer dials it forever; each established connection probes anew instead.
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

/** Retries after the first probe, per established connection. */
export const LOCALITY_PROBE_RETRIES = 5;

// A probe can fail while the environment is briefly unreachable (a reconnect race).
const LOCALITY_RETRY_SCHEDULE = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

// Electron flattens a main-process failure into "Error invoking remote method '…': Tag: text".
const ROUTE_REJECTED_TAG = "LoopbackTunnelRouteRejectedError";

/**
 * Whether the desktop reported that the environment's tunnel route turned the probe away: the
 * route is absent, the ticket refused or the tunnel switched off. Asking again on the same
 * connection gets the same answer.
 */
export const isRouteRejection = (cause: unknown): boolean =>
  (cause instanceof Error ? cause.message : String(cause)).includes(ROUTE_REJECTED_TAG);

/** Retries a locality probe with backoff, a bounded number of times, unless the route rejects it. */
export const retryLocalityProbe = <A, E extends { readonly cause: unknown }, R>(
  probe: Effect.Effect<A, E, R>,
) =>
  probe.pipe(
    Effect.retry({
      schedule: LOCALITY_RETRY_SCHEDULE,
      times: LOCALITY_PROBE_RETRIES,
      while: (error: E) => !isRouteRejection(error.cause),
    }),
  );
