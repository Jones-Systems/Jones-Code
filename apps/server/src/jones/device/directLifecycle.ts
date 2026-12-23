import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import { DeviceHostError } from "../../device/DeviceHost.ts";

/**
 * Owns the one gateway retirement an SSH host can owe. A gateway outlives the tunnel that started
 * it, so a retirement the host did not confirm, such as while it was offline, stays owed under its
 * captured generation. Nothing may connect until `settle` confirms it.
 */
export const makeDirectRetirement = (hostId: string) => {
  let owed: {
    readonly retire: Effect.Effect<unknown, DeviceHostError>;
    readonly failure: DeviceHostError;
  } | null = null;
  const attempt = (retire: Effect.Effect<unknown, DeviceHostError>) =>
    retire.pipe(
      Effect.mapError(
        (cause) => new DeviceHostError({ hostId, step: "retiring direct gateway", cause }),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          owed = null;
        }),
      ),
      Effect.tapError((failure) =>
        Effect.sync(() => {
          owed = { retire, failure };
        }),
      ),
    );
  return {
    /** Registered before bootstrap so cancellation reconciles a partially started gateway. */
    register: (input: {
      readonly scope: Scope.Closeable;
      readonly direct: boolean;
      readonly retire: Effect.Effect<unknown, DeviceHostError>;
      readonly deactivate: () => void;
    }) =>
      Scope.addFinalizer(
        input.scope,
        Effect.gen(function* () {
          input.deactivate();
          if (input.direct) yield* attempt(input.retire).pipe(Effect.ignore);
        }),
      ),
    owedFailure: () => owed?.failure ?? null,
    /** Retries an owed retirement once; the caller owns the backoff. */
    settle: Effect.suspend(() => (owed ? attempt(owed.retire) : Effect.void)),
  };
};

export const directGatewayHealth = (
  http: HttpClient.HttpClient,
  gatewayProbePort: number | undefined,
  owner: string,
  generation: string,
  hostId: string,
) =>
  gatewayProbePort !== undefined
    ? http.get(`http://127.0.0.1:${gatewayProbePort}/readyz`).pipe(
        Effect.flatMap((response) =>
          Effect.gen(function* () {
            if (response.status !== 200)
              return yield* new DeviceHostError({
                hostId,
                step: "checking direct gateway health",
                cause: new Error("Gateway health failed."),
              });
            return yield* response.json;
          }),
        ),
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Struct({ owner: Schema.String, generation: Schema.String }),
          ),
        ),
        Effect.map((value) => value.owner === owner && value.generation === generation),
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => false),
      )
    : Effect.succeed(true);
