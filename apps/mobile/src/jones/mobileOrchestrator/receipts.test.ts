import {
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { orchestratorRequest } from "./draft";
import {
  observedRoutingEvidence,
  recentOrchestratorReceipt,
  resolveDispatcherReply,
  routingReceiptEntries,
} from "./receipts";
import { resolveRequestIdentity } from "./requestIdentity";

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
      { key: item.id, evidence: null, fetch: true },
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

describe("dispatcher reader replies", () => {
  const request = {
    threadId: item.threadId,
    messageId: MessageId.make("request-message"),
    requestId: "request-1",
  };
  const run = {
    id: item.runId,
    threadId: item.threadId,
    userMessageId: request.messageId,
    status: "completed" as const,
  };
  const finalMarkdown = "## Routed\n\n**Full reply.**\n\n- [Destination](" + receipt.link + ")";
  const assistant = {
    id: MessageId.make("assistant"),
    runId: run.id,
    threadId: run.threadId,
    nodeId: null,
    role: "assistant",
    createdBy: "agent",
    creationSource: "provider",
    text: finalMarkdown,
    attachments: [],
    createdAt: item.updatedAt,
    updatedAt: item.updatedAt,
    streaming: false,
  } satisfies OrchestrationV2ConversationMessage;
  const finalItem = {
    ...item,
    id: TurnItemId.make("assistant-item"),
    type: "assistant_message",
    messageId: assistant.id,
    phase: "final_answer",
    text: finalMarkdown,
    streaming: false,
  } satisfies OrchestrationV2TurnItem;
  const thread = { id: request.threadId };

  it("reads a retry receipt by its exact message while preserving the request identity", () => {
    const original = {
      ...assistant,
      id: request.messageId,
      role: "user",
      createdBy: "user",
      creationSource: "mobile",
      text: orchestratorRequest("Review the build.", request.requestId),
    } as const;
    const retry = { ...original, id: MessageId.make("retry") };
    const unrelated = {
      ...original,
      id: MessageId.make("unrelated"),
      text: orchestratorRequest("Review the build.", "request-10"),
    };
    const messages = [retry, original, unrelated];
    const projection = {
      thread,
      messages,
      runs: [],
      turnItems: [],
      runtimeRequests: [],
    } as unknown as NonNullable<Parameters<typeof recentOrchestratorReceipt>[1]>;
    const evidence = { environmentId: dispatcher, threadId: thread.id, messages };
    const identities = [original, retry, unrelated].map((entry) => {
      const receipt = recentOrchestratorReceipt(dispatcher, projection, entry.id)!;
      expect(receipt.messageId).toBe(entry.id);
      return resolveRequestIdentity(
        { ...evidence, requestId: receipt.requestId, sourceMessageId: receipt.messageId },
        evidence,
      );
    });
    expect(identities[0]).toEqual(identities[1]);
    expect(identities[0]?.shortTitle).toBe(identities[2]?.shortTitle);
    expect(identities[0]?.key).not.toBe(identities[2]?.key);
  });

  it("dates a request from its own routing activity inside a shared run", () => {
    const requestedAt = DateTime.makeUnsafe("2026-11-29T12:00:00Z");
    const routedAt = DateTime.makeUnsafe("2026-11-29T12:01:00Z");
    const unrelatedAt = DateTime.makeUnsafe("2026-11-29T12:02:00Z");
    const original = {
      ...assistant,
      id: request.messageId,
      role: "user",
      createdBy: "user",
      creationSource: "mobile",
      text: orchestratorRequest("Review the build.", request.requestId),
      createdAt: requestedAt,
      updatedAt: requestedAt,
    } as const;
    const unrelated = {
      ...original,
      id: MessageId.make("other-request"),
      text: orchestratorRequest("Check the logs.", "request-10"),
    };
    const projection = {
      thread,
      messages: [original, unrelated],
      runs: [{ ...run, completedAt: unrelatedAt }],
      turnItems: [
        { ...item, updatedAt: routedAt },
        {
          ...item,
          id: TurnItemId.make("other-routing-call"),
          input: { ...args, clientRequestId: "request-10:send" },
          updatedAt: unrelatedAt,
        },
      ],
      runtimeRequests: [],
    } as unknown as NonNullable<Parameters<typeof recentOrchestratorReceipt>[1]>;
    expect(recentOrchestratorReceipt(dispatcher, projection, original.id)?.activityAt).toBe(
      DateTime.toEpochMillis(routedAt),
    );
    expect(recentOrchestratorReceipt(dispatcher, projection, unrelated.id)?.activityAt).toBe(
      DateTime.toEpochMillis(unrelatedAt),
    );
  });

  it("prefers the bound final reply over later commentary, async and partial items", () => {
    const extras = [
      { phase: "commentary", text: "Intermediate update" },
      { phase: "partial_answer", text: "Partial answer" },
      { delivery: "async", text: "An unrelated result wake" },
      { streaming: true, text: "Item is streaming" },
      { status: "running", text: "Item is not finished" },
      { text: "Unphased message from the same run" },
    ] as const;
    const messages = extras.map(({ text }, index) => ({
      ...assistant,
      id: MessageId.make(`extra-${index}`),
      text,
    }));
    const turnItems = extras.map((extra, index) => ({
      ...finalItem,
      phase: undefined,
      ...extra,
      id: TurnItemId.make(`extra-item-${index}`),
      messageId: messages[index]!.id,
    }));
    expect(
      resolveDispatcherReply(
        {
          thread,
          messages: [
            assistant,
            ...messages,
            { ...assistant, id: MessageId.make("streaming"), streaming: true },
            { ...assistant, id: MessageId.make("other-run"), runId: RunId.make("other-run") },
            { ...assistant, id: MessageId.make("other-thread"), threadId: ThreadId.make("other") },
          ],
          turnItems: [finalItem, ...turnItems],
        },
        request,
        run,
      ),
    ).toBe(finalMarkdown);
  });

  it("extracts only the matching receipt block on a shared steered run", () => {
    const routed = (key: string, summary: string) =>
      [
        `- **Destination:** [Target](${receipt.link})`,
        `- **What was sent:** ${summary}`,
        "- **Dispatch receipt:** Queued",
        `- **Client request ID:** \`${key}:send\``,
      ].join("\n");
    const first = routed("request-10", "Their request");
    const second = routed("request-1", "My request");
    const steered = { ...run, userMessageId: MessageId.make("primary-message") };
    const projection = {
      thread,
      messages: [{ ...assistant, text: `Shared intro\n\n${first}\n${second}` }],
      turnItems: [finalItem],
    };
    expect(resolveDispatcherReply(projection, request, steered)).toBe(second);
    expect(
      resolveDispatcherReply(
        {
          ...projection,
          messages: [{ ...assistant, text: `Shared intro\n\n${first}` }],
          turnItems: [finalItem, { ...item, input: { clientRequestId: "request-1:send" } }],
        },
        request,
        steered,
      ),
    ).toBeUndefined();
  });

  it("requires scoped text for the primary request too, and ignores quoted heading examples", () => {
    const otherInput = {
      ...assistant,
      role: "user",
      id: MessageId.make("another-input"),
    } as const;
    const answer = "My **complete** answer\n\n### Details\n\nMore details.";
    const text = [
      "> ## Jones mobile answer v1: request-1\n> Quoted example",
      "## Jones mobile answer v1: request-10\n\nSomeone else's reply",
      `## Jones mobile answer v1: request-1\n\n${answer}`,
      "## Another section\n\nUnrelated",
    ].join("\n\n");
    expect(
      resolveDispatcherReply(
        { thread, messages: [otherInput, { ...assistant, text }], turnItems: [finalItem] },
        request,
        run,
      ),
    ).toBe(answer);
    expect(
      resolveDispatcherReply(
        {
          thread,
          messages: [otherInput, { ...assistant, text: text.split("\n\n")[0]! }],
          turnItems: [finalItem],
        },
        request,
        run,
      ),
    ).toBeUndefined();
  });

  it("uses legacy completed replies and leaves missing or unfinished text to the status fallback", () => {
    const legacy = { thread, messages: [assistant], turnItems: [] };
    expect(resolveDispatcherReply(legacy, request, run)).toBe(finalMarkdown);
    expect(resolveDispatcherReply(legacy, request, undefined)).toBeUndefined();
    expect(resolveDispatcherReply(legacy, request, { ...run, status: "running" })).toBeUndefined();
    expect(resolveDispatcherReply(legacy, request, { ...run, status: "failed" })).toBeUndefined();
    expect(
      resolveDispatcherReply({ ...legacy, messages: [{ ...assistant, text: "  " }] }, request, run),
    ).toBeUndefined();
    expect(
      resolveDispatcherReply({ ...legacy, turnItems: [finalItem] }, request, {
        ...run,
        status: "interrupted",
      }),
    ).toBe(finalMarkdown);
  });
});
