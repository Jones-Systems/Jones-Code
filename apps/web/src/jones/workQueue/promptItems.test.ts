import { describe, expect, it } from "vite-plus/test";
import type { WorkQueueMetadata } from "@t3tools/contracts/jones/workQueueMetadata";
import type { VoiceReviewRecentEntry } from "@t3tools/contracts/voiceReview";
import { voiceReviewRecentFixture } from "@t3tools/client-runtime/voice-review/fixtures";
import {
  buildPromptItems,
  findPromptItem,
  hasConfirmedHandoff,
  queueItemKey,
  voiceItemKey,
} from "./promptItems";
import { itemStatus } from "./promptPresentation";
import type { ConfirmedSentPrompt } from "./SentPrompts";

type Item = Extract<
  WorkQueueMetadata,
  { schema: "codex.t3-work-queue-metadata/v2" }
>["items"][number];

const proof = {
  command_id: "native-command",
  message_id: "message",
  command_status: "accepted",
  correlation_status: "exact",
  receipt_sequence: 0,
  turn_id: "turn",
  turn_state: "pending",
  observed_at_ms: 1500,
} as const;
const queueItem = (overrides: Partial<Item> = {}): Item => ({
  request_id: "request",
  workstream_id: "workstream",
  canonical_binding: null,
  entry_kind: "ordinary",
  request_kind: "initial",
  lane: "normal",
  queue_state: "waiting_remote",
  submitted_at_ms: 1000,
  target: { host_id: "host", environment_ref: "native-env", thread_id: "thread" },
  dispatch_status: "accepted",
  native_command_status: "accepted",
  finish_line: "not_tracked",
  payload_sha256: "b".repeat(64),
  native_handoff: null,
  ...overrides,
});
const snapshot = (items: Item[]): WorkQueueMetadata => ({
  schema: "codex.t3-work-queue-metadata/v2",
  source: {
    queue_id: "queue",
    host_id: "host",
    environment_ref: "native-env",
    exporter_instance_id: "exporter",
  },
  observed_at_ms: 2000,
  snapshot_token: "a".repeat(64),
  coverage: "complete",
  authority_effect: "none",
  items,
});
const delivery = (id: string, request: string, thread = "thread") => ({
  delivery_id: id,
  queue_request_id: request,
  payload_sha256: "b".repeat(64),
  destination: { backend: "t3", instance: "instance", thread_id: thread, project_id: null },
});
const voice = (
  deliveries: ReturnType<typeof delivery>[],
  overrides: Partial<VoiceReviewRecentEntry> = {},
): VoiceReviewRecentEntry => ({
  ...voiceReviewRecentFixture.entries[0]!,
  text: "Released prompt",
  queue_delivery_links: { status: "ready", reason: null, unlinked_delivery_count: 0, deliveries },
  ...overrides,
});
const pendingDraft = voiceReviewRecentFixture.entries[1]!.draft;

