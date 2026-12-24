import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ShellMaterialization from "./shellMaterialization.ts";

/**
 * Serves shell subscriptions from the current projection row, as upstream does, and leaves
 * the version to the event. Benchmarks use it to measure upstream's wire shape.
 */
export const layerProjectionShellMaterialization = Layer.effect(
  ShellMaterialization.ShellMaterialization,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const read = (threadId: ThreadId) => projections.getThreadShell(threadId).pipe(Effect.orDie);
    const readMany = (requests: ReadonlyArray<{ readonly threadId: ThreadId }>) =>
      Effect.forEach(requests, ({ threadId }) =>
        read(threadId).pipe(Effect.map((shell) => [threadId, shell] as const)),
      ).pipe(Effect.map((entries) => new Map(entries)));
    return ShellMaterialization.ShellMaterialization.of({
      forSubscription: Effect.succeed({
        getMany: readMany,
        getVersioned: (threadId) =>
          read(threadId).pipe(Effect.map((shell) => ({ shell, version: undefined }))),
        getManyVersioned: (requests) =>
          readMany(requests).pipe(
            Effect.map(
              (shells) =>
                new Map(
                  Array.from(shells, ([threadId, shell]) => [
                    threadId,
                    { shell, version: undefined },
                  ]),
                ),
            ),
          ),
        get: read,
      }),
    });
  }),
);
