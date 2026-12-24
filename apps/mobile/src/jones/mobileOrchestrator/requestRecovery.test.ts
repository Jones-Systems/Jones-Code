import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  orchestratorDraftKey,
  orchestratorRecoveryDraftKey,
  orchestratorRequest,
  readOrchestratorDraftKey,
  readOrchestratorRequest,
} from "./draft";
import {
  clarificationDraftKey,
  dispatcherClarifications,
  dispatcherContinuation,
} from "./requestRecovery";

const now = DateTime.makeUnsafe("2026-12-02T07:34:00Z");
const threadId = ThreadId.make("dispatcher");
const messageId = MessageId.make("short-message");
const requestId = RuntimeRequestId.make("clarify-short-message");
const runId = RunId.make("original-run");
const nodeId = NodeId.make("question-node");
const received = "Okay. I'm seeing from that response or whatever, that likely it would be";
const request = {
  id: requestId,
  nodeId,
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input",
  status: "pending",
  responseCapability: { type: "message" },
  createdAt: now,
  resolvedAt: null,
} satisfies OrchestrationV2RuntimeRequest;
const question = {
  id: "rest",
  header: "Clarification",
  question: "Please send the rest so I can route it.",
  options: [],
  allowCustomAnswer: true,
  required: true,
};
const item = {
  id: TurnItemId.make("question"),
  threadId,
  runId,
  nodeId,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  type: "user_input_request",
  requestId,
  responseMode: "message",
  questions: [question],
} satisfies OrchestrationV2TurnItem;
const original = {
  id: messageId,
  threadId,
  role: "user" as const,
  creationSource: "mobile" as const,
  text: orchestratorRequest(received, "original-operation"),
};
const projection = {
  thread: { id: threadId },
  messages: [
    original,
    { ...original, id: MessageId.make("newer-message"), text: orchestratorRequest("Next", "next") },
  ],
  runs: [{ id: runId, userMessageId: messageId }],
  runtimeRequests: [request],
  turnItems: [item],
};

describe("dispatcher delivery recovery", () => {
  it("retains exact whitespace under the original routing identity", () => {
    const raw = " First line\n\n> Another line \n";
    const routingText = orchestratorRequest(raw, "first-send");
    const request = readOrchestratorRequest(routingText)!;
    expect(request).toEqual({ id: "first-send", text: raw });
    expect(routingText).toContain(
      "dispatcher environment ID, thread ID, and owner message ID with a brief image description",
    );
    expect(routingText).toContain("reconcile routing under the original request ID before acting");
    expect(routingText).toContain("If still unknown, hold and report the uncertain delivery.");
  });

  it("recognizes a recovery handoff for the same dispatcher without replacing its ordinary draft", () => {
    const target = { environmentId: EnvironmentId.make("a"), threadId };
    const key = orchestratorRecoveryDraftKey(target);
    expect(key).not.toBe(orchestratorDraftKey(target));
    expect(readOrchestratorDraftKey(key)).toEqual(target);
  });
});

describe("mobile dispatcher prompt", () => {
  it("passes the mobile posture to new threads and honors explicit autonomy", () => {
    const prompt = orchestratorRequest("Take a look at the open PR.", "mobile-default");
    expect(prompt).toContain(
      "Apply this mobile default here and pass it in each new thread's launch message",
    );
    expect(prompt).toContain("low-interruption posture between Standard and Goal Autonomy");
    expect(prompt).toContain("Explicit Goal Autonomy or no responses mode takes full precedence");
    expect(prompt).toContain("Handle routine and reversible choices autonomously");
  });

  it("consults all three council seats before escalating a significant tradeoff", () => {
    const prompt = orchestratorRequest("Improve the layout.", "mobile-council");
    expect(prompt).toContain("Before asking about a nontrivial design or approach tradeoff");
    expect(prompt).toContain(
      "independent recommendations from the Three-provider Council (Neon High, Astra Extra High, Fable 5.2 High)",
    );
    expect(prompt).toContain("Have Neon High synthesize and proceed if a clear winner emerges");
    expect(prompt).toContain("Escalate via t3_request_user_response only when");
    expect(prompt).toContain(
      "a genuinely incomplete or cut-off message leaves owner intent missing",
    );
    expect(prompt).toContain("the council remains split on a high-stakes arbitrary preference");
    expect(prompt).toContain("a real authority or safety boundary requires the owner");
    expect(prompt).toContain(
      "For missing intent, ask one free-text question (omit choices) and wait.",
    );
  });
});

