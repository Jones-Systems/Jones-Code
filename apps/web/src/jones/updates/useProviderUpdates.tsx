import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useSyncExternalStore } from "react";
import {
  collectProviderUpdateCandidates,
  propagateFleetProviderLatestVersions,
  providerUpdateNotificationKey,
} from "@t3tools/client-runtime/jones/provider-updates";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { readEnvironmentScope, useEnvironmentsWithScope } from "~/state/session";
import { useEnvironmentProvidersIgnoringCheckedAt, useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import type { ProviderUpdateRun } from "@t3tools/client-runtime/provider-update-all";
import {
  buildLocalEnvironmentUpdateGroups,
  environmentGroupsWithUpdates,
} from "~/components/ProviderUpdateLaunchNotification.logic";
import {
  createProviderUpdateController,
  providerUpdatePresentationAttempt,
} from "./providerUpdateController";

const controller = createProviderUpdateController({
  readCurrent: (environmentId) => {
    const current = appAtomRegistry.get(environmentPresentations.presentationAtom(environmentId));
    const providersByEnvironment = appAtomRegistry.get(
      environmentPresentations.providersByEnvironmentAtom,
    );
    return {
      connected: current?.entry.enabled === true && current.connection.phase === "connected",
      permitted: readEnvironmentScope(environmentId, AuthProvidersManageScope),
      providers:
        propagateFleetProviderLatestVersions(providersByEnvironment).get(environmentId) ?? [],
    };
  },
});

export function useJonesProviderUpdates() {
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const propagatedProvidersByEnvironment =
    propagateFleetProviderLatestVersions(providersByEnvironment);
  const permitted = useEnvironmentsWithScope(environments, AuthProvidersManageScope);
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, { reportFailure: false });
  const attempts = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const { groups, isAnySettling } = buildLocalEnvironmentUpdateGroups(
    environments.map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      isPrimary: environment.entry.target._tag === "PrimaryConnectionTarget",
      connectionState:
        environment.entry.enabled && environment.connection.phase === "connected"
          ? "ready"
          : environment.entry.enabled &&
              (environment.connection.phase === "connecting" ||
                environment.connection.phase === "reconnecting")
            ? "connecting"
            : "disconnected",
      providers: propagatedProvidersByEnvironment.get(environment.environmentId) ?? [],
    })),
  );
  const machines = environmentGroupsWithUpdates(groups).filter((machine) =>
    permitted.has(machine.environmentId),
  );
  const updateEnvironment = (environmentId: EnvironmentId, instanceIds?: ReadonlySet<string>) => {
    const machine =
      machines.find((entry) => entry.environmentId === environmentId) ??
      attempts.get(environmentId)?.machine;
    if (!machine) return Promise.resolve([]);
    const candidates = instanceIds
      ? machine.candidates.filter((candidate) => instanceIds.has(candidate.instanceId))
      : machine.candidates;
    return candidates.length > 0
      ? controller.start({ ...machine, candidates }, updateProvider)
      : Promise.resolve([]);
  };
  const noticeGroups = groups.flatMap((group) => {
    const candidates = collectProviderUpdateCandidates(group.providers);
    const attempt = attempts.get(group.environmentId);
    const presentedAttempt = providerUpdatePresentationAttempt(attempt, candidates);
    const environment = environments.find((entry) => entry.environmentId === group.environmentId);
    const config = environment?.serverConfig;
    const automatic =
      config?.environment.capabilities.providerAutoUpdate === true &&
      config.settings.autoUpdateProviders !== false;
    return candidates.length > 0 ||
      attempt ||
      group.providers.some((provider) => provider.updateState !== undefined)
      ? [
          {
            ...group,
            allCandidates: candidates,
            availableCandidates: candidates.filter(
              (provider) =>
                (!automatic || !provider.versionAdvisory.canUpdate) &&
                provider.updateState?.status !== "failed" &&
                provider.updateState?.status !== "unchanged" &&
                !presentedAttempt?.machine.candidates.some(
                  (target) => target.instanceId === provider.instanceId,
                ),
            ),
            attempt,
            canManage: permitted.has(group.environmentId),
            connected:
              environment?.entry.enabled === true && environment.connection.phase === "connected",
          },
        ]
      : [];
  });
  const updateAll = async ({
    availableOnly = false,
    onMachineFinished,
  }: {
    readonly availableOnly?: boolean;
    /** Accepted for upstream callers; Jones notices report background provider installs. */
    readonly quiet?: boolean;
    readonly onMachineFinished?: (
      environmentId: EnvironmentId,
      runs: ReadonlyArray<ProviderUpdateRun>,
    ) => void;
  } = {}) =>
    (
      await Promise.all(
        machines.map(async (machine) => {
          const candidates = availableOnly
            ? machine.candidates.filter((candidate) =>
                noticeGroups
                  .find((group) => group.environmentId === machine.environmentId)
                  ?.availableCandidates.includes(candidate),
              )
            : machine.candidates;
          const runs =
            candidates.length === 0
              ? []
              : await controller.start(
                  availableOnly ? { ...machine, candidates } : machine,
                  updateProvider,
                );
          onMachineFinished?.(machine.environmentId, runs);
          return runs;
        }),
      )
    ).flat();
  const noticeKey = noticeGroups
    .map(
      (group) =>
        `${group.environmentId}=${providerUpdateNotificationKey(group.availableCandidates) ?? ""}`,
    )
    .filter((key) => !key.endsWith("="))
    .sort()
    .join("|");
  const completed = [...attempts.values()].flatMap((attempt) => attempt.runs);
  return {
    machines,
    isAnySettling,
    groups: noticeGroups,
    noticeKey,
    updateAll,
    updateEnvironment,
    attempts,
    completed,
    canManage: machines.some((machine) => permitted.has(machine.environmentId)),
  };
}
