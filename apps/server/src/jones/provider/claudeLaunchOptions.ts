import type { ClaudeSettings } from "@t3tools/contracts";
import { parseCliArgs, tokenizeCliArgs } from "@t3tools/shared/cliArgs";

export type ClaudeLaunchConfig = Partial<Pick<ClaudeSettings, "launchArgs" | "launchOptions">>;

// Claude's --add-dir is repeatable and variadic; parseCliArgs keeps only one value.
function legacyAdditionalDirectories(tokens: ReadonlyArray<string>): ReadonlyArray<string> {
  const directories: string[] = [];
  let collecting = false;
  for (const token of tokens) {
    if (token === "--") break;
    if (token === "--add-dir") {
      collecting = true;
    } else if (token.startsWith("--add-dir=")) {
      directories.push(token.slice("--add-dir=".length));
      collecting = false;
    } else if (token.startsWith("-")) {
      collecting = false;
    } else if (collecting) {
      directories.push(token);
    }
  }
  return directories;
}

// The Claude CLI takes the next token as this flag's value even when it starts with `--`.
const claudeLaunchArgParseOptions = { valueFlags: ["append-system-prompt"] };

// Claude's --plugin-dir is repeatable; parseCliArgs keeps only the last one.
function legacyPluginDirectories(tokens: ReadonlyArray<string>): ReadonlyArray<string> {
  const directories: string[] = [];
  for (let index = 0; index < tokens.length && tokens[index] !== "--"; index++) {
    const token = tokens[index]!;
    if (!token.startsWith("--") || token.includes("=")) {
      if (token.startsWith("--plugin-dir=")) directories.push(token.slice("--plugin-dir=".length));
      continue;
    }
    const next = tokens[index + 1];
    const takesNext =
      next !== undefined &&
      (!next.startsWith("--") || claudeLaunchArgParseOptions.valueFlags.includes(token.slice(2)));
    if (!takesNext) continue;
    if (token === "--plugin-dir") directories.push(next);
    index++;
  }
  return directories;
}

/** Interpret legacy arguments as before, then fill groups the legacy input leaves unset. */
export function resolveClaudeLaunchOptions(config?: ClaudeLaunchConfig) {
  const launchArgs = config?.launchArgs ?? "";
  const tokens = tokenizeCliArgs(launchArgs);
  const { flags } = parseCliArgs(tokens, claudeLaunchArgParseOptions);
  const typed = config?.launchOptions;
  const additionalDirectories = legacyAdditionalDirectories(tokens);
  const pluginDirectories = legacyPluginDirectories(tokens);
  const legacySettings = flags.settings?.trim() ?? "";
  const settingsOverride =
    flags.settings !== undefined
      ? {
          kind: legacySettings.startsWith("{") ? ("inline" as const) : ("file" as const),
          value: legacySettings,
        }
      : typed?.settingsFile !== undefined
        ? { kind: "file" as const, value: typed.settingsFile }
        : undefined;

  if (
    typed?.chrome !== undefined &&
    flags.chrome === undefined &&
    flags["no-chrome"] === undefined
  ) {
    flags[typed.chrome ? "chrome" : "no-chrome"] = null;
  }
  if (typed?.appendSystemPrompt !== undefined && flags["append-system-prompt"] === undefined) {
    flags["append-system-prompt"] = typed.appendSystemPrompt;
  }
  if (
    typed?.appendSystemPromptFile !== undefined &&
    flags["append-system-prompt-file"] === undefined
  ) {
    flags["append-system-prompt-file"] = typed.appendSystemPromptFile;
  }

  return {
    launchArgs,
    tokens,
    flags,
    settingsOverride,
    additionalDirectories:
      flags["add-dir"] === undefined && additionalDirectories.length === 0
        ? (typed?.additionalDirectories ?? [])
        : additionalDirectories,
    pluginDirectories:
      flags["plugin-dir"] === undefined && pluginDirectories.length === 0
        ? (typed?.pluginDirectories ?? [])
        : pluginDirectories,
  };
}
