/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { createModelSelection } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { expect, vi } from "vite-plus/test";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import { probeClaudeDriverRouting } from "../../jones/accountRouting/claudeLaunch.testkit.ts";
import * as ClaudeAdapter from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ModelManifest from "../ModelManifest.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as ProviderInstallationGate from "../ProviderInstallationGate.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import { ClaudeDriver } from "./ClaudeDriver.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "claude-driver-evaluator-capability-",
}).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(Layer.mock(ClaudeAdapter.ClaudeAgentSdkQueryRunner)({})),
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
  it.effect.each(["denied", "absent"] as const)(
    "performs zero protected reads during Auto selection, preview, advisory and startup with %s Usage access",
    (grant) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const account = {
          email: "bound@example.invalid",
          organization: "Synthetic",
          subscriptionType: "pro",
          tokenSource: "oauth",
          apiProvider: "firstParty",
        } satisfies ClaudeSdk.AccountInfo;
        const metadata = home + "/.claude.json";
        yield* fs.writeFileString(
          metadata,
          JSON.stringify({
            oauthAccount: {
              organizationUuid: "bound",
              organizationName: account.organization,
              emailAddress: account.email,
            },
          }),
        );
        const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(() => {
          throw new Error("Unexpected Auto usage probe");
        });
        const settings = vi.spyOn(ClaudeSdk, "resolveSettings").mockResolvedValue({
          effective: {},
          sources: [],
          provenance: {},
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            query.mockRestore();
            settings.mockRestore();
          }),
        );
        const reads: string[] = [];
        const instance = yield* ClaudeDriver.create({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          displayName: "Synthetic Claude",
          enabled: true,
          environment: [{ name: "HOME", value: home, sensitive: false }],
          config: { ...ClaudeDriver.defaultConfig(), homePath: home, binaryPath: home + "/claude" },
          ...(grant === "denied" ? { usageAccess: Effect.succeed(false) } : {}),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (file, encoding) =>
              Effect.suspend(() => {
                if (file.endsWith("/.claude.json")) reads.push(file);
                return fs.readFileString(file, encoding);
              }),
          }),
          Effect.provide(
            Layer.mock(ClaudeAdapter.ClaudeAgentSdkQueryRunner)({
              allocateSessionId: Effect.succeed("00000000-0000-4000-8000-000000000123"),
              open: (input) =>
                Effect.gen(function* () {
                  reads.push("query.open");
                  yield* input.verifyAutoAccount?.(account) ?? Effect.void;
                  return yield* new ClaudeAdapter.ClaudeAgentSdkQueryRunnerError({
                    method: "verifyAutoAccount",
                    cause: "Unexpected Auto startup",
                    nativeOutcome: "not_spawned",
                  });
                }),
            }),
          ),
        );
        const model = "claude-sonnet-4-6";
        const result = yield* probeClaudeDriverRouting(home, instance, model);
        const harness = yield* AdapterHarness.open(instance.orchestrationAdapter, {
          cwd: home,
          model,
          runtimePolicy: { autoAccountDigest: result.digest },
        });
        const thread = yield* harness.ensureThread();
        const refusal = yield* thread.startTurn("Never send").pipe(Effect.flip);
        expect(reads).toEqual([]);
        expect(query).not.toHaveBeenCalled();
        expect(result.selection).toMatchObject({
          _tag: "Failure",
          failure: {
            code: "no_verified_account",
            message: expect.stringMatching(
              /claudeAgent: Usage access is off\..*Settings → Providers/,
            ),
          },
        });
        expect(result.preview).toMatchObject({
          eligible: false,
          candidateDrops: [
            {
              instanceId: instance.instanceId,
              reason: "identityUnverified",
              detail: "usageAccessOff",
            },
          ],
        });
        expect(result.advisory).not.toHaveProperty("routingStale");
        expect(refusal).toMatchObject({
          refusedBeforePrompt: true,
          cause: { method: "verifyAutoAllowance", cause: "usage_access" },
        });
      }).pipe(Effect.scoped),
  );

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
