import { describe, expect, it } from "vite-plus/test";

import {
  summarizeT3ToolCalls,
  t3ToolOutcomeLabel,
  type T3ToolSummaryCall,
} from "./t3ToolSummary.ts";

function completed(input: unknown, output?: unknown): T3ToolSummaryCall {
  return { input, output, outcome: "completed" };
}

describe("summarizeT3ToolCalls", () => {
  it("reports saved future defaults without claiming the active runtime changed", () => {
    expect(
      summarizeT3ToolCalls("thread-self-configure", [
        completed(
          { clientRequestId: "save" },
          { acceptance: { application: "subsequently_admitted_inheriting_runs" } },
        ),
      ]),
    ).toEqual({ label: "Saved thread defaults for future runs 1 time", failedCount: 0 });
    expect(
      summarizeT3ToolCalls("thread-self-configure", [
        {
          input: {},
          output: undefined,
          outcome: "unfinished",
        },
      ]),
    ).toEqual({ label: "Tried to save thread defaults for future runs 1 time", failedCount: 0 });
    expect(
      summarizeT3ToolCalls("thread-self-configure", [
        completed(
          {},
          {
            isError: true,
          },
        ),
      ]),
    ).toEqual({ label: "Tried to save thread defaults for future runs 1 time", failedCount: 1 });
  });

  it.each([
    ["thread-self-configure", {}, "Tried to save thread defaults for future runs 1 time"],
    ["thread-settle", { threadId: "thread-1" }, "Tried to request settlement for 1 thread"],
    ["thread-interrupt", { status: "no_active_run" }, "Tried to interrupt 1 thread"],
    ["thread-launch-resolve", { state: "absent" }, "Tried to resolve 1 unknown thread launch"],
  ] as const)(
    "reports only the attempt when %s has no confirming result",
    (action, output, label) => {
      const call = completed({ threadId: "thread-1" }, output);
      expect(summarizeT3ToolCalls(action, [call])).toEqual({ label, failedCount: 0 });
      expect(t3ToolOutcomeLabel(action, call)).toBe(label);
    },
  );

  it("counts only threads for which an interrupt was requested", () => {
    expect(
      summarizeT3ToolCalls("thread-interrupt", [
        completed({}, { threadId: "thread-1", status: "interrupt_requested" }),
        completed({}, { threadId: "thread-2", status: "no_active_run" }),
      ]),
    ).toEqual({ label: "Requested interrupts for 1 thread", failedCount: 0 });
  });

  it("excludes failed and unfinished sends even if the provider reports completed", () => {
    const calls: T3ToolSummaryCall[] = [
      completed({ threadId: "success" }, { messageId: "ok", threadId: "success" }),
      completed(
        { threadId: "failed" },
        { isError: true, structuredContent: { threadId: "failed" } },
      ),
      completed({ threadId: "failed" }, [
        { type: "text", text: JSON.stringify({ _tag: "OrchestratorMcpFailure" }) },
      ]),
      { input: { threadId: "cancelled" }, output: undefined, outcome: "unfinished" },
    ];
    expect(summarizeT3ToolCalls("thread-send", calls)).toEqual({
      label: "Sent 1 message to 1 thread",
      failedCount: 2,
    });
    expect(summarizeT3ToolCalls("thread-send", [calls[1]!])).toEqual({
      label: "Tried to send 1 message to 1 thread",
      failedCount: 1,
    });
  });

  it("does not confuse a child's failure or wait timeout with failure of the orchestration call", () => {
    const failedChild = { taskId: "task-1", status: "failed", summary: "command not found" };
    expect(
      summarizeT3ToolCalls("delegate", [completed({}, failedChild), completed({}, failedChild)]),
    ).toEqual({
      label: "Delegated 1 task",
      failedCount: 0,
    });
    expect(
      summarizeT3ToolCalls(
        "task-status",
        Array.from({ length: 4 }, () => completed({ taskId: "task-1" }, failedChild)),
      ).label,
    ).toBe("Checked task status 4 times");
    expect(
      summarizeT3ToolCalls("thread-wait", [
        completed({ threadId: "thread-1" }, { threadId: "thread-1", timedOut: true }),
      ]),
    ).toEqual({
      label: "Waited on 1 thread",
      failedCount: 0,
    });
  });
});

it("summarizes launch resolution without claiming thread creation", () => {
  expect(
    summarizeT3ToolCalls("thread-launch-resolve", [
      completed({ clientRequestId: "key" }, { state: "no_effect" }),
    ]),
  ).toEqual({
    label: "Resolved 1 unknown thread launch",
    failedCount: 0,
  });
  expect(
    summarizeT3ToolCalls("thread-launch-resolve", [
      { input: { clientRequestId: "key" }, output: undefined, outcome: "failed" },
    ]),
  ).toEqual({
    label: "Tried to resolve 1 unknown thread launch",
    failedCount: 1,
  });
});