describe("dispatcher clarification recovery", () => {
  it("keeps the exact received text reachable from an older request", () => {
    expect(dispatcherClarifications(projection)).toEqual([
      {
        text: received,
        messageId,
        routingRequestId: "original-operation",
        requestId,
        questionId: "rest",
        responseCapability: "message",
        questions: [{ ...question, multiSelect: false }],
      },
    ]);
  });

  it("opens the dispatcher for ambiguous steers and uses an explicit parent message when available", () => {
    const steeredId = MessageId.make("steered-message");
    const steered = {
      ...original,
      id: steeredId,
      runId,
      text: orchestratorRequest("Steered request", "steer-operation"),
    };
    const sharedRun = { ...projection, messages: [original, steered] };
    expect(dispatcherClarifications(sharedRun)).toEqual([]);
    const userItem = {
      ...item,
      id: TurnItemId.make("steered-item"),
      type: "user_message",
      messageId: steeredId,
      createdBy: "user",
      creationSource: "mobile",
      text: steered.text,
      inputIntent: "steer",
      attachments: [],
    } as const satisfies OrchestrationV2TurnItem;
    expect(
      dispatcherClarifications({
        ...sharedRun,
        turnItems: [userItem, { ...item, parentItemId: userItem.id }],
      }),
    ).toMatchObject([{ messageId: steeredId, routingRequestId: "steer-operation" }]);
    const steeredTurn = ProviderTurnId.make("steered-provider-turn");
    const originalItem = {
      ...userItem,
      id: TurnItemId.make("original-user-item"),
      messageId: original.id,
      providerTurnId: ProviderTurnId.make("original-provider-turn"),
    };
    expect(
      dispatcherClarifications({
        ...sharedRun,
        turnItems: [
          originalItem,
          { ...userItem, providerTurnId: steeredTurn },
          { ...item, providerTurnId: steeredTurn },
        ],
      }),
    ).toMatchObject([{ messageId: steeredId }]);
    expect(
      dispatcherClarifications({
        ...sharedRun,
        turnItems: [
          { ...originalItem, providerTurnId: steeredTurn },
          { ...userItem, providerTurnId: steeredTurn },
          { ...item, providerTurnId: steeredTurn },
        ],
      }),
    ).toEqual([]);
  });

  it("leaves structured and expired requests to the native thread flow", () => {
    expect(
      dispatcherClarifications({
        ...projection,
        turnItems: [
          {
            ...item,
            questions: [{ ...question, options: [{ label: "Yes", description: "Confirm" }] }],
          },
        ],
      })[0]?.questionId,
    ).toBeNull();
    expect(
      dispatcherClarifications({
        ...projection,
        runtimeRequests: [{ ...request, status: "resolved" }],
      }),
    ).toEqual([]);
    expect(
      dispatcherClarifications({
        ...projection,
        messages: [{ ...original, text: "An ordinary message" }],
      }),
    ).toEqual([]);
  });

  it("shows every prompt and choice for a structured request", () => {
    const structured = {
      ...question,
      id: "destination",
      question: "Which destination?",
      options: [{ label: "Workspace", description: "Use the current workspace" }],
    };
    const [clarification] = dispatcherClarifications({
      ...projection,
      turnItems: [{ ...item, questions: [question, structured] }],
    });
    expect(clarification?.questionId).toBeNull();
    expect(clarification?.questions).toEqual([
      { ...question, multiSelect: false },
      { ...structured, multiSelect: false },
    ]);
  });

  it("binds the reply to the original identities and isolates drafts by request and environment", () => {
    const [clarification] = dispatcherClarifications(projection);
    if (!clarification) throw new Error("Expected clarification");
    const reply = "It will be available when the build finishes.\nPlease wait until then.";
    const answer = dispatcherContinuation(clarification, reply);
    expect(answer).toContain(messageId);
    expect(answer).toContain(requestId);
    expect(answer).toContain("original-operation");
    expect(answer).toContain("Reconcile routing under the original request ID before acting.");
    expect(answer.split("\n\n").at(-1)).toBe(reply);
    expect(answer).not.toContain("Handle the following owner request");
    expect(
      clarificationDraftKey({ environmentId: EnvironmentId.make("a"), threadId }, requestId),
    ).not.toEqual(
      clarificationDraftKey({ environmentId: EnvironmentId.make("b"), threadId }, requestId),
    );
    expect(
      clarificationDraftKey({ environmentId: EnvironmentId.make("a"), threadId }, requestId),
    ).not.toEqual(
      clarificationDraftKey(
        { environmentId: EnvironmentId.make("a"), threadId },
        RuntimeRequestId.make("another-clarification"),
      ),
    );
  });
});
