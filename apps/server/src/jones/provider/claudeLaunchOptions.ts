import type { ClaudeSettings } from "@t3tools/contracts/settings";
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

/** Resolve typed options over legacy user arguments after managed policy applies its locks. */
export function resolveClaudeLaunchOptions(config?: ClaudeLaunchConfig) {
  const launchArgs = config?.launchArgs ?? "";
  const tokens = tokenizeCliArgs(launchArgs);
  const { flags } = parseCliArgs(tokens, claudeLaunchArgParseOptions);
  const typed = config?.launchOptions;
  const legacySettings = flags.settings?.trim() ?? "";
  const settingsOverride =
    typed?.settingsFile !== undefined
      ? { kind: "file" as const, value: typed.settingsFile }
      : flags.settings !== undefined
        ? {
            kind: legacySettings.startsWith("{") ? ("inline" as const) : ("file" as const),
            value: legacySettings,
          }
        : undefined;

  const overriddenLegacyFlags: string[] = [];
  const discardLegacyFlag = (flag: string) => {
    if (flags[flag] === undefined) return;
    overriddenLegacyFlags.push(`--${flag}`);
    delete flags[flag];
  };
  if (typed?.chrome !== undefined) {
    discardLegacyFlag("chrome");
    discardLegacyFlag("no-chrome");
    flags[typed.chrome ? "chrome" : "no-chrome"] = null;
  }
  if (typed?.additionalDirectories !== undefined) discardLegacyFlag("add-dir");
  if (typed?.pluginDirectories !== undefined) discardLegacyFlag("plugin-dir");
  if (typed?.appendSystemPrompt !== undefined) {
    discardLegacyFlag("append-system-prompt");
    flags["append-system-prompt"] = typed.appendSystemPrompt;
  }
  if (typed?.appendSystemPromptFile !== undefined) {
    discardLegacyFlag("append-system-prompt-file");
    flags["append-system-prompt-file"] = typed.appendSystemPromptFile;
  }
  if (typed?.settingsFile !== undefined) discardLegacyFlag("settings");

  return {
    launchArgs,
    tokens,
    flags,
    settingsOverride,
    additionalDirectories: typed?.additionalDirectories ?? legacyAdditionalDirectories(tokens),
    pluginDirectories: typed?.pluginDirectories ?? legacyPluginDirectories(tokens),
    overriddenLegacyFlags,
  };
}
