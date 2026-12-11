import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { BOOT_WORKERS, BootWorkerRecorder, type BootWorkerId } from "./BootWorkers.ts";

/**
 * Builds a composition, then releases it, and reports the declared boot workers it did not start.
 * Building is enough: each worker records itself while its layer is constructed.
 */
export const missingBootWorkers = <A, E, R>(
  composition: Layer.Layer<A, E, R>,
): Effect.Effect<ReadonlyArray<BootWorkerId>, E, R> =>
  Effect.gen(function* () {
    const started = new Set<BootWorkerId>();
    yield* Layer.build(composition).pipe(
      Effect.provideService(BootWorkerRecorder, { started: (id) => started.add(id) }),
      Effect.scoped,
    );
    return BOOT_WORKERS.filter((id) => !started.has(id));
  });
