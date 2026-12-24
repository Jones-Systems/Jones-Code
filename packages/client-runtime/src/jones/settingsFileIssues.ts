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
 * Config issues come from two sources: keybindings events carry keybindings issues, and settings
 * events carry `settings.*` issues. Each event replaces only its own source's entries. Returns
 * `current` when nothing changed, so screens keep the same reference.
 */
export function replaceIssues(
  current: ReadonlyArray<ServerConfigIssue>,
  next: ReadonlyArray<ServerConfigIssue>,
  source: "keybindings" | "settings",
): ReadonlyArray<ServerConfigIssue> {
  const fromSource = (issue: ServerConfigIssue) =>
    isSettingsFileIssue(issue) === (source === "settings");
  const merged = [...current.filter((issue) => !fromSource(issue)), ...next.filter(fromSource)];
  const unchanged =
    merged.length === current.length &&
    merged.every((issue, index) => JSON.stringify(issue) === JSON.stringify(current[index]));
  return unchanged ? current : merged;
}
