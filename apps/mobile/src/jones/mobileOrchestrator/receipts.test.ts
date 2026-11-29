import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { observedRoutingEvidence } from "./receipts";

const dispatcher = EnvironmentId.make("dispatcher");
const target = {
  environmentId: EnvironmentId.make("receiver"),
  threadId: ThreadId.make("same-id"),
};
const args = {
  clientRequestId: "request-1:send",
  environmentId: target.environmentId,
  threadId: target.threadId,
};
const receipt = {
  threadId: target.threadId,
  runId: "run-1",
  delivery: "queued",
  link: `t3-thread://v2/${target.environmentId}/${target.threadId}`,
};
const item = {
  status: "completed",
  toolName: "t3-code.t3_thread_send",
  input: args,
  output: { content: [{ type: "text", text: JSON.stringify(receipt) }] },
} as const;

describe("Orchestrator routing evidence", () => {
  it("identifies a destination from the exact recorded tool call", () => {
    expect(observedRoutingEvidence(dispatcher, "request-1", item)).toEqual({
      operationId: args.clientRequestId,
      kind: "routed",
      target,
    });
    expect(observedRoutingEvidence(dispatcher, "request-10", item)).toBeNull();
    expect(
      observedRoutingEvidence(dispatcher, "request-1", {
        ...item,
        input: { ...args, environmentId: dispatcher },
      }),
    ).toBeNull();
  });

  it("reports a held or unknown request without offering a destination link", () => {
    expect(
      observedRoutingEvidence(dispatcher, "request-1", {
        ...item,
        output: { structuredContent: { code: "remote_admission_pending" }, isError: true },
      }),
    ).toEqual({ operationId: args.clientRequestId, kind: "held" });
    expect(
      observedRoutingEvidence(dispatcher, "request-1", {
        ...item,
        toolName: "t3-code.t3_thread_launch",
        output: { ...receipt, initialMessage: "unknown" },
      }),
    ).toEqual({ operationId: args.clientRequestId, kind: "unknown" });
    expect(
      observedRoutingEvidence(dispatcher, "request-1", {
        ...item,
        output: "I routed it successfully",
      }),
    ).toBeNull();
  });
});
