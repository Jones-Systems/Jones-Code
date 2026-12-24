import { shellAttentionInput } from "@t3tools/shared/jones/threadAttention";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";

/**
 * Live agent work on one machine, read from its thread shells. Every agent there is one thread:
 * provider-native subagents and `delegate_task` children have child threads, and a task delegated
 * from another machine runs as a thread on the machine doing the work. Counting threads per
 * machine therefore counts each agent once, on the machine running it.
 */
export interface RunningAgentCounts {
  /** Conversations the owner started, running now. */
  readonly agents: number;
  /** Subagents, delegated tasks and workflow steps, running now. */
  readonly subagents: number;
  /** Agents stopped on an approval or question for the owner; not counted as running. */
  readonly needsInput: number;
  /** Runs admitted but not started yet; not counted as running. */
  readonly queued: number;
}

export const NO_RUNNING_AGENTS: RunningAgentCounts = Object.freeze({
  agents: 0,
  subagents: 0,
  needsInput: 0,
  queued: 0,
});

const RUNNING_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

function isSubagentThread(thread: OrchestrationV2ThreadShell): boolean {
  return (
    thread.lineage.relationshipToParent === "subagent" ||
    thread.lineage.workflowStep === true ||
    thread.delegatedFrom != null
  );
}

export function countRunningAgents(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): RunningAgentCounts {
  let agents = 0;
  let subagents = 0;
  let needsInput = 0;
  let queued = 0;
  for (const thread of threads) {
    if (thread.deletedAt !== null) continue;
    // The same runtime reading the sidebar's working indicators use.
    const attention = shellAttentionInput(thread);
    const status = attention.runtime?.status;
    if (status === "queued") {
      queued += 1;
    } else if (status !== undefined && RUNNING_STATUSES.has(status)) {
      if (attention.hasPendingApprovals || attention.hasPendingUserInput) needsInput += 1;
      else if (isSubagentThread(thread)) subagents += 1;
      else agents += 1;
    }
  }
  if (agents === 0 && subagents === 0 && needsInput === 0 && queued === 0) {
    return NO_RUNNING_AGENTS;
  }
  return { agents, subagents, needsInput, queued };
}

export function sameRunningAgentCounts(a: RunningAgentCounts, b: RunningAgentCounts): boolean {
  return (
    a.agents === b.agents &&
    a.subagents === b.subagents &&
    a.needsInput === b.needsInput &&
    a.queued === b.queued
  );
}

export function runningTotal(counts: RunningAgentCounts): number {
  return counts.agents + counts.subagents;
}

export interface MachineRunningAgentsInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machineKind: EnvironmentMachineKind | null | undefined;
  /** `false`: the owner turned this connection off, so a missing count is expected. */
  readonly enabled: boolean;
  /** `null`: the machine's threads are not live here, so its count is unknown. */
  readonly counts: RunningAgentCounts | null;
}

export interface RunningAgentsSummary {
  /** Agents running on the machines whose counts are known. */
  readonly total: number;
  readonly needsInput: number;
  readonly queued: number;
  readonly machines: ReadonlyArray<MachineRunningAgentsInput>;
  readonly knownMachineCount: number;
  /** Enabled machines whose threads are not live here, so the total may leave agents out. */
  readonly unknownMachineCount: number;
}

/**
 * Adds up machines whose counts are known. A machine without a live thread list is reported as
 * unknown rather than as zero: a cached list can still show runs that have since ended.
 */
export function summarizeRunningAgents(
  machines: ReadonlyArray<MachineRunningAgentsInput>,
): RunningAgentsSummary {
  let total = 0;
  let needsInput = 0;
  let queued = 0;
  let knownMachineCount = 0;
  let unknownMachineCount = 0;
  for (const machine of machines) {
    if (machine.counts === null) {
      if (machine.enabled) unknownMachineCount += 1;
      continue;
    }
    knownMachineCount += 1;
    total += runningTotal(machine.counts);
    needsInput += machine.counts.needsInput;
    queued += machine.counts.queued;
  }
  return {
    total,
    needsInput,
    queued,
    machines,
    knownMachineCount,
    unknownMachineCount,
  };
}
