import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";

const READINESS_INTERVAL = Duration.seconds(30);
export const READINESS_REQUEST_TIMEOUT = Duration.seconds(5);
export const INITIAL_UNHEALTHY_CHECK_LIMIT = 6;
const MAX_UNHEALTHY_CHECK_LIMIT = 60;

// Cloudflared only resolves edges at startup, so retrying a persistently unhealthy probe
// cannot replace a connector that is still dialing stale edge addresses.
export const watchConnectorReadiness = Effect.fnUntraced(function* <E>(input: {
  readonly metricsAddress: Deferred.Deferred<string>;
  readonly requestStatus: (url: string) => Effect.Effect<number, E, Scope.Scope>;
  readonly unhealthyCheckLimit: Ref.Ref<number>;
  readonly isCurrent: Effect.Effect<boolean>;
  readonly onReadinessChanged: Effect.Effect<void>;
  readonly restart: (unhealthyChecks: number) => Effect.Effect<void>;
}) {
  // Budget discovery and the HTTP probe together. Discovery can still succeed on a later
  // sample if the connector announces its listener after startup.
  const probe = Deferred.await(input.metricsAddress).pipe(
    Effect.flatMap((address) => input.requestStatus(`http://${address}/ready`)),
    Effect.map((status) => (status === 200 ? ("ready" as const) : ("not-ready" as const))),
    Effect.scoped,
    Effect.withTracerEnabled(false),
    Effect.timeoutOption(READINESS_REQUEST_TIMEOUT),
    Effect.map((result) => Option.getOrElse(result, () => "unavailable" as const)),
    Effect.orElseSucceed(() => "unavailable" as const),
  );
  let unhealthyChecks = 0;
  let lastReadiness: "ready" | "not-ready" | "unavailable" | undefined;
  while (true) {
    yield* Effect.sleep(READINESS_INTERVAL);
    const readiness = yield* probe;
    if (!(yield* input.isCurrent)) continue;
    if (readiness !== lastReadiness) {
      lastReadiness = readiness;
      yield* input.onReadinessChanged;
    }
    if (readiness === "ready") {
      unhealthyChecks = 0;
      yield* Ref.set(input.unhealthyCheckLimit, INITIAL_UNHEALTHY_CHECK_LIMIT);
      continue;
    }

    unhealthyChecks += 1;
    const limit = yield* Ref.get(input.unhealthyCheckLimit);
    if (unhealthyChecks < limit) continue;
    unhealthyChecks = 0;
    yield* Ref.set(input.unhealthyCheckLimit, Math.min(limit * 2, MAX_UNHEALTHY_CHECK_LIMIT));
    yield* input.restart(limit);
  }
});
