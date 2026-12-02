import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { getProviderClient } from "@t3tools/client-runtime/provider-clients";
import { msg } from "gt-react";
import {
  isOrchestrationV2WorkActive,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItemStatus,
  type ProviderDriverKind,
  type ScopedThreadRef,
} from "@t3tools/contracts";

import { resolveMachineIdentity } from "./model";

export type ThreadShellLike = {
  readonly environmentId: EnvironmentId;
  readonly source: Pick<
    OrchestrationV2ThreadShell,
    "id" | "lineage" | "delegatedFrom" | "status" | "activityRunStatus"
  >;
};

export function resolveEnvironmentEmoji(
  label: string | null | undefined,
  kind?: EnvironmentMachineKind | null,
): string | null {
  const machine = resolveMachineIdentity(label, kind);
  return { vps: "🧠", test: "🤖", laptop: "🏡", mini: "🍎", unknown: null }[machine.identity];
}

export function resolveProviderFamilyLabel(
  driver: ProviderDriverKind | string | null | undefined,
  fallbackDisplayName?: string | null,
): string {
  const registered = getProviderClient(driver)?.label;
  if (registered) return registered;
  const trimmedFallback = fallbackDisplayName?.trim();
  if (trimmedFallback) return trimmedFallback;
  const trimmedDriver = typeof driver === "string" ? driver.trim() : "";
  return trimmedDriver || msg("Agent");
}

function isShellRunning(shell: ThreadShellLike["source"]): boolean {
  return shell.activityRunStatus != null || shell.status === "running" || shell.status === "queued";
}

export interface DescendantTreeStats {
  /** Total active threads across roots + all nested descendants. */
  readonly treeRunningCount: number;
  /** Active threads strictly among nested descendants (excluding the roots themselves). */
  readonly nestedRunningCount: number;
  /** Total unique threads across roots + all nested descendants. */
  readonly totalSpawnedCount: number;
  /** Nested descendant count strictly below the roots. */
  readonly nestedSpawnedCount: number;
  /** Total active threads (roots + descendants) per environment. */
  readonly activeByEnvironment: ReadonlyMap<EnvironmentId, number>;
  /** Nested-only active threads per environment (excluding the roots). */
  readonly nestedActiveByEnvironment: ReadonlyMap<EnvironmentId, number>;
  /** Total threads (roots + descendants) per environment. */
  readonly totalByEnvironment: ReadonlyMap<EnvironmentId, number>;
  /** Nested-only threads per environment (excluding the roots). */
  readonly nestedTotalByEnvironment: ReadonlyMap<EnvironmentId, number>;
}

/**
 * Walks the in-memory descendant tree starting from `roots` across all connected
 * environment thread shells, following both same-environment subagent lineage and
 * cross-environment `delegatedFrom` links.
 */
