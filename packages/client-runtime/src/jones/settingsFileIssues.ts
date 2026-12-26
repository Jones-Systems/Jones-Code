import type { ServerConfigIssue } from "@t3tools/contracts/server";

const isSettingsFileIssue = (issue: ServerConfigIssue) => issue.kind.startsWith("settings.");

const NO_ISSUES: ReadonlyArray<ServerConfigIssue> = [];

/**
 * The issues that say the environment's settings.json cannot be used. A server from before these
 * issues, or one with a usable file, has none: the same empty list every time, so a screen that
 * selects it does not render again for nothing.
 */
export function settingsFileIssuesOf(
  issues: ReadonlyArray<ServerConfigIssue> | undefined,
): ReadonlyArray<ServerConfigIssue> {
  const found = issues?.filter(isSettingsFileIssue);
  return found === undefined || found.length === 0 ? NO_ISSUES : found;
}

/**
 * The issue that says the environment stopped watching pull requests, if it has one. It is not a
 * settings-file problem, so a screen reports it separately. The next config patch that leaves it
 * out clears it.
 */
export function pullRequestWatchIssueOf(
  issues: ReadonlyArray<ServerConfigIssue> | undefined,
): ServerConfigIssue | undefined {
  return issues?.find((issue) => issue.kind === "pull-request-watch.unavailable");
}
