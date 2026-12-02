import {
  WS_METHODS,
  type EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import {
  RepoFreshnessUnavailableError,
  type LocalDefaultHealth,
  type RepoFreshnessProjectHealth,
  type RepoFreshnessRefreshResult,
} from "@t3tools/contracts/jones/repoFreshness";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { request, requestGuarded } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "../state/runtime.ts";

export const supportsRepoFreshness = (
  environment: Pick<ExecutionEnvironmentDescriptor, "capabilities"> | null | undefined,
): boolean => environment?.capabilities?.repoFreshness === true;

export const supportsRepoFreshnessHealth = (
  environment: Pick<ExecutionEnvironmentDescriptor, "capabilities"> | null | undefined,
): boolean => environment?.capabilities?.repoFreshnessHealth === true;

export const repoFreshnessTarget = ({ environmentId, projectId }: ScopedProjectRef) => ({
  environmentId,
  input: { projectId },
});

const requestKey = ({
  environmentId,
  input: { projectId },
}: ReturnType<typeof repoFreshnessTarget>) => JSON.stringify([environmentId, projectId]);

const unavailable = () =>
  new RepoFreshnessUnavailableError({
    message: "This connection has no repository freshness capability.",
  });

const validateSession = (session: RpcSession) =>
  session.initialConfig.pipe(
    Effect.mapError(unavailable),
    Effect.flatMap(({ environment }) =>
      supportsRepoFreshness(environment) ? Effect.void : Effect.fail(unavailable()),
    ),
  );

export function createRepoFreshnessAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const revision = Atom.family((_key: string) => Atom.make(0));
  return {
    health: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "jones:repo-freshness:health",
      tag: WS_METHODS.vcsSubscribeRepoFreshnessHealth,
      idleTtlMs: 0,
    }),
    checkHealth: createEnvironmentRpcCommand(runtime, {
      label: "jones:repo-freshness:check-health",
      tag: WS_METHODS.vcsCheckRepoFreshnessHealth,
      execute: (input) =>
        requestGuarded(WS_METHODS.vcsCheckRepoFreshnessHealth, input, {
          validateSession: (session) =>
            session.initialConfig.pipe(
              Effect.mapError(unavailable),
              Effect.flatMap(({ environment }) =>
                supportsRepoFreshnessHealth(environment) ? Effect.void : Effect.fail(unavailable()),
              ),
            ),
        }),
      concurrency: { mode: "singleFlight", key: requestKey },
      onSuccess: (target, registry) =>
        Effect.sync(() => registry.update(revision(requestKey(target)), (value) => value + 1)),
    }),
    status: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "jones:repo-freshness:status",
      tag: WS_METHODS.vcsGetRepoFreshness,
      execute: (input) => request(WS_METHODS.vcsGetRepoFreshness, input, { validateSession }),
      idleTtlMs: 0,
      refreshTrigger: (target) => revision(requestKey(target)),
    }),
    refresh: createEnvironmentRpcCommand(runtime, {
      label: "jones:repo-freshness:refresh",
      tag: WS_METHODS.vcsRefreshRepoFreshness,
      execute: (input) =>
        requestGuarded(WS_METHODS.vcsRefreshRepoFreshness, input, { validateSession }),
      concurrency: { mode: "singleFlight", key: requestKey },
      onSuccess: (target, registry) =>
        Effect.sync(() => registry.update(revision(requestKey(target)), (value) => value + 1)),
    }),
  };
}

const BEHIND_THRESHOLD = 50;

type EnvironmentRepoHealth = RepoFreshnessProjectHealth & {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
};

export type RepoFreshnessIncident = Omit<EnvironmentRepoHealth, "localDefault"> & {
  readonly key: string;
  readonly localDefault: LocalDefaultHealth & {
    readonly branchName: string;
    readonly behindCount: number;
  };
};

type RepoFreshnessDismissal = {
  readonly key: string;
  readonly branchName: string;
  readonly behindCount: number;
  readonly blocker: LocalDefaultHealth["blocker"];
};

const incidentKey = (row: EnvironmentRepoHealth) =>
  JSON.stringify([row.environmentId, row.projectId]);

export function repoFreshnessIncidents(
  rows: ReadonlyArray<EnvironmentRepoHealth>,
  dismissed: ReadonlyArray<RepoFreshnessDismissal>,
) {
  const prior = new Map(dismissed.map((entry) => [entry.key, entry]));
  const resolvedKeys = new Set<string>();
  const visible: RepoFreshnessIncident[] = [];
  for (const row of rows) {
    const health = row.localDefault;
    if (health === null || health.branchName === null || health.behindCount === null) continue;
    const { branchName, behindCount, blocker } = health;
    const key = incidentKey(row);
    if (behindCount < BEHIND_THRESHOLD && (behindCount === 0 || blocker === null)) {
      resolvedKeys.add(key);
      continue;
    }
    const previous = prior.get(key);
    if (
      previous !== undefined &&
      previous.branchName === branchName &&
      (blocker === null || blocker === previous.blocker) &&
      behindCount < previous.behindCount + BEHIND_THRESHOLD
    )
      continue;
    visible.push({ ...row, key, localDefault: { ...health, branchName, behindCount } });
  }
  visible.sort(
    (a, b) => b.localDefault.behindCount - a.localDefault.behindCount || a.key.localeCompare(b.key),
  );
  return { visible, resolvedKeys };
}

/** A failed attempt can carry a prior verified SHA. Only the returned attempt is this fetch. */
export function manualRepoFreshnessVerification(result: RepoFreshnessRefreshResult) {
  const { target, latestAttempt } = result.status;
  return target.status === "resolved" && latestAttempt?.status === "succeeded"
    ? latestAttempt.verification
    : null;
}
