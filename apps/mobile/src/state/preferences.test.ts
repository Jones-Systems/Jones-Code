import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";
import { EnvironmentId, MessageId, RunId, ThreadId, ProviderInstanceId } from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("../lib/runtime", async () => {
  const Layer = await import("effect/Layer");
  return {
    runtime: { runPromise: vi.fn() },
    layer: Layer.empty,
  };
});

import { createMobilePreferencesState } from "./preferences";
import { useAtomCommand } from "./use-atom-command";
import * as MobilePreferences from "../persistence/mobile-preferences";
import { MobileDatabase, type StoredPreferencesJson } from "../persistence/mobile-database";
import { MobileSecureStorage } from "../persistence/mobile-secure-storage";

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((resume) => {
    resolve = resume;
  });
  return { promise, resolve } as const;
}

function makePreferencesState(
  service: Omit<MobilePreferences.MobilePreferencesStore["Service"], "update"> &
    Partial<Pick<MobilePreferences.MobilePreferencesStore["Service"], "update">>,
) {
  const completeService = MobilePreferences.MobilePreferencesStore.of({
    ...service,
    update:
      service.update ??
      ((transform) =>
        service.load.pipe(
          Effect.flatMap((current) => service.savePatch(transform(current))),
          Effect.mapError((cause) =>
            cause._tag === "MobilePreferencesSaveError"
              ? cause
              : new MobilePreferences.MobilePreferencesSaveError({ cause }),
          ),
        )),
  });
  return createMobilePreferencesState(
    Atom.runtime(Layer.succeed(MobilePreferences.MobilePreferencesStore, completeService)),
  );
}

