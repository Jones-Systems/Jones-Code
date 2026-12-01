import type { ServerConfigIssue } from "@t3tools/contracts";

const isSettingsFileIssue = (issue: ServerConfigIssue) => issue.kind.startsWith("settings.");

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
