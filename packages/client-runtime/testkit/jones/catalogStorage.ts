import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Persistence from "../../src/platform/persistence.ts";
import type { StoredConnectionCompatibilityHint } from "../../src/platform/storageDocument.ts";
import type { InMemoryStorage } from "../FakePlatform.ts";

type PersistenceHook = () => Effect.Effect<void, Persistence.ConnectionPersistenceError>;

/**
 * Jones catalog persistence beside the upstream in-memory story storage: the optional
 * compatibility hints and environment order, each with a fault hook.
 */
export interface JonesCatalogStorage {
  hints: Array<StoredConnectionCompatibilityHint>;
  hintWrites: number;
  hintRead: Effect.Effect<
    ReadonlyArray<StoredConnectionCompatibilityHint>,
    Persistence.ConnectionPersistenceError
  > | null;
  beforeHintWrite: PersistenceHook | undefined;
  beforeReorder: PersistenceHook | undefined;
  beforeRouteSave?: PersistenceHook;
  beforeSetEnabled: PersistenceHook | undefined;
}

export const makeJonesCatalogStorage = (
  hints: ReadonlyArray<StoredConnectionCompatibilityHint> = [],
): JonesCatalogStorage => ({
  hints: [...hints],
  hintWrites: 0,
  hintRead: null,
  beforeHintWrite: undefined,
  beforeReorder: undefined,
  beforeSetEnabled: undefined,
});

const runHook = (hook: PersistenceHook | undefined) => (hook === undefined ? Effect.void : hook());

/** Use as a story's `seedStorage` (after seeding) to serve `catalog` from every client boot. */
export const attachJonesCatalogStorage = (
  storage: InMemoryStorage,
  catalog: JonesCatalogStorage,
): void => {
  const baseLayer = storage.makeLayer;
  const makeLayer = () =>
    Layer.effectContext(
      Effect.gen(function* () {
        const context = yield* Layer.build(baseLayer());
        const targets = Context.get(context, Persistence.ConnectionTargetStore);
        const registrations = Context.get(context, Persistence.ConnectionRegistrationStore);
        const dropHints = (environmentId: EnvironmentId) => {
          catalog.hints = catalog.hints.filter((hint) => hint.environmentId !== environmentId);
        };
        return context.pipe(
          Context.add(
            Persistence.ConnectionTargetStore,
            Persistence.ConnectionTargetStore.of({
              ...targets,
              listCompatibilityHints: Effect.suspend(
                () => catalog.hintRead ?? Effect.sync(() => [...catalog.hints]),
              ),
            }),
          ),
          Context.add(
            Persistence.ConnectionRegistrationStore,
            Persistence.ConnectionRegistrationStore.of({
              ...registrations,
              remove: (environmentId, options) =>
                registrations
                  .remove(environmentId, options)
                  .pipe(Effect.tap(() => Effect.sync(() => dropHints(environmentId)))),
              setLastConnectedRoute: (environmentId, routeId) =>
                runHook(catalog.beforeRouteSave).pipe(
                  Effect.andThen(registrations.setLastConnectedRoute(environmentId, routeId)),
                ),
              setEnabled: (environmentId, enabled) =>
                runHook(catalog.beforeSetEnabled).pipe(
                  Effect.andThen(registrations.setEnabled(environmentId, enabled)),
                ),
              setCompatibilityHint: (environmentId, routeBinding, kind) =>
                Effect.suspend(() => {
                  catalog.hintWrites += 1;
                  return runHook(catalog.beforeHintWrite);
                }).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      dropHints(environmentId);
                      if (kind !== null) catalog.hints.push({ environmentId, routeBinding, kind });
                    }),
                  ),
                ),
              reorderEnvironments: (ordered) =>
                runHook(catalog.beforeReorder).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      const saved = [...storage.targetsByEnv.entries()];
                      const rank = (id: EnvironmentId) =>
                        ordered.includes(id) ? ordered.indexOf(id) : ordered.length;
                      saved.sort(([left], [right]) => rank(left) - rank(right));
                      storage.targetsByEnv.clear();
                      for (const [id, routes] of saved) storage.targetsByEnv.set(id, routes);
                      return saved.map(([id]) => id);
                    }),
                  ),
                ),
            }),
          ),
        );
      }),
    );
  Object.defineProperty(storage, "makeLayer", { value: makeLayer });
};
