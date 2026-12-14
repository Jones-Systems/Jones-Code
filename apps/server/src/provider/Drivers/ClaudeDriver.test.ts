/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { createModelSelection } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ClaudeAdapterV2 from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ModelManifest from "../ModelManifest.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as ProviderInstallationGate from "../ProviderInstallationGate.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import { ClaudeDriver } from "./ClaudeDriver.ts";

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "claude-driver-evaluator-capability-",
}).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(Layer.mock(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner)({})),
  Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(ResetCreditCoordinator.layerTest),
  Layer.provideMerge(ProviderInstallationGate.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Capability classification must not make HTTP requests")),
    ),
  ),
);
const layerTest = ProviderHostLive.layer.pipe(Layer.provideMerge(layerDeps));

it.layer(layerTest)("ClaudeDriver evaluator capability", (it) => {
  it.effect("binds a default native account to provider HOME without changing server HOME", () =>
    Effect.gen(function* () {
      const original = {
        // oxlint-disable-next-line effecttsgo/process-env-in-effect -- legacy Jones code reads the host environment directly
        HOME: process.env.HOME,
        // oxlint-disable-next-line effecttsgo/process-env-in-effect -- legacy Jones code reads the host environment directly
        CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      };
      const fs = yield* FileSystem.FileSystem;
      const providerHome = yield* fs.makeTempDirectoryScoped({ prefix: "claude-driver-home-" });
      const instance = yield* ClaudeDriver.create({
        instanceId: ProviderInstanceId.make("synthetic-native-default"),
        displayName: "Synthetic native default",
        environment: [{ name: "HOME", value: providerHome, sensitive: false }],
        enabled: false,
        config: { ...ClaudeDriver.defaultConfig(), enabled: false, homePath: "" },
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("Disabled binding must not spawn")),
        ),
      );
      expect(instance.continuationIdentity.continuationKey).toBe(
        `claude:home:${providerHome}/.claude`,
      );
      // oxlint-disable-next-line effecttsgo/process-env-in-effect -- legacy Jones code reads the host environment directly
      expect({ HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR }).toEqual(
        original,
      );
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { launchArgs: "", supported: true },
    { launchArgs: "--tools Read Bash --setting-sources user,local", supported: true },
    { launchArgs: "--chrome --mcp-config ignored.json --plugin-dir ignored", supported: true },
    { launchArgs: "--settings=private-settings-value", supported: false },
    { launchArgs: "--unknown-account-flag private-account-value", supported: false },
    { launchArgs: "--setting-sources private-unknown-source", supported: false },
    { launchArgs: '--tools "private-unclosed', supported: false },
  ])(
    "reports evaluator support=$supported without rejecting the provider (case %#)",
    ({ launchArgs, supported }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "claude-evaluator-home-" });
        const instance = yield* ClaudeDriver.create({
          instanceId: ProviderInstanceId.make("synthetic-claude-evaluator"),
          displayName: "Synthetic Claude evaluator",
          environment: [],
          enabled: false,
          config: { ...ClaudeDriver.defaultConfig(), enabled: false, homePath, launchArgs },
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.die("Capability classification must not spawn")),
          ),
        );
        const snapshot = yield* instance.snapshot.getSnapshot;
        expect(snapshot.supportsRemoteRequestEvaluation).toBe(supported);
        expect(snapshot.status).toBe("disabled");
        expect(instance.orchestrationAdapter).toBeDefined();
        expect(instance.textGeneration).toBeDefined();
        if (!supported) {
          const generation = instance.textGeneration;
          if (generation === undefined) return yield* Effect.die("Missing text generation service");
          const error = yield* generation
            .evaluateRemoteRequest({
              cwd: homePath,
              message: "Fix the parser",
              modelSelection: createModelSelection(instance.instanceId, "synthetic-evaluator"),
            })
            .pipe(Effect.flip);
          expect(error.operation).toBe("evaluateRemoteRequest");
          expect(error.detail).not.toContain("private-");
        }
      }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
  );
});
