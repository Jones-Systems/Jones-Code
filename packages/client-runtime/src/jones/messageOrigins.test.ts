import { MessageId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { mobileDispatcherRequestPrefix } from "./dispatcher/deriveDispatcherFailureRecovery.ts";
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
