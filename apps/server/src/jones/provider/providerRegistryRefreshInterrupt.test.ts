/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as CodexInstallation from "../../provider/CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../../provider/CodexManagedTokenBroker.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "../../provider/ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";
import * as ProcessAttribution from "../resourceTelemetry/ProcessAttribution.ts";
import { makeSteppedScheduler } from "./steppedScheduler.testkit.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const provider = {
  instanceId,
  driver,
  status: "ready",
  enabled: true,
  installed: true,
  auth: { status: "authenticated" },
  checkedAt: "2026-06-10T00:00:00.000Z",
  version: "1.0.0",
  models: [],
  slashCommands: [],
  skills: [],
} as const satisfies ServerProvider;

// The services the registry reads while refreshing; none of them is reached by this test's
// instance beyond construction.
const layerAmbient = Layer.mergeAll(
  ProviderLatestVersions.layer,
  ProcessAttribution.layer,
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
    endpoint: Effect.succeed("unused-private-pipe"),
  }),
  Layer.mock(CodexInstallation.CodexInstallation)({
    managedDirectory: "unused-managed-installation",
  }),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
  }),
  ServerSettingsModule.layerTest(),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
    ),
  ).pipe(Layer.provideMerge(ModelManifest.layerTest)),
);

const SWEEP_LIMIT = 5_000;
const SETTLE_YIELDS = 100;

describe("ProviderRegistry full refresh", () => {
  it.effect(
    "never strands later refreshes when the claiming caller is interrupted at any point",
    () =>
      Effect.gen(function* () {
        const probes = yield* Ref.make(0);
        const instance: ProviderInstance = {
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: "codex:instance:codex" },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(provider),
            refresh: Ref.update(probes, (count) => count + 1).pipe(Effect.as(provider)),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        };
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const services = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(
              Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({}),
            ),
            Layer.provideMerge(
              Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                getInstance: (requestedId) =>
                  Effect.succeed(requestedId === instanceId ? instance : undefined),
                getCatalogSource: (id) => (id === instanceId ? instance : undefined),
                listInstances: Effect.succeed([instance]),
                listUnavailable: Effect.succeed([]),
                streamChanges: Stream.empty,
                subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
              }),
            ),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-refresh-interrupt-",
              }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const stepper = makeSteppedScheduler();
          const settle = Effect.forEach(
            Array.from({ length: SETTLE_YIELDS }),
            () => Effect.yieldNow,
            { discard: true },
          );

          // Interrupt the caller after each possible number of slices, from before it claims the
          // lane to after it has finished, and require the lane to survive every one of them.
          let interruptPoints = 0;
          for (let slices = 0; slices < SWEEP_LIMIT; slices++) {
            const caller = yield* registry
              .refresh()
              .pipe(
                Effect.provideService(Scheduler.Scheduler, stepper.scheduler),
                Effect.forkChild({ startImmediately: true }),
              );
            let advanced = 0;
            while (advanced < slices && caller.pollUnsafe() === undefined) {
              assert.isTrue(stepper.step(), `the caller stalled after ${advanced} slices`);
              advanced++;
            }
            if (caller.pollUnsafe() !== undefined) break;

            interruptPoints++;
            yield* Effect.forkChild(Fiber.interrupt(caller), { startImmediately: true });
            // Let the unwinding and any detached refresh pass the caller started finish.
            stepper.drain();

            const later = yield* registry
              .refresh()
              .pipe(Effect.forkChild({ startImmediately: true }));
            yield* settle;
            assert.isDefined(
              later.pollUnsafe(),
              `a refresh after an interrupt at slice ${slices} never completed`,
            );
          }
          assert.isAbove(interruptPoints, 10, "the sweep must reach the claim and the fork");
          assert.isAbove(yield* Ref.get(probes), 0);
        }).pipe(Effect.provide(services));
      }).pipe(
        // No login shell or Windows registry read: the stepped caller never leaves its own thread.
        Effect.provideService(HostProcess.Platform, "freebsd"),
        Effect.provide(layerAmbient),
      ),
  );
});
