import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import * as OrchestratorMcp from "../orchestratorMcp.ts";
import {
  OrchestratorMcpThreadSettleInput,
  OrchestratorMcpThreadSettleResult,
} from "../orchestratorMcp.ts";

const decodeThreadDetail = Schema.decodeUnknownSync(OrchestratorMcp.OrchestratorMcpThreadDetail);
const decodeThreadListResult = Schema.decodeUnknownSync(
  OrchestratorMcp.OrchestratorMcpThreadListResult,
);
const decodeThreadListItem = Schema.decodeUnknownSync(
  OrchestratorMcp.OrchestratorMcpThreadListItem,
);

it("keeps legacy MCP failures and validates optional account routing details", () => {
  const decode = Schema.decodeUnknownSync(OrchestratorMcp.OrchestratorMcpFailure);
  const old = { _tag: "OrchestratorMcpFailure", code: "provider_unavailable", message: "Held" };
  expect(decode(old).details).toBeUndefined();
  const accountRouting = {
    code: "no_available_allowance",
    reason: "ruleComplete",
    nextResetAt: "2026-12-20T00:00:00.000Z",
  };
  expect(decode({ ...old, details: { accountRouting, future: true } }).details).toEqual({
    accountRouting,
  });
  expect(() =>
    decode({ ...old, details: { accountRouting: { reason: "missing code" } } }),
  ).toThrow();
});

