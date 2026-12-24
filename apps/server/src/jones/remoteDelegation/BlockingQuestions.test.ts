import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ThreadId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import {
  blockingQuestions,
  goalStopNote,
  observedQuestionCount,
  observedWaitReason,
  questionsChanged,
} from "./BlockingQuestions.ts";

const nodeId = NodeId.make("node:child");
const runId = RunId.make("run:child");
const request: OrchestrationV2RuntimeRequest = {
  id: RuntimeRequestId.make("request:child"),
  nodeId,
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input",
  status: "pending",
  responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("session:child") },
  createdAt: DateTime.makeUnsafe(0),
  resolvedAt: null,
};
const records = (requests: ReadonlyArray<OrchestrationV2RuntimeRequest>) => ({
  runtimeRequests: requests,
  nodes: [],
  runs: [{ id: runId, rootNodeId: nodeId } as OrchestrationV2Run],
});

it("observes only pending, answerable user input with exact remote run attribution", () => {
  const result = blockingQuestions(
    records([
      request,
      { ...request, id: RuntimeRequestId.make("resolved"), status: "resolved" },
      {
        ...request,
        id: RuntimeRequestId.make("not-resumable"),
        responseCapability: { type: "not_resumable", reason: "Ended" },
      },
      { ...request, id: RuntimeRequestId.make("message"), responseCapability: { type: "message" } },
      { ...request, id: RuntimeRequestId.make("tool"), kind: "dynamic_tool_call" },
    ]),
  );
  expect(result?.requests).toEqual([{ requestId: request.id, runId }]);
  expect(result && questionsChanged(result, undefined)).toBe(true);
  expect(result && questionsChanged(result, result.resumeToken)).toBe(false);
  const cleared = blockingQuestions(records([]))!;
  expect(questionsChanged(cleared, result?.resumeToken)).toBe(true);
  expect(questionsChanged(cleared, undefined)).toBe(false);
});

it("keeps an unchanged request set stable across projection order and detects a replacement", () => {
  const second = { ...request, id: RuntimeRequestId.make("request:second") };
  const first = blockingQuestions(records([request, second]))!;
  const reordered = blockingQuestions(records([second, request]))!;
  expect(reordered.resumeToken).toBe(first.resumeToken);
  const changed = blockingQuestions(records([second]))!;
  expect(questionsChanged(changed, first.resumeToken)).toBe(true);
});

it("refuses an unattributed or overflowing question set instead of reporting no questions", () => {
  expect(blockingQuestions({ ...records([request]), runs: [] })).toBeUndefined();
  expect(
    blockingQuestions(
      records(
        Array.from({ length: 65 }, (_, index) => ({
          ...request,
          id: RuntimeRequestId.make(`request:${index}`),
        })),
      ),
    ),
  ).toBeUndefined();
});

const asked = {
  ...request,
  id: RuntimeRequestId.make("request:asked"),
  responseCapability: { type: "message" as const },
};

it("reports a question asked without suspending the turn, and wakes a wait for it", () => {
  const none = blockingQuestions(records([]))!;
  const result = blockingQuestions(records([asked]))!;
  expect(result.requests).toEqual([]);
  expect(result.attention).toEqual({ messageRequests: [{ requestId: asked.id, runId }] });
  expect(observedQuestionCount(result)).toBe(1);
  // A wait holding the earlier token, or none, returns for it.
  expect(questionsChanged(result, undefined)).toBe(true);
  expect(questionsChanged(result, none.resumeToken)).toBe(true);
  expect(questionsChanged(result, result.resumeToken)).toBe(false);
  // Answering it wakes the wait again.
  expect(questionsChanged(none, result.resumeToken)).toBe(true);
  // One the task does not own, or that has no run, is left out without failing the read.
  expect(blockingQuestions(records([asked]), new Set([RunId.make("run:other")]))?.attention).toBe(
    undefined,
  );
  expect(blockingQuestions({ ...records([asked]), runs: [] })).toEqual(
    blockingQuestions({ ...records([]), runs: [] }),
  );
});

it("keeps the token earlier peers computed when nothing was asked in passing", () => {
  expect(blockingQuestions(records([request]))?.resumeToken).toBe(
    JSON.stringify([{ requestId: request.id, runId }]),
  );
  expect(blockingQuestions(records([]))?.resumeToken).toBe("[]");
});

const providerThreadId = ProviderThreadId.make("provider-thread:child");
const withGoal = (
  goal: { status: "active" | "paused" | "blocked" | "usage_limited"; resumeOnWake?: true },
  runStatus: OrchestrationV2Run["status"] = "completed",
) => ({
  runtimeRequests: [],
  nodes: [],
  runs: [{ id: runId, rootNodeId: nodeId, status: runStatus, ordinal: 1 } as OrchestrationV2Run],
  thread: { activeProviderThreadId: providerThreadId },
  providerThreads: [{ id: providerThreadId, goal: { objective: "Ship it", ...goal } }],
});

it("reports a goal that stopped and that nothing will start again", () => {
  const blocked = blockingQuestions(withGoal({ status: "blocked" }))!;
  expect(blocked.attention).toEqual({
    messageRequests: [],
    goal: { status: "blocked", runId },
  });
  expect(goalStopNote(blocked)).toContain("goal is blocked");
  expect(blockingQuestions(withGoal({ status: "usage_limited" }))?.attention?.goal?.status).toBe(
    "usage_limited",
  );
  expect(blockingQuestions(withGoal({ status: "paused" }))?.attention?.goal?.status).toBe("paused");
  // A wait is not woken for it: a stopped goal usually ends the task, which reports it.
  expect(blocked.resumeToken).toBe("[]");
  expect(questionsChanged(blocked, undefined)).toBe(false);
});

it("does not report a goal that is working, waiting to resume, or still in its turn", () => {
  expect(blockingQuestions(withGoal({ status: "active" }))?.attention).toBeUndefined();
  expect(
    blockingQuestions(withGoal({ status: "paused", resumeOnWake: true }))?.attention,
  ).toBeUndefined();
  expect(blockingQuestions(withGoal({ status: "blocked" }, "running"))?.attention).toBeUndefined();
  expect(goalStopNote(blockingQuestions(withGoal({ status: "active" })))).toBe("");
});

it("attributes a native permission approval to the receiver without exposing it as a question", () => {
  const approval = {
    ...request,
    kind: "permission" as const,
    id: RuntimeRequestId.make("permission"),
  };
  const blocking = blockingQuestions(records([approval]))!;
  expect(observedQuestionCount(blocking)).toBe(0);
  expect(questionsChanged(blocking, undefined)).toBe(true);
  expect(questionsChanged(blocking, blocking.resumeToken)).toBe(false);
  const environmentId = EnvironmentId.make("remote");
  const threadId = ThreadId.make("thread:remote");
  expect(
    observedWaitReason({
      schemaVersion: "t3.remote-task-observation/v1",
      environmentId,
      threadId,
      originalRunId: runId,
      blockingQuestions: blocking,
    }),
  ).toEqual({
    kind: "permission_approval",
    environmentId,
    threadId,
    runId,
    requestId: approval.id,
    action: "receiving_owner_must_approve",
  });
  expect(blockingQuestions(records([approval]), new Set())?.permissionApproval).toBeUndefined();
});
