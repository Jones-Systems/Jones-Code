import { worstHostPressureLevel } from "@t3tools/contracts/resourceTelemetry";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import { ManagedPolicy } from "../../policy/ManagedPolicy.ts";
import { managedUpdateRefusal } from "../../policy/managedUpdates.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import {
  installationTargetKey,
  ProviderMaintenanceRunner,
} from "../../provider/providerMaintenanceRunner.ts";
import * as HostResources from "../../resourceTelemetry/HostResources.ts";
import { forkParked } from "../../serverActivation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import { workBlockers } from "../updates/followerPolicy.ts";
import { readHostWork } from "../updates/hostWork.ts";
import { isUpdateAdmissionRefusal, UpdateAdmissionFence } from "../updates/UpdateAdmissionFence.ts";
import { bootWorkerStarted } from "../composition/BootWorkers.ts";
import { keepRunning } from "../liveness/keepRunning.ts";

function eligibleLatest(provider: ServerProvider): string | undefined {
  const advisory = provider.versionAdvisory;
  return provider.enabled &&
    advisory?.status === "behind_latest" &&
    advisory.canUpdate &&
    provider.compatibilityAdvisory?.latestVersionStatus !== "broken" &&
    provider.compatibilityAdvisory?.latestVersionStatus !== "unsupported" &&
    provider.updateState?.status !== "queued" &&
    provider.updateState?.status !== "running"
    ? (advisory.latestVersion ?? undefined)
    : undefined;
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* bootWorkerStarted("provider-auto-updater");
    const policy = yield* ManagedPolicy;
    if (managedUpdateRefusal(policy.document) !== undefined) return;
    const registry = yield* ProviderRegistry;
    const runner = yield* ProviderMaintenanceRunner;
    const settings = yield* ServerSettingsService;
    const admission = yield* UpdateAdmissionFence;
    const background = yield* BackgroundPolicy.BackgroundPolicy;
    const resources = yield* HostResources.HostResources;
    const terminals = yield* TerminalManager.TerminalManager;

    // Only sample pressure and read projections when a release is actually due. Headless
    // hosts need no client lease, and the host policy already handles stale power readings.
    const canInstall = Effect.gen(function* () {
      if (!(yield* background.shouldRunHostWork)) return false;
      if (worstHostPressureLevel(yield* resources.readPressure) !== "none") return false;
      const work = yield* readHostWork.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => undefined),
      );
      if (!work) return false;
      const running = (yield* terminals.listMetadata).filter(
        (terminal) => terminal.hasRunningSubprocess,
      );
      const activeProviderUpdates = yield* admission.activeProviderUpdateCount;
      return workBlockers({ ...work, activeProviderUpdates }, running.length).length === 0;
    });

    // A high-water mark also prevents another install if an advisory temporarily goes backwards.
    const attempted = new Map<string, string>();
    yield* keepRunning(
      "provider-auto-updater",
      Effect.gen(function* () {
        const wakeups = yield* Queue.sliding<void>(1);
        const wake = Queue.offer(wakeups, undefined);
        // Sleep in the single consumer so registry churn cannot multiply timers or probes.
        const retryDelay = Effect.sleep("5 minutes");
        const enabled = settings.getSettings.pipe(
          Effect.map((value) => value.enableProviderUpdateChecks && value.autoUpdateProviders),
          Effect.orElseSucceed(() => false),
        );
        const outerScope = yield* Effect.scope;
        let initialSettingsScope: Scope.Closeable | undefined = yield* Scope.fork(outerScope);
        let initialSettingsChanges: Effect.Success<typeof settings.subscribeChanges> | undefined =
          yield* settings.subscribeChanges.pipe(Scope.provide(initialSettingsScope));
        let settingsRestarted = false;
        yield* keepRunning(
          "provider-auto-updater.settings",
          Effect.scoped(
            Effect.gen(function* () {
              let stream: Effect.Success<typeof settings.subscribeChanges>;
              if (initialSettingsChanges !== undefined && initialSettingsScope !== undefined) {
                stream = initialSettingsChanges;
                const ownedScope = initialSettingsScope;
                initialSettingsChanges = undefined;
                initialSettingsScope = undefined;
                yield* Effect.addFinalizer((exit) => Scope.close(ownedScope, exit));
              } else {
                stream = yield* settings.subscribeChanges;
              }
              if (settingsRestarted) yield* wake;
              settingsRestarted = true;
              yield* Stream.runForEach(stream, () => wake);
            }),
          ),
        );
        let registryRestarted = false;
        yield* keepRunning(
          "provider-auto-updater.registry",
          Effect.gen(function* () {
            if (registryRestarted) yield* wake;
            registryRestarted = true;
            yield* Stream.runForEach(registry.streamChanges, () => wake);
          }),
          (supervisor) => Effect.asVoid(Effect.forkScoped(supervisor, { startImmediately: true })),
        );
        yield* wake;

        const reconcile = Effect.gen(function* () {
          if (!(yield* enabled)) return;
          yield* admission.awaitOpen;
          const targets = new Map<string, { candidate: ServerProvider; latest: string }>();
          for (const candidate of yield* registry.getProviders) {
            const latest = eligibleLatest(candidate);
            if (latest === undefined) continue;
            const capabilities = yield* registry.getProviderMaintenanceCapabilitiesForInstance(
              candidate.instanceId,
              candidate.driver,
            );
            const key = installationTargetKey(candidate.driver, capabilities);
            if (key === null) continue;
            const previous = attempted.get(key);
            const compare = capabilities.compareVersions ?? compareSemverVersions;
            if (previous !== undefined && compare(latest, previous) <= 0) continue;
            const selected = targets.get(key);
            if (selected === undefined || compare(latest, selected.latest) > 0) {
              targets.set(key, { candidate, latest });
            }
          }
          // Await one installation, then select again from current advisories and settings.
          const target = targets.entries().next().value;
          if (!target) return;
          if (!(yield* canInstall)) return yield* retryDelay.pipe(Effect.andThen(wake));
          if (!(yield* enabled)) return;
          const [key, { candidate, latest }] = target;
          const current = (yield* registry.getProviders).find(
            (item) => item.instanceId === candidate.instanceId && item.driver === candidate.driver,
          );
          if (!current || eligibleLatest(current) !== latest || !(yield* admission.isOpen)) {
            return yield* wake;
          }
          yield* runner
            .updateProvider({ provider: candidate.driver, instanceId: candidate.instanceId })
            .pipe(
              Effect.tap(() => Effect.sync(() => attempted.set(key, latest))),
              Effect.catchCause((cause) => {
                // An interrupt here came from the update's own work and says nothing about the release.
                if (Cause.hasInterruptsOnly(cause)) {
                  return Effect.logWarning("Automatic provider update was interrupted", {
                    driver: candidate.driver,
                  }).pipe(Effect.andThen(retryDelay));
                }
                if (isUpdateAdmissionRefusal(Cause.squash(cause))) return retryDelay;
                attempted.set(key, latest);
                return Effect.logWarning("Automatic provider update failed", {
                  driver: candidate.driver,
                });
              }),
            );
          yield* wake;
        });
        return yield* Queue.take(wakeups).pipe(Effect.andThen(reconcile), Effect.forever);
      }).pipe(Effect.scoped),
      forkParked,
    );
  }),
);
