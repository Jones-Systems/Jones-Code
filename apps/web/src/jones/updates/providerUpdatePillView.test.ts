import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { collectProviderUpdateCandidates } from "@t3tools/client-runtime/jones/provider-updates";
import { describe, expect, it } from "vite-plus/test";
import { buildProviderUpdateSidebarPillSnapshot } from "./providerUpdatePillView";
import type { ProviderUpdateGroups, ProviderUpdateIssue } from "./providerUpdateObservation";

const mini = EnvironmentId.make("env-mini");
const laptop = EnvironmentId.make("env-laptop");

function makeProvider(
  driver: "claudeAgent" | "codex",
  instanceId: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "2.1.346",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-14T20:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "2.1.346",
      latestVersion: "2.1.347",
      updateCommand: "claude update",
      canUpdate: true,
      checkedAt: "2026-12-14T20:00:00.000Z",
      message: "Update available.",
    },
    ...overrides,
  };
}

function makeGroup(
  environmentId: EnvironmentId,
  label: string,
  providers: ServerProvider[],
): ProviderUpdateGroups[number] {
  const candidates = collectProviderUpdateCandidates(providers);
  return {
    environmentId,
    label,
    isPrimary: environmentId === laptop,
    isSettling: false,
    candidates,
    allCandidates: candidates,
    availableCandidates: candidates,
    providers,
    attempt: undefined,
    canManage: true,
    connected: true,
  };
}

describe("buildProviderUpdateSidebarPillSnapshot", () => {
  it("formats loading state with spinner tone across multiple environments", () => {
    const running = makeProvider("claudeAgent", "claudeAgent", {
      updateState: {
        updateId: "u1",
        status: "running",
        startedAt: "2026-12-14T20:00:00.000Z",
        finishedAt: null,
        message: "Running claude update",
        output: null,
      },
    });
    const pill = buildProviderUpdateSidebarPillSnapshot({
      phase: "installing",
      key: "installing:1",
      activeCount: 2,
      completed: 0,
      completedProviders: [],
      groups: [
        makeGroup(mini, "MJones's Mac mini (2)", [running]),
        makeGroup(laptop, "Malcolm's MacBook Pro", [running]),
      ],
      visibleIssues: [],
      successDismissMs: 3_000,
    });
    expect(pill).toMatchObject({
      phase: "installing",
      tone: "loading",
      title: "Updating Claude",
      dismissible: false,
    });
    expect(pill.description).toContain("MJones's Mac mini (2)");
    expect(pill.description).toContain("Malcolm's MacBook Pro");
  });

  it("formats green success state with version and auto-dismiss duration", () => {
    const pill = buildProviderUpdateSidebarPillSnapshot({
      phase: "success",
      key: "success:1",
      activeCount: 0,
      completed: 1,
      completedProviders: [{ driver: ProviderDriverKind.make("claudeAgent"), version: "2.1.347" }],
      groups: [],
      visibleIssues: [],
      successDismissMs: 3_000,
    });
    expect(pill).toEqual({
      key: "success:1",
      phase: "success",
      tone: "success",
      title: "Claude updated: v2.1.347",
      description: "New sessions will use the updated provider. Click for details.",
      dismissible: false,
      dismissAfterVisibleMs: 3_000,
    });
  });

  it("formats unverified warning and failure error attention states", () => {
    const claudeIssue: ProviderUpdateIssue = {
      key: "k1",
      dismissalPrefix: "k1=",
      latestVersion: "2.1.347",
      environmentId: mini,
      label: "MJones's Mac mini (2)",
      provider: {
        driver: ProviderDriverKind.make("claudeAgent"),
        instanceId: ProviderInstanceId.make("claudeAgent"),
      },
      kind: "unchanged",
      message: "Update command completed, but the provider cannot start.",
    };
    const warningPill = buildProviderUpdateSidebarPillSnapshot({
      phase: "attention",
      key: "attention:1",
      activeCount: 0,
      completed: 0,
      completedProviders: [],
      groups: [],
      visibleIssues: [claudeIssue],
      successDismissMs: 3_000,
    });
    expect(warningPill).toMatchObject({
      tone: "warning",
      title: "Claude update could not be verified",
      dismissible: true,
    });

    const errorPill = buildProviderUpdateSidebarPillSnapshot({
      phase: "attention",
      key: "attention:2",
      activeCount: 0,
      completed: 0,
      completedProviders: [],
      groups: [],
      visibleIssues: [
        claudeIssue,
        {
          ...claudeIssue,
          key: "k2",
          provider: {
            driver: ProviderDriverKind.make("codex"),
            instanceId: ProviderInstanceId.make("codex"),
          },
          kind: "failed",
        },
      ],
      successDismissMs: 3_000,
    });
    expect(errorPill).toMatchObject({
      tone: "error",
      title: "Provider updates need attention",
      dismissible: true,
    });
  });

  it("formats available updates for single and multiple providers", () => {
    const codexGroup = makeGroup(laptop, "Laptop", [makeProvider("codex", "codex")]);
    const single = buildProviderUpdateSidebarPillSnapshot({
      phase: "available",
      key: "avail:1",
      activeCount: 0,
      completed: 0,
      completedProviders: [],
      groups: [codexGroup],
      visibleIssues: [],
      successDismissMs: 3_000,
    });
    expect(single).toMatchObject({
      tone: "available",
      title: "Codex update available",
      dismissible: true,
    });

    const claudeGroup = makeGroup(mini, "Mini", [makeProvider("claudeAgent", "claudeAgent")]);
    const multi = buildProviderUpdateSidebarPillSnapshot({
      phase: "available",
      key: "avail:2",
      activeCount: 0,
      completed: 0,
      completedProviders: [],
      groups: [codexGroup, claudeGroup],
      visibleIssues: [],
      successDismissMs: 3_000,
    });
    expect(multi).toMatchObject({
      tone: "available",
      title: "Provider updates available",
      dismissible: true,
    });
  });
});
