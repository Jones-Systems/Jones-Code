import {
  EnvironmentId,
  MessageId,
  NodeId,
  RunId,
  ScheduledTaskId,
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

import {
  deriveDispatcherFailureRecovery,
  dispatcherRetryInput,
  mobileDispatcherRequestPrefix,
} from "./dispatcher/deriveDispatcherFailureRecovery.ts";
import {
  MOBILE_UI_INGRESS_PROVENANCE,
  applyMessageOriginsEvent,
  resolveMessageOriginBadge,
  supportsMessageIngressProvenance,
} from "./messageOrigins.ts";

describe("messageOrigins client-runtime helpers", () => {
  it("checks the server capability flag", () => {
    expect(
      supportsMessageIngressProvenance({
        capabilities: { supportsMessageIngressProvenance: true },
      }),
    ).toBe(true);
    expect(supportsMessageIngressProvenance({ capabilities: {} })).toBe(false);
    expect(supportsMessageIngressProvenance(null)).toBe(false);
  });

  it("applies snapshot and first-write-wins upsert events", () => {
    const threadId = ThreadId.make("thread-1");
    const msg1 = MessageId.make("msg-1");
    const msg2 = MessageId.make("msg-2");

    const afterSnapshot = applyMessageOriginsEvent(new Map(), {
      type: "snapshot",
      threadId,
      origins: [{ messageId: msg1, channel: "mobile_ui", originLabel: "Mobile" }],
    });
    expect(afterSnapshot.get(msg1)).toEqual({
      messageId: msg1,
      channel: "mobile_ui",
      originLabel: "Mobile",
    });

    const afterDuplicate = applyMessageOriginsEvent(afterSnapshot, {
      type: "upsert",
      threadId,
      origin: { messageId: msg1, channel: "interactive_ui", originLabel: "Manual" },
    });
    expect(afterDuplicate).toBe(afterSnapshot);

    const afterUpsert = applyMessageOriginsEvent(afterSnapshot, {
      type: "upsert",
      threadId,
      origin: { messageId: msg2, channel: "voice_wake", originLabel: "Jarvis · MacBook" },
    });
    expect(afterUpsert.get(msg2)).toEqual({
      messageId: msg2,
      channel: "voice_wake",
      originLabel: "Jarvis · MacBook",
    });
  });

  it("resolves recorded origins for mobile, Jarvis, voice, and queue while hiding ordinary desktop", () => {
    const baseUser = {
      id: "msg-1",
      role: "user",
      text: "Check the build",
      createdBy: "user" as const,
      creationSource: "web" as const,
    };

    expect(resolveMessageOriginBadge({ message: baseUser })).toBeNull();
    expect(
      resolveMessageOriginBadge({
        message: baseUser,
        origin: {
          messageId: MessageId.make("msg-1"),
          channel: "interactive_ui",
          originLabel: "Manual · MacBook",
        },
      }),
    ).toBeNull();

    expect(
      resolveMessageOriginBadge({
        message: baseUser,
        origin: {
          messageId: MessageId.make("msg-1"),
          channel: "mobile_ui",
          originLabel: MOBILE_UI_INGRESS_PROVENANCE.originLabel,
        },
      }),
    ).toEqual({
      kind: "mobile",
      label: "Mobile",
      tooltip: "Sent from Mobile",
    });

    expect(
      resolveMessageOriginBadge({
        message: baseUser,
        origin: {
          messageId: MessageId.make("msg-1"),
          channel: "voice_wake",
          originLabel: "Jarvis · MacBook",
        },
      }),
    ).toEqual({
      kind: "jarvis",
      label: "Jarvis · MacBook",
      tooltip: "Sent from Jarvis · MacBook",
    });

    expect(
      resolveMessageOriginBadge({
        message: baseUser,
        origin: {
          messageId: MessageId.make("msg-1"),
          channel: "voice_ptt",
          originLabel: "Voice · MacBook",
        },
      }),
    ).toEqual({
      kind: "voice",
      label: "Voice · MacBook",
      tooltip: "Sent from Voice · MacBook",
    });
  });

  it("falls back for historical mobile, dispatcher, and direct Jarvis messages", () => {
    expect(
      resolveMessageOriginBadge({
        message: {
          id: "msg-mobile",
          role: "user",
          text: `${mobileDispatcherRequestPrefix}req-1\nGuidance\n\nCheck status`,
          createdBy: "user",
          creationSource: "mobile",
        },
      }),
    ).toEqual({
      kind: "mobile",
      label: "Mobile",
      tooltip: "Sent from Mobile Dispatcher",
    });

    expect(
      resolveMessageOriginBadge({
        message: {
          id: "vcp-message-abc123",
          role: "user",
          text: "Ship the release",
          createdBy: "user",
          creationSource: "server",
        },
      }),
    ).toEqual({
      kind: "jarvis",
      label: "Jarvis",
      tooltip: "Sent from Jarvis",
    });
  });

  it("does not add badges to assistant, automation, agent, or guest messages", () => {
    expect(
      resolveMessageOriginBadge({
        message: { id: "a1", role: "assistant", text: "Done", creationSource: "mobile" },
      }),
    ).toBeNull();
    expect(
      resolveMessageOriginBadge({
        message: {
          id: "u1",
          role: "user",
          text: "Run nightly",
          createdBy: "user",
          creationSource: "mobile",
          scheduledTaskId: ScheduledTaskId.make("sched-1"),
        },
      }),
    ).toBeNull();
    expect(
      resolveMessageOriginBadge({
        message: {
          id: "u2",
          role: "user",
          text: "Forwarded",
          createdBy: "agent",
          creationSource: "mcp",
        },
      }),
    ).toBeNull();
  });
});

const now = DateTime.makeUnsafe("2026-12-02T09:00:00Z");
const ref = { environmentId: EnvironmentId.make("mini"), threadId: ThreadId.make("dispatcher") };
const runId = RunId.make("failed-run");
const nodeId = NodeId.make("root");
const instanceId = ProviderInstanceId.make("claudeAgent");
const message = {
  id: MessageId.make("request"),
  threadId: ref.threadId,
  runId,
  nodeId,
  createdBy: "user",
  creationSource: "mobile",
  role: "user",
  text: "Start the garden planner",
  attachments: [],
  streaming: false,
  createdAt: now,
  updatedAt: now,
} satisfies OrchestrationV2ConversationMessage;
const run = {
  id: runId,
  threadId: ref.threadId,
  userMessageId: message.id,
  ordinal: 1,
  rootNodeId: nodeId,
  status: "failed",
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model: "model" },
  providerThreadId: null,
  activeAttemptId: null,
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
} satisfies OrchestrationV2Run;
const base = {
  threadId: ref.threadId,
  runId,
  nodeId,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  status: "completed" as const,
};
const signInExpired: OrchestrationV2TurnItem = {
  ...base,
  id: TurnItemId.make("error"),
  ordinal: 9,
  type: "error",
  status: "failed",
  failure: {
    code: null,
    class: "permission_error",
    message: "Claude could not authenticate.",
    retryable: false,
  },
};
const tool = (toolName: string): OrchestrationV2TurnItem => ({
  ...base,
  id: TurnItemId.make(toolName),
  ordinal: 2,
  type: "dynamic_tool",
  toolName,
  input: {},
});
const reply = (text: string): OrchestrationV2TurnItem => ({
  ...base,
  id: TurnItemId.make("reply"),
  ordinal: 3,
  type: "assistant_message",
  messageId: MessageId.make("reply"),
  text,
  streaming: false,
});

