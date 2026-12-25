import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { vi } from "vite-plus/test";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
import {
  MobileDatabase,
  MobileDatabaseError,
  type StoredPreferencesJson,
} from "../persistence/mobile-database";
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
    "reloads validated notice dismissals and dispatcher recoveries after concurrent preference writes",
    () =>
      Effect.gen(function* () {
        let stored: StoredPreferencesJson | undefined = {
          payload: JSON.stringify({ failoverEnvironmentIds: ["laptop", "mini", "mini", " "] }),
          updatedAt: 1,
        };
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
        const order = {
          environmentIds: ["laptop", "mini"],
          revision: 1,
          updatedAt: "1970-01-01T00:00:00.000Z",
        };
        expect(
          yield* provideStore(MobilePreferences.MobilePreferencesStore.use((store) => store.load)),
        ).toEqual({ dispatcherFailoverOrder: order });
        expect(JSON.parse(stored!.payload)).toEqual({ dispatcherFailoverOrder: order });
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
        const dismissal = {
          environmentId,
          threadId: original.threadId,
          requestId: original.routingRequestId,
          kind: "failure",
        } as const;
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
                store.update(() => ({ mobileOrchestratorNoticeDismissals: [dismissal] })),
              ],
              { concurrency: "unbounded" },
            );
          }),
        );
        stored = {
          ...stored!,
          payload: JSON.stringify({
            ...JSON.parse(stored!.payload),
            mobileOrchestratorNoticeDismissals: [
              dismissal,
              dismissal,
              { ...dismissal, kind: "finished" },
              { ...dismissal, requestId: "" },
              { ...dismissal, environmentId: 0 },
            ],
          }),
        };
        const read = provideStore(
          Effect.flatMap(MobilePreferences.MobilePreferencesStore, (store) => store.load),
        );
        expect(yield* read).toEqual({
          dispatcherFailoverOrder: order,
          mobileOrchestratorTarget: replacement,
          mobileDispatcherRecoveries: [original],
          mobileOrchestratorNoticeDismissals: [dismissal],
        });
        yield* provideStore(
          Effect.flatMap(MobilePreferences.MobilePreferencesStore, (store) =>
            store.update(() => ({ mobileDispatcherRecoveries: [] })),
          ),
        );
        expect(yield* read).toEqual({
          dispatcherFailoverOrder: order,
          mobileOrchestratorTarget: replacement,
          mobileDispatcherRecoveries: [],
          mobileOrchestratorNoticeDismissals: [dismissal],
        });
        const manualThreadOverride = {
          environmentId: "laptop",
          threadId: "ordinary",
          enabledAt: "2026-12-08T00:00:00Z",
          reason: "Route locally",
        };
        yield* provideStore(
          MobilePreferences.MobilePreferencesStore.use((store) =>
            store.update(() => ({ manualThreadOverride })),
          ),
        );
        expect(yield* read).toMatchObject({
          dispatcherFailoverOrder: order,
          mobileOrchestratorTarget: replacement,
          manualThreadOverride,
        });
        yield* provideStore(
          MobilePreferences.MobilePreferencesStore.use((store) =>
            store.update(() => ({ manualThreadOverride: undefined })),
          ),
        );
        expect(JSON.parse(stored!.payload)).not.toHaveProperty("manualThreadOverride");
        expect(yield* read).not.toHaveProperty("manualThreadOverride");
        stored = {
          ...stored!,
          payload: JSON.stringify({
            ...JSON.parse(stored!.payload),
            manualThreadOverride: { ...manualThreadOverride, enabledAt: "bad-date" },
          }),
        };
        expect(yield* read).not.toHaveProperty("manualThreadOverride");
      }),
  );

  it.effect("keeps a cleared override absent after a later save omits the key", () =>
    Effect.gen(function* () {
      const override = {
        environmentId: "mini",
        threadId: "ordinary",
        enabledAt: "2026-12-08T00:00:00Z",
      };
      let stored: MobilePreferences.Preferences = { manualThreadOverride: override };
      const save = (patch: Partial<MobilePreferences.Preferences>) =>
        Effect.sync(() => {
          stored = JSON.parse(JSON.stringify({ ...stored, ...patch }));
          return stored;
        });
      const state = makePreferencesState({
        load: Effect.sync(() => stored),
        savePatch: save,
        update: (transform) => save(transform(stored)),
      });
      const registry = AtomRegistry.make();
      const read = AtomRegistry.getResult(registry, state.preferencesAtom, {
        suspendOnWaiting: true,
      });
      expect((yield* read).manualThreadOverride).toEqual(override);
      yield* state.savePreferences.run(registry, {
        optimistic: false,
        transform: () => ({ manualThreadOverride: undefined }),
      });
      expect((yield* read).manualThreadOverride).toBeUndefined();
      yield* state.savePreferences.run(registry, { baseFontSize: 18 });
      expect(yield* read).toEqual({ baseFontSize: 18 });
      expect(stored).not.toHaveProperty("manualThreadOverride");
      registry.dispose();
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

      expect(persisted.streamingHapticsEnabled).toBeUndefined();
      yield* Effect.promise(() => savePreferences({ streamingHapticsEnabled: true }));
      expect(persisted.streamingHapticsEnabled).toBe(true);
      yield* Effect.promise(() => savePreferences({ streamingHapticsEnabled: false }));
      expect(persisted.streamingHapticsEnabled).toBe(false);

      unmountPreferences();
      registry.dispose();
    }),
  );
});

