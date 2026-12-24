import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { makeClaudeQueryOptions } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { makeManagedProviders } from "../../policy/managedProviders.ts";
import { classifyClaudeEvaluatorLaunchArgs } from "../../textGeneration/jones/claudeEvaluatorLaunch.ts";
import { resolveClaudeLaunchOptions } from "./claudeLaunchOptions.ts";

const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);
const launchOptions = {
  chrome: false,
  additionalDirectories: ["./shared files", "../tools"],
  pluginDirectories: ["./a", "./plugin with spaces.zip"],
  appendSystemPrompt: "--literal typed text\n",
  appendSystemPromptFile: "./prompt.md",
  settingsFile: "./settings.json",
} satisfies ClaudeSettings["launchOptions"];

describe("resolveClaudeLaunchOptions", () => {
  it("uses typed directories and prompts in the SDK without shell parsing", () => {
    const { settingsFile: _settingsFile, ...taskOptions } = launchOptions;
    const settings = decodeClaudeSettings({ launchOptions: taskOptions });
    const options = makeClaudeQueryOptions({
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
        options: [],
      },
      nativeThreadId: "typed-launch-options",
      resume: false,
      cwd: "/workspace",
      settings,
      appendSystemPromptFileText: "File prompt\n",
    });

    expect(options.additionalDirectories).toEqual(["/workspace", "./shared files", "../tools"]);
    expect(options.plugins).toEqual([
      { type: "local", path: "./a" },
      { type: "local", path: "./plugin with spaces.zip" },
    ]);
    expect(options.extraArgs?.["no-chrome"]).toBeNull();
    expect(options.extraArgs?.chrome).toBeUndefined();
    expect(options.systemPrompt).toMatchObject({
      append: expect.stringContaining("File prompt\n\n--literal typed text\n"),
    });
    expect(classifyClaudeEvaluatorLaunchArgs(settings)).toEqual({ qualified: true, args: [] });
  });

  it("gives repeated legacy groups, literal values, and unknown flags their existing meaning", () => {
    const launchArgs = [
      "--chrome --add-dir first second --add-dir=third",
      '--plugin-dir "./old plugin" --plugin-dir=other',
      "--append-system-prompt --literal --append-system-prompt-file=old.md",
      `--settings '{"env":{}}' --unknown="keep me"`,
    ].join(" ");
    const launch = resolveClaudeLaunchOptions({ launchArgs });
    expect(launch.launchArgs).toBe(launchArgs);
    expect(launch.additionalDirectories).toEqual(["first", "second", "third"]);
    expect(launch.pluginDirectories).toEqual(["./old plugin", "other"]);
    expect(launch.flags).toMatchObject({
      chrome: null,
      "append-system-prompt": "--literal",
      "append-system-prompt-file": "old.md",
      unknown: "keep me",
    });
    expect(launch.flags["no-chrome"]).toBeUndefined();
    expect(launch.settingsOverride).toEqual({ kind: "inline", value: '{"env":{}}' });
    expect(launch.overriddenLegacyFlags).toEqual([]);
  });

  it("uses typed options for every overlap and records only the affected flag names", () => {
    const launch = resolveClaudeLaunchOptions({
      launchArgs: [
        "--chrome --no-chrome --add-dir legacy --plugin-dir legacy",
        "--append-system-prompt legacy --append-system-prompt-file=legacy.md",
        `--settings '{"env":{"SYNTHETIC":"private-value"}}' --unknown=keep`,
      ].join(" "),
      launchOptions,
    });
    expect(launch.additionalDirectories).toEqual(launchOptions.additionalDirectories);
    expect(launch.pluginDirectories).toEqual(launchOptions.pluginDirectories);
    expect(launch.flags).not.toHaveProperty("chrome");
    expect(launch.flags).toMatchObject({
      "no-chrome": null,
      "append-system-prompt": launchOptions.appendSystemPrompt,
      "append-system-prompt-file": launchOptions.appendSystemPromptFile,
      unknown: "keep",
    });
    expect(launch.settingsOverride).toEqual({ kind: "file", value: launchOptions.settingsFile });
    expect(launch.overriddenLegacyFlags).toEqual([
      "--chrome",
      "--no-chrome",
      "--add-dir",
      "--plugin-dir",
      "--append-system-prompt",
      "--append-system-prompt-file",
      "--settings",
    ]);
  });

  it("retains missing and empty legacy values when no typed option overlaps", () => {
    const launch = resolveClaudeLaunchOptions({
      launchArgs: "--add-dir --plugin-dir --append-system-prompt-file= --settings",
    });
    expect(launch.additionalDirectories).toEqual([]);
    expect(launch.pluginDirectories).toEqual([]);
    expect(launch.flags["plugin-dir"]).toBeNull();
    expect(launch.flags["append-system-prompt-file"]).toBe("");
    expect(launch.settingsOverride).toEqual({ kind: "file", value: "" });
    expect(
      resolveClaudeLaunchOptions({ launchArgs: '--append-system-prompt ""' }).flags[
        "append-system-prompt"
      ],
    ).toBe("");
  });

  it("lets explicitly empty typed values clear legacy groups", () => {
    const launch = resolveClaudeLaunchOptions({
      launchArgs: "--add-dir legacy --plugin-dir --append-system-prompt legacy",
      launchOptions: { additionalDirectories: [], pluginDirectories: [], appendSystemPrompt: "" },
    });
    expect(launch.additionalDirectories).toEqual([]);
    expect(launch.pluginDirectories).toEqual([]);
    expect(launch.flags["plugin-dir"]).toBeUndefined();
    expect(launch.flags["append-system-prompt"]).toBe("");
    expect(launch.overriddenLegacyFlags).toEqual([
      "--add-dir",
      "--plugin-dir",
      "--append-system-prompt",
    ]);
  });

  it("resolves typed settings as a literal path and rejects remote evaluation", () => {
    const config = { launchOptions: { settingsFile: "{private path}.json" } };
    expect(resolveClaudeLaunchOptions(config).settingsOverride).toEqual({
      kind: "file",
      value: "{private path}.json",
    });
    expect(classifyClaudeEvaluatorLaunchArgs(config)).toEqual({
      qualified: false,
      detail: "Claude remote request evaluation does not support a configured settings file.",
    });
  });

  it.each(["pin", "ceiling"] as const)(
    "applies managed %s and preserves stored typed settings",
    (rule) => {
      const driver = ProviderDriverKind.make("claudeAgent");
      const instanceId = ProviderInstanceId.make("claude-work");
      const instance = { driver, config: { launchOptions } };
      const stored = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: { [instanceId]: instance },
      };
      const policy = makeManagedProviders(
        rule === "pin" ? { instances: { [driver]: { locked: true, launchArgs: "--chrome" } } } : {},
        rule === "ceiling" ? "approval-required" : undefined,
        "darwin",
      );
      if (policy._tag !== "Valid") throw new Error(policy.reason);
      const effective = policy.providers.applyLimits(stored);
      const config = decodeClaudeSettings(effective.providerInstances[instanceId]?.config);
      const launch = resolveClaudeLaunchOptions(config);
      expect(config.launchOptions).toBeUndefined();
      expect(launch.flags.chrome).toBe(rule === "pin" ? null : undefined);
      expect(launch.settingsOverride).toBeUndefined();
      expect(launch.pluginDirectories).toEqual([]);
      expect(launch.overriddenLegacyFlags).toEqual([]);
      expect(policy.providers.vetWrite(stored, effective)).toEqual({
        _tag: "Allowed",
        settings: stored,
      });
      expect(
        policy.providers.vetWrite(stored, {
          ...effective,
          providerInstances: {
            ...effective.providerInstances,
            [instanceId]: { driver, config: { launchOptions: { chrome: true } } },
          },
        }),
      ).toEqual({
        _tag: "Locked",
        path: `providerInstances.${instanceId}.config.launchOptions`,
      });
    },
  );
});
