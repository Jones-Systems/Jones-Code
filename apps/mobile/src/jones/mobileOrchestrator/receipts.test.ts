import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { observedRoutingEvidence, routingReceiptEntries } from "./receipts";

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
  id: TurnItemId.make("item-1"),
  type: "dynamic_tool",
  threadId: ThreadId.make("routing-thread"),
  runId: RunId.make("routing-run"),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  title: null,
  startedAt: null,
  completedAt: null,
  updatedAt: DateTime.makeUnsafe("2026-11-29T00:00:00Z"),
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

  it.each([
    {
      toolName: "t3-code.t3_thread_send",
      output: { ...receipt, link: formatThreadLink(target, "VPS task") },
    },
    {
      toolName: "t3-code.t3_thread_launch",
      output: { ...receipt, initialMessage: "accepted", link: formatThreadLink(target) },
    },
  ])("requests work-log detail for a projected $toolName receipt", ({ toolName, output }) => {
    const detailed = { ...item, toolName, output };
    const compact = { ...detailed, output: compactDynamicToolOutput(output), outputOmitted: true };
    expect(routingReceiptEntries(dispatcher, "request-1", [compact])).toMatchObject([
      { key: args.clientRequestId, evidence: null, fetch: true },
    ]);
    expect(observedRoutingEvidence(dispatcher, "request-1", detailed)).toEqual({
      operationId: args.clientRequestId,
      kind: "routed",
      target,
    });
    expect(routingReceiptEntries(dispatcher, "request-10", [compact])).toEqual([]);
  });

  it("looks up an ambiguous wire result only by its item and validates the full request key", () => {
    const summarized = {
      ...item,
      input: { truncated: true, summary: "Long prompt" },
      output: { isError: true },
      outputOmitted: true,
      status: "failed" as const,
    };
    expect(routingReceiptEntries(dispatcher, "request-1", [summarized])).toMatchObject([
      { evidence: null, fetch: true },
    ]);
    expect(observedRoutingEvidence(dispatcher, "different-request", item)).toBeNull();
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
