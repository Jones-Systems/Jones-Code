import { dispatcherRetryInput } from "@t3tools/client-runtime/jones/dispatcher";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { DispatcherSlotState } from "@t3tools/contracts/jones/dispatcher";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { orchestratorRequest } from "./draft";
import {
  acceptedDispatcherRequest,
  deriveMobileDispatcherFailure,
  dismissDispatcherRecovery,
  dispatcherDeferredWork,
  dispatcherRecoveryKey,
  dispatcherRecoveryTargets,
  dispatcherRoutingCalls,
  dispatcherRoutingOutcome,
  followRecoveredRequests,
  isFinishedRecordIdleInProjection,
  observeDispatcherRequest,
  readDispatcherRecoveries,
  type DispatcherRecovery,
} from "./dispatcherFailure";
import { getProjectionDispatcherIndex, parseDispatcherToolCall } from "./projectionIndex";
import { recentOrchestratorReceipt, routingReceiptEntries } from "./receipts";
import { isUnknownOrchestratorDelivery } from "./requestRecovery";

const now = DateTime.makeUnsafe("2026-12-02T09:00:00Z");
const threadId = ThreadId.make("dispatcher");
const environmentId = EnvironmentId.make("vps");
const messageId = MessageId.make("original-message");
const runId = RunId.make("original-run");
const nodeId = NodeId.make("root-node");
const routingRequestId = "original-operation";
const record = {
  threadId,
  environmentId,
  messageId,
  routingRequestId,
  text: "Original owner text",
  attachmentNames: ["pasted.png"],
} satisfies DispatcherRecovery;
const original = {
  id: messageId,
  threadId,
  runId,
  nodeId,
  createdBy: "user",
  creationSource: "mobile",
  role: "user",
  text: orchestratorRequest(record.text, routingRequestId),
  attachments: [],
  streaming: false,
  createdAt: now,
  updatedAt: now,
} satisfies OrchestrationV2ConversationMessage;
const run = {
  id: runId,
  threadId,
  userMessageId: messageId,
  ordinal: 1,
  rootNodeId: nodeId,
  status: "failed",
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
  providerThreadId: null,
  activeAttemptId: null,
  requestedAt: now,
  startedAt: null,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
} satisfies OrchestrationV2Run;
const item = {
  id: TurnItemId.make("error"),
  threadId,
  runId,
  nodeId,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  title: null,
  startedAt: null,
  completedAt: now,
  updatedAt: now,
} as const;
const failure = (code: string, overrides: Partial<typeof item> = {}): OrchestrationV2TurnItem => ({
  ...item,
  ...overrides,
  type: "error",
  status: "failed",
  failure: { code, class: "unknown", message: "The provider stopped", retryable: false },
});
const projection = (
  turnItems: readonly OrchestrationV2TurnItem[],
  runs: readonly OrchestrationV2Run[] = [run],
) => ({
  thread: { id: threadId },
  messages: [original],
  runs,
  turnItems,
});

const destination = {
  environmentId: EnvironmentId.make("peer"),
  threadId: ThreadId.make("receiver"),
};
const routingTool = (index: number, output: unknown, toolName = "t3-code.t3_thread_send") => ({
  ...item,
  id: TurnItemId.make(`tool-${index}`),
  ordinal: index,
  type: "dynamic_tool" as const,
  status: "completed" as const,
  toolName,
  input: {
    clientRequestId: `${routingRequestId}:action-${index}`,
    environmentId: destination.environmentId,
    threadId: destination.threadId,
  },
  output,
});
const routed = {
  threadId: destination.threadId,
  runId: "destination-run",
  link: `t3-thread://v2/${destination.environmentId}/${destination.threadId}`,
};

