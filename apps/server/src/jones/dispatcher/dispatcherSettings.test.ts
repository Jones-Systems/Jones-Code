import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as Settings from "../../serverSettings.ts";

const instanceId = ProviderInstanceId.make("codex_work");
const selection: ModelSelection = {
  instanceId,
  model: "gpt-test",
  options: [
    { id: "reasoningEffort", value: "high" },
    { id: "serviceTier", value: "priority" },
  ],
};
const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings));

const layer = Settings.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
  Layer.provideMerge(
    Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "jones-dispatcher-settings-" })),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("saves the Dispatcher default whole and clears it with its provider account", () =>
  Effect.gen(function* () {
    const service = yield* Settings.ServerSettingsService;
    const { settingsPath } = yield* ServerConfig.ServerConfig;
    const saved = (yield* FileSystem.FileSystem)
      .readFileString(settingsPath)
      .pipe(Effect.flatMap(decodeFile));
    assert.isNull((yield* service.getSettings).dispatcherDefaultModelSelection);
    yield* service.updateProviderInstance({
      operation: "create",
      instanceId,
      instance: { driver: ProviderDriverKind.make("codex"), enabled: true },
    });
    yield* service.updateSettings({ dispatcherDefaultModelSelection: selection });
    assert.deepEqual((yield* service.getSettings).dispatcherDefaultModelSelection, selection);
    assert.deepEqual((yield* saved).dispatcherDefaultModelSelection, selection);

    // A later account given the same ID must not become the Dispatcher's.
    yield* service.updateProviderInstance({ operation: "remove", instanceId });
    assert.isNull((yield* service.getSettings).dispatcherDefaultModelSelection);
    assert.isNull((yield* saved).dispatcherDefaultModelSelection);
  }).pipe(Effect.provide(layer)),
);
