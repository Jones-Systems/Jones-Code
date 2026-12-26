import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  DEFAULT_SERVER_SETTINGS,
  SecretProviderKind,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../../config.ts";
import {
  deriveProviderInstanceConfigMap,
  layerSettingsWatcher,
} from "../../provider/ProviderInstanceRegistryHydration.ts";
import { ProviderInstanceRegistryMutator } from "../../provider/ProviderInstanceRegistryMutator.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";
import { layerSettingsOn, makeControlledWatch } from "./ControlledWatch.testkit.ts";
import { makeProviderContinuity } from "./ProviderContinuity.ts";

const codex = ProviderDriverKind.make("codex");
const work = ProviderInstanceId.make("codex_work");
const extra = ProviderInstanceId.make("codex_extra");
const projectId = ProjectId.make("project-a");

const workInstance: ProviderInstanceConfig = { driver: codex, displayName: "Work", enabled: false };
const extraInstance: ProviderInstanceConfig = {
  driver: codex,
  displayName: "Extra",
  enabled: false,
};

describe("provider continuity", () => {
  const vault = {
    [SecretProviderId.make("personal")]: {
      kind: SecretProviderKind.make("one_password"),
      label: "Personal",
      config: { account: "my" },
    },
  };
  const trusted: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: { [work]: workInstance },
    secretProviders: vault,
    projectSettingsOverrides: {
      [projectId]: {
        providerInstances: { [work]: { enabled: true } },
        defaultAutoPull: true,
      },
    },
    continueThreadsAfterServerUpdate: true,
  };
  // What a malformed file decodes to: no accounts, and the opt-outs closed.
  const fallback: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    continueThreadsAfterServerUpdate: false,
  };

  it.effect("hands a trusted load through unchanged and remembers it", () =>
    Effect.gen(function* () {
      const continuity = makeProviderContinuity();
      assert.strictEqual(yield* continuity.settle(trusted, true), trusted);
      const carried = yield* continuity.settle(fallback, false);
      assert.deepEqual(carried.providerInstances, trusted.providerInstances);
    }),
  );

  it.effect("returns the fallback as it is when nothing was ever trusted", () =>
    Effect.gen(function* () {
      const continuity = makeProviderContinuity();
      assert.strictEqual(yield* continuity.settle(fallback, false), fallback);
    }),
  );

  it.effect("carries only the configuration the provider registry runs on", () =>
    Effect.gen(function* () {
      const continuity = makeProviderContinuity();
      yield* continuity.settle(trusted, true);
      const carried = yield* continuity.settle(fallback, false);

      assert.deepEqual(carried.providerInstances, { [work]: workInstance });
      assert.deepEqual(carried.secretProviders, vault);
      // A project's enabled instances stay; its other overrides fall back with everything else.
      assert.deepEqual(carried.projectSettingsOverrides, {
        [projectId]: { providerInstances: { [work]: { enabled: true } } },
      });
      assert.isFalse(carried.continueThreadsAfterServerUpdate);
      assert.equal(carried.defaultAutoPull, fallback.defaultAutoPull);
    }),
  );

  it.effect("keeps the last revision it saw, not the first", () =>
    Effect.gen(function* () {
      const continuity = makeProviderContinuity();
      yield* continuity.settle(trusted, true);
      yield* continuity.remember({ ...trusted, providerInstances: { [extra]: extraInstance } });
      const carried = yield* continuity.settle(fallback, false);
      assert.deepEqual(Object.keys(carried.providerInstances), [extra]);
    }),
  );
});

