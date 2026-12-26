import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { DraftThreadEnvMode } from "../../composerDraftStore";

export function usesVerifiedDefault(
  config: Pick<ServerConfig, "environment" | "settings"> | null | undefined,
  projectId: ProjectId | null | undefined,
  trackedFolderCount = 0,
): boolean {
  if (!config || !projectId || trackedFolderCount > 0) return false;
  const capabilities = config.environment?.capabilities;
  return (
    capabilities?.repoFreshness === true &&
    (config.settings.projectSettingsOverrides[projectId]?.repoFreshnessCadenceSeconds ?? 0) > 0
  );
}

export function resolveFirstSendWorktreePreparation(input: {
  isFirstMessage: boolean;
  sendEnvMode: DraftThreadEnvMode;
  worktreePath: string | null;
  projectCwd: string;
  /** Undefined while Git status is still unknown. */
  projectIsGitRepo: boolean | undefined;
  tracksGitRepositories: boolean;
  hasCustomLayout?: boolean;
  repositories?: ReadonlyArray<{ readonly path: string }> | undefined;
  /** Undefined omits the base so the server detects a plain folder and picks one itself. */
  baseBranch: string | null | undefined;
  /** For a plain folder: the branch its repositories start from where they have it. */
  plainProjectBaseBranch?: string | undefined;
  startFromOrigin: boolean;
  verifiedDefault?: boolean;
}): NonNullable<StartThreadTurnInput["bootstrap"]>["prepareWorktree"] {
  if (!input.isFirstMessage || input.sendEnvMode !== "worktree" || input.worktreePath !== null) {
    return undefined;
  }
  const preparation = {
    projectCwd: input.projectCwd,
    ...(input.repositories === undefined ? {} : { repositories: input.repositories }),
  };
  if (input.baseBranch === undefined) {
    return {
      ...preparation,
      ...(input.plainProjectBaseBranch
        ? { plainProjectBaseBranch: input.plainProjectBaseBranch }
        : {}),
      ...(input.startFromOrigin ? { startFromOrigin: true } : {}),
    };
  }
  if (
    input.verifiedDefault &&
    input.projectIsGitRepo === true &&
    !input.tracksGitRepositories &&
    !input.hasCustomLayout &&
    (input.repositories?.length ?? 0) === 0 &&
    input.baseBranch === null
  ) {
    return {
      ...preparation,
      baseFreshness: input.startFromOrigin ? "fetch-now" : "verified",
    };
  }
  return {
    ...preparation,
    ...(input.baseBranch !== null ? { baseBranch: input.baseBranch } : {}),
    startFromOrigin: input.startFromOrigin,
  };
}

/**
 * Decides whether typing in a new-thread composer may prewarm a single-repo worktree checkout.
 * Delegates to `resolveFirstSendWorktreePreparation` so verified-default, multi-repo, plain-folder
 * and custom-layout checkouts remain governed exclusively by first-send resolution and Send never
 * creates a second checkout with different parameters.
 */
export function resolveWorktreePrewarmOnEdit(input: {
  isLocalDraftThread: boolean;
  sendEnvMode: DraftThreadEnvMode;
  worktreePath: string | null;
  projectCwd: string | null | undefined;
  projectIsGitRepo: boolean | undefined;
  tracksGitRepositories: boolean;
  hasCustomLayout?: boolean;
  repositories?: ReadonlyArray<{ readonly path: string }> | undefined;
  baseBranch: string | null | undefined;
  startFromOrigin: boolean;
  verifiedDefault?: boolean;
}): { readonly refName: string; readonly startFromOrigin: boolean } | null {
  if (
    !input.isLocalDraftThread ||
    !input.projectCwd ||
    input.projectIsGitRepo !== true ||
    input.tracksGitRepositories ||
    input.hasCustomLayout ||
    (input.repositories?.length ?? 0) > 0 ||
    input.verifiedDefault
  ) {
    return null;
  }
  const preparation = resolveFirstSendWorktreePreparation({
    isFirstMessage: true,
    sendEnvMode: input.sendEnvMode,
    worktreePath: input.worktreePath,
    projectCwd: input.projectCwd,
    projectIsGitRepo: input.projectIsGitRepo,
    tracksGitRepositories: input.tracksGitRepositories,
    ...(input.hasCustomLayout !== undefined ? { hasCustomLayout: input.hasCustomLayout } : {}),
    ...(input.repositories !== undefined ? { repositories: input.repositories } : {}),
    baseBranch: input.baseBranch,
    startFromOrigin: input.startFromOrigin,
    ...(input.verifiedDefault !== undefined ? { verifiedDefault: input.verifiedDefault } : {}),
  });
  if (!preparation || !("baseBranch" in preparation) || !preparation.baseBranch) {
    return null;
  }
  return {
    refName: preparation.baseBranch,
    startFromOrigin: preparation.startFromOrigin === true,
  };
}
