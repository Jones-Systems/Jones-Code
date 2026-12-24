import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  computeDescendantTreeStats,
  formatLinkedSectionHeading,
  resolveEnvironmentEmoji,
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
