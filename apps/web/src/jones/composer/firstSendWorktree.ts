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
