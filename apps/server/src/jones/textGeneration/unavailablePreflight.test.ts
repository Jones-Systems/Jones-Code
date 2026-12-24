// Jones: text generation preflight for a provider instance that failed to load or is unknown.
// Moved from CodexTextGeneration.test.ts, whose preflight cases upstream moved to
// TextGeneration.test.ts over real layers.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";

import * as Calls from "../../../testkit/story/Calls.ts";
import * as StubAdapter from "../../../testkit/story/StubAdapter.ts";
import * as ServerConfig from "../../config.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import { buildUnavailableProviderSnapshot } from "../../provider/unavailableProviderSnapshot.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../../textGeneration/TextGenerators.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";

const makeStaticSnapshot = (snapshot: ServerProvider): ManagedServerProvider => ({
  resolveMaintenance: () =>
    Effect.succeed({ provider: snapshot.driver, packageName: null, update: null }),
  getSnapshot: Effect.succeed(snapshot),
  refresh: Effect.succeed(snapshot),
  streamChanges: Stream.empty,
  applyUsageLimits: () => Effect.void,
});

const layerEmptySourceControlRegistry = Layer.effect(
  SourceControlProviderRegistry.SourceControlProviderRegistry,
  SourceControlProviderRegistry.makeWithProviders([]),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer)),
      TestSourceControlHost.layer(),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3code-jones-text-generation-test-" }),
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const STATES = ["unavailable", "unavailable, fallback disabled for project", "unknown"] as const;

it.effect.each(STATES)("branch name preflight when the selected instance is %s", (primaryState) =>
  Effect.gen(function* () {
    const primary = ProviderInstanceId.make("codex");
    const fallback = ProviderInstanceId.make("claude_work");
    const projectId = ProjectId.make("project-a");
    const selection = {
      instanceId: primary,
      model: "chat-model",
      options: [{ id: "effort", value: "high" }],
    };
    const threadDefault = {
      instanceId: fallback,
      model: "z-ai/glm-5.3-flash",
      options: [{ id: "thinking", value: false }],
    };
    const calls: ModelSelection[] = [];
    const driver = ProviderDriverKind.make("claudeAgent");
    const snapshot: ServerProvider = {
      instanceId: fallback,
      driver,
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      version: null,
      checkedAt: "1970-01-01T00:00:00Z",
      models: [],
      slashCommands: [],
      skills: [],
    };
    const runner: TextGenerationOperations.Runner = (request) =>
      Effect.sync(() => {
        calls.push(request.modelSelection);
      }).pipe(
        Effect.andThen(
          TextGenerationOperations.decodeJsonReply(
            request,
            "Test",
            JSON.stringify({ branch: "fix/branch-name" }),
          ),
        ),
      );
    // Only the fallback instance is live: the selected one failed to load, or is unknown.
    const instances: ReadonlyArray<ProviderInstance> = [
      {
        instanceId: fallback,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: fallback },
        displayName: undefined,
        enabled: true,
        snapshot: makeStaticSnapshot(snapshot),
        orchestrationAdapter: StubAdapter.make({
          key: fallback,
          config: { driver },
          calls: Calls.make(Quiescence.makeController().tracker),
          turns: new Map(),
        }),
        textGeneration: TextGenerationOperations.fromRunner("Test", runner),
      },
    ];
    const unavailable = primaryState.startsWith("unavailable")
      ? [
          yield* buildUnavailableProviderSnapshot({
            instanceId: primary,
            driverKind: "codex",
            reason: "Shadow home conflict",
          }),
        ]
      : [];
    const layerRegistry = Layer.effect(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) =>
        ProviderInstanceRegistry.ProviderInstanceRegistry.of({
          ...empty,
          getCatalogSource: (id) => instances.find((instance) => instance.instanceId === id),
          listInstances: Effect.succeed(instances),
          listUnavailable: Effect.succeed(unavailable),
          getInstance: (id) =>
            Effect.succeed(instances.find((instance) => instance.instanceId === id)),
        }),
      ),
    ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));
    const settingsLayer = ServerSettings.layerTest({
      providerInstances: {
        [fallback]: {
          driver,
          config: { customModels: [threadDefault.model] },
        },
      },
      defaultModelSelection: threadDefault,
      ...(primaryState.endsWith("fallback disabled for project")
        ? {
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [fallback]: { enabled: false } } },
            },
          }
        : {}),
    });
    const service = yield* TextGeneration.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          layerRegistry,
          TextGenerators.layer.pipe(
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("unexpected http request")),
              ),
            ),
            Layer.provide(NodeServices.layer),
            Layer.provide(NodeCrypto.layer),
          ),
          layerEmptySourceControlRegistry,
          ProviderInstallationGate.layer,
        ).pipe(Layer.provideMerge(settingsLayer)),
      ),
    );
    const result = yield* service
      .generateBranchName({ cwd: "/tmp", message: "hello", modelSelection: selection, projectId })
      .pipe(Effect.result);
    if (primaryState === "unavailable") {
      expect(Result.getOrThrow(result)).toEqual({ branch: "fix/branch-name" });
      expect(calls).toEqual([threadDefault]);
    } else {
      expect(Result.isFailure(result)).toBe(true);
      expect(calls).toEqual([]);
    }
  }),
);
