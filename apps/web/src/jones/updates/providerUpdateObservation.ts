import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { isProviderUpdateActive } from "@t3tools/client-runtime/jones/provider-updates";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { getProviderRestartNotice } from "@t3tools/client-runtime/provider-update";
import { getProviderUpdateRunOutcome } from "~/components/ProviderUpdateLaunchNotification.logic";
import { providerUpdatePresentationAttempt } from "./providerUpdateController";
import type { useJonesProviderUpdates } from "./useProviderUpdates";

export type ProviderUpdateGroups = ReturnType<typeof useJonesProviderUpdates>["groups"];
type Group = ProviderUpdateGroups[number];
type Provider = Pick<ServerProvider, "driver" | "instanceId">;
type IssueKind = "failed" | "unchanged" | "interrupted" | "restart";
const UNKNOWN_UPDATE_RESULT = "The server has not reported the provider update result.";
export interface CompletedProviderUpdate {
  readonly driver: ProviderDriverKind;
  readonly version: string | null;
}
export interface ProviderUpdateIssue {
  readonly key: string;
  readonly dismissalPrefix: string;
  readonly latestVersion: string | null;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly provider: Provider;
  readonly kind: IssueKind;
  readonly message: string;
}

function targetKey(group: Group, provider: Provider) {
  return JSON.stringify([group.environmentId, provider.instanceId]);
}

function operationKey(group: Group, provider: ServerProvider) {
  const state = provider.updateState;
  return JSON.stringify([
    group.environmentId,
    state?.updateId ??
      (state?.startedAt ? [provider.driver, state.startedAt] : provider.instanceId),
  ]);
}

function issue(group: Group, provider: Provider, kind: IssueKind, message: string, run: unknown) {
  const latestVersion =
    group.providers.find((entry) => entry.instanceId === provider.instanceId)?.versionAdvisory
      ?.latestVersion ?? null;
  const dismissalPrefix =
    "failure:" + JSON.stringify([group.environmentId, provider.instanceId, run, kind]) + "=";
  return {
    key: dismissalPrefix + (latestVersion ?? ""),
    dismissalPrefix,
    latestVersion,
    environmentId: group.environmentId,
    label: group.label,
    provider,
    kind,
    message,
  } satisfies ProviderUpdateIssue;
}

export function isProviderUpdateIssueDismissed(
  issue: ProviderUpdateIssue,
  keys: readonly string[],
) {
  return keys.some((key) => {
    if (!key.startsWith(issue.dismissalPrefix)) return false;
    const dismissedVersion = key.slice(issue.dismissalPrefix.length);
    return (
      issue.latestVersion === null ||
      (dismissedVersion !== "" && compareSemverVersions(issue.latestVersion, dismissedVersion) <= 0)
    );
  });
}

function serverIssue(group: Group, provider: ServerProvider) {
  const state = provider.updateState;
  if (state === undefined) return;
  const run = state.updateId ?? [state.startedAt, state.finishedAt];
  if (state.status === "failed" || state.status === "unchanged") {
    return issue(
      group,
      provider,
      state.status,
      state.message ?? "Provider update did not finish.",
      run,
    );
  }
  const restart = getProviderRestartNotice(provider);
  if (restart !== null) return issue(group, provider, "restart", restart, run);
}

function manualIssues(group: Group) {
  const attempt = providerUpdatePresentationAttempt(group.attempt, group.allCandidates);
  if (!attempt || attempt.phase === "running") return [];
  const runKey = ["manual", attempt.startedAt ?? attempt.generation];
  const issues = attempt.runs.flatMap((run) => {
    const outcome = getProviderUpdateRunOutcome(run);
    const snapshot =
      run.result._tag === "Success"
        ? run.result.value.providers.find((provider) => provider.instanceId === run.instanceId)
        : undefined;
    const observed = snapshot && serverIssue(group, snapshot);
    if (observed) return [observed];
    if (outcome.status === "updated") return [];
    return [
      issue(
        group,
        run,
        outcome.status,
        outcome.status === "interrupted" ? attempt.message : outcome.line,
        runKey,
      ),
    ];
  });
  if (issues.length > 0 || attempt.phase === "succeeded") return issues;
  const kind = attempt.phase;
  return attempt.machine.candidates.map((target) =>
    issue(group, target, kind, attempt.message, runKey),
  );
}

