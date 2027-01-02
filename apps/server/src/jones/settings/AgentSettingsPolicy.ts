import {
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectSettingsOverrides,
  type ServerSettings,
} from "@t3tools/contracts/settings";

type Access = "read_write" | "read_only" | "excluded";

/**
 * A new Jones setting is `read_write`, so the CLI and agents can change it. Any other access for
 * one needs M Jones's answer first: see "Settings ship with CLI access" in AGENTS.md. A new
 * upstream setting requires an explicit owner decision before agents can access it.
 */
export const agentSettingsPolicy = {
  addProjectBaseDirectory: "read_write",
  agentFeedback: "read_write",
  autoResumeLimitedThreads: "read_write",
  autoUpdateProviders: "read_write",
  automaticGitFetchInterval: "read_write",
  backgroundActivity: "read_write",
  backgroundActivityProfile: "read_write",
  // Upstream beta added by the 597f909ce78f sync; agent access awaits an owner decision.
  backgroundCompactionEnabled: "excluded",
  branchNameInstructions: "read_write",
  branchNamePrefix: "read_write",
  branchNamingMode: "read_write",
  cloudSpeechCredentials: "excluded",
  // Agents must not approve their own Codex MCP tool calls.
  codexMcpToolApprovals: "excluded",
  compactIdleThreads: "read_write",
  continueThreadsAfterServerUpdate: "read_write",
  defaultAppearance: "read_write",
  defaultAppearanceSetAt: "excluded",
  defaultAutoPull: "read_write",
  defaultModelSelection: "read_write",
  defaultProjectScripts: "read_only",
  defaultRuntimeMode: "read_only",
  // Upstream setting added by the 8f712c20 sync; agent access awaits an owner decision.
  defaultSidebarRowLayout: "excluded",
  defaultSidebarRowLayoutSetAt: "excluded",
  defaultTheme: "read_write",
  defaultThemeSetAt: "excluded",
  defaultThreadEnvMode: "read_write",
  // Deletes saved tool output for good; agent access awaits an owner decision.
  deleteOldToolCalls: "excluded",
  deviceDisplayName: "read_write",
  deviceHosts: "read_write",
  deviceOnboardingCompleted: "excluded",
  disabledAgentMcpServers: "read_write",
  disabledSkills: "read_write",
  dismissedMcpSignIns: "read_write",
  dispatcherDefaultModelSelection: "read_write",
  eagerMcpServers: "excluded",
  easDeviceHosts: "read_write",
  enableAgentBrowserAccess: "read_write",
  enableAgentDecisionSnapshotAccess: "read_write",
  enableAgentDeviceAccess: "read_write",
  enableDeviceSupport: "read_write",
  enablePreviewTunnel: "excluded",
  enableProviderUpdateChecks: "read_write",
  environmentIcon: "read_write",
  environmentName: "read_write",
  errorDesk: "read_write",
  fallbackModelSelection: "read_write",
  fastWorktreeCheckout: "read_write",
  favorites: "read_write",
  ghqCloneLayout: "read_write",
  githubStarPromptDismissed: "excluded",
  guestSharingEnabled: "excluded",
  hiddenThreadTags: "read_write",
  hideTaggedThreads: "read_write",
  idleCompaction: "read_write",
  keepAwakeWhileAgentsWork: "read_write",
  mcpServers: "excluded",
  newWorktreesStartFromOrigin: "read_write",
  observability: "read_only",
  offeredSourceControlProviders: "read_write",
  previousWorktreesDirectories: "excluded",
  projectAgentBrowserAccessOverrides: "read_write",
  projectAutoPullOverrides: "read_write",
  projectScriptOverrides: "read_only",
  projectSettingsFolded: "excluded",
  projectSettingsOverrides: "read_write",
  promptSuggestionsEnabled: "read_write",
  providerDisplayNamesMigrated: "excluded",
  providerHealthRefreshInterval: "read_write",
  providerInstances: "read_write",
  providerModelPreferences: "read_write",
  pullRequestMergeMethod: "read_write",
  removeAgentCreditsOnMerge: "read_write",
  requireConnectDeviceApproval: "excluded",
  responseStreamingMode: "read_write",
  reviewGuideInstructions: "read_write",
  reviewGuideModelSelection: "read_write",
  reviewGuidesEnabled: "read_write",
  secretProviders: "excluded",
  // The owner chooses which browser holds their sign-ins.
  serverBrowserUseInstalledChrome: "read_only",
  sidebarAutoSettleAfterDays: "read_write",
  sidebarAutoSettleKeepPullRequests: "read_write",
  sidebarAutoSettleOnMerge: "read_write",
  sidebarButtons: "read_write",
  simlockDeviceHosts: "read_write",
  snoozeLimitedThreads: "read_write",
  snoozePresets: "read_write",
  sourceControlHosts: "excluded",
  sourceControlWriterModelSelection: "read_write",
  sourceControlWritingStyle: "read_write",
  speechAcceleration: "read_write",
  speechModelId: "read_write",
  speechModelUnloadTimeout: "read_write",
  speechPostProcessingModelSelection: "read_write",
  speechProjectCustomWords: "read_write",
  storageCleanup: "read_only",
  // The owner's telemetry choice; it is set through `server.setTelemetryTier`, which checks locks.
  telemetryTier: "excluded",
  telemetryTierUpdatedAt: "excluded",
  textGenerationModelSelection: "read_write",
  textGenerators: "read_write",
  threadGroupsEnabled: "read_write",
  threadTitleInstructions: "read_write",
  unattendedUpdates: "read_write",
  usageHistoryRetentionDays: "read_write",
  usageLimitSources: "excluded",
  usageModelAliases: "read_write",
  usageModelFilter: "read_write",
  usagePriceOverrides: "read_write",
  workModeEnabled: "read_write",
  workflowSkippedRunsKept: "read_write",
  workflowsEnabled: "read_write",
  workstreamAutoRouteEnabled: "read_write",
  workstreamAutoRouteExcludedIds: "read_write",
  worktreeAllocation: "read_write",
  worktreeCleanup: "read_only",
  worktreeSubmodules: "read_write",
  worktreesDirectory: "read_write",
} as const satisfies Record<keyof ServerSettings, Access>;

const projectKeys = [
  ...PROJECT_SCOPED_SERVER_SETTING_KEYS,
  "repoFreshnessCadenceSeconds",
  "providerInstances",
] as const satisfies ReadonlyArray<keyof ProjectSettingsOverrides>;
const projectPolicy = new Set<string>(projectKeys);

export const isProjectSetting = (key: string): key is keyof ProjectSettingsOverrides =>
  projectPolicy.has(key);

export function settingAccess(key: string, project: boolean): Access | undefined {
  if (project && key === "repoFreshnessCadenceSeconds") return "read_write";
  if (Object.hasOwn(agentSettingsPolicy, key))
    return agentSettingsPolicy[key as keyof ServerSettings];
  return undefined;
}
