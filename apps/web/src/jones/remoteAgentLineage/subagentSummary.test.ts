import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSubagentGroupBreakdown,
  computeDescendantTreeStats,
  formatLinkedSectionHeading,
  resolveEnvironmentEmoji,
  resolveProviderFamilyLabel,
  type ThreadShellLike,
} from "./subagentSummary";

const env = (id: string) => EnvironmentId.make(id);
const tid = (id: string) => ThreadId.make(id);

function shell(input: {
  environmentId: string;
  id: string;
  parentThreadId?: string | null;
  delegatedFrom?: { environmentId: string; threadId: string; title?: string };
  running?: boolean;
}): ThreadShellLike {
  return {
    environmentId: env(input.environmentId),
    source: {
      id: tid(input.id),
      lineage: {
        rootThreadId: tid(input.parentThreadId ?? input.id),
        parentThreadId: input.parentThreadId ? tid(input.parentThreadId) : null,
        relationshipToParent: input.parentThreadId ? "subagent" : null,
        sideChat: false,
      },
      delegatedFrom: input.delegatedFrom
        ? {
            environmentId: env(input.delegatedFrom.environmentId),
            threadId: tid(input.delegatedFrom.threadId),
            title: input.delegatedFrom.title ?? "Parent",
          }
        : undefined,
      status: input.running ? "running" : "idle",
      activityRunStatus: input.running ? "running" : null,
    },
  };
}

describe("resolveEnvironmentEmoji", () => {
  it("maps known personal environments to colorful emojis and unknown to null", () => {
    expect(resolveEnvironmentEmoji("Laptop", "laptop")).toBe("🏡");
    expect(resolveEnvironmentEmoji("VPS", "cloud")).toBe("🧠");
    expect(resolveEnvironmentEmoji("Test Server", "linux")).toBe("🤖");
    expect(resolveEnvironmentEmoji("MJones's Mac mini (2)", "mac-mini")).toBe("🍎");
    expect(resolveEnvironmentEmoji("Custom Server", "server")).toBeNull();
  });
});

describe("resolveProviderFamilyLabel", () => {
  it("resolves registered provider drivers to their family display names", () => {
    expect(resolveProviderFamilyLabel("codex")).toBe("Codex");
    expect(resolveProviderFamilyLabel("claudeAgent")).toBe("Claude");
    expect(resolveProviderFamilyLabel("antigravity")).toBe("Antigravity");
    expect(resolveProviderFamilyLabel(undefined, "Custom Bot")).toBe("Custom Bot");
  });
});

describe("computeDescendantTreeStats", () => {
  it("walks local and cross-environment delegated descendants and counts active agents per machine", () => {
    const allShells: ThreadShellLike[] = [
      // 2 direct subagents on VPS (both running)
      shell({ environmentId: "vps", id: "vps-1", running: true }),
      shell({ environmentId: "vps", id: "vps-2", running: true }),
      // vps-1 spawned 2 local subagents on VPS (1 running, 1 done)
      shell({ environmentId: "vps", id: "vps-1a", parentThreadId: "vps-1", running: true }),
      shell({ environmentId: "vps", id: "vps-1b", parentThreadId: "vps-1", running: false }),
      // vps-2 delegated 1 subagent onto Mac mini (running)
      shell({
        environmentId: "mini",
        id: "mini-1",
        delegatedFrom: { environmentId: "vps", threadId: "vps-2" },
        running: true,
      }),
      // Unrelated thread on VPS (must not be counted)
      shell({ environmentId: "vps", id: "unrelated", running: true }),
    ];

    const stats = computeDescendantTreeStats(
      [scopeThreadRef(env("vps"), tid("vps-1")), scopeThreadRef(env("vps"), tid("vps-2"))],
      allShells,
    );

    expect(stats.treeRunningCount).toBe(4);
    expect(stats.nestedRunningCount).toBe(2);
    expect(stats.totalSpawnedCount).toBe(5);
    expect(stats.nestedSpawnedCount).toBe(3);
    expect(stats.activeByEnvironment.get(env("vps"))).toBe(3);
    expect(stats.nestedActiveByEnvironment.get(env("vps"))).toBe(1);
    expect(stats.activeByEnvironment.get(env("mini"))).toBe(1);
    expect(stats.nestedActiveByEnvironment.get(env("mini"))).toBe(1);
  });

  it("handles cycles safely without infinite loops", () => {
    const allShells: ThreadShellLike[] = [
      shell({ environmentId: "vps", id: "a", parentThreadId: "b", running: true }),
      shell({ environmentId: "vps", id: "b", parentThreadId: "a", running: true }),
    ];
    const stats = computeDescendantTreeStats([scopeThreadRef(env("vps"), tid("a"))], allShells);
    expect(stats.totalSpawnedCount).toBe(2);
    expect(stats.treeRunningCount).toBe(2);
    expect(stats.nestedRunningCount).toBe(1);
  });
});

