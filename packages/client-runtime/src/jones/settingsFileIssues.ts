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