export function computeDescendantTreeStats(
  roots: ReadonlyArray<ScopedThreadRef>,
  allShells: ReadonlyArray<ThreadShellLike> | null | undefined,
): DescendantTreeStats {
  const activeByEnvironment = new Map<EnvironmentId, number>();
  const nestedActiveByEnvironment = new Map<EnvironmentId, number>();
  const totalByEnvironment = new Map<EnvironmentId, number>();
  const nestedTotalByEnvironment = new Map<EnvironmentId, number>();

  if (roots.length === 0 || !Array.isArray(allShells)) {
    return {
      treeRunningCount: 0,
      nestedRunningCount: 0,
      totalSpawnedCount: 0,
      nestedSpawnedCount: 0,
      activeByEnvironment,
      nestedActiveByEnvironment,
      totalByEnvironment,
      nestedTotalByEnvironment,
    };
  }

  const shellByKey = new Map<string, ThreadShellLike>();
  const childrenByParentKey = new Map<string, ThreadShellLike[]>();

  const addChild = (parentKey: string, child: ThreadShellLike) => {
    const existing = childrenByParentKey.get(parentKey);
    if (existing) {
      existing.push(child);
    } else {
      childrenByParentKey.set(parentKey, [child]);
    }
  };

  for (const shell of allShells) {
    const key = scopedThreadKey(scopeThreadRef(shell.environmentId, shell.source.id));
    shellByKey.set(key, shell);

    if (
      shell.source.lineage.relationshipToParent === "subagent" &&
      shell.source.lineage.parentThreadId !== null
    ) {
      const parentKey = scopedThreadKey(
        scopeThreadRef(shell.environmentId, shell.source.lineage.parentThreadId),
      );
      addChild(parentKey, shell);
    }

    if (shell.source.delegatedFrom != null) {
      const parentKey = scopedThreadKey(
        scopeThreadRef(
          shell.source.delegatedFrom.environmentId,
          shell.source.delegatedFrom.threadId,
        ),
      );
      addChild(parentKey, shell);
    }
  }

  const visited = new Set<string>();
  const queue: Array<{
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly nested: boolean;
  }> = [];

  for (const root of roots) {
    const key = scopedThreadKey(root);
    if (visited.has(key)) continue;
    visited.add(key);
    queue.push({ key, environmentId: root.environmentId, nested: false });
  }

  let treeRunningCount = 0;
  let nestedRunningCount = 0;
  let totalSpawnedCount = 0;
  let nestedSpawnedCount = 0;

  for (let i = 0; i < queue.length; i += 1) {
    const node = queue[i]!;
    const shell = shellByKey.get(node.key);
    totalSpawnedCount += 1;
    totalByEnvironment.set(
      node.environmentId,
      (totalByEnvironment.get(node.environmentId) ?? 0) + 1,
    );
    if (node.nested) {
      nestedSpawnedCount += 1;
      nestedTotalByEnvironment.set(
        node.environmentId,
        (nestedTotalByEnvironment.get(node.environmentId) ?? 0) + 1,
      );
    }

    if (shell && isShellRunning(shell.source)) {
      treeRunningCount += 1;
      activeByEnvironment.set(
        node.environmentId,
        (activeByEnvironment.get(node.environmentId) ?? 0) + 1,
      );
      if (node.nested) {
        nestedRunningCount += 1;
        nestedActiveByEnvironment.set(
          node.environmentId,
          (nestedActiveByEnvironment.get(node.environmentId) ?? 0) + 1,
        );
      }
    }

    const children = childrenByParentKey.get(node.key);
    if (!children) continue;
    for (const child of children) {
      const childRef = scopeThreadRef(child.environmentId, child.source.id);
      const childKey = scopedThreadKey(childRef);
      if (visited.has(childKey)) continue;
      visited.add(childKey);
      queue.push({ key: childKey, environmentId: child.environmentId, nested: true });
    }
  }

  return {
    treeRunningCount,
    nestedRunningCount,
    totalSpawnedCount,
    nestedSpawnedCount,
    activeByEnvironment,
    nestedActiveByEnvironment,
    totalByEnvironment,
    nestedTotalByEnvironment,
  };
}

export interface SubagentGroupMemberInfo {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly machineLabel?: string | null | undefined;
  readonly machineKind?: EnvironmentMachineKind | null | undefined;
  readonly providerLabel: string;
  readonly status: OrchestrationV2TurnItemStatus;
}

export interface SubagentEnvironmentProviderCount {
  readonly label: string;
  readonly count: number;
}

export interface SubagentEnvironmentBreakdown {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly emoji: string | null;
  readonly machineKind: EnvironmentMachineKind;
  readonly directCount: number;
  /**
   * Total active agents on this environment across direct + nested descendants.
   * Only populated when nested descendants are actively running on this environment.
   */
  readonly descendantActiveTotal: number | null;
  readonly workingCount: number;
  readonly doneCount: number;
  readonly failedCount: number;
  readonly providers: ReadonlyArray<SubagentEnvironmentProviderCount>;
}

export interface SubagentGroupBreakdown {
  readonly environments: ReadonlyArray<SubagentEnvironmentBreakdown>;
  /** Total active agents across direct + nested descendants when nested agents are active. */
  readonly totalDescendantActive: number | null;
}

