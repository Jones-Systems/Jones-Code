import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";

/**
 * The settings service on a given file system, with the config it reads from. The service reads
 * and writes through `fileSystem`, so a controlled watch decides what it hears about the files.
 */
export const layerSettingsOn = (fileSystem: FileSystem.FileSystem) =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-settings-controlled-" })),
    ),
    Layer.provide(Layer.succeed(FileSystem.FileSystem, fileSystem)),
  );

/**
 * Directory watches that deliver only what a test sends. File operations stay real, but the
 * debounce and reload that follow an event run on `TestClock` alone, with no real-time wait.
 * Run under `it.effect`: delivery advances the test clock.
 */
export const makeControlledWatch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const channels = new Map<string, PubSub.PubSub<FileSystem.WatchEvent>>();
  const watchCounts = new Map<string, number>();
  const holds = new Map<
    string,
    { readonly reached: Deferred.Deferred<void>; readonly released: Deferred.Deferred<void> }
  >();
  const watchGates = new Map<string, Array<Deferred.Deferred<void>>>();

  const channelFor = (directory: string) =>
    Effect.gen(function* () {
      const existing = channels.get(directory);
      if (existing !== undefined) return existing;
      const channel = yield* PubSub.unbounded<FileSystem.WatchEvent>();
      channels.set(directory, channel);
      return channel;
    });
  const gateFor = (directory: string, index: number) => {
    const gates = watchGates.get(directory) ?? [];
    watchGates.set(directory, gates);
    while (gates.length <= index) gates.push(Deferred.makeUnsafe<void>());
    return gates[index]!;
  };
  const holdFor = (directory: string, index: number) => {
    const key = `${directory}#${index}`;
    const existing = holds.get(key);
    if (existing !== undefined) return existing;
    const created = {
      reached: Deferred.makeUnsafe<void>(),
      released: Deferred.makeUnsafe<void>(),
    };
    holds.set(key, created);
    return created;
  };

  // The event, or the release, enters from a fiber the test clock wakes: everything it sets off
  // in the watcher, through the debounce timer, finishes before `adjust` returns.
  const onTestClock = (action: Effect.Effect<unknown>) =>
    Effect.sleep("1 millis").pipe(
      Effect.andThen(action),
      Effect.forkChild({ startImmediately: true }),
      Effect.andThen(TestClock.adjust("1 second")),
    );

  const fileSystem = FileSystem.FileSystem.of({
    ...fs,
    watch: (directory, options) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const index = watchCounts.get(directory) ?? 0;
          watchCounts.set(directory, index + 1);
          const hold = holds.get(`${directory}#${index}`);
          if (hold !== undefined) {
            yield* Deferred.succeed(hold.reached, undefined);
            yield* Deferred.await(hold.released);
          }
          const subscription = yield* PubSub.subscribe(yield* channelFor(directory));
          options?.onReady?.();
          Deferred.doneUnsafe(gateFor(directory, index), Exit.void);
          return Stream.fromSubscription(subscription);
        }),
      ),
  });

  return {
    /** The file system to give the settings service: real files, controlled watches. */
    fileSystem,
    /** Reports `event` on a watched directory, then runs the watcher's debounce to its reload. */
    deliver: (directory: string, event: FileSystem.WatchEvent) =>
      Effect.flatMap(channelFor(directory), (channel) =>
        onTestClock(PubSub.publish(channel, event)),
      ),
    /** Completes once a watch of `directory` has registered: the first, or the nth from 1. */
    registered: (directory: string, nth = 1) => Deferred.await(gateFor(directory, nth - 1)),
    /**
     * Holds the watch of `directory` with this index, counting from 0, before it registers.
     * `reached` completes when the watch is asking to register; `release` lets it, and runs the
     * reload that a completed registration triggers.
     */
    hold: (directory: string, index: number) => {
      const hold = holdFor(directory, index);
      return {
        reached: Deferred.await(hold.reached),
        release: onTestClock(Deferred.succeed(hold.released, undefined)),
      };
    },
  };
});

export type ControlledWatch = Effect.Success<typeof makeControlledWatch>;

export interface ControlledSettings {
  readonly config: ServerConfig.ServerConfig["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly service: ServerSettingsModule.ServerSettingsService["Service"];
  readonly watch: ControlledWatch;
  /** Tells the watcher that settings.json changed, and runs its debounce through the reload. */
  readonly settingsChanged: Effect.Effect<void>;
}

/** Runs `use` against the settings service on controlled watches. Use under `it.effect`. */
export const withControlledSettings = <A, E, R>(
  use: (settings: ControlledSettings) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const watch = yield* makeControlledWatch;
    return yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const settingsChanged = watch.deliver(path.dirname(config.settingsPath), {
        _tag: "Update",
        path: path.basename(config.settingsPath),
      });
      return yield* use({ config, fs, service, watch, settingsChanged });
    }).pipe(
      Effect.provide(
        layerSettingsOn(watch.fileSystem).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
