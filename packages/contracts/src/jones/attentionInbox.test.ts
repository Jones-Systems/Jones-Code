import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  AttentionInboxEvent,
  AttentionInboxInput,
  AttentionInboxItem,
  AttentionInboxSnapshot,
  attentionInboxItemKey,
} from "./attentionInbox.ts";

const decodeAttentionInboxItem = Schema.decodeSync(AttentionInboxItem);
const decodeUnknownAttentionInboxItem = Schema.decodeUnknownSync(AttentionInboxItem);
const decodeAttentionInboxSnapshot = Schema.decodeSync(AttentionInboxSnapshot);
const decodeAttentionInboxEvent = Schema.decodeSync(AttentionInboxEvent);

const base = {
  environmentId: "env-1",
  threadId: "thread-1",
  threadTitle: "Cleanup",
  projectId: "project-1",
  createdAt: "2026-12-06T12:00:00.000Z",
} as const;
const digest = "b".repeat(64);
const hold = {
  holdId: "hold-1",
  revision: 1,
  environmentId: "env-1",
  threadId: "thread-1",
  status: "pending",
  createdAt: base.createdAt,
  expiresAt: "2026-12-06T13:00:00.000Z",
  origin: { channel: "interactive_ui", originLabel: "Manual · MacBook", isVoice: false },
  items: [
    {
      itemId: "i1",
      effectDigest: digest,
      title: "Remove",
      shortExplanation: "Merged.",
      reversibility: "recoverable",
    },
  ],
} as const;

const items = [
  { ...base, kind: "user_input", itemId: "r1", requestId: "r1", questionCount: 2 },
  {
    ...base,
    kind: "tool_approval",
    itemId: "r2",
    requestId: "r2",
    requestKind: "command",
    summary: "Run a command",
    voiceTainted: true,
  },
  { ...base, kind: "guard_hold", itemId: "hold-1", hold },
  { ...base, kind: "secret_request", itemId: "t1", turnItemId: "t1", label: "GitHub token" },
  {
    ...base,
    kind: "start_failure",
    itemId: "run-1",
    runId: "run-1",
    delivery: "not_sent",
    reason: "Codex is not signed in.",
  },
] as const;

describe("AttentionInboxItem", () => {
  it("keeps a secret request apart from user input", () => {
    const secret = items[3];
    expect(() => decodeUnknownAttentionInboxItem({ ...secret, kind: "user_input" })).toThrow();
    const decoded = decodeAttentionInboxItem(secret);
    expect(decoded).not.toHaveProperty("requestId");
    expect(decoded).not.toHaveProperty("questionCount");
  });

  it("keys items by environment, kind and id", () => {
    const keys = items.map(attentionInboxItemKey);
    expect(new Set(keys).size).toBe(items.length);
    expect(attentionInboxItemKey({ ...items[0], environmentId: "env-2" })).not.toBe(keys[0]);
    expect(attentionInboxItemKey({ ...items[0], kind: "secret_request" })).not.toBe(keys[0]);
  });
});

describe("attention inbox wire", () => {
  it("accepts a client that names no kinds, and one that names a kind added later", () => {
    const decode = Schema.decodeUnknownSync(AttentionInboxInput);
    expect(decode({})).toEqual({});
    const later = { accepts: ["start_failure", "added_later"] };
    expect(decode(later)).toEqual(later);
  });

  it("round-trips a snapshot and its deltas", () => {
    const snapshot = {
      environmentId: "env-1",
      revision: 3,
      generatedAt: base.createdAt,
      items,
    } as const;
    expect(decodeAttentionInboxSnapshot(snapshot).items).toHaveLength(items.length);
    const events = [
      { type: "snapshot", snapshot },
      { type: "upsert", revision: 4, item: items[0] },
      {
        type: "remove",
        revision: 5,
        key: { environmentId: "env-1", kind: "guard_hold", itemId: "hold-1" },
      },
    ] as const;
    for (const event of events) expect(decodeAttentionInboxEvent(event).type).toBe(event.type);
  });
});