export function buildSubagentGroupBreakdown(
  members: ReadonlyArray<SubagentGroupMemberInfo>,
  descendantStats?: DescendantTreeStats | null,
): SubagentGroupBreakdown {
  const buckets = new Map<
    EnvironmentId,
    {
      environmentId: EnvironmentId;
      label: string;
      emoji: string | null;
      machineKind: EnvironmentMachineKind;
      directCount: number;
      workingCount: number;
      doneCount: number;
      failedCount: number;
      providers: Map<string, number>;
    }
  >();

  let directWorkingTotal = 0;

  for (const member of members) {
    const identityLabel = member.machineLabel ?? member.environmentLabel;
    const machine = resolveMachineIdentity(identityLabel, member.machineKind);
    const emoji = resolveEnvironmentEmoji(identityLabel, member.machineKind);
    let bucket = buckets.get(member.environmentId);
    if (!bucket) {
      bucket = {
        environmentId: member.environmentId,
        label: member.environmentLabel || machine.shortLabel,
        emoji,
        machineKind: machine.kind,
        directCount: 0,
        workingCount: 0,
        doneCount: 0,
        failedCount: 0,
        providers: new Map(),
      };
      buckets.set(member.environmentId, bucket);
    }

    bucket.directCount += 1;
    if (isOrchestrationV2WorkActive(member.status)) {
      bucket.workingCount += 1;
      directWorkingTotal += 1;
    } else if (member.status === "failed") {
      bucket.failedCount += 1;
    } else {
      bucket.doneCount += 1;
    }

    bucket.providers.set(
      member.providerLabel,
      (bucket.providers.get(member.providerLabel) ?? 0) + 1,
    );
  }

  const environments: SubagentEnvironmentBreakdown[] = [...buckets.values()]
    .map((bucket) => {
      const nestedActive =
        descendantStats?.nestedActiveByEnvironment.get(bucket.environmentId) ?? 0;
      const totalActive =
        nestedActive > 0
          ? Math.max(
              bucket.workingCount + nestedActive,
              descendantStats?.activeByEnvironment.get(bucket.environmentId) ?? 0,
            )
          : null;

      const providers = [...bucket.providers.entries()]
        .map(([label, count]) => ({ label, count }))
        .toSorted((a, b) => b.count - a.count || a.label.localeCompare(b.label));

      return {
        environmentId: bucket.environmentId,
        label: bucket.label,
        emoji: bucket.emoji,
        machineKind: bucket.machineKind,
        directCount: bucket.directCount,
        descendantActiveTotal: totalActive,
        workingCount: bucket.workingCount,
        doneCount: bucket.doneCount,
        failedCount: bucket.failedCount,
        providers,
      };
    })
    .toSorted(
      (a, b) =>
        b.directCount - a.directCount ||
        b.workingCount - a.workingCount ||
        a.label.localeCompare(b.label),
    );

  const nestedRunning = descendantStats?.nestedRunningCount ?? 0;
  const totalDescendantActive =
    nestedRunning > 0
      ? Math.max(directWorkingTotal + nestedRunning, descendantStats?.treeRunningCount ?? 0)
      : null;

  return {
    environments,
    totalDescendantActive,
  };
}

export function formatLinkedSectionHeading(input: {
  readonly runningCount: number;
  readonly treeRunningCount?: number | undefined;
  readonly count: number;
  readonly totalSpawnedCount?: number | undefined;
  readonly incomplete?: boolean | undefined;
}): string {
  const directRunning = Math.max(0, input.runningCount);
  const treeRunning = Math.max(directRunning, input.treeRunningCount ?? directRunning);
  const totalCount = Math.max(input.count, input.totalSpawnedCount ?? input.count);
  const suffix = input.incomplete ? "+" : "";

  const linkedLabel = msg("Linked");
  const runningLabel = msg("running");
  if (directRunning > 0 || treeRunning > 0) {
    const nestedPart = treeRunning > directRunning ? ` (${treeRunning})` : "";
    return `${linkedLabel} · ${directRunning} ${runningLabel}${nestedPart} · ${totalCount}${suffix}`;
  }

  return `${linkedLabel} · ${totalCount}${suffix}`;
}