describe("a settings file that breaks while the server runs", () => {
  const settingsLayer = (fileSystem: FileSystem.FileSystem) =>
    layerSettingsOn(fileSystem).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
  const configMapHas = (map: ProviderInstanceConfigMap, id: ProviderInstanceId) => id in map;

  it.effect(
    "keeps live provider accounts through malformed and unreadable files, and drops a removed one once a valid file says so",
    () =>
      Effect.gen(function* () {
        const watch = yield* makeControlledWatch;
        yield* Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const settingsDirectory = path.dirname(config.settingsPath);
          const edited = { _tag: "Update", path: path.basename(config.settingsPath) } as const;
          const write = (instances: Record<string, ProviderInstanceConfig>) =>
            fs.writeFileString(
              config.settingsPath,
              JSON.stringify({ providerInstances: instances }),
            );
          yield* write({ [work]: workInstance, [extra]: extraInstance });
          yield* service.start;
          const initial = yield* service.getSettings;

          // The registry's side: what it is told to run after each settings change.
          const reconciled = yield* Queue.unbounded<ProviderInstanceConfigMap>();
          const registryReads = yield* Queue.unbounded<void>();
          const mutator = Layer.succeed(ProviderInstanceRegistryMutator, {
            reconcile: (configMap) => Queue.offer(reconciled, configMap),
            reloadSecrets: () => Effect.void,
            rebuild: () => Effect.void,
            applySecret: () => Effect.succeed([]),
          });
          const observed = Layer.succeed(ServerSettingsModule.ServerSettingsService, {
            ...service,
            getSettings: service.getSettings.pipe(
              Effect.ensuring(Effect.asVoid(Queue.offer(registryReads, undefined))),
            ),
          });
          yield* Layer.build(
            layerSettingsWatcher(yield* service.subscribeChanges, initial).pipe(
              Layer.provide(mutator),
              Layer.provide(observed),
            ),
          );

          // A valid edit removes an account: the registry follows it.
          yield* write({ [work]: workInstance });
          yield* watch.deliver(settingsDirectory, edited);
          yield* Queue.take(registryReads);
          const afterRemoval = yield* Queue.take(reconciled);
          assert.isTrue(configMapHas(afterRemoval, work));
          assert.isFalse(configMapHas(afterRemoval, extra));

          // A hand edit leaves the file unparseable. The server falls back to safe defaults for
          // everything but the accounts it is running, and will not save over the file.
          const broken = `{ "providerInstances": { "codex_work": `;
          yield* fs.writeFileString(config.settingsPath, broken);
          yield* watch.deliver(settingsDirectory, edited);
          yield* Queue.take(registryReads);
          const whileMalformed = yield* Queue.take(reconciled);
          assert.deepEqual(whileMalformed[work], workInstance);
          assert.isFalse(configMapHas(whileMalformed, extra));
          const effective = yield* service.getSettings;
          assert.deepEqual(effective.providerInstances, { [work]: workInstance });
          assert.isFalse(effective.continueThreadsAfterServerUpdate);
          assert.isTrue(effective.requireConnectDeviceApproval);
          const refused = yield* Effect.flip(
            service.updateProviderInstance({
              operation: "upsert",
              instanceId: extra,
              instance: extraInstance,
            }),
          );
          assert.equal(refused.settingsFileProblem, "invalid-json");
          assert.equal(yield* fs.readFileString(config.settingsPath), broken);

          // The file stops being readable at all: the registry hears nothing it could act on.
          yield* fs.remove(config.settingsPath);
          yield* fs.makeDirectory(config.settingsPath);
          yield* watch.deliver(settingsDirectory, edited);
          yield* Queue.take(registryReads);
          assert.equal(yield* Queue.size(reconciled), 0);

          // A repaired file that still names the account keeps it; one that drops it removes it.
          yield* fs.remove(config.settingsPath, { recursive: true });
          yield* write({});
          yield* watch.deliver(settingsDirectory, edited);
          yield* Queue.take(registryReads);
          const afterRepair = yield* Queue.take(reconciled);
          assert.isFalse(configMapHas(afterRepair, work));
        }).pipe(Effect.provide(settingsLayer(watch.fileSystem)));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "starts on the saved accounts when another setting is what broke the file, and keeps them if it gets worse",
    () =>
      Effect.gen(function* () {
        const watch = yield* makeControlledWatch;
        yield* Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const main = ProviderInstanceId.make("codex");
          const claude = ProviderInstanceId.make("claudeAgent");
          const workHome = { homePath: "/synthetic/codex-work" };
          const saved = {
            [main]: { driver: codex, config: workHome },
            [claude]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: false },
            [work]: workInstance,
          };
          // One value a newer version might have saved. Everything else is as it was.
          const refused = JSON.stringify({
            providerInstances: saved,
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: { [work]: { enabled: true } },
                defaultAutoPull: true,
              },
            },
            branchNamingMode: "from-a-newer-version",
            defaultAutoPull: true,
          });
          yield* fs.writeFileString(config.settingsPath, refused);
          yield* service.start;

          const cold = yield* service.getSettings;
          const running = deriveProviderInstanceConfigMap(cold);
          assert.deepEqual(running[main]?.config, workHome);
          assert.isFalse(running[claude]?.enabled);
          assert.isTrue(running[work]?.enabled);
          // Only the accounts are read from a refused file, and it is still not written to.
          assert.deepEqual(cold.projectSettingsOverrides, {
            [projectId]: { providerInstances: { [work]: { enabled: true } } },
          });
          assert.isFalse(cold.defaultAutoPull);
          assert.isFalse(cold.continueThreadsAfterServerUpdate);
          assert.isTrue(cold.requireConnectDeviceApproval);
          const save = yield* Effect.flip(service.updateSettings({ defaultAutoPull: true }));
          assert.equal(save.settingsFileProblem, "invalid-settings");
          assert.equal(yield* fs.readFileString(config.settingsPath), refused);

          const changes = yield* service.subscribeChanges;
          yield* fs.writeFileString(config.settingsPath, refused.slice(0, 40));
          yield* watch.deliver(path.dirname(config.settingsPath), {
            _tag: "Update",
            path: path.basename(config.settingsPath),
          });
          yield* changes.pipe(Stream.runHead);
          const worse = deriveProviderInstanceConfigMap(yield* service.getSettings);
          assert.deepEqual(worse, running);
        }).pipe(Effect.provide(settingsLayer(watch.fileSystem)));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "starts on restrictive defaults when the file is already broken, then follows it once fixed",
    () =>
      Effect.gen(function* () {
        const watch = yield* makeControlledWatch;
        yield* Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const broken = `{ "providerInstances": { "codex_work": `;
          yield* fs.writeFileString(config.settingsPath, broken);
          yield* service.start;

          // There was never a trusted file to carry accounts from.
          const cold = yield* service.getSettings;
          assert.deepEqual(cold.providerInstances, {});
          assert.isFalse(cold.continueThreadsAfterServerUpdate);
          assert.isTrue(cold.requireConnectDeviceApproval);
          yield* Effect.flip(service.updateSettings({ defaultAutoPull: true }));
          assert.equal(yield* fs.readFileString(config.settingsPath), broken);

          const changes = yield* service.subscribeChanges;
          yield* fs.writeFileString(
            config.settingsPath,
            JSON.stringify({ providerInstances: { [work]: workInstance } }),
          );
          yield* watch.deliver(path.dirname(config.settingsPath), {
            _tag: "Update",
            path: path.basename(config.settingsPath),
          });
          yield* changes.pipe(Stream.runHead);
          assert.deepEqual((yield* service.getSettings).providerInstances, {
            [work]: workInstance,
          });
        }).pipe(Effect.provide(settingsLayer(watch.fileSystem)));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
