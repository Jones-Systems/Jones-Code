import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind, ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  resolveMachineIdentity as resolveDeviceIdentity,
} from "@t3tools/contracts/jones/devicePresentation";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  isParentThreadRelationship,
  type ThreadRelationshipWalkRow,
} from "@t3tools/client-runtime/state/thread-relationships";
import { isPreferredRemoteSubagent } from "@t3tools/client-runtime/state/thread-subagents";

import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";

export function isClientLocalMachine(
  target: ConnectionTarget | undefined,
  desktop: boolean,
): boolean {
  return (
    desktop &&
    (target?._tag === "PrimaryConnectionTarget" ||
      (target !== undefined && isDesktopLocalConnectionTarget(target)))
  );
}

export function resolveMachineIdentity(
  label: string | null | undefined,
  kind?: EnvironmentMachineKind | null,
) {
  const machine = resolveDeviceIdentity(label, kind);
  if (machine.identity !== "unknown") return machine;

  // macOS can advertise a possessive hardware name and add a numeric collision suffix.
  const hardwareName = machine.label
    .toLowerCase()
    .replace(/^.+['’]s /, "")
    .replace(/ \(\d+\)$/, "");
  if (hardwareName === "mac mini") return resolveDeviceIdentity(label, "mac-mini");
  if (/^macbook(?: air| pro)?$/.test(hardwareName)) return resolveDeviceIdentity(label, "laptop");
  return machine;
}

export type ParentSource = {
  readonly lineage: OrchestrationV2ThreadShell["lineage"];
  readonly delegatedFrom?: OrchestrationV2ThreadShell["delegatedFrom"] | null;
  readonly linkOrigin?: OrchestrationV2ThreadShell["linkOrigin"] | null;
};

export function resolveParentRef(
  environmentId: EnvironmentId,
  thread: ParentSource | null | undefined,
): { ref: ScopedThreadRef; remote: boolean; fallbackTitle: string; fallbackLabel: string } | null {
  if (thread?.lineage.relationshipToParent === "subagent" && thread.lineage.parentThreadId) {
    return {
      ref: scopeThreadRef(environmentId, thread.lineage.parentThreadId),
      remote: false,
      fallbackTitle: "Parent thread",
      fallbackLabel: "",
    };
  }
  const delegated = thread?.delegatedFrom;
  return delegated
    ? {
        ref: scopeThreadRef(delegated.environmentId, delegated.threadId),
        remote: true,
        fallbackTitle: delegated.title,
        fallbackLabel: thread?.linkOrigin?.label ?? "",
      }
    : null;
}

export type RemoteAgent = OrchestrationV2Subagent & {
  readonly remoteChild: OrchestrationV2RemoteTaskChild;
};
export type LineageRow =
  | {
      readonly kind: "local";
      readonly row: ThreadRelationshipWalkRow;
      readonly status: string | null;
    }
  | { readonly kind: "remote"; readonly agent: RemoteAgent; readonly status: string };

export const isPreviousAgent = (status: string | null) =>
  ["completed", "failed", "error", "cancelled", "interrupted", "idle"].includes(status ?? "");

export function groupLineageRows(
  local: readonly ThreadRelationshipWalkRow[],
  agents: readonly OrchestrationV2Subagent[],
  threadId: ThreadId,
) {
  // Each follow-up sent to a linked thread is its own task; the thread gets one row, like local ones.
  const remoteByChild = new Map<string, RemoteAgent>();
  for (const agent of agents) {
    if (agent.remoteChild === undefined) continue;
    const remote = agent as RemoteAgent;
    const key = `${remote.remoteChild.environmentId}\u0000${remote.remoteChild.threadId}`;
    const current = remoteByChild.get(key);
    if (current === undefined || isPreferredRemoteSubagent(remote, current)) {
      remoteByChild.set(key, remote);
    }
  }
  const rows: LineageRow[] = [
    ...local.map((row): LineageRow => ({ kind: "local", row, status: row.edge.status ?? null })),
    ...[...remoteByChild.values()].map((agent): LineageRow => ({
      kind: "remote",
      agent,
      status: agent.status,
    })),
  ];
  const related: LineageRow[] = [],
    active: LineageRow[] = [],
    previous: LineageRow[] = [];
  for (const row of rows) {
    if (
      row.kind === "local" &&
      (row.row.edge.kind !== "subagent" || isParentThreadRelationship(row.row.edge, threadId))
    )
      related.push(row);
    else if (isPreviousAgent(row.status)) previous.push(row);
    else active.push(row);
  }
  // Attached tasks already have one endpoint row, even after a retry or reconnect.
  const unattached = agents.filter(
    (agent) => agent.childThreadId === null && agent.remoteChild === undefined,
  );
  const pending = ({ status }: { readonly status: string | null }) =>
    status === "pending" || status === "starting" || status === "queued";
  const running = ({ status }: { readonly status: string | null }) => status === "running";
  const runningCount = active.filter(running).length + unattached.filter(running).length;
  const pendingCount = active.filter(pending).length + unattached.filter(pending).length;
  const unattachedCount = unattached.filter((agent) => pending(agent) || running(agent)).length;
  return { related, active, previous, runningCount, pendingCount, unattachedCount };
}
