import {
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  ProjectSettingsOverrides,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";
import { agentSettingsPolicy, isProjectSetting } from "./AgentSettingsPolicy.ts";

it("explicitly classifies all 112 server fields and requires a patch schema for every writable field", () => {
  expect(Object.keys(agentSettingsPolicy).sort()).toEqual(
    Object.keys(ServerSettings.fields).sort(),
  );
  const entries = Object.entries(agentSettingsPolicy);
  expect(entries.filter(([, access]) => access === "read_write")).toHaveLength(82);
  expect(entries.filter(([, access]) => access === "read_only").map(([key]) => key)).toEqual([
    "defaultProjectScripts",
    "defaultRuntimeMode",
    "observability",
    "projectScriptOverrides",
    // Which browser program a computer runs stays with its owner.
    "serverBrowserUseInstalledChrome",
    "storageCleanup",
    "worktreeCleanup",
  ]);
  expect(entries.filter(([, access]) => access === "excluded").map(([key]) => key)).toEqual([
    "backgroundCompactionEnabled",
    "cloudSpeechCredentials",
    // Agents must not approve their own Codex MCP tool calls.
    "codexMcpToolApprovals",
    "defaultAppearanceSetAt",
    // Upstream 8f712c20 settings; agent access awaits an owner decision.
    "defaultSidebarRowLayout",
    "defaultSidebarRowLayoutSetAt",
    "defaultThemeSetAt",
    // Deletes saved tool output for good; agent access awaits an owner decision.
    "deleteOldToolCalls",
    "deviceOnboardingCompleted",
    // MCP server configuration stays with the owner, like the servers themselves.
    "eagerMcpServers",
    "enablePreviewTunnel",
    "githubStarPromptDismissed",
    "guestSharingEnabled",
    "mcpServers",
    "previousWorktreesDirectories",
    "projectSettingsFolded",
    "providerDisplayNamesMigrated",
    "requireConnectDeviceApproval",
    "secretProviders",
    "sourceControlHosts",
    // The owner's telemetry choice.
    "telemetryTier",
    "telemetryTierUpdatedAt",
    "usageLimitSources",
  ]);
  for (const [key, access] of entries) {
    if (access === "read_write") expect(ServerSettingsPatch.fields).toHaveProperty(key);
  }
});

it("classifies all existing project override fields without treating them as new environment keys", () => {
  expect(Object.keys(ProjectSettingsOverrides.fields).filter(isProjectSetting).sort()).toEqual(
    [
      ...PROJECT_SCOPED_SERVER_SETTING_KEYS,
      "providerInstances",
      "repoFreshnessCadenceSeconds",
    ].sort(),
  );
  expect(isProjectSetting("constructor")).toBe(false);
  expect(isProjectSetting("workflowsEnabled")).toBe(false);
});
