import { describe, expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { OrchestratorMcpDelegateTaskResult } from "../orchestratorMcp.ts";
import { DelegatedTaskLiveness } from "./delegatedTaskLiveness.ts";
import {
  ORCHESTRATOR_MCP_TASK_LIST_MAX_LIMIT,
  OrchestratorMcpTaskListInput,
  OrchestratorMcpTaskListResult,
} from "./taskRoster.ts";

const decodeLiveness = Schema.decodeUnknownSync(DelegatedTaskLiveness);
const decodeDelegateTaskResult = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskResult);
const decodeTaskListInput = Schema.decodeUnknownSync(OrchestratorMcpTaskListInput);
const decodeTaskListInputExit = Schema.decodeUnknownExit(OrchestratorMcpTaskListInput);
const decodeTaskListResult = Schema.decodeUnknownSync(OrchestratorMcpTaskListResult);

describe("task roster and delegated task liveness contracts", () => {
  const baseDelegateResult = {
    taskId: "task:1",
    childThreadId: "thread:child-1",
    childRunId: null,
    childNodeId: "task:1",
    status: "running" as const,
    workState: "working" as const,
    hasPendingChildRuns: false,
    latestTerminalRunId: null,
    latestTerminalStatus: null,
    latestTerminalSummary: null,
    latestTerminalResultContextTransferId: null,
    providerInstanceId: "codex",
    model: "gpt-5.4",
    summary: null,
    resultContextTransferId: null,
    hasPendingQuestion: false,
    pendingApproval: null,
    waitTimedOut: false,
  };

  it("decodes DelegatedTaskLiveness values including unknown", () => {
    for (const value of ["active", "starting", "needs_input", "unknown", "terminal"] as const) {
      expect(decodeLiveness(value)).toBe(value);
    }
  });

  it("keeps liveness and lastEvidenceAt optional on OrchestratorMcpDelegateTaskResult for older peers", () => {
    const legacy = decodeDelegateTaskResult(baseDelegateResult);
    expect(legacy.liveness).toBeUndefined();
    expect(legacy.lastEvidenceAt).toBeUndefined();

    const withUnknown = decodeDelegateTaskResult({
      ...baseDelegateResult,
      liveness: "unknown",
      lastEvidenceAt: null,
    });
    expect(withUnknown.liveness).toBe("unknown");
    expect(withUnknown.lastEvidenceAt).toBeNull();

    const withEvidence = decodeDelegateTaskResult({
      ...baseDelegateResult,
      liveness: "active",
      lastEvidenceAt: "2026-12-02T05:00:00.000Z",
    });
    expect(withEvidence.liveness).toBe("active");
    expect(withEvidence.lastEvidenceAt).toBe("2026-12-02T05:00:00.000Z");
  });

  it("validates task_list input filters and clamps oversized limits", () => {
    expect(decodeTaskListInput({})).toEqual({});
    expect(decodeTaskListInput({ status: "unknown", limit: 25 })).toEqual({
      status: "unknown",
      limit: 25,
    });
    expect(decodeTaskListInput({ status: "open", limit: 999 })).toEqual({
      status: "open",
      limit: ORCHESTRATOR_MCP_TASK_LIST_MAX_LIMIT,
    });
    expect(Exit.isFailure(decodeTaskListInputExit({ limit: 0 }))).toBe(true);
    expect(Exit.isFailure(decodeTaskListInputExit({ status: "bogus" }))).toBe(true);
  });

  it("decodes task_list roster results with local and remote tasks and counts", () => {
    const payload = {
      parentThreadId: "thread:parent",
      tasks: [
        {
          taskId: "task:local-unknown",
          title: "Missing run task",
          status: "running" as const,
          workState: "working" as const,
          liveness: "unknown" as const,
          childThreadId: "thread:child-missing-run",
          providerInstanceId: "codex",
          model: "gpt-5.4",
          lastEvidenceAt: null,
          hasPendingQuestion: false,
          pendingApproval: null,
        },
        {
          taskId: "task:remote-active",
          title: "Remote worker",
          status: "running" as const,
          workState: "working" as const,
          liveness: "active" as const,
          childThreadId: null,
          remoteChild: {
            environmentId: "env:remote",
            threadId: "thread:remote-1",
            label: "Mac Mini",
          },
          providerInstanceId: "claude",
          model: "claude-opus-4-6",
          lastEvidenceAt: "2026-12-02T05:10:00.000Z",
          hasPendingQuestion: false,
          pendingApproval: null,
        },
      ],
      counts: {
        active: 1,
        starting: 0,
        needsInput: 0,
        unknown: 1,
        completed: 0,
        failed: 0,
        cancelled: 0,
        totalLaunches: 2,
      },
      truncated: false,
    };
    expect(decodeTaskListResult(payload)).toEqual(payload);
  });

  it("decodes slimmed task_list results omitting default null/false fields and reporting terminalOmitted", () => {
    const slimPayload = {
      parentThreadId: "thread:parent",
      tasks: [
        {
          taskId: "task:local-unknown",
          status: "running" as const,
          workState: "working" as const,
          liveness: "unknown" as const,
          childThreadId: "thread:child-missing-run",
          providerInstanceId: "codex",
          lastEvidenceAt: null,
        },
        {
          taskId: "task:remote-question",
          title: "Remote worker",
          status: "running" as const,
          workState: "working" as const,
          liveness: "needs_input" as const,
          remoteChild: {
            environmentId: "env:remote",
            threadId: "thread:remote-1",
            label: "Mac Mini",
          },
          providerInstanceId: "claude",
          model: "claude-opus-4-6",
          lastEvidenceAt: "2026-12-02T05:10:00.000Z",
          hasPendingQuestion: true,
        },
      ],
      counts: {
        active: 0,
        starting: 0,
        needsInput: 1,
        unknown: 1,
        completed: 12,
        failed: 1,
        cancelled: 0,
        totalLaunches: 15,
      },
      truncated: false,
      terminalOmitted: 13,
    };
    expect(decodeTaskListResult(slimPayload)).toEqual(slimPayload);
  });
});
