import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

export function makeCredentialChangeLanes(
  getController: (
    instanceId: ProviderInstanceId,
    operation: string,
  ) => Effect.Effect<ProviderAuthController, ProviderSetupError>,
) {
  const lanes = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();
  const withLane = <A, E, R>(key: string, task: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const lane = lanes.get(key) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
        lanes.set(key, lane);
        lane.users++;
        return lane;
      }),
      (lane) => lane.semaphore.withPermit(task),
      (lane) =>
        Effect.sync(() => {
          if (--lane.users === 0) lanes.delete(key);
        }),
    );

  return <A, E, R>(
    instanceId: ProviderInstanceId,
    operation: string,
    run: (auth: ProviderAuthController) => Effect.Effect<A, E, R>,
  ) =>
    withLane(
      `instance:${instanceId}`,
      getController(instanceId, operation).pipe(
        Effect.flatMap((auth) => {
          const binding = auth.credentialBinding;
          if (!binding) return run(auth);
          return withLane(
            `binding:${binding.owner}:${binding.key}`,
            Effect.gen(function* () {
              // A replacement can arrive while a peer holds the shared binding.
              const current = yield* getController(instanceId, operation);
              if (
                current.credentialBinding?.owner !== binding.owner ||
                current.credentialBinding.key !== binding.key
              ) {
                return yield* new ProviderSetupError({
                  instanceId,
                  operation,
                  detail: "The provider's credential binding changed while waiting. Try again.",
                });
              }
              return yield* run(current);
            }),
          );
        }),
      ),
    );
}
