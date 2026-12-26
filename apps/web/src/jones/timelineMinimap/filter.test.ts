import {
  EnvironmentId,
  GuestMessageId,
  MessageId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { MessagesTimelineRow } from "~/components/chat/MessagesTimeline.logic";
import { deriveTimelineMinimapItems } from "~/components/chat/timelineMinimapItems";
import type { ChatMessage } from "~/types";
import { isOwnerTimelineMinimapMessage } from "./filter";

const AT = "2026-12-03T19:00:00Z";

function makeMessage(
  overrides: Omit<Partial<ChatMessage>, "id"> & { id: string; text: string },
): ChatMessage {
  return {
    role: "user",
    runId: null,
    streaming: false,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
    id: MessageId.make(overrides.id),
  };
}

function makeRow(message: ChatMessage): MessagesTimelineRow {
  return {
    kind: "message",
    id: message.id,
    createdAt: message.createdAt,
    showAssistantMeta: false,
    showAssistantCopyButton: false,
    assistantCopyStreaming: false,
    message,
  };
}

describe("isOwnerTimelineMinimapMessage", () => {
  it("accepts explicit and legacy owner user messages", () => {
    expect(
      isOwnerTimelineMinimapMessage(
        makeMessage({
          id: "u1",
          text: "Ship the fix",
          createdBy: "user",
          creationSource: "web",
        }),
      ),
    ).toBe(true);
    expect(
      isOwnerTimelineMinimapMessage(
        makeMessage({
          id: "u2",
          text: "Legacy user message without createdBy",
        }),
      ),
    ).toBe(true);
    expect(
      isOwnerTimelineMinimapMessage(
        makeMessage({
          id: "u3",
          text: "**T3M** · From something I pasted myself",
          createdBy: "user",
          creationSource: "web",
        }),
      ),
    ).toBe(true);
  });

  it("filters out agent-to-agent, server, automation, guest, and idle-compaction messages", () => {
    const excluded: ChatMessage[] = [
      makeMessage({
        id: "t3m-local",
        text: "**T3M** · From [Watchdog](t3-thread://v1/thread-1) · Sent: 12/03 19:08:43\n\nUpdate",
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("thread-1"),
      }),
      makeMessage({
        id: "t3m-linked",
        text: "**T3M** · From Remote · Sent: 12/03 19:08:43\n\nUpdate",
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: {
          environmentId: EnvironmentId.make("env-remote"),
          threadId: ThreadId.make("thread-remote"),
          title: "Remote thread",
        },
      }),
      makeMessage({
        id: "server-wake",
        text: "Delegated task finished.",
        createdBy: "agent",
        creationSource: "server",
      }),
      makeMessage({
        id: "system-actor",
        text: "System notice",
        createdBy: "system",
        creationSource: "server",
      }),
      makeMessage({
        id: "sender-only",
        text: "From another thread without createdBy",
        senderThreadId: ThreadId.make("thread-2"),
      }),
      makeMessage({
        id: "scheduled",
        text: "Check CI",
        createdBy: "agent",
        creationSource: "server",
        scheduledTaskId: ScheduledTaskId.make("sched-1"),
      }),
      makeMessage({
        id: "guest",
        text: "Guest prompt",
        context: {
          version: 1,
          records: [],
          guest: {
            guestMessageId: GuestMessageId.make("guest-1"),
            name: "Alex",
            text: "Guest prompt",
          },
        },
      }),
      makeMessage({
        id: "idle-compact",
        text: "/compact",
        idleCompaction: "beforeCacheExpires",
      }),
      makeMessage({
        id: "legacy-t3m",
        text: "**T3M** · From [Old thread](t3-thread://v1/thread-old) · Sent: 10/20 10:50:00\n\nBody",
      }),
      makeMessage({
        id: "assistant",
        role: "assistant",
        text: "Assistant reply",
      }),
    ];

    for (const message of excluded) {
      expect(isOwnerTimelineMinimapMessage(message), message.id).toBe(false);
    }
  });
});

describe("deriveTimelineMinimapItems with agent-to-agent messages", () => {
  it("omits agent-to-agent turns while keeping owner row indices and assistant previews intact", () => {
    const rows: MessagesTimelineRow[] = [
      makeRow(
        makeMessage({
          id: "owner-1",
          text: "Start the audit",
          createdBy: "user",
          creationSource: "web",
        }),
      ),
      makeRow(
        makeMessage({
          id: "assistant-1",
          role: "assistant",
          text: "Starting the audit now.",
        }),
      ),
      makeRow(
        makeMessage({
          id: "agent-msg-1",
          text: "**T3M** · From [Watchdog](t3-thread://v1/thread-w) · Sent: 12/03 19:08:43\n\nMac mini unreachable",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("thread-w"),
        }),
      ),
      makeRow(
        makeMessage({
          id: "assistant-2",
          role: "assistant",
          text: "Noted from the Watchdog: zero impact.",
        }),
      ),
      makeRow(
        makeMessage({
          id: "owner-2",
          text: "Looks good, wrap up",
          createdBy: "user",
          creationSource: "web",
        }),
      ),
      makeRow(
        makeMessage({
          id: "assistant-3",
          role: "assistant",
          text: "All wrapped up.",
        }),
      ),
    ];

    expect(deriveTimelineMinimapItems(rows)).toEqual([
      {
        id: "owner-1",
        rowIndex: 0,
        userText: "Start the audit",
        assistantText: "Starting the audit now.",
      },
      {
        id: "owner-2",
        rowIndex: 4,
        userText: "Looks good, wrap up",
        assistantText: "All wrapped up.",
      },
    ]);
  });
});