describe("orchestrator MCP thread evidence contracts", () => {
  const threadListItem = {
    threadId: "thread:background-work",
    projectId: "project:background-work",
    title: "Waiting for background work",
    createdBy: "user",
    creationSource: "web",
    status: "completed",
    latestRunId: null,
    providerInstanceId: "codex",
    model: "fixture",
    runtimeMode: "full-access",
    interactionMode: "default",
    linkedPullRequest: null,
    settled: false,
    settledAt: null,
    snoozed: false,
    snoozedUntil: null,
    parentThreadId: null,
    relationshipToParent: null,
    itemCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const threadDetail = {
    ...threadListItem,
    activeRunId: null,
    titleRegeneration: null,
    branch: null,
    worktreePath: null,
    runCount: 0,
    pendingRequestCount: 0,
    archived: false,
  };

  it("decodes old timeline items and retains only allowlisted attachment metadata", () => {
    const decode = Schema.decodeUnknownSync(OrchestratorMcp.OrchestratorMcpThreadTimelineItem);
    const old = {
      position: 0,
      visibility: "local",
      sourceThreadId: threadDetail.threadId,
      itemId: "item:question",
      runId: null,
      messageId: null,
      createdBy: null,
      creationSource: null,
      type: "user_input_request",
      status: "cancelled",
      title: null,
      text: null,
      textTruncated: false,
      updatedAt: threadDetail.updatedAt,
    };
    expect(decode(old)).toEqual(old);
    expect(decode({ ...old, attachments: [] }).attachments).toEqual([]);
    const cancellation = {
      actorCategory: "system",
      reason: "delegated_completion_cleanup",
      recordedAt: threadDetail.updatedAt,
    };
    expect(decode({ ...old, cancellation }).cancellation).toEqual(cancellation);

    const image = {
      id: "image",
      type: "image",
      name: "grab.png",
      mimeType: "image/png",
      sizeBytes: 512,
    };
    const file = {
      id: "file",
      type: "file",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 20,
    };
    expect(
      decode({
        ...old,
        type: "user_message",
        attachments: [
          { ...image, url: "https://example.invalid", source: { accessibleText: "private" } },
          { ...file, path: "/tmp/private", bytes: [0, 1], base64: "AAE=" },
        ],
      }).attachments,
    ).toEqual([image, file]);
  });

  it("retains background work evidence on detail and paged list responses", () => {
    const backgroundWork = {
      pendingBackgroundTasks: [
        {
          taskId: "task:child",
          kind: "subagent",
          description: "Finish the delegated work",
          parentTaskId: "task:parent",
          providerInstanceId: "codex",
          childThreadId: "thread:child",
        },
        { taskId: "task:command", kind: "command", awaited: true },
        { taskId: "task:monitor", kind: "monitor" },
        { taskId: "task:background", kind: "background_task" },
      ],
      backgroundHoldsCompletion: true,
      pendingBackgroundTasksTruncated: false,
    };
    const detailPayload = { ...threadDetail, ...backgroundWork };
    expect(decodeThreadDetail(detailPayload)).toEqual(detailPayload);
    const listPayload = {
      projectId: threadDetail.projectId,
      currentThreadId: null,
      threads: [{ ...threadListItem, ...backgroundWork, pendingBackgroundTasksTruncated: true }],
      nextCursor: 1,
      total: 2,
    };
    expect(decodeThreadListResult(listPayload)).toEqual(listPayload);
    const empty = {
      ...threadListItem,
      pendingBackgroundTasks: [],
      backgroundHoldsCompletion: false,
      pendingBackgroundTasksTruncated: false,
    };
    expect(decodeThreadListItem(empty)).toEqual(empty);
  });

  it("keeps absent background evidence unknown in older detail and paged peer payloads", () => {
    const detail = decodeThreadDetail(threadDetail);
    const list = decodeThreadListResult({
      projectId: threadDetail.projectId,
      currentThreadId: null,
      threads: [threadListItem],
      nextCursor: 1,
      total: 2,
    });
    for (const thread of [detail, ...list.threads]) {
      for (const field of [
        "pendingBackgroundTasks",
        "backgroundHoldsCompletion",
        "pendingBackgroundTasksTruncated",
      ]) {
        expect(Object.hasOwn(thread, field)).toBe(false);
      }
    }
    expect(list.nextCursor).toBe(1);
  });
});

describe("self settlement contracts", () => {
  it("requires a stable request key and has no other-thread selector", () => {
    const decode = Schema.decodeUnknownSync(OrchestratorMcpThreadSettleInput, {
      onExcessProperty: "error",
    });
    expect(decode({ clientRequestId: "finish-1" })).toEqual({ clientRequestId: "finish-1" });
    for (const input of [
      {},
      { clientRequestId: "" },
      { clientRequestId: "finish-1", threadId: "other" },
    ]) {
      expect(() => decode(input)).toThrow();
    }
  });
  it("preserves bounded plain-text project remainder items", () => {
    const decode = Schema.decodeUnknownSync(OrchestratorMcpThreadSettleInput);
    const projectRemaining = [
      "Ship the follow-up",
      "Review <script> as plain text",
      "é".repeat(1024),
    ];
    expect(decode({ clientRequestId: "finish-items", projectRemaining })).toEqual({
      clientRequestId: "finish-items",
      projectRemaining,
    });
    for (const items of [
      [""],
      ["   "],
      ["two\nlines"],
      ["tab\there"],
      ["é".repeat(1025)],
      Array(65).fill("work"),
    ]) {
      expect(() => decode({ clientRequestId: "finish-items", projectRemaining: items })).toThrow();
    }
    expect(
      decode({ clientRequestId: "finish-items", projectRemaining: Array(64).fill("work") })
        .projectRemaining,
    ).toHaveLength(64);
  });
  it("accepts a multi-line answer within its byte limit", () => {
    const decode = Schema.decodeUnknownSync(OrchestratorMcpThreadSettleInput);
    const request = { clientRequestId: "finish-answer", answer: "Yes.\n\n-\t**Both** hosts" };
    expect(decode(request)).toEqual(request);
    expect(decode({ ...request, answer: "é".repeat(4096) }).answer).toHaveLength(4096);
    for (const answer of ["", " \n ", "nul\0byte", "é".repeat(4097)])
      expect(() => decode({ ...request, answer })).toThrow();
  });
  it("reports accepted intent bound to the original run rather than completed settlement", () => {
    const decode = Schema.decodeUnknownSync(OrchestratorMcpThreadSettleResult);
    const receipt = {
      status: "accepted",
      threadId: "thread-1",
      runId: "run-1",
      clientRequestId: "finish-1",
    };
    expect(decode(receipt)).toEqual(receipt);
    expect(() => decode({ ...receipt, status: "settled" })).toThrow();
  });
});

const compiledIs1 = Schema.is(OrchestratorMcp.OrchestratorMcpThreadActivityObservation);

it("keeps native activity optional and validates explicit incomplete background evidence", () => {
  const decode = Schema.decodeUnknownSync(OrchestratorMcp.OrchestratorMcpThreadActivityObservation);
  expect(
    decode({
      foreground: "working",
      background: null,
      backgroundStatus: "unknown",
      reason: "native_background_coverage_incomplete",
    }),
  ).toEqual({
    foreground: "working",
    background: null,
    backgroundStatus: "unknown",
    reason: "native_background_coverage_incomplete",
  });
  expect(
    compiledIs1({
      foreground: null,
      background: "busy",
      backgroundStatus: "known",
    }),
  ).toBe(false);
});

describe("compact orchestration capability contracts", () => {
  it("decodes search and environment selection together", () => {
    const decode = Schema.decodeUnknownSync(OrchestratorMcp.OrchestratorMcpCapabilitiesInput);
    expect(decode({ environmentId: "environment:remote", search: "sonnet 4.6" })).toEqual({
      environmentId: "environment:remote",
      search: "sonnet 4.6",
    });
    expect(decode({})).toEqual({});
    expect(() => decode({ search: " " })).toThrow();
    expect(() => decode({ search: "a".repeat(201) })).toThrow();
  });

  it("retains compact options and accepts absent or explicit catalog labels and omitted counts", () => {
    const decode = Schema.decodeUnknownSync(OrchestratorMcp.OrchestratorMcpProviderCapability);
    const provider = {
      providerInstanceId: "codex",
      driverKind: "codex",
      displayName: null,
      models: [
        {
          id: "model:synthetic",
          options: [
            { id: "reasoningEffort", values: ["high", "max"], default: "high" },
            { id: "fastMode", values: [false, true] },
          ],
        },
      ],
      canRunChildTask: true,
      canRunCrossProviderChildTask: true,
      constraints: [],
    };
    expect(decode(provider)).toEqual(provider);
    const labeled = {
      ...provider,
      models: provider.models.map((model) => ({ ...model, label: "Synthetic model" })),
      omittedModels: 12,
    };
    expect(decode(labeled)).toEqual(labeled);
    expect(() => decode({ ...provider, omittedModels: -1 })).toThrow();
  });
});
