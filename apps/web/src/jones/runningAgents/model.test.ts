import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  countRunningAgents,
  NO_RUNNING_AGENTS,
  summarizeRunningAgents,
  type MachineRunningAgentsInput,
} from "./model";

const now = DateTime.makeUnsafe("2026-12-01T12:00:00.000Z");
const providerInstanceId = ProviderInstanceId.make("claude");
const parentId = ThreadId.make("parent");

function shell(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId: ProjectId.make("project"),
    title: id,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function running(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const runId = RunId.make(`run-${id}`);
  return shell(id, { latestRunId: runId, activeRunId: runId, status: "running", ...overrides });
}

const subagentLineage = {
  rootThreadId: parentId,
  parentThreadId: parentId,
  relationshipToParent: "subagent" as const,
};

describe("countRunningAgents", () => {
  it("counts each running thread once, as an agent or a subagent", () => {
    const counts = countRunningAgents([
      running("parent", { status: "waiting" }),
      running("native-subagent", { lineage: subagentLineage, creationSource: "provider" }),
      running("delegate-task-child", { lineage: subagentLineage, creationSource: "mcp" }),
      running("from-another-machine", {
        delegatedFrom: {
          environmentId: EnvironmentId.make("laptop"),
          threadId: ThreadId.make("origin"),
          title: "Origin",
        },
      }),
      running("workflow-step", {
        lineage: {
          rootThreadId: parentId,
          parentThreadId: null,
          relationshipToParent: null,
          workflowStep: true,
        },
      }),
      running("side-chat", {
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: null,
          sideChat: true,
        },
      }),
      running("starting", { activityRunStatus: "starting", status: "starting" }),
    ]);

    expect(counts).toEqual({ agents: 3, subagents: 4, needsInput: 0, queued: 0 });
  });

  it("keeps queued runs and agents stopped on the owner out of the running count", () => {
    const request = { id: RuntimeRequestId.make("request"), createdAt: now };
    expect(
      countRunningAgents([
        running("queued", { status: "queued", activeRunId: null }),
        running("question", { pendingRuntimeRequest: { ...request, kind: "user_input" } }),
        running("approval", {
          lineage: subagentLineage,
          pendingRuntimeRequest: { ...request, kind: "command" },
        }),
        running("working"),
      ]),
    ).toEqual({ agents: 1, subagents: 0, needsInput: 2, queued: 1 });
  });

  it("ignores finished, idle and deleted threads", () => {
    expect(
      countRunningAgents([
        shell("never-ran"),
        running("completed", { status: "completed", activeRunId: null }),
        running("failed", { status: "failed", activeRunId: null }),
        running("deleted", { deletedAt: now }),
        // Background work holding completion parks the thread at idle, not running.
        running("background", {
          status: "completed",
          activeRunId: null,
          pendingBackgroundTasks: [{ taskId: "subagent-task", kind: "subagent" }],
        }),
      ]),
    ).toBe(NO_RUNNING_AGENTS);
  });
});

describe("summarizeRunningAgents", () => {
  const machine = (
    id: string,
    counts: MachineRunningAgentsInput["counts"],
    enabled = true,
  ): MachineRunningAgentsInput => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    machineKind: null,
    enabled,
    counts,
  });

  it("totals known machines and reports unreachable enabled machines as unknown", () => {
    const summary = summarizeRunningAgents([
      machine("laptop", { agents: 2, subagents: 3, needsInput: 1, queued: 0 }),
      machine("vps", { agents: 1, subagents: 0, needsInput: 0, queued: 2 }),
      machine("mini", null),
      machine("old-test-box", null, false),
    ]);

    expect(summary).toMatchObject({
      total: 6,
      needsInput: 1,
      queued: 2,
      knownMachineCount: 2,
      unknownMachineCount: 1,
    });
    expect(summary.machines.map((entry) => entry.label)).toEqual([
      "laptop",
      "vps",
      "mini",
      "old-test-box",
    ]);
  });

  it("has no known machines when none is live", () => {
    expect(summarizeRunningAgents([machine("mini", null)])).toMatchObject({
      total: 0,
      knownMachineCount: 0,
      unknownMachineCount: 1,
    });
  });
});
