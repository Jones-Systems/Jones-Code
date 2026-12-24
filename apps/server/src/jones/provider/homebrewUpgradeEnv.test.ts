/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  HOMEBREW_UPDATE_LOCK_KEY,
  makeProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ProviderMaintenanceRunner from "../../provider/providerMaintenanceRunner.ts";

const codex: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "0.177.1",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

it.effect.each([
  { label: "sets the API refresh interval when unset", expected: "0" },
  {
    label: "preserves an explicit interval",
    env: { HOMEBREW_API_AUTO_UPDATE_SECS: "90" },
    expected: "90",
  },
  {
    label: "honors the inherited auto-update opt-out",
    hostEnv: { HOMEBREW_NO_AUTO_UPDATE: "1" },
    expected: null,
  },
  { label: "leaves non-Homebrew commands alone", lockKey: "native:codex", expected: null },
])("$label", ({ env, hostEnv, lockKey, expected }) =>
  Effect.gen(function* () {
    const node = yield* HostProcess.ExecutablePath;
    // Run a real child that reports the environment passed to the installer.
    const maintenance = makeProviderMaintenanceCapabilities({
      provider: codex.driver,
      packageName: null,
      updateExecutable: node,
      updateArgs: ["-p", "JSON.stringify(process.env.HOMEBREW_API_AUTO_UPDATE_SECS ?? null)"],
      updateLockKey: lockKey ?? HOMEBREW_UPDATE_LOCK_KEY,
      latestVersion: "0.177.4",
      env: { HOMEBREW_API_AUTO_UPDATE_SECS: undefined, ...env },
    });
    const getProviders = Effect.succeed([codex]);
    const unused = () => Effect.die("Unexpected registry call from the maintenance runner");
    const registry = Layer.succeed(ProviderRegistry.ProviderRegistry, {
      getProviders,
      refresh: unused,
      refreshInstance: () => getProviders,
      reloadSecretsAndRefresh: unused,
      rebuildMissingAndRefresh: unused(),
      applySecretAndRefresh: unused,
      prepareUpdate: () => Effect.void,
      preloadAdapter: unused,
      rescanWorkspace: unused,
      refreshAfterUpdate: () => Effect.succeed([{ ...codex, version: "0.177.4" }]),
      refreshWorkspaceSnapshot: unused,
      runtimeModeLimits: unused,
      invalidateModelCaches: unused,
      refreshModelCatalog: unused(),
      refreshUsageLimits: unused,
      getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(maintenance),
      setProviderMaintenanceActionState: ({ state }) =>
        Effect.succeed([state ? { ...codex, updateState: state } : codex]),
      streamChanges: Stream.empty,
    });
    const result = yield* Effect.gen(function* () {
      const runner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
      return yield* runner.updateProvider(codex.driver);
    }).pipe(
      Effect.provide(
        ProviderMaintenanceRunner.layer.pipe(
          Layer.provide([
            registry,
            ProviderInstallationGate.layer,
            ProviderLatestVersions.layer,
            ModelManifest.layerTest,
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("Unexpected HTTP request")),
            ),
          ]),
        ),
      ),
      Effect.provideService(HostProcess.Environment, hostEnv ?? {}),
    );

    expect(result.providers[0]?.updateState).toMatchObject({
      status: "succeeded",
      output: JSON.stringify(expected),
    });
  }),
);
