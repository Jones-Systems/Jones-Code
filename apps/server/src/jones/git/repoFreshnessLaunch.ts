import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as RepoFreshness from "./RepoFreshness.ts";

type Worktree = Extract<OrchestrationV2ThreadLaunchWorkspaceStrategy, { type: "worktree" }>;
type FreshnessMode = NonNullable<Worktree["baseFreshness"]>;

export type FreshWorktreeBase =
  | {
      readonly status: "selected";
      readonly startRef: string;
      readonly baseRefName: string;
      readonly detail: string;
    }
  | { readonly status: "local"; readonly detail: string }
  | { readonly status: "failed"; readonly detail: string };

function requestMatchesDefault(
  baseRef: string | undefined,
  remoteName: string,
  branchName: string,
): boolean {
  return (
    baseRef === undefined ||
    baseRef === branchName ||
    baseRef === "refs/heads/" + branchName ||
    baseRef === remoteName + "/" + branchName ||
    baseRef === "refs/remotes/" + remoteName + "/" + branchName
  );
}

export function chooseFreshWorktreeBase(
  mode: FreshnessMode,
  requestedBase: string | undefined,
  status: RepoFreshness.RepoFreshnessStatus,
): FreshWorktreeBase {
  const verification =
    mode === "fetch-now"
      ? status.latestAttempt?.status === "succeeded"
        ? status.latestAttempt.verification
        : null
      : status.latestVerified;
  if (verification === null) {
    return mode === "fetch-now"
      ? { status: "failed", detail: "The remote default branch could not be verified." }
      : { status: "local", detail: "No verified remote commit. Using the local base." };
  }

  if (!requestMatchesDefault(requestedBase, verification.remoteName, verification.branchName)) {
    return mode === "fetch-now"
      ? {
          status: "failed",
          detail: "The selected base no longer matches the remote default branch.",
        }
      : { status: "local", detail: "The selected branch uses its local base." };
  }

  const detail =
    mode === "fetch-now"
      ? "Fetched the remote default branch."
      : status.freshness === "stale"
        ? "Using the last verified commit. The remote check is stale."
        : "Using the last verified commit.";
  return {
    status: "selected",
    startRef: verification.commitSha,
    baseRefName: "refs/remotes/" + verification.remoteName + "/" + verification.branchName,
    detail,
  };
}

export const makeIndependent = Effect.fn("RepoFreshnessLaunch.makeIndependent")(function* () {
  const service = yield* Effect.serviceOption(RepoFreshness.RepoFreshness);
  return Effect.fn("RepoFreshnessLaunch.resolveIndependent")(function* (
    projectId: ProjectId,
    strategy: Pick<Worktree, "baseRef" | "startFromOrigin">,
  ): Effect.fn.Return<FreshWorktreeBase | undefined> {
    // Explicit refs and parent-commit isolation keep the caller's base semantics.
    if (
      strategy.baseRef !== undefined ||
      strategy.startFromOrigin === false ||
      Option.isNone(service)
    )
      return undefined;
    const status = yield* service.value.checkForLaunch(projectId);
    if (status.target.status === "unavailable" && status.target.reason === "remote-unresolved")
      return undefined;
    return chooseFreshWorktreeBase("fetch-now", undefined, status);
  });
});

export const makeProjectUse = Effect.fn("RepoFreshnessLaunch.makeProjectUse")(function* () {
  const service = yield* Effect.serviceOption(RepoFreshness.RepoFreshness);
  return (cwd: string) =>
    Option.isSome(service) ? service.value.activateWorkspace(cwd) : Effect.void;
});

export const make = Effect.fn("RepoFreshnessLaunch.make")(function* () {
  const service = yield* Effect.serviceOption(RepoFreshness.RepoFreshness);
  return Effect.fn("RepoFreshnessLaunch.resolve")(function* (
    projectId: ProjectId,
    mode: FreshnessMode,
    requestedBase: string | undefined,
    syncPrimary: boolean = false,
  ): Effect.fn.Return<FreshWorktreeBase> {
    if (Option.isNone(service)) {
      return mode === "fetch-now"
        ? { status: "failed", detail: "Repository freshness is unavailable on this server." }
        : { status: "local", detail: "Repository freshness is unavailable. Using the local base." };
    }
    if (mode === "fetch-now" && syncPrimary && requestedBase === undefined) {
      const { status, checkout } = yield* service.value.refresh(projectId);
      const base = chooseFreshWorktreeBase(mode, requestedBase, status);
      if (base.status !== "selected") return base;
      const checkoutDetail =
        checkout.status === "updated"
          ? "Primary checkout fast-forwarded."
          : checkout.status === "already-current"
            ? "Primary checkout is current."
            : "Primary checkout update skipped.";
      return { ...base, detail: `${base.detail} ${checkoutDetail}` };
    }
    const current =
      mode === "fetch-now"
        ? yield* service.value.checkForLaunch(projectId)
        : yield* service.value.status(projectId);
    return chooseFreshWorktreeBase(mode, requestedBase, current);
  });
});