describe("Prompts item model", () => {
  it("places a direct acceptance in Sent and keeps a blocked delivery visible for recovery", () => {
    const accepted = voice([], {
      direct_delivery_receipts: [
        {
          environmentId: "linked-host",
          threadId: "dispatcher:fixture",
          commandId: "native-command",
          messageId: "native-message",
          acceptedSequence: 42,
        },
      ],
    });
    const blocked = voice([], {
      draft: { ...accepted.draft, id: "blocked" },
      direct_delivery_receipts: [{ failureCategory: "dispatcher_needs_reset" }],
    });
    const items = buildPromptItems({
      drafts: [],
      recent: [accepted, blocked],
      snapshot: null,
      nativeEnvironmentId: null,
    });
    expect(items.sent.map(({ entry }) => entry)).toEqual([accepted]);
    expect(items.queued.map(({ entry }) => entry)).toEqual([blocked]);
  });
  it("counts a direct send as Sent only when every delivery is a proved acceptance", () => {
    const accepted = {
      environmentId: "linked-host",
      threadId: "dispatcher:fixture",
      commandId: "native-command",
      messageId: "native-message",
      acceptedSequence: 42,
    } as const;
    const directOnly = {
      status: "ready",
      reason: null,
      deliveries: [],
      unlinked_delivery_count: 0,
    } as const;
    const cases: readonly (readonly [
      string,
      Partial<VoiceReviewRecentEntry>,
      "sent" | "queued",
    ])[] = [
      ["represented direct-only send", { queue_delivery_links: directOnly }, "sent"],
      ["older server without links", { queue_delivery_links: null }, "sent"],
      // A deployed broker that counts the direct send as unlinked proves nothing more.
      [
        "unlinked sibling",
        { queue_delivery_links: { ...directOnly, unlinked_delivery_count: 1 } },
        "queued",
      ],
      [
        "unreadable links",
        {
          queue_delivery_links: {
            status: "unavailable",
            reason: "invalid_receipt",
            deliveries: [],
          },
        },
        "queued",
      ],
      ["links never reported", {}, "queued"],
    ];
    for (const [name, links, stage] of cases) {
      const { queue_delivery_links: _links, ...base } = voice([]);
      const entry = { ...base, ...links, direct_delivery_receipts: [accepted] };
      const items = buildPromptItems({
        drafts: [],
        recent: [entry],
        snapshot: null,
        nativeEnvironmentId: null,
      });
      expect([name, items.sent.length, items.queued.length]).toEqual([
        name,
        stage === "sent" ? 1 : 0,
        stage === "queued" ? 1 : 0,
      ]);
      const [item] = stage === "sent" ? items.sent : items.queued;
      expect([name, itemStatus(item!).tone]).toEqual([
        name,
        stage === "sent" ? "success" : "neutral",
      ]);
    }
    // A failed or unknown sibling keeps the prompt out of Sent and asks for attention.
    for (const failureCategory of [
      "no_dispatcher_reachable",
      "dispatcher_needs_reset",
      "dispatcher_needs_checkout",
      "dispatcher_needs_setup",
      "upload_failed_before_send",
      "dispatch_rejected",
      "dispatch_outcome_unknown",
    ] as const) {
      const entry = voice([], {
        queue_delivery_links: directOnly,
        direct_delivery_receipts: [accepted, { failureCategory }],
      });
      const items = buildPromptItems({
        drafts: [],
        recent: [entry],
        snapshot: null,
        nativeEnvironmentId: null,
      });
      expect([failureCategory, items.sent.length, items.queued.length]).toEqual([
        failureCategory,
        0,
        1,
      ]);
      expect(itemStatus(items.queued[0]!)).toMatchObject({
        label: "Dispatcher needs attention",
        tone: "warning",
      });
    }
  });
  it("places non-terminal drafts in Pending and released voice prompts in Queued", () => {
    const deleted = voiceReviewRecentFixture.entries[2]!.draft;
    const result = buildPromptItems({
      drafts: [pendingDraft, deleted],
      recent: [voiceReviewRecentFixture.entries[0]!],
      snapshot: null,
      nativeEnvironmentId: null,
    });
    expect(result.pending.map((item) => item.key)).toEqual([voiceItemKey(pendingDraft.id)]);
    expect(result.pending[0]).toMatchObject({
      stage: "pending",
      origin: "voice",
      text: { kind: "available", text: pendingDraft.text },
      timeKind: "captured",
    });
    expect(result.queued.map((item) => item.key)).toEqual(["voice:released-1"]);
    expect(result.queued[0]!.text).toEqual({
      kind: "available",
      text: voiceReviewRecentFixture.entries[0]!.text,
    });
    expect(result.sent).toEqual([]);
    expect(result.sourceBound).toBe(false);
  });

  it("moves only a proved delivery to Sent and keeps the voice text with it", () => {
    const result = buildPromptItems({
      drafts: [],
      recent: [voice([delivery("delivery", "request")])],
      snapshot: snapshot([queueItem({ native_handoff: proof })]),
      nativeEnvironmentId: "native-env",
    });
    expect(result.queued).toEqual([]);
    expect(result.sent).toHaveLength(1);
    const item = result.sent[0]!;
    expect(item).toMatchObject({
      key: "voice:released-1",
      origin: "voice",
      text: { kind: "available", text: "Released prompt" },
      timeKind: "handoff",
    });
    expect(item.destinations).toHaveLength(1);
    expect(item.destinations[0]).toMatchObject({
      deliveryId: "delivery",
      queueRequestId: "request",
      threadId: "thread",
      targetEnvironmentRef: "native-env",
    });
    expect(item.destinations[0]!.handoff?.providerState).toBe("pending");
    expect([...result.confirmedRequests]).toEqual(["request"]);
    expect(findPromptItem(result, "voice:released-1")).toBe(item);
    expect(findPromptItem(result, "voice:missing")).toBeNull();
  });

  it("uses the correlated submission time for a queued voice prompt", () => {
    const result = buildPromptItems({
      drafts: [],
      recent: [voice([delivery("delivery", "request")])],
      snapshot: snapshot([queueItem({ submitted_at_ms: 1800 })]),
      nativeEnvironmentId: "native-env",
    });
    expect(result.queued).toMatchObject([
      { key: "voice:released-1", time: 1800, timeKind: "submitted" },
    ]);
  });

  it("keeps an unproved request in Queued, linked to its one matching delivery", () => {
    const result = buildPromptItems({
      drafts: [],
      recent: [voice([delivery("delivery", "request")])],
      snapshot: snapshot([queueItem()]),
      nativeEnvironmentId: "native-env",
    });
    expect(result.sent).toEqual([]);
    expect(result.queued).toHaveLength(1);
    expect(result.queued[0]!.destinations[0]!.queueItem?.request_id).toBe("request");
  });

  it("does not link a request with an ambiguous or mismatched delivery", () => {
    for (const deliveries of [
      [delivery("one", "request"), delivery("two", "request")],
      [delivery("other-thread", "request", "another-thread")],
    ]) {
      const result = buildPromptItems({
        drafts: [],
        recent: [voice(deliveries)],
        snapshot: snapshot([queueItem()]),
        nativeEnvironmentId: "native-env",
      });
      expect(result.queued.map((item) => item.key)).toEqual([
        "voice:released-1",
        queueItemKey("request"),
      ]);
      expect(
        result.queued[0]!.destinations.every((destination) => destination.queueItem === null),
      ).toBe(true);
    }
  });

  it("degrades duplicate delivery IDs to an invalid receipt without attributing handoff", () => {
    const result = buildPromptItems({
      drafts: [],
      recent: [voice([delivery("same", "request"), delivery("same", "sibling")])],
      snapshot: snapshot([queueItem({ native_handoff: proof })]),
      nativeEnvironmentId: "native-env",
    });
    expect(result.sent).toMatchObject([{ key: queueItemKey("request"), origin: "queue" }]);
    expect(result.queued).toMatchObject([
      {
        key: "voice:released-1",
        destinations: [],
        entry: { queue_delivery_links: { status: "unavailable", reason: "invalid_receipt" } },
      },
    ]);
  });

  it("does not attach voice text when the queue source is bound to another environment", () => {
    const sample = snapshot([queueItem({ native_handoff: proof })]);
    const result = buildPromptItems({
      drafts: [],
      recent: [voice([delivery("delivery", "request")])],
      snapshot: { ...sample, source: { ...sample.source, environment_ref: "foreign-env" } },
      nativeEnvironmentId: "native-env",
    });
    expect(result.sourceBound).toBe(false);
    expect(result.sent).toHaveLength(1);
    expect(result.sent[0]).toMatchObject({
      key: queueItemKey("request"),
      origin: "queue",
      text: { kind: "not_carried" },
    });
    expect(result.queued.map((item) => item.key)).toEqual(["voice:released-1"]);
  });

  it("deleted and expired entries are not placed in Queued", () => {
    const deleted = voiceReviewRecentFixture.entries[2]!;
    const result = buildPromptItems({
      drafts: [],
      recent: [
        { ...deleted, draft: { ...deleted.draft, state: "released", command_id: "c" } },
        {
          ...deleted,
          draft: { ...deleted.draft, id: "e", state: "released", command_id: "c2" },
          text_state: "expired",
        },
        {
          ...deleted,
          draft: { ...deleted.draft, id: "x", state: "expired", command_id: "c3" },
          text_state: "available",
          text: "Expired draft",
        },
        {
          ...deleted,
          draft: { ...deleted.draft, id: "u", state: "released", command_id: "c4" },
          text_state: "unavailable",
          text: null,
        },
      ],
      snapshot: null,
      nativeEnvironmentId: null,
    });
    expect(result.queued.map((item) => [item.key, item.text])).toEqual([
      ["voice:u", { kind: "unavailable" }],
    ]);
  });

  it("a prompt past text retention is counted once across Queued and Sent", () => {
    const sample = snapshot([queueItem({ native_handoff: proof })]);
    const total = (result: ReturnType<typeof buildPromptItems>) =>
      result.queued.length + result.sent.length;
    const before = buildPromptItems({
      drafts: [],
      recent: [voice([delivery("delivery", "request")])],
      snapshot: sample,
      nativeEnvironmentId: "native-env",
    });
    expect(before.sent.map((item) => item.key)).toEqual(["voice:released-1"]);
    expect(total(before)).toBe(1);
    // At text expiry the voice source stops serving the queue links.
    const after = buildPromptItems({
      drafts: [],
      recent: [voice([], { text: null, text_state: "expired", queue_delivery_links: null })],
      snapshot: sample,
      nativeEnvironmentId: "native-env",
    });
    expect(after.queued).toEqual([]);
    expect(after.sent.map((item) => item.key)).toEqual([queueItemKey("request")]);
    expect(total(after)).toBe(1);
  });

  it("an older-broker fully confirmed prompt has no Queued twin", () => {
    const result = buildPromptItems({
      drafts: [],
      recent: [
        voice([delivery("delivery", "request")], {
          queue_delivery_links: {
            status: "ready",
            reason: null,
            deliveries: [delivery("delivery", "request")],
          },
        }),
      ],
      snapshot: snapshot([queueItem({ native_handoff: proof })]),
      nativeEnvironmentId: "native-env",
    });
    expect(result.queued).toEqual([]);
    expect(result.sent).toHaveLength(1);
    expect(result.sent[0]).toMatchObject({ key: "voice:released-1", unlinkedDeliveries: null });
  });

  it("keeps an older-broker prompt in Queued while one of its deliveries is unproved", () => {
    const result = buildPromptItems({
      drafts: [],
      recent: [
        voice([], {
          queue_delivery_links: {
            status: "ready",
            reason: null,
            deliveries: [delivery("delivery", "request"), delivery("other", "other-request")],
          },
        }),
      ],
      snapshot: snapshot([queueItem({ native_handoff: proof })]),
      nativeEnvironmentId: "native-env",
    });
    expect(result.sent.map((item) => item.key)).toEqual(["voice:released-1"]);
    expect(result.queued.map((item) => item.key)).toEqual(["voice:released-1"]);
  });

  it("keeps unlinked delivery counts only when the voice source reports them", () => {
    const result = buildPromptItems({
      drafts: [],
      recent: [
        voice([], {
          queue_delivery_links: {
            status: "ready",
            reason: null,
            unlinked_delivery_count: 2,
            deliveries: [],
          },
        }),
      ],
      snapshot: null,
      nativeEnvironmentId: null,
    });
    expect(result.queued[0]!.unlinkedDeliveries).toBe(2);
  });
});

describe("handoff confirmation", () => {
  const confirmed: ConfirmedSentPrompt = {
    id: "request",
    text: null,
    target: { threadId: "thread", label: null },
    sentAt: 1500,
    confirmation: { status: "confirmed", kind: "handoff-receipt", receiptId: "r", source: "s" },
    sourceLabel: null,
    workstreams: [],
  };
  it("accepts a complete handoff receipt", () => {
    expect(hasConfirmedHandoff(confirmed)).toBe(true);
  });
  it.each([
    { status: "released", kind: "handoff-receipt", receiptId: "r", source: "s" },
    { status: "confirmed", kind: "command-accepted", receiptId: "r", source: "s" },
    { status: "confirmed", kind: "handoff-receipt", receiptId: " ", source: "s" },
    { status: "confirmed", kind: "handoff-receipt", receiptId: "r", source: "" },
    null,
  ])("rejects incomplete confirmation %j", (confirmation) => {
    expect(
      hasConfirmedHandoff({ ...confirmed, confirmation } as unknown as ConfirmedSentPrompt),
    ).toBe(false);
  });
  it("rejects a handoff without a valid time", () => {
    expect(hasConfirmedHandoff({ ...confirmed, sentAt: Number.NaN })).toBe(false);
  });
});
