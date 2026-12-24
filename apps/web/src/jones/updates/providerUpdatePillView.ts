import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { isProviderUpdateActive } from "@t3tools/client-runtime/jones/provider-updates";
import { msg } from "gt-react";
import { m } from "~/jones/i18n/messages";
import type { ProviderUpdateSidebarPillSnapshot } from "./providerUpdateNoticeStore";
import type {
  CompletedProviderUpdate,
  ProviderUpdateGroups,
  ProviderUpdateIssue,
} from "./providerUpdateObservation";

function driverDisplayName(driver: ProviderDriverKind): string {
  return PROVIDER_DISPLAY_NAMES[driver] ?? driver;
}

function formatVersion(version: string): string {
  return version.startsWith("v") ? version : `v${version}`;
}

function formatList(items: ReadonlyArray<string>): string {
  if (items.length <= 1) return items.join("");
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

function uniqueDrivers(drivers: Iterable<ProviderDriverKind>): ProviderDriverKind[] {
  return [...new Set(drivers)];
}

function uniqueLabels(labels: Iterable<string>): string[] {
  return [...new Set(labels)];
}

function collectActiveDriversAndLabels(groups: ProviderUpdateGroups): {
  readonly drivers: ProviderDriverKind[];
  readonly labels: string[];
} {
  const drivers: ProviderDriverKind[] = [];
  const labels: string[] = [];
  for (const group of groups) {
    const activeInGroup: ServerProvider[] = group.connected
      ? group.providers.filter(isProviderUpdateActive)
      : [];
    if (activeInGroup.length > 0) {
      labels.push(group.label);
      for (const provider of activeInGroup) {
        drivers.push(provider.driver);
      }
    }
    if (group.attempt?.phase === "running") {
      labels.push(group.label);
      for (const candidate of group.attempt.machine.candidates) {
        drivers.push(candidate.driver);
      }
    }
  }
  return { drivers: uniqueDrivers(drivers), labels: uniqueLabels(labels) };
}

export function buildProviderUpdateSidebarPillSnapshot(input: {
  readonly phase: "available" | "installing" | "attention" | "success";
  readonly key: string;
  readonly activeCount: number;
  readonly completed: number;
  readonly completedProviders: ReadonlyArray<CompletedProviderUpdate>;
  readonly groups: ProviderUpdateGroups;
  readonly visibleIssues: ReadonlyArray<ProviderUpdateIssue>;
  readonly successDismissMs: number;
}): ProviderUpdateSidebarPillSnapshot {
  const { phase, key, completed, completedProviders, groups, visibleIssues, successDismissMs } =
    input;

  if (phase === "installing") {
    const { drivers, labels } = collectActiveDriversAndLabels(groups);
    const title =
      drivers.length === 1
        ? m(msg`Updating ${{ provider: driverDisplayName(drivers[0]!) }}`)
        : drivers.length > 1
          ? m(msg`Updating ${{ count: drivers.length }} providers`)
          : input.activeCount === 1
            ? m(msg("Updating provider"))
            : m(msg("Updating providers"));
    const where = labels.length > 0 ? formatList(labels) : null;
    const subject =
      drivers.length > 0
        ? formatList(drivers.map(driverDisplayName))
        : input.activeCount === 1
          ? m(msg("Provider"))
          : m(msg("Provider updates"));
    return {
      key,
      phase,
      tone: "loading",
      title,
      description:
        where !== null
          ? m(msg`${{ subject }} updating on ${{ where }}. Click for details.`)
          : m(msg`${{ subject }} updating. Click for details.`),
      dismissible: false,
    };
  }

  if (phase === "success") {
    const drivers = uniqueDrivers(completedProviders.map((entry) => entry.driver));
    let title: string;
    if (drivers.length === 1) {
      const driverName = driverDisplayName(drivers[0]!);
      const versions = [
        ...new Set(
          completedProviders
            .map((entry) => entry.version?.trim() ?? "")
            .filter((version) => version.length > 0),
        ),
      ];
      title =
        versions.length === 1
          ? m(msg`${{ provider: driverName }} updated: ${{ version: formatVersion(versions[0]!) }}`)
          : m(msg`${{ provider: driverName }} updated`);
    } else if (drivers.length > 1) {
      title = m(msg`${{ count: drivers.length }} providers updated`);
    } else {
      title = completed === 1 ? m(msg("Provider updated")) : m(msg("Providers updated"));
    }
    return {
      key,
      phase,
      tone: "success",
      title,
      description:
        completed === 1
          ? m(msg("New sessions will use the updated provider. Click for details."))
          : m(msg("New sessions will use the updated providers. Click for details.")),
      dismissible: false,
      dismissAfterVisibleMs: successDismissMs,
    };
  }

  if (phase === "attention") {
    const hasFailed = visibleIssues.some((issue) => issue.kind === "failed");
    const drivers = uniqueDrivers(visibleIssues.map((issue) => issue.provider.driver));
    const kinds = new Set(visibleIssues.map((issue) => issue.kind));
    const labels = uniqueLabels(visibleIssues.map((issue) => issue.label));
    let title: string;
    if (drivers.length === 1) {
      const driverName = driverDisplayName(drivers[0]!);
      if (kinds.size === 1) {
        const onlyKind = [...kinds][0]!;
        title =
          onlyKind === "failed"
            ? m(msg`${{ provider: driverName }} update failed`)
            : onlyKind === "unchanged"
              ? m(msg`${{ provider: driverName }} update could not be verified`)
              : onlyKind === "interrupted"
                ? m(msg`${{ provider: driverName }} update interrupted`)
                : m(msg`${{ provider: driverName }} restart required`);
      } else {
        title = m(msg`${{ provider: driverName }} update needs attention`);
      }
    } else if (kinds.size === 1 && kinds.has("failed")) {
      title = m(msg`${{ count: drivers.length }} provider updates failed`);
    } else if (kinds.size === 1 && kinds.has("unchanged")) {
      title = m(msg`${{ count: drivers.length }} provider updates could not be verified`);
    } else {
      title = m(msg("Provider updates need attention"));
    }
    const where = labels.length > 0 ? formatList(labels) : null;
    return {
      key,
      phase,
      tone: hasFailed ? "error" : "warning",
      title,
      description:
        where !== null
          ? m(msg`${{ title }} on ${{ where }}. Click for details.`)
          : m(msg`${{ title }}. Click for details.`),
      dismissible: true,
    };
  }

  const availableDrivers = uniqueDrivers(
    groups.flatMap((group) => group.availableCandidates.map((candidate) => candidate.driver)),
  );
  const availableLabels = uniqueLabels(
    groups.filter((group) => group.availableCandidates.length > 0).map((group) => group.label),
  );
  const title =
    availableDrivers.length === 1
      ? m(msg`${{ provider: driverDisplayName(availableDrivers[0]!) }} update available`)
      : m(msg("Provider updates available"));
  const where = availableLabels.length > 0 ? formatList(availableLabels) : null;
  return {
    key,
    phase,
    tone: "available",
    title,
    description:
      where !== null
        ? m(msg`${{ title }} on ${{ where }}. Click to review and update.`)
        : m(msg`${{ title }}. Click to review and update.`),
    dismissible: true,
  };
}
