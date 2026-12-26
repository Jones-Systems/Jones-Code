import {
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { orchestratorRequest } from "./draft";
import { resolvePreambleCadence, type CadenceAnchor, type CadenceRequest } from "./preambleCadence";
import { dispatcherPreambleHistory } from "./preambleHistory";

function request(
  number: number,
  preamble: CadenceRequest["preamble"] = "short",
  confirmed = true,
): CadenceRequest {
  return { id: `request-${number}`, messageId: `message-${number}`, preamble, confirmed };
}

describe("dispatcher preamble cadence", () => {
  it("sends full preambles on requests 1, 26, and 51 across ten-turn history windows", () => {
    let anchor: CadenceAnchor | null = null;
    const history: CadenceRequest[] = [];
    for (let number = 1; number <= 51; number++) {
      const decision = resolvePreambleCadence({
        requests: history.slice(-10),
        history: history.length > 10 ? "paged" : "complete",
        anchor,
      });
      expect(decision.preamble, `request ${number}`).toBe(
        [1, 26, 51].includes(number) ? "full" : "short",
      );
      anchor = decision.anchor;
      history.push(request(number, decision.preamble));
    }
  });

  it("refreshes with no anchor or continuity across the paged window", () => {
    const paged = { requests: [request(11), request(12)], history: "paged" } as const;
    expect(resolvePreambleCadence({ ...paged, anchor: null }).preamble).toBe("full");
    const anchor = { anchorFullRequestId: "request-1", subsequentRequestIds: ["request-2"] };
    expect(resolvePreambleCadence({ ...paged, anchor }).preamble).toBe("full");
    expect(resolvePreambleCadence({ ...paged, history: "complete", anchor }).anchor).toBeNull();
  });

  it("deduplicates outbox echoes by message and retries by routing ID", () => {
    const history = [
      request(1, "full"),
      ...Array.from({ length: 23 }, (_, index) => request(index + 2)),
    ];
    const echo = { ...request(24), id: "mismatched-echo", confirmed: false };
    const retry = { ...request(24), messageId: "retry-message", confirmed: false };
    const classify = (...queued: CadenceRequest[]) =>
      resolvePreambleCadence({
        requests: [...history, ...queued],
        history: "complete",
        anchor: null,
      });
    expect(classify(echo, retry).preamble).toBe("short");
    expect(classify(echo, retry, request(25, "short", false)).preamble).toBe("full");
  });

  it("uses provisional full requests while queued and never persists them as anchors", () => {
    const inputs = { history: "paged", anchor: null } as const;
    expect(resolvePreambleCadence({ ...inputs, requests: [request(1, "full", false)] })).toEqual({
      preamble: "short",
      anchor: null,
    });
    expect(resolvePreambleCadence({ ...inputs, requests: [request(2, "short", false)] })).toEqual({
      preamble: "full",
      anchor: null,
    });
  });
});

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("dispatcher");
const now = DateTime.makeUnsafe("2026-12-04T09:00:00Z");
const messageId = MessageId.make("full-message");
const runId = RunId.make("full-run");
const model = ProviderInstanceId.make("dispatcher-provider");
const run = {
  id: runId,
  threadId,
  userMessageId: messageId,
  ordinal: 1,
  rootNodeId: null,
  status: "queued",
  providerInstanceId: model,
  modelSelection: { instanceId: model, model: "selected-model" },
  providerThreadId: null,
  activeAttemptId: null,
  requestedAt: now,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
} satisfies OrchestrationV2Run;
const wrapped = orchestratorRequest("Establish dispatch", "full-request");
const message = {
  id: messageId,
  threadId,
  runId,
  nodeId: null,
  createdBy: "user",
  creationSource: "mobile",
  role: "user",
  text: wrapped,
  streaming: false,
  attachments: [],
  createdAt: now,
  updatedAt: now,
} satisfies OrchestrationV2ConversationMessage;
const item = {
  id: TurnItemId.make("user-input"),
  type: "user_message",
  threadId,
  runId,
  nodeId: null,
  createdBy: "user",
  creationSource: "mobile",
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  title: null,
  status: "completed",
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  messageId,
  text: wrapped,
  inputIntent: "queued_turn",
  attachments: [],
} satisfies OrchestrationV2TurnItem;

describe("dispatcher cadence history", () => {
  it.each(["failed", "cancelled"] as const)("drops a %s pre-start server queue item", (status) => {
    const projection = {
      thread: { id: threadId },
      messages: [message],
      turnItems: [item],
      visibleTurnItems: [],
    };
    const target = { threadId, environmentId };
    const queued = dispatcherPreambleHistory(target, { ...projection, runs: [run] });
    expect(queued.requests).toEqual([
      { messageId, id: "full-request", preamble: "full", confirmed: false },
    ]);
    expect(resolvePreambleCadence({ ...queued, history: "complete", anchor: null }).preamble).toBe(
      "short",
    );
    const removed = dispatcherPreambleHistory(target, {
      ...projection,
      runs: [{ ...run, status }],
    });
    expect(removed.requests).toEqual([]);
    expect(removed.invalidMessageIds.has(messageId)).toBe(true);
    expect(resolvePreambleCadence({ ...removed, history: "complete", anchor: null }).preamble).toBe(
      "full",
    );
  });

  it("reads a user turn item, ignores clarification text, and prefers message echoes with a body", () => {
    const reply = {
      ...message,
      id: MessageId.make("answer"),
      runId: null,
      text: "This is the clarification.",
    };
    const projection = {
      thread: { id: threadId },
      messages: [{ ...message, text: "" }, reply],
      runs: [{ ...run, status: "completed" as const, startedAt: now }],
      turnItems: [item],
      visibleTurnItems: [],
    };
    expect(dispatcherPreambleHistory({ threadId, environmentId }, projection).requests).toEqual([
      { messageId, id: "full-request", preamble: "full", confirmed: true },
    ]);
  });
});
