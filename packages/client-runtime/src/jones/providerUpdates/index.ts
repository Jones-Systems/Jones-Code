import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";

export type ProviderUpdateCandidate = ServerProvider & {
  readonly versionAdvisory: NonNullable<ServerProvider["versionAdvisory"]> & {
    readonly status: "behind_latest";
    readonly latestVersion: string;
  };
};

/** Instance IDs are scoped to one environment; select freshness before eligibility. */
function freshestProviderSnapshots<T extends ServerProvider>(providers: ReadonlyArray<T>): T[] {
  const latest = new Map<ProviderInstanceId, T>();
  for (const provider of providers) {
    const current = latest.get(provider.instanceId);
    if (!current || provider.checkedAt.localeCompare(current.checkedAt) >= 0) {
      latest.set(provider.instanceId, provider);
    }
  }
  return [...latest.values()];
}

function canOfferProviderRelease(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.compatibilityAdvisory?.latestVersionStatus !== "broken" &&
    provider.compatibilityAdvisory?.latestVersionStatus !== "unsupported"
  );
}

export function propagateFleetProviderLatestVersions(
  providersByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>,
): ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>> {
  const highestByDriver = new Map<
    ProviderDriverKind,
    { latestVersion: string; discoveredAt: string | null }
  >();
  const propagated = new Map<EnvironmentId, ReadonlyArray<ServerProvider>>();

  for (const [environmentId, providers] of providersByEnvironment) {
    const freshest = freshestProviderSnapshots(providers);
    propagated.set(environmentId, freshest);
    for (const provider of freshest) {
      const latestVersion = provider.versionAdvisory?.latestVersion;
      if (!latestVersion || !canOfferProviderRelease(provider)) continue;
      const release = parseSemver(latestVersion);
      if (!release || release.prerelease.length > 0) continue;

      const discoveredAt = provider.versionAdvisory?.checkedAt ?? provider.checkedAt;
      const known = highestByDriver.get(provider.driver);
      const comparison = known ? compareSemverVersions(latestVersion, known.latestVersion) : 1;
      if (comparison > 0) {
        highestByDriver.set(provider.driver, { latestVersion, discoveredAt });
      } else if (
        comparison === 0 &&
        known &&
        discoveredAt !== null &&
        (known.discoveredAt === null || discoveredAt < known.discoveredAt)
      ) {
        // Later observations of the same release must not re-offer a verified no-op.
        known.discoveredAt = discoveredAt;
      }
    }
  }

  for (const [environmentId, providers] of propagated) {
    propagated.set(
      environmentId,
      providers.map((provider) => {
        const known = highestByDriver.get(provider.driver);
        const advisory = provider.versionAdvisory;
        if (
          !known ||
          !advisory ||
          advisory.latestVersion === null ||
          !canOfferProviderRelease(provider)
        ) {
          return provider;
        }
        const currentVersion =
          advisory.currentVersion ??
          (provider.installedVersion !== undefined ? provider.installedVersion : provider.version);
        if (
          currentVersion === null ||
          !parseSemver(currentVersion) ||
          compareSemverVersions(currentVersion, known.latestVersion) >= 0 ||
          compareSemverVersions(advisory.latestVersion, known.latestVersion) >= 0
        ) {
          return provider;
        }
        const update = provider.updateState;
        if (
          update?.status === "succeeded" &&
          update.message === "Already up to date." &&
          update.finishedAt !== null &&
          known.discoveredAt !== null &&
          update.finishedAt >= known.discoveredAt
        ) {
          return provider;
        }
        return {
          ...provider,
          versionAdvisory: {
            ...advisory,
            status: "behind_latest",
            currentVersion,
            latestVersion: known.latestVersion,
          },
        };
      }),
    );
  }
  return propagated;
}

export function isProviderUpdateCandidate(
  provider: ServerProvider,
): provider is ProviderUpdateCandidate {
  return (
    canOfferProviderRelease(provider) &&
    provider.versionAdvisory?.status === "behind_latest" &&
    provider.versionAdvisory.latestVersion !== null
  );
}

export function isProviderUpdateActive(provider: Pick<ServerProvider, "updateState">): boolean {
  return provider.updateState?.status === "queued" || provider.updateState?.status === "running";
}

export function collectProviderUpdateCandidates(
  providers: ReadonlyArray<ServerProvider>,
): ProviderUpdateCandidate[] {
  return freshestProviderSnapshots(providers).filter(isProviderUpdateCandidate);
}

export function hasOneClickUpdateProviderCandidate(
  candidate: ProviderUpdateCandidate,
  providers: ReadonlyArray<ServerProvider>,
): boolean {
  const current = freshestProviderSnapshots(providers).find(
    (provider) => provider.instanceId === candidate.instanceId,
  );
  return (
    current !== undefined &&
    current.driver === candidate.driver &&
    isProviderUpdateCandidate(current) &&
    // A null command is an installer T3 Code runs itself, such as a managed runtime.
    current.versionAdvisory.canUpdate === true
  );
}

export function canOneClickUpdateProviderCandidate(
  candidate: ProviderUpdateCandidate,
  providers: ReadonlyArray<ServerProvider>,
): boolean {
  const current = freshestProviderSnapshots(providers).find(
    (provider) => provider.instanceId === candidate.instanceId,
  );
  return (
    current !== undefined &&
    !isProviderUpdateActive(current) &&
    hasOneClickUpdateProviderCandidate(candidate, [current])
  );
}

export function providerUpdateNotificationKey(
  providers: ReadonlyArray<ProviderUpdateCandidate>,
): string | null {
  const parts = freshestProviderSnapshots(providers)
    .map((provider) =>
      [
        provider.driver,
        provider.instanceId,
        provider.versionAdvisory.latestVersion,
        canOneClickUpdateProviderCandidate(provider, [provider]) ? "one-click" : "settings",
      ].join(":"),
    )
    .sort();
  return parts.length > 0 ? parts.join("|") : null;
}