describe("accepted dispatcher request recovery", () => {
  it.each(["queued_start_failed", "context_handoff_unsupported"])(
    "detects %s on the root as positive pre-start evidence",
    (code) => {
      const detail = projection([failure(code)]);
      const found = observeDispatcherRequest(record, detail);
      expect(found).toMatchObject({
        run: { id: runId },
        failure: { message: "The provider stopped" },
        failedBeforeStart: true,
      });
      expect(
        dispatcherRoutingOutcome(
          record,
          dispatcherRoutingCalls(record, detail),
          found!.failedBeforeStart,
        ).canRetry,
      ).toBe(true);
    },
  );

  it("detects a root provider failure even after a new message while treating routing as unknown", () => {
    const newer = {
      ...run,
      id: RunId.make("newer"),
      userMessageId: MessageId.make("next"),
      ordinal: 2,
      status: "running" as const,
    };
    const rootError = failure("provider_disconnect");
    const childError = {
      ...failure("queued_start_failed"),
      nodeId: NodeId.make("child"),
      ordinal: 2,
    };
    const detail = projection([rootError, childError], [{ ...run, startedAt: now }, newer]);
    expect(observeDispatcherRequest(record, detail)).toMatchObject({
      run: { id: runId },
      failure: { message: "The provider stopped" },
      failedBeforeStart: false,
    });
    expect(dispatcherRoutingOutcome(record, [], false).canRetry).toBe(false);
  });

  it("follows a queued request to the run that received the steer", () => {
    const active = {
      ...run,
      id: RunId.make("active-run"),
      userMessageId: MessageId.make("original-active-input"),
      startedAt: now,
    };
    const cancelled = { ...run, status: "cancelled", ordinal: 2 } as const;
    const activeFailure = failure("provider_disconnect", { runId: active.id });
    const detail = {
      ...projection([activeFailure], [active, cancelled]),
      messages: [{ ...original, runId: active.id }],
    };
    const observed = observeDispatcherRequest({ ...record, runId }, detail);
    expect(observed).toMatchObject({
      runId: active.id,
      run: active,
      failure: { message: "The provider stopped" },
      failedBeforeStart: false,
    });
    expect(
      observeDispatcherRequest({ ...record, runId: active.id }, { ...detail, messages: [] }),
    ).toMatchObject({ run: active });
  });

  it("uses a thread error only when the failed run owns its source", () => {
    const shellError = { lastError: "Provider unavailable", lastErrorSource: `${runId}@end-time` };
    expect(observeDispatcherRequest(record, projection([]), shellError)?.failure?.message).toBe(
      "Provider unavailable",
    );
    expect(
      observeDispatcherRequest(record, projection([]), {
        ...shellError,
        lastErrorSource: "other-run@end-time",
      })?.failure?.message,
    ).toBeUndefined();
  });

  it("separates definitive rejection and unknown delivery from accepted execution failures", () => {
    const queued = {
      ...record,
      fromOrchestrator: true,
      text: original.text,
      commandId: CommandId.make(routingRequestId),
      attachments: [],
      createdAt: DateTime.formatIso(now),
    } as const;
    expect(isUnknownOrchestratorDelivery(queued)).toBe(true);
    expect(isUnknownOrchestratorDelivery({ ...queued, issuance: { state: "unissued" } })).toBe(
      false,
    );
    expect(acceptedDispatcherRequest({ ...queued, fromOrchestrator: undefined })).toBeNull();
    const accepted = acceptedDispatcherRequest(queued)!;
    expect(observeDispatcherRequest(accepted, projection([], []))?.failure).toBeUndefined();
    expect(
      observeDispatcherRequest(accepted, projection([], [{ ...run, status: "queued" }]))?.failure,
    ).toBeUndefined();
    expect(
      observeDispatcherRequest(accepted, projection([failure("queued_start_failed")]))?.failure,
    ).toBeDefined();
  });

  it("round trips original text, attachment IDs and the failed run across loads and dispatcher changes", () => {
    const stored = {
      ...record,
      runId,
      attachmentIds: ["pasted-1"],
      failure: { message: "Start failed" },
    };
    const next = { ...record, threadId: ThreadId.make("next-dispatcher") };
    const restored = readDispatcherRecoveries(
      JSON.parse(JSON.stringify([stored, { text: "unbound" }, next])),
    );
    expect(restored).toEqual([stored, next]);
    expect(dispatcherRecoveryKey(stored)).not.toEqual(dispatcherRecoveryKey(next));
    expect(
      observeDispatcherRequest(stored, {
        ...projection([failure("queued_start_failed")]),
        messages: [],
      })?.run?.id,
    ).toBe(runId);
    expect(
      observeDispatcherRequest(stored, { ...projection([]), thread: { id: next.threadId } }),
    ).toBeNull();
  });

  it("retains only the original identity after dismissal to prevent acceptance replay", () => {
    const dismissed = dismissDispatcherRecovery({
      ...record,
      runId,
      failure: { message: "Failed" },
    });
    expect(readDispatcherRecoveries(JSON.parse(JSON.stringify([dismissed])))).toEqual([dismissed]);
    expect(dispatcherRecoveryKey(dismissed)).toBe(dispatcherRecoveryKey(record));
    expect(dismissed).toEqual({
      environmentId,
      threadId,
      messageId,
      routingRequestId,
      text: "",
      attachmentNames: [],
      dismissed: true,
    });
  });

  it.each([
    ["t3-code.t3_thread_send", { ...routed, delivery: "started" }],
    ["t3-code.t3_thread_launch", { ...routed, initialMessage: "accepted" }],
  ])("finds confirmed %s alongside other routing results and fences retry", (toolName, output) => {
    const related = [
      routingTool(2, output, toolName),
      ...[3, 4, 5].map((n) => routingTool(n, { code: "remote_admission_denied" })),
    ];
    expect(routingReceiptEntries(environmentId, routingRequestId, related).length).toBe(4);
    const detail = projection([failure("queued_start_failed"), ...related]);
    expect(dispatcherRoutingOutcome(record, dispatcherRoutingCalls(record, detail), true)).toEqual({
      destinations: [destination],
      held: false,
      unknown: false,
      canRetry: false,
    });
  });

  it("fences held, unknown and compacted evidence and remembers that a call existed", () => {
    const calls = [
      routingTool(2, { code: "remote_admission_pending" }),
      routingTool(3, { initialMessage: "unknown" }, "t3-code.t3_thread_launch"),
      { ...routingTool(4, null), input: { truncated: true }, outputOmitted: true },
    ];
    expect(
      dispatcherRoutingOutcome(record, dispatcherRoutingCalls(record, projection(calls)), true),
    ).toMatchObject({
      held: true,
      unknown: true,
      canRetry: false,
    });
    expect(dispatcherRoutingOutcome({ ...record, routingObserved: true }, [], true).canRetry).toBe(
      false,
    );
  });

  it("ignores unrelated run and request IDs but finds the original operation in a later run", () => {
    const otherRun = RunId.make("other-run");
    const correct = { ...routingTool(2, { ...routed, delivery: "queued" }), runId: otherRun };
    const unrelated = {
      ...routingTool(3, { ...routed, delivery: "queued" }),
      runId: otherRun,
      input: { ...correct.input, clientRequestId: `${routingRequestId}2:action` },
    };
    expect(dispatcherRoutingCalls(record, projection([unrelated, correct]))).toEqual([correct]);
  });
});

