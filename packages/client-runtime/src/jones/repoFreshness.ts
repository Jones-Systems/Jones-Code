import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ExecutionEnvironmentDescriptor,
  ScopedProjectRef,
} from "@t3tools/contracts/environment";
import {
  RepoFreshnessUnavailableError,
  type LocalDefaultHealth,
  type RepoFreshnessProjectHealth,
  type RepoFreshnessRefreshResult,
} from "@t3tools/contracts/jones/repoFreshness";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { request, requestGuarded } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "../state/runtime.ts";
import { createLiveEnvironmentRpcSubscriptionAtomFamily } from "./liveSubscription.ts";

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
    /** An open stream: read it with `latestLiveSubscriptionValue`, which keeps rows through a failure. */
    health: createLiveEnvironmentRpcSubscriptionAtomFamily(runtime, {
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
export const REPO_FRESHNESS_BEHIND_DURATION_MS = 12 * 60 * 60 * 1_000;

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
  readonly dismissedAtMs?: number;
};

const incidentKey = (row: EnvironmentRepoHealth) =>
  JSON.stringify([row.environmentId, row.projectId]);

export function repoFreshnessIncidents(
  rows: ReadonlyArray<EnvironmentRepoHealth>,
  dismissed: ReadonlyArray<RepoFreshnessDismissal>,
  nowMs: number,
) {
  const prior = new Map(dismissed.map((entry) => [entry.key, entry]));
  const resolvedKeys = new Set<string>();
  const visible: RepoFreshnessIncident[] = [];
  let nextDeadlineMs = Infinity;
  for (const row of rows) {
    const health = row.localDefault;
    if (health === null || health.branchName === null || health.behindCount === null) continue;
    const { branchName, behindCount, blocker } = health;
    const key = incidentKey(row);
    if (blocker === "non_default_branch" || blocker === "detached_head") {
      resolvedKeys.add(key);
      continue;
    }
    if (behindCount === 0) {
      resolvedKeys.add(key);
      continue;
    }
    if (health.behindSinceMs !== undefined) {
      if (health.behindSinceMs === null) {
        resolvedKeys.add(key);
        continue;
      }
      if (nowMs - health.behindSinceMs < REPO_FRESHNESS_BEHIND_DURATION_MS) {
        nextDeadlineMs = Math.min(
          nextDeadlineMs,
          health.behindSinceMs + REPO_FRESHNESS_BEHIND_DURATION_MS,
        );
        resolvedKeys.add(key);
        continue;
      }
    } else if (behindCount < BEHIND_THRESHOLD) {
      resolvedKeys.add(key);
      continue;
    }
    const previous = prior.get(key);
    if (
      previous !== undefined &&
      previous.branchName === branchName &&
      (blocker === null || blocker === previous.blocker) &&
      (previous.dismissedAtMs !== undefined
        ? nowMs - previous.dismissedAtMs < REPO_FRESHNESS_BEHIND_DURATION_MS
        : behindCount < previous.behindCount + BEHIND_THRESHOLD)
    ) {
      if (previous.dismissedAtMs !== undefined) {
        nextDeadlineMs = Math.min(
          nextDeadlineMs,
          previous.dismissedAtMs + REPO_FRESHNESS_BEHIND_DURATION_MS,
        );
      }
      continue;
    }
    visible.push({ ...row, key, localDefault: { ...health, branchName, behindCount } });
  }
  visible.sort((a, b) => {
    const aSince = a.localDefault.behindSinceMs;
    const bSince = b.localDefault.behindSinceMs;
    if (typeof aSince === "number" && typeof bSince === "number" && aSince !== bSince) {
      return aSince - bSince;
    }
    if (typeof aSince === "number" && typeof bSince !== "number") return -1;
    if (typeof aSince !== "number" && typeof bSince === "number") return 1;
    return b.localDefault.behindCount - a.localDefault.behindCount || a.key.localeCompare(b.key);
  });
  return {
    visible,
    resolvedKeys,
    nextDeadlineMs: Number.isFinite(nextDeadlineMs) ? nextDeadlineMs : null,
  };
}

/** A failed attempt can carry a prior verified SHA. Only the returned attempt is this fetch. */
export function manualRepoFreshnessVerification(result: RepoFreshnessRefreshResult) {
  const { target, latestAttempt } = result.status;
  return target.status === "resolved" && latestAttempt?.status === "succeeded"
    ? latestAttempt.verification
    : null;
}
