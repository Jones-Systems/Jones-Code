import type { ServerProvider } from "@t3tools/contracts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ManagedPolicy } from "../../policy/ManagedPolicy.ts";
import { managedUpdateRefusal } from "../../policy/managedUpdates.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import {
  installationTargetKey,
  ProviderMaintenanceRunner,
} from "../../provider/providerMaintenanceRunner.ts";
import { forkParked } from "../../serverActivation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { isUpdateAdmissionRefusal, UpdateAdmissionFence } from "../updates/UpdateAdmissionFence.ts";
import { bootWorkerStarted } from "../composition/BootWorkers.ts";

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

    yield* forkParked(
      Effect.gen(function* () {
        const wakeups = yield* Queue.sliding<void>(1);
        const wake = Queue.offer(wakeups, undefined);
        const running = new Set<string>();
        // A high-water mark also prevents another install if an advisory temporarily goes backwards.
        const attempted = new Map<string, string>();
        const enabled = settings.getSettings.pipe(
          Effect.map((value) => value.enableProviderUpdateChecks && value.autoUpdateProviders),
          Effect.orElseSucceed(() => false),
        );
        const settingsChanges = yield* settings.subscribeChanges;
        yield* settingsChanges.pipe(
          Stream.runForEach(() => wake),
          Effect.forkScoped,
        );
        yield* registry.streamChanges.pipe(
          Stream.runForEach(() => wake),
          Effect.forkScoped({ startImmediately: true }),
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
            if (key === null || running.has(key)) continue;
            const previous = attempted.get(key);
            const compare = capabilities.compareVersions ?? compareSemverVersions;
            if (previous !== undefined && compare(latest, previous) <= 0) continue;
            const selected = targets.get(key);
            if (selected === undefined || compare(latest, selected.latest) > 0) {
              targets.set(key, { candidate, latest });
            }
          }
          for (const [key, { candidate, latest }] of targets) {
            if (!(yield* enabled)) return;
            if (!(yield* admission.isOpen)) {
              yield* wake;
              return;
            }
            running.add(key);
            yield* runner
              .updateProvider({ provider: candidate.driver, instanceId: candidate.instanceId })
              .pipe(
                Effect.tap(() => Effect.sync(() => attempted.set(key, latest))),
                Effect.catchCause((cause) => {
                  if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
                  if (isUpdateAdmissionRefusal(Cause.squash(cause))) return Effect.void;
                  attempted.set(key, latest);
                  return Effect.logWarning("Automatic provider update failed", {
                    driver: candidate.driver,
                  });
                }),
                Effect.ensuring(
                  Effect.sync(() => {
                    running.delete(key);
                  }).pipe(Effect.andThen(wake)),
                ),
                Effect.forkScoped({ startImmediately: true }),
              );
          }
        });
        return yield* Queue.take(wakeups).pipe(Effect.andThen(reconcile), Effect.forever);
      }).pipe(Effect.scoped),
    );
  }),
);