const derive = (
  items: readonly OrchestrationV2TurnItem[] = [],
  {
    live = true,
    ...projection
  }: {
    live?: boolean;
    messages?: readonly OrchestrationV2ConversationMessage[];
    runs?: readonly OrchestrationV2Run[];
  } = {},
) =>
  deriveDispatcherFailureRecovery({
    ref,
    live,
    slotFailure: null,
    projection: {
      thread: { id: ref.threadId },
      runs: [run],
      messages: [message],
      turnItems: [...items, signInExpired],
      visibleTurnItems: [],
      ...projection,
    },
  });
const sendAgainId = "dispatcher-retry:failed-run";

describe("sending a started Dispatcher request again", () => {
  it("offers a separate, owner-chosen attempt with the failed run's fixed identity", () => {
    const recovery = derive();
    expect(recovery).toMatchObject({ retryId: null, sendAgainId });
    const send = () =>
      dispatcherRetryInput(ref, recovery!, {
        runtimeMode: "full-access",
        interactionMode: "default",
      });
    expect(send()).toMatchObject({
      commandId: sendAgainId,
      message: { messageId: sendAgainId, text: message.text },
      dispatchMode: "queue",
    });
    expect(send()).toEqual(send());
  });

  it("keeps the automatic-safe retry for a prompt that never started", () => {
    expect(
      deriveDispatcherFailureRecovery({
        ref,
        live: true,
        slotFailure: null,
        projection: {
          thread: { id: ref.threadId },
          runs: [{ ...run, startedAt: null }],
          messages: [message],
          turnItems: [
            {
              ...signInExpired,
              failure: {
                code: "queued_start_failed",
                class: "unknown",
                message: "x",
                retryable: false,
              },
            } as OrchestrationV2TurnItem,
          ],
          visibleTurnItems: [],
        },
      }),
    ).toMatchObject({ retryId: sendAgainId, sendAgainId: null });
    // Without that proof an unstarted run offers neither.
    expect(derive([], { runs: [{ ...run, startedAt: null }] })).toMatchObject({
      retryId: null,
      sendAgainId: null,
    });
  });

  it.each([
    "mcp__t3-code__t3_thread_send",
    "t3-code.t3_thread_launch",
    "mcp__t3-code__create_threads",
    "mcp__t3-code__delegate_task",
    "mcp__t3-code__t3_thread_handoff",
    "Bash",
  ])("never offers it after %s", (name) => {
    expect(derive([tool(name)])).toMatchObject({ retryId: null, sendAgainId: null });
  });

  it("allows lookups, which reach no other thread", () => {
    expect(
      derive([tool("mcp__t3-code__t3_routing_index"), tool("t3-code.t3_thread_list")]),
    ).toMatchObject({ sendAgainId });
  });

  it("withholds it after an answer but not after the provider's own error text", () => {
    expect(derive([reply("I sent this to the garden thread.")])?.sendAgainId).toBeNull();
    expect(derive([reply("API Error: 401\nI also started a thread.")])?.sendAgainId).toBeNull();
    expect(derive([reply("API Error: 401 Credentials expired.")])).toMatchObject({ sendAgainId });
    expect(derive([reply("Claude could not authenticate.")])).toMatchObject({ sendAgainId });
  });

  it("withholds it when the state is stale, already sent again, or superseded", () => {
    expect(derive([], { live: false })?.sendAgainId).toBeNull();
    expect(
      derive([], {
        messages: [message, { ...message, id: MessageId.make(sendAgainId), runId: null }],
      })?.sendAgainId,
    ).toBeNull();
    expect(
      derive([], {
        runs: [run, { ...run, id: RunId.make("next"), ordinal: 2, status: "running" }],
      }),
    ).toBeNull();
  });
});