describe("mobile preferences state", () => {
  it.effect("preserves an optimistic patch when the initial load finishes later", () =>
    Effect.gen(function* () {
      const pendingLoad = deferred<MobilePreferences.Preferences>();
      const savePatch = vi.fn((patch: Partial<MobilePreferences.Preferences>) =>
        Effect.succeed(patch),
      );
      const state = makePreferencesState({
        load: Effect.promise(() => pendingLoad.promise),
        savePatch,
      });
      const registry = AtomRegistry.make();
      const unmountPreferences = registry.mount(state.preferencesAtom);

      const save = yield* Effect.forkChild(
        Effect.exit(
          state.savePreferences.run(registry, {
            collapsedProjectGroups: ["project:new"],
          }),
        ),
        { startImmediately: true },
      );
      pendingLoad.resolve({
        baseFontSize: 18,
        collapsedProjectGroups: ["project:old"],
      });

      const preferences = yield* AtomRegistry.getResult(registry, state.preferencesAtom, {
        suspendOnWaiting: true,
      });
      const saveResult = yield* Fiber.join(save);
      expect(preferences).toEqual({
        baseFontSize: 18,
        collapsedProjectGroups: ["project:new"],
      });
      expect(savePatch).toHaveBeenCalledWith({
        collapsedProjectGroups: ["project:new"],
      });
      expect(Exit.isFailure(saveResult)).toBe(false);

      unmountPreferences();
      registry.dispose();
    }),
  );

  it.effect(
    "reloads dispatcher failure records after concurrent serialized preference updates",
    () =>
      Effect.gen(function* () {
        let stored: StoredPreferencesJson | undefined;
        const unexpected = () => Effect.die("Unexpected cache operation");
        const database = MobileDatabase.of({
          loadCache: unexpected,
          listCache: unexpected,
          saveCache: unexpected,
          removeCache: unexpected,
          clearCacheKind: unexpected,
          clearEnvironmentCache: unexpected,
          clearAllCaches: unexpected(),
          inspectCaches: unexpected(),
          loadPreferencesJson: Effect.sync(() => Option.fromUndefinedOr(stored)),
          savePreferencesJson: (payload, updatedAt) =>
            Effect.sync(() => {
              stored = { payload, updatedAt };
            }),
        });
        const secureStorage = MobileSecureStorage.of({
          getItem: () => Effect.succeed(null),
          setItem: () => Effect.void,
          removeItem: () => Effect.void,
        });
        const provideStore = <A, E>(
          effect: Effect.Effect<A, E, MobilePreferences.MobilePreferencesStore>,
        ) =>
          effect.pipe(
            Effect.provide(MobilePreferences.layer),
            Effect.provideService(MobileDatabase, database),
            Effect.provideService(MobileSecureStorage, secureStorage),
          );
        const environmentId = EnvironmentId.make("vps");
        const original = {
          environmentId,
          threadId: ThreadId.make("old-dispatcher"),
          messageId: MessageId.make("owner-message"),
          routingRequestId: "routing-request",
          runId: RunId.make("failed-run"),
          text: "Please route this",
          attachmentIds: ["attachment-1"],
          attachmentNames: ["snapshot.png"],
          failure: { message: "Queued provider could not start" },
        };
        const replacement = { environmentId, threadId: ThreadId.make("new-dispatcher") };
        yield* provideStore(
          Effect.gen(function* () {
            const store = yield* MobilePreferences.MobilePreferencesStore;
            yield* Effect.all(
              [
                store.update((preferences) => ({
                  mobileDispatcherRecoveries: [
                    ...(preferences.mobileDispatcherRecoveries ?? []),
                    original,
                  ],
                })),
                store.savePatch({ mobileOrchestratorTarget: replacement }),
              ],
              { concurrency: "unbounded" },
            );
          }),
        );
        const read = provideStore(
          Effect.flatMap(MobilePreferences.MobilePreferencesStore, (store) => store.load),
        );
        expect(yield* read).toEqual({
          mobileOrchestratorTarget: replacement,
          mobileDispatcherRecoveries: [original],
        });
        yield* provideStore(
          Effect.flatMap(MobilePreferences.MobilePreferencesStore, (store) =>
            store.update(() => ({ mobileDispatcherRecoveries: [] })),
          ),
        );
        expect(yield* read).toEqual({
          mobileOrchestratorTarget: replacement,
          mobileDispatcherRecoveries: [],
        });
      }),
  );

  it.effect("keeps the prior dispatcher visible until its replacement is saved", () =>
    Effect.gen(function* () {
      const previous = { environmentId: EnvironmentId.make("vps"), threadId: ThreadId.make("old") };
      const replacement = { ...previous, threadId: ThreadId.make("new") };
      const stored = { mobileOrchestratorTarget: previous };
      const allowWrite = yield* Deferred.make<void>();
      const enteredWrite = yield* Deferred.make<void>();
      const state = makePreferencesState({
        load: Effect.succeed(stored),
        savePatch: (patch) => Effect.succeed(patch),
        update: (transform) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(enteredWrite, undefined);
            yield* Deferred.await(allowWrite);
            return { ...stored, ...transform(stored) };
          }),
      });
      const registry = AtomRegistry.make();
      const unmount = registry.mount(state.preferencesAtom);
      yield* AtomRegistry.getResult(registry, state.preferencesAtom, { suspendOnWaiting: true });
      const saving = yield* Effect.forkChild(
        state.savePreferences.run(registry, {
          optimistic: false,
          transform: () => ({ mobileOrchestratorTarget: replacement }),
        }),
      );
      yield* Deferred.await(enteredWrite);
      expect(AsyncResult.getOrElse(registry.get(state.preferencesAtom), () => ({}))).toEqual(
        stored,
      );
      yield* Deferred.succeed(allowWrite, undefined);
      yield* Fiber.join(saving);
      expect(AsyncResult.getOrElse(registry.get(state.preferencesAtom), () => ({}))).toEqual({
        mobileOrchestratorTarget: replacement,
      });
      unmount();
      registry.dispose();
    }),
  );

  it.effect("keeps both favorites when the React command sends updates before a render", () =>
    Effect.gen(function* () {
      let persisted: MobilePreferences.Preferences = { modelFavorites: [] };
      const state = makePreferencesState({
        load: Effect.succeed(persisted),
        savePatch: (patch) =>
          Effect.sync(() => {
            persisted = { ...persisted, ...patch };
            return persisted;
          }),
        update: (transform) =>
          Effect.sync(() => {
            persisted = { ...persisted, ...transform(persisted) };
            return persisted;
          }),
      });
      const registry = AtomRegistry.make();
      const unmountPreferences = registry.mount(state.preferencesAtom);
      yield* AtomRegistry.getResult(registry, state.preferencesAtom, { suspendOnWaiting: true });

      function useSavePreferences() {
        return useAtomCommand(state.savePreferences, { reportFailure: false });
      }
      const setters: Array<ReturnType<typeof useSavePreferences>> = [];
      function CaptureSetter() {
        setters.push(useSavePreferences());
        return null;
      }
      renderToString(
        createElement(RegistryContext.Provider, { value: registry }, createElement(CaptureSetter)),
      );
      const savePreferences = setters[0]!;
      const provider = ProviderInstanceId.make("codex");
      const first = savePreferences({
        transform: (current) => ({
          modelFavorites: [...(current.modelFavorites ?? []), { provider, model: "astra" }],
        }),
      });
      const second = savePreferences({
        transform: (current) => ({
          modelFavorites: [...(current.modelFavorites ?? []), { provider, model: "sol" }],
        }),
      });
      yield* Effect.promise(() => Promise.all([first, second]));

      expect(persisted.modelFavorites).toEqual([
        { provider, model: "astra" },
        { provider, model: "sol" },
      ]);

      yield* Effect.promise(() =>
        savePreferences({
          transform: (current) => ({
            modelFavorites: (current.modelFavorites ?? []).filter(
              (favorite) => favorite.model !== "astra",
            ),
          }),
        }),
      );
      expect(persisted.modelFavorites).toEqual([{ provider, model: "sol" }]);

      unmountPreferences();
      registry.dispose();
    }),
  );

  it.effect("clears the optimistic patch when a save is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const store = {
        load: Effect.succeed({ baseFontSize: 16 }),
        savePatch: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      };
      const state = makePreferencesState(store);
      const registry = AtomRegistry.make();
      const unmount = registry.mount(state.preferencesAtom);
      yield* AtomRegistry.getResult(registry, state.preferencesAtom, { suspendOnWaiting: true });

      const fiber = yield* Effect.forkChild(
        state.save({ baseFontSize: 20 }, registry).pipe(
          Effect.provide(
            Layer.succeed(
              MobilePreferences.MobilePreferencesStore,
              MobilePreferences.MobilePreferencesStore.of({
                ...store,
                update: () => Effect.die("unexpected"),
              }),
            ),
          ),
        ),
      );
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);

      expect(AsyncResult.getOrElse(registry.get(state.preferencesAtom), () => ({}))).toEqual({
        baseFontSize: 16,
      });
      unmount();
      registry.dispose();
    }),
  );

  it.effect("falls back to empty preferences when secure storage cannot be read", () =>
    Effect.gen(function* () {
      const state = makePreferencesState({
        load: Effect.fail(
          new MobilePreferences.MobilePreferencesLoadError({
            cause: new Error("secure storage unavailable"),
          }),
        ),
        savePatch: (patch) => Effect.succeed(patch),
      });
      const registry = AtomRegistry.make();
      const unmount = registry.mount(state.preferencesAtom);

      expect(
        yield* AtomRegistry.getResult(registry, state.preferencesAtom, {
          suspendOnWaiting: true,
        }),
      ).toEqual({});

      unmount();
      registry.dispose();
    }),
  );
});