describe("thread-derived recovery without a device record", () => {
  const target = { threadId, environmentId, slot: undefined, canOperate: true };

  it.each([
    ["mcp", "voice"],
    ["web", "desktop"],
    ["mobile", "mobile"],
  ] as const)("shows the latest %s prompt and preserves safe retry", (creationSource, source) => {
    const detail = projection([failure("queued_start_failed")]);
    const text =
      creationSource === "mobile"
        ? original.text
        : creationSource === "mcp"
          ? "**T3M** · From [Jarvis](t3-thread://v1/voice) · Sent: 12/07 00:27:00\n\nRoute this request"
          : "Route this request";
    expect(
      deriveMobileDispatcherFailure(
        target,
        {
          ...detail,
          messages: [
            {
              ...original,
              creationSource,
              text,
              ...(creationSource === "mcp"
                ? { senderThreadId: ThreadId.make("voice"), createdBy: "agent" as const }
                : {}),
            },
          ],
          visibleTurnItems: [],
        },
        true,
      ),
    ).toMatchObject({
      kind: "run_failed",
      source,
      preview: creationSource === "mobile" ? record.text : "Route this request",
      reason: "The provider stopped",
      retryId: "dispatcher-retry:original-run",
    });
  });

  it("replays the exact persisted prompt and attachment references with a stable retry identity", () => {
    const attachment = {
      type: "image",
      id: "saved-image",
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 32,
    } as const;
    const detail = projection([failure("queued_start_failed")]);
    const recovered = deriveMobileDispatcherFailure(
      target,
      {
        ...detail,
        messages: [{ ...original, attachments: [attachment] }],
        visibleTurnItems: [],
      },
      true,
    );
    expect(recovered).not.toBeNull();
    const input = dispatcherRetryInput(target, recovered!, {
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    expect(input).toMatchObject({
      threadId,
      message: {
        messageId: "dispatcher-retry:original-run",
        text: original.text,
        attachments: [attachment],
      },
      commandId: "dispatcher-retry:original-run",
      dispatchMode: "queue",
      allowQueuedToolBoundaryDelivery: false,
    });
  });

  it("uses observed destination receipts and fences retry even for a compacted tool result", () => {
    const call = routingTool(4, { ...routed, delivery: "started" });
    const detail = projection([failure("queued_start_failed"), call]);
    const snapshot = {
      ...detail,
      messages: [{ ...original, text: "Route it", creationSource: "mcp" as const }],
      visibleTurnItems: [],
    };
    expect(deriveMobileDispatcherFailure(target, snapshot, true)).toMatchObject({
      destinations: [destination],
      retryId: null,
    });
    expect(
      deriveMobileDispatcherFailure(
        target,
        {
          ...snapshot,
          turnItems: [
            failure("queued_start_failed"),
            { ...call, output: undefined, outputOmitted: true },
          ],
        },
        true,
      ),
    ).toMatchObject({ destinations: [], retryId: null });
  });

  it("suppresses stale failures after a newer turn and refuses retry from cached state", () => {
    const detail = { ...projection([failure("queued_start_failed")]), visibleTurnItems: [] };
    expect(deriveMobileDispatcherFailure(target, detail, false)?.retryId).toBeNull();
    expect(
      deriveMobileDispatcherFailure(
        target,
        {
          ...detail,
          runs: [run, { ...run, ordinal: 2, id: RunId.make("new-run"), status: "completed" }],
        },
        true,
      ),
    ).toBeNull();
  });
});

describe("requests that outlive a replaced Dispatcher", () => {
  const replacementId = ThreadId.make("replacement");
  const recovered = {
    fromThreadId: threadId,
    fromMessageId: messageId,
    threadId: replacementId,
    messageId: MessageId.make("sent-again"),
  };

  it("follows the request to the Dispatcher that received it", () => {
    const failed = {
      ...record,
      runId,
      failure: { message: "The provider stopped" },
      retry: { environmentId, threadId, messageId, routingRequestId },
      sentAgain: true,
    } satisfies DispatcherRecovery;
    const other = { ...record, messageId: MessageId.make("another-message") };
    expect(followRecoveredRequests([failed, other], environmentId, [recovered])).toEqual([
      { ...record, threadId: replacementId, messageId: recovered.messageId },
      other,
    ]);
  });

  it("leaves records alone for another computer or once they have moved", () => {
    const records = [record];
    const peer = EnvironmentId.make("peer");
    expect(followRecoveredRequests(records, peer, [recovered])).toBe(records);
    const moved = followRecoveredRequests(records, environmentId, [recovered]);
    expect(followRecoveredRequests(moved, environmentId, [recovered])).toBe(moved);
  });

  it("still finds a held request after the slot has moved on", () => {
    const at = "2026-12-20T23:22:00.000Z";
    const slot = {
      slot: "primary",
      revision: 2,
      status: "ready",
      binding: {
        threadId: replacementId,
        projectId: ProjectId.make("project"),
        threadCreatedAt: at,
        updatedAt: at,
      },
      previousThreadId: threadId,
      modelSummary: null,
      heldRequests: [{ threadId, runId, failedAt: at, reason: "may_have_acted" }],
    } satisfies DispatcherSlotState;
    const targets = dispatcherRecoveryTargets(
      [{ environmentId, slot, reachable: true }],
      () => "VPS",
    );
    // Only the bound Dispatcher carries its slot, so the old one offers no reset.
    expect(targets).toEqual([
      { environmentId, label: "VPS", threadId: replacementId, slot, canOperate: true },
      { environmentId, label: "VPS", threadId, slot: undefined, canOperate: true },
    ]);
  });
});

describe("WeakMap projection index and in-window idle checks", () => {
  const completedRun: OrchestrationV2Run = { ...run, status: "completed", startedAt: now };
  const completedRecord: DispatcherRecovery = {
    ...record,
    runId,
    terminalStatus: "completed",
    attachments: [],
    attachmentNames: [],
  };

  it("caches per-projection and per-tool-item indexes and returns identical results across calls", () => {
    const toolCall = routingTool(2, { ...routed, delivery: "queued" });
    const deferredItem: OrchestrationV2TurnItem = {
      ...item,
      id: TurnItemId.make("deferred-tool"),
      ordinal: 3,
      type: "dynamic_tool",
      status: "completed",
      toolName: "t3-code.t3_thread_read",
      input: { threadId: destination.threadId },
      output: {},
      deferredWork: { cursor: "cursor-1" } as never,
    };
    const detail = {
      ...projection([toolCall, deferredItem], [completedRun]),
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local" as const,
          sourceThreadId: threadId,
          sourceItemId: deferredItem.id,
          item: deferredItem,
        },
      ],
      runtimeRequests: [],
      nodes: [{ id: nodeId, runId }],
    } as unknown as Parameters<typeof recentOrchestratorReceipt>[1];

    expect(getProjectionDispatcherIndex(detail!)).toBe(getProjectionDispatcherIndex(detail!));
    expect(parseDispatcherToolCall(toolCall)).toBe(parseDispatcherToolCall(toolCall));

    const firstObs = observeDispatcherRequest(completedRecord, detail);
    const secondObs = observeDispatcherRequest(completedRecord, detail);
    expect(secondObs).toEqual(firstObs);

    const firstCalls = dispatcherRoutingCalls(completedRecord, detail);
    const secondCalls = dispatcherRoutingCalls(completedRecord, detail);
    expect(secondCalls).toEqual(firstCalls);
    expect(firstCalls).toEqual([toolCall]);

    const firstDeferred = dispatcherDeferredWork(completedRecord, detail);
    const secondDeferred = dispatcherDeferredWork(completedRecord, detail);
    expect(secondDeferred).toEqual(firstDeferred);
    expect(firstDeferred).toEqual([deferredItem.id]);

    const firstReceipt = recentOrchestratorReceipt(environmentId, detail, messageId);
    const secondReceipt = recentOrchestratorReceipt(environmentId, detail, messageId);
    expect(secondReceipt).toEqual(firstReceipt);
    expect(firstReceipt?.entries[0]?.evidence).toEqual({
      operationId: `${routingRequestId}:action-2`,
      kind: "routed",
      target: destination,
    });
  });

  it("marks confirmed completed in-window records idle and wakes on pending input, refusals, or unsaved state", () => {
    const base = {
      ...projection([], [completedRun]),
      visibleTurnItems: [],
      runtimeRequests: [],
      nodes: [{ id: nodeId, runId }],
    };
    expect(isFinishedRecordIdleInProjection(completedRecord, base)).toBe(true);

    // Unsaved attachments must still mount once to persist.
    const { attachments: _attachments, ...withoutAttachments } = completedRecord;
    expect(isFinishedRecordIdleInProjection(withoutAttachments, base)).toBe(false);

    // Pending runtime request on this run must wake.
    expect(
      isFinishedRecordIdleInProjection(completedRecord, {
        ...base,
        runtimeRequests: [
          {
            id: RuntimeRequestId.make("req-1"),
            nodeId,
            status: "pending",
            kind: "user_input",
          } as never,
        ],
      }),
    ).toBe(false);

    // Later-run refusal matching routingRequestId must wake.
    const laterRunId = RunId.make("later-run");
    const laterRefusal = {
      ...routingTool(2, {
        structuredContent: { deliveryDisposition: "destination_unreachable" },
        isError: true,
      }),
      runId: laterRunId,
    };
    expect(
      isFinishedRecordIdleInProjection(completedRecord, {
        ...base,
        turnItems: [laterRefusal],
      }),
    ).toBe(false);

    // Same-run confirmed route is idle once routingObserved and destinations are saved.
    const sameRunRouted = routingTool(2, { ...routed, delivery: "started" });
    const withRoute = { ...base, turnItems: [sameRunRouted] };
    expect(isFinishedRecordIdleInProjection(completedRecord, withRoute)).toBe(false);
    expect(
      isFinishedRecordIdleInProjection(
        { ...completedRecord, routingObserved: true, destinations: [destination] },
        withRoute,
      ),
    ).toBe(true);

    // Same-run compacted call needing detail fetch must not be suppressed.
    expect(
      isFinishedRecordIdleInProjection(
        { ...completedRecord, routingObserved: true, destinations: [destination] },
        {
          ...base,
          turnItems: [{ ...sameRunRouted, output: undefined, outputOmitted: true }],
        },
      ),
    ).toBe(false);

    // Blocked preflight t3_thread_read must not be suppressed.
    const blockedRead: OrchestrationV2TurnItem = {
      ...item,
      id: TurnItemId.make("blocked-read"),
      ordinal: 2,
      type: "dynamic_tool",
      status: "completed",
      toolName: "t3-code.t3_thread_read",
      input: { environmentId: destination.environmentId, threadId: destination.threadId },
      output: {
        structuredContent: { deliveryDisposition: "destination_unreachable" },
        isError: true,
      },
    };
    expect(
      isFinishedRecordIdleInProjection(completedRecord, {
        ...base,
        turnItems: [blockedRead],
      }),
    ).toBe(false);
  });
});
