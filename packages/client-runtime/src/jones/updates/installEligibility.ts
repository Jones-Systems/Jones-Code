import type {
  JonesUpdateInstallInput,
  JonesUpdatePolicy,
  JonesUpdateProvenance,
  JonesUpdateState,
} from "@t3tools/contracts/jones/jonesUpdates";

// The desktop picker shares these decisions with the live client without loading its transports.
export interface JonesUpdateObservation {
  readonly state: JonesUpdateState | null;
  readonly freshness: "loading" | "fresh" | "stale" | "unsupported";
  readonly message?: string;
  /** Client clock time of the last successful status read, including unchanged long-poll returns. */
  readonly heardAt?: number;
  /** Client clock time when a definitive unsupported response arrived. */
  readonly unsupportedAt?: number;
}

export function isJonesUpdateBusy(state: JonesUpdateState): boolean {
  return ["checking", "downloading", "verifying", "preparing", "installing"].includes(state.phase);
}

export function blockingFollowerPolicy(
  state: JonesUpdateState,
  source: string | undefined = state.provenance?.sourceSha,
) {
  const policy = state.policy;
  if (policy === undefined) return undefined;
  if (source !== undefined && policy.reviewTarget?.source === source) return undefined;
  if (policy.leaderSource === null) return policy;
  if (source === undefined || source === policy.leaderSource) return undefined;
  return policy;
}

export type JonesSourceComparison = "matches" | "different" | "unavailable";

export const FULL_SOURCE_COMMIT = /^[a-f0-9]{40}$/;

/**
 * Compares a build with an installed source its host observed. Only full commits from the same
 * repository compare: each platform workflow builds one source under its own run, so versions
 * and run numbers neither establish nor rule out a match.
 */
export function compareJonesSource(
  installed: { readonly repository: string; readonly sha: string } | undefined,
  candidate: JonesUpdateProvenance | undefined,
): JonesSourceComparison {
  if (
    installed === undefined ||
    candidate === undefined ||
    installed.repository !== candidate.repository ||
    !FULL_SOURCE_COMMIT.test(installed.sha) ||
    !FULL_SOURCE_COMMIT.test(candidate.sourceSha)
  )
    return "unavailable";
  return installed.sha === candidate.sourceSha ? "matches" : "different";
}

export function jonesStagedAlreadyRunning(state: JonesUpdateState): boolean {
  return (
    state.stagedHandle !== undefined &&
    (state.stagedAlreadyRunning === true ||
      compareJonesSource(state.installedSource, state.provenance) === "matches")
  );
}

type InstallBlock =
  | { kind: "waiting" | "busy" | "changed" | "already-running" }
  | { kind: "capability"; state: JonesUpdateState }
  | { kind: "follower"; policy: JonesUpdatePolicy };

export function jonesInstallBlock(
  clicked: JonesUpdateInstallInput,
  latest: JonesUpdateObservation,
): InstallBlock | undefined {
  const state = latest.state;
  if (latest.freshness !== "fresh" || state === null) return { kind: "waiting" };
  if (isJonesUpdateBusy(state)) return { kind: "busy" };
  if (
    state.stagedHandle !== clicked.stagedHandle ||
    state.environmentId !== clicked.environmentId ||
    state.currentVersion !== clicked.currentVersion
  )
    return { kind: "changed" };
  if (jonesStagedAlreadyRunning(state)) return { kind: "already-running" };
  if (!state.capability.install) return { kind: "capability", state };
  const policy = blockingFollowerPolicy(state);
  return policy === undefined ? undefined : { kind: "follower", policy };
}
