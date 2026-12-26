import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "../baseSchemas.ts";
import type { ServerConfigIssue } from "../server.ts";

/**
 * Config issues for a settings.json the server cannot use. Clients from before these kinds drop
 * them, because every issue list decodes as a forward-compatible array.
 */
export const SettingsMalformedIssue = Schema.Struct({
  kind: Schema.Literal("settings.malformed"),
  message: TrimmedNonEmptyString,
});

export const SettingsUnreadableIssue = Schema.Struct({
  kind: Schema.Literal("settings.unreadable"),
  message: TrimmedNonEmptyString,
});

/** Each config stream update replaces only its own issues. Keep the list reference if unchanged. */
export function replaceServerConfigIssues(
  current: ReadonlyArray<ServerConfigIssue>,
  next: ReadonlyArray<ServerConfigIssue>,
  source: "keybindings" | "settings",
): ReadonlyArray<ServerConfigIssue> {
  const fromSource = (issue: ServerConfigIssue) =>
    issue.kind.startsWith("keybindings.") === (source === "keybindings");
  const merged = [...current.filter((issue) => !fromSource(issue)), ...next.filter(fromSource)];
  const unchanged =
    merged.length === current.length &&
    merged.every((issue, index) => JSON.stringify(issue) === JSON.stringify(current[index]));
  return unchanged ? current : merged;
}

/**
 * Why a save was refused over a settings.json the server cannot use. A string on the wire, so a
 * newer server's reason still decodes; an unknown reason keeps the generic message.
 */
export const SettingsFileProblem = Schema.String;

export const settingsFileProblemMessage = (
  problem: string | undefined,
  settingsPath: string,
): string | undefined => {
  switch (problem) {
    case "invalid-json":
      return `Settings were not saved: ${settingsPath} is not valid JSON. Fix or remove the file, then try again.`;
    case "invalid-settings":
      return `Settings were not saved: ${settingsPath} does not match the settings format. Fix or remove the file, then try again.`;
    case "unreadable":
      return `Settings were not saved: ${settingsPath} cannot be read. Fix its permissions or replace it, then try again.`;
    default:
      return undefined;
  }
};
