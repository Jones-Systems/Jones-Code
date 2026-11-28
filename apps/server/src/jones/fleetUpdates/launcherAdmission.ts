import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Semaphore from "effect/Semaphore";
import { AutomaticActivationWithdrawn } from "../updates/followerPolicy.ts";

export interface FollowerLauncherAdmission {
  readonly publicationGate: Semaphore.Semaphore;
  readonly check: Effect.Effect<string | undefined>;
}

export const FollowerLauncherAdmission = Context.Reference<FollowerLauncherAdmission | undefined>(
  "t3/jones/fleetUpdates/FollowerLauncherAdmission",
  { defaultValue: () => undefined },
);

/** The final source check and native send share the same fence as leader publication. */
export const guardFollowerLauncher = Effect.fn("FleetUpdates.guardFollowerLauncher")(function* <
  A,
  E,
  R,
>(request: Effect.Effect<A, E, R>) {
  const admission = yield* FollowerLauncherAdmission;
  if (admission === undefined) return yield* request;
  return yield* admission.publicationGate.withPermits(1)(
    Effect.gen(function* () {
      const reason = yield* admission.check;
      if (reason !== undefined) return yield* Effect.fail(new AutomaticActivationWithdrawn(reason));
      return yield* request;
    }),
  );
});