describe("buildSubagentGroupBreakdown", () => {
  it("groups subagents by environment with provider counts and optional descendant active totals", () => {
    const allShells: ThreadShellLike[] = [
      shell({ environmentId: "vps", id: "v1", running: true }),
      shell({ environmentId: "vps", id: "v2", running: true }),
      shell({ environmentId: "vps", id: "v1-c1", parentThreadId: "v1", running: true }),
      shell({ environmentId: "vps", id: "v1-c2", parentThreadId: "v1", running: true }),
      shell({ environmentId: "laptop", id: "l1", running: true }),
    ];

    const stats = computeDescendantTreeStats(
      [
        scopeThreadRef(env("vps"), tid("v1")),
        scopeThreadRef(env("vps"), tid("v2")),
        scopeThreadRef(env("laptop"), tid("l1")),
      ],
      allShells,
    );

    const breakdown = buildSubagentGroupBreakdown(
      [
        {
          environmentId: env("vps"),
          environmentLabel: "VPS",
          machineKind: "cloud",
          providerLabel: "Codex",
          status: "running",
        },
        {
          environmentId: env("vps"),
          environmentLabel: "VPS",
          machineKind: "cloud",
          providerLabel: "Claude",
          status: "running",
        },
        {
          environmentId: env("laptop"),
          environmentLabel: "Laptop",
          machineKind: "laptop",
          providerLabel: "Antigravity",
          status: "running",
        },
      ],
      stats,
    );

    expect(breakdown.totalDescendantActive).toBe(5);
    expect(breakdown.environments).toHaveLength(2);
    expect(breakdown.environments[0]).toMatchObject({
      label: "VPS",
      emoji: "🧠",
      directCount: 2,
      descendantActiveTotal: 4,
      workingCount: 2,
      providers: [
        { label: "Claude", count: 1 },
        { label: "Codex", count: 1 },
      ],
    });
    expect(breakdown.environments[1]).toMatchObject({
      label: "Laptop",
      emoji: "🏡",
      directCount: 1,
      descendantActiveTotal: null,
      workingCount: 1,
      providers: [{ label: "Antigravity", count: 1 }],
    });
  });
});

describe("formatLinkedSectionHeading", () => {
  it("formats running, nested tree running, and total spawned counts cleanly", () => {
    expect(
      formatLinkedSectionHeading({
        runningCount: 3,
        treeRunningCount: 18,
        count: 13,
        totalSpawnedCount: 24,
      }),
    ).toBe("Linked · 3 running (18) · 24");

    expect(
      formatLinkedSectionHeading({
        runningCount: 3,
        treeRunningCount: 3,
        count: 13,
        totalSpawnedCount: 13,
      }),
    ).toBe("Linked · 3 running · 13");

    expect(
      formatLinkedSectionHeading({
        runningCount: 0,
        count: 13,
      }),
    ).toBe("Linked · 13");

    expect(
      formatLinkedSectionHeading({
        runningCount: 0,
        count: 1,
        incomplete: true,
      }),
    ).toBe("Linked · 1+");
  });
});
