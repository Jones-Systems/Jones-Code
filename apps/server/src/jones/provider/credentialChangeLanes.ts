import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";

export function makeCredentialChangeLanes(
  getController: (
    instanceId: ProviderInstanceId,
    operation: string,
  ) => Effect.Effect<ProviderAuthController, ProviderSetupError>,
) {
  const lanes = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();
  const pendingSignOuts = new Map<
    ProviderInstanceId,
    ProviderAuthController["credentialBinding"]
  >();
  const trackCleanup = (
    instanceId: ProviderInstanceId,
    binding: ProviderAuthController["credentialBinding"],
    worker: Fiber.Fiber<unknown, unknown>,
  ) => {
    pendingSignOuts.set(instanceId, binding);
    worker.addObserver(() => pendingSignOuts.delete(instanceId));
  };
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

  const withCredentialChange = <A, E, R>(
    instanceId: ProviderInstanceId,
    operation: string,
    run: (auth: ProviderAuthController) => Effect.Effect<A, E, R>,
  ) =>
    withLane(
      `instance:${instanceId}`,
      getController(instanceId, operation).pipe(
        Effect.flatMap((auth) => {
          if (pendingSignOuts.has(instanceId)) {
            return Effect.fail(
              new ProviderSetupError({
                instanceId,
                operation,
                detail:
                  "Provider setup is already stopping. Sign-out cleanup is still in progress.",
              }),
            );
          }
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
              // The original binding stays fenced even if its instance is rebuilt or removed.
              for (const pending of pendingSignOuts.values()) {
                if (pending?.owner === binding.owner && pending.key === binding.key) {
                  return yield* new ProviderSetupError({
                    instanceId,
                    operation,
                    detail:
                      "Another provider instance is still signing out of this shared sign-in.",
                  });
                }
              }
              return yield* run(current);
            }),
          );
        }),
      ),
    );

  return { withCredentialChange, trackCleanup };
}