describe("while the saved preferences cannot be read", () => {
  const settings = { baseFontSize: 17, codeWordBreak: true, navigationTabOrder: ["usage"] };
  const fallbackKey = "t3code.preferences.fallback";

  /** One phone's storage. Each `launch` is a new store over it. */
  function makePhone() {
    const secure = new Map<string, string>();
    const phone = {
      secure,
      stored: undefined as StoredPreferencesJson | undefined,
      loadFails: false,
      saveFails: false,
    };
    const failWhen = (fails: boolean) =>
      fails
        ? Effect.fail(
            new MobileDatabaseError({
              operation: "load-preferences",
              cause: new Error("database unavailable"),
            }),
          )
        : Effect.void;
    const storage = Layer.merge(
      Layer.mock(MobileDatabase, {
        loadPreferencesJson: Effect.suspend(() =>
          Effect.as(failWhen(phone.loadFails), Option.fromUndefinedOr(phone.stored)),
        ),
        savePreferencesJson: (payload, updatedAt) =>
          Effect.map(failWhen(phone.saveFails), () => {
            phone.stored = { payload, updatedAt };
          }),
      }),
      Layer.succeed(MobileSecureStorage, {
        getItem: (key) => Effect.sync(() => secure.get(key) ?? null),
        setItem: (key, value) => Effect.sync(() => void secure.set(key, value)),
        removeItem: (key) => Effect.sync(() => void secure.delete(key)),
      }),
    );
    const launch = <A, E>(run: Effect.Effect<A, E, MobilePreferences.MobilePreferencesStore>) =>
      run.pipe(Effect.provide(MobilePreferences.layer.pipe(Layer.provide(storage))));
    const setFailures = (load: boolean, save: boolean) => {
      phone.loadFails = load;
      phone.saveFails = save;
    };
    const setStored = (value: object) => {
      phone.stored = { payload: JSON.stringify(value), updatedAt: 10 };
    };
    return { phone, launch, setFailures, setStored };
  }
  const load = Effect.flatMap(MobilePreferences.MobilePreferencesStore, (store) => store.load);
  const save = (patch: Partial<MobilePreferences.Preferences>) =>
    Effect.flatMap(MobilePreferences.MobilePreferencesStore, (store) => store.savePatch(patch));

  it.effect("keeps every other setting once the database works again", () =>
    Effect.gen(function* () {
      const { phone, launch, setFailures, setStored } = makePhone();
      setStored(settings);
      setFailures(true, true);
      yield* launch(save({ baseFontSize: 19 }));
      const changes = { baseFontSize: 19, threadListSettledShelfExpanded: true };
      yield* launch(save({ threadListSettledShelfExpanded: true }));
      expect(yield* launch(load)).toEqual(changes);
      setFailures(false, false);

      expect(yield* launch(load)).toEqual({ ...settings, ...changes });
      expect(JSON.parse(phone.stored?.payload ?? "")).toEqual({ ...settings, ...changes });
      expect(phone.secure.has(fallbackKey)).toBe(false);
    }),
  );

  it.effect("does not replace them when only the read failed", () =>
    Effect.gen(function* () {
      const { phone, launch, setFailures, setStored } = makePhone();
      setStored(settings);
      yield* launch(
        Effect.gen(function* () {
          setFailures(true, false);
          yield* save({ baseFontSize: 19 });
          setFailures(false, false);
          expect(yield* load).toEqual({ ...settings, baseFontSize: 19 });
        }),
      );
      expect(JSON.parse(phone.stored?.payload ?? "")).toEqual({ ...settings, baseFontSize: 19 });
    }),
  );

  it.effect("keeps a setting cleared", () =>
    Effect.gen(function* () {
      const { launch, setFailures, setStored } = makePhone();
      const manualThreadOverride = {
        environmentId: "synthetic-environment",
        threadId: "synthetic-thread",
        enabledAt: "2026-12-01T00:00:00.000Z",
      };
      setStored({ ...settings, manualThreadOverride });
      expect(yield* launch(load)).toEqual({ ...settings, manualThreadOverride });
      setFailures(true, true);
      yield* launch(save({ manualThreadOverride: undefined }));
      setFailures(false, false);
      expect(yield* launch(load)).toEqual(settings);
    }),
  );

  it.effect("merges changes into preferences an older app left in secure storage", () =>
    Effect.gen(function* () {
      const { phone, launch, setFailures } = makePhone();
      phone.secure.set("t3code.preferences", JSON.stringify(settings));
      setFailures(true, true);
      yield* launch(save({ baseFontSize: 19 }));
      setFailures(false, false);
      expect(yield* launch(load)).toEqual({ ...settings, baseFontSize: 19 });
    }),
  );
});