export function createProviderUpdateObservation() {
  const server = new Map<string, { group: Group; provider: ServerProvider; done: boolean }>();
  const manual = new Map<EnvironmentId, Group>();
  const installations = new Map<string, CompletedProviderUpdate>();
  const retainedIssues = new Map<string, ProviderUpdateIssue>();
  let batchHadIssue = false;

  return (groups: ProviderUpdateGroups) => {
    const byTarget = new Map<string, { group: Group; provider: ServerProvider }>();
    const active = new Set<string>();
    const issues = new Map<string, ProviderUpdateIssue>();
    const manualActive = new Set<string>();
    let manualRunning = false;
    for (const group of groups) {
      for (const provider of group.connected ? group.providers : []) {
        const target = targetKey(group, provider);
        byTarget.set(target, { group, provider });
        if (isProviderUpdateActive(provider)) {
          const operation = operationKey(group, provider);
          active.add(operation);
          server.set(target, { group, provider, done: false });
          retainedIssues.delete(target);
        } else {
          const failure = serverIssue(group, provider);
          if (
            failure &&
            (failure.kind === "restart" ||
              (provider.enabled && provider.versionAdvisory?.status === "behind_latest"))
          ) {
            issues.set(target, failure);
          } else if (
            !failure &&
            (provider.updateState?.status === "succeeded" ||
              provider.versionAdvisory?.status === "current")
          ) {
            retainedIssues.delete(target);
          }
        }
      }
      for (const failure of manualIssues(group)) {
        const target = targetKey(group, failure.provider);
        if (!isProviderUpdateActive(byTarget.get(target)?.provider ?? {})) {
          issues.set(target, issues.get(target) ?? failure);
        }
      }
      if (group.attempt?.phase !== "running") continue;
      manualRunning = true;
      manual.set(group.environmentId, group);
      for (const candidate of group.attempt.machine.candidates) {
        const target = targetKey(group, candidate);
        if (group.attempt.runs.some((run) => run.instanceId === candidate.instanceId)) continue;
        if (!isProviderUpdateActive(byTarget.get(target)?.provider ?? {})) manualActive.add(target);
        retainedIssues.delete(target);
      }
    }

    for (const [target, run] of server) {
      if (run.done) continue;
      const current = byTarget.get(target);
      if (!current) continue;
      const state = current.provider.updateState;
      const prior = run.provider.updateState;
      if (
        state?.status !== "succeeded" &&
        state?.status !== "failed" &&
        state?.status !== "unchanged"
      )
        continue;
      if (prior?.updateId !== undefined && state.updateId !== prior.updateId) continue;
      if (prior?.startedAt != null && state.startedAt !== prior.startedAt) continue;
      const failure = serverIssue(current.group, current.provider);
      if (failure) {
        batchHadIssue = true;
        retainedIssues.set(target, failure);
      }
      installations.set(operationKey(current.group, current.provider), {
        driver: current.provider.driver,
        version: current.provider.installedVersion ?? current.provider.version,
      });
      server.set(target, { ...current, done: true });
    }

    const activeCount = active.size || (manualRunning ? Math.max(1, manualActive.size) : 0);
    let completed = 0;
    let completedProviders: ReadonlyArray<CompletedProviderUpdate> = [];
    if (activeCount === 0 && (server.size > 0 || manual.size > 0)) {
      for (const [target, run] of server) {
        if (run.done) continue;
        const manualAttempt = groups.find(
          (group) => group.environmentId === run.group.environmentId,
        )?.attempt;
        const manualResult = manualAttempt?.runs.find(
          (entry) => entry.instanceId === run.provider.instanceId,
        );
        if (manualResult && getProviderUpdateRunOutcome(manualResult).status === "updated")
          continue;
        batchHadIssue = true;
        retainedIssues.set(
          target,
          issue(
            run.group,
            run.provider,
            "interrupted",
            UNKNOWN_UPDATE_RESULT,
            operationKey(run.group, run.provider),
          ),
        );
      }
      for (const [environmentId, started] of manual) {
        const group = groups.find((entry) => entry.environmentId === environmentId);
        if (!group || group.attempt?.generation !== started.attempt?.generation || !group.attempt) {
          batchHadIssue = true;
          for (const candidate of started.attempt?.machine.candidates ?? []) {
            retainedIssues.set(
              targetKey(started, candidate),
              issue(
                started,
                candidate,
                "interrupted",
                UNKNOWN_UPDATE_RESULT,
                started.attempt?.startedAt,
              ),
            );
          }
          continue;
        }
        if (
          group.attempt.phase !== "succeeded" ||
          group.attempt.runs.some((run) => {
            const outcome = getProviderUpdateRunOutcome(run);
            return outcome.status !== "updated" || outcome.message !== null;
          })
        ) {
          batchHadIssue = true;
          continue;
        }
        for (const run of group.attempt.runs) {
          const target = targetKey(group, run);
          if (server.get(target)?.done) continue;
          const snapshot =
            run.result._tag === "Success"
              ? run.result.value.providers.find(
                  (provider) => provider.instanceId === run.instanceId,
                )
              : undefined;
          installations.set(snapshot ? operationKey(group, snapshot) : target, {
            driver: run.driver,
            version: snapshot?.installedVersion ?? snapshot?.version ?? null,
          });
        }
      }
      if (!batchHadIssue) {
        completed = installations.size;
        completedProviders = [...installations.values()];
      }
      server.clear();
      manual.clear();
      installations.clear();
      batchHadIssue = false;
    }
    // The current snapshot carries the latest version and supersedes the same target's old key.
    return {
      activeCount,
      completed,
      completedProviders,
      issues: [...new Map([...retainedIssues, ...issues]).values()],
    };
  };
}
