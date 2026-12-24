import { describe, expect, it } from "vite-plus/test";
import type { WorkQueueMetadata } from "@t3tools/contracts/jones/workQueueMetadata";
import type { VoiceReviewRecentEntry } from "@t3tools/contracts/voiceReview";
import { voiceReviewRecentFixture } from "@t3tools/client-runtime/voice-review/fixtures";
import { buildPromptItems, queueItemKey, type PromptItemsInput } from "./promptItems";
import {
  emptyPromptStageMemory,
  rememberPromptStages,
  type PromptStageMemory,
} from "./promptStageMemory";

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
  native_handoff: proof,
  ...overrides,
});
const snapshot = (items: Item[], queueId = "queue", observedAt = 2000): WorkQueueMetadata => ({
  schema: "codex.t3-work-queue-metadata/v2",
  source: {
    queue_id: queueId,
    host_id: "host",
    environment_ref: "native-env",
    exporter_instance_id: "exporter",
  },
  observed_at_ms: observedAt,
  snapshot_token: "a".repeat(64),
  coverage: "complete",
  authority_effect: "none",
  items,
});
const linked: VoiceReviewRecentEntry = {
  ...voiceReviewRecentFixture.entries[0]!,
  text: "Released prompt",
  text_state: "available",
  queue_delivery_links: {
    status: "ready",
    reason: null,
    unlinked_delivery_count: 0,
    deliveries: [
      {
        delivery_id: "delivery",
        queue_request_id: "request",
        payload_sha256: "b".repeat(64),
        destination: { backend: "t3", instance: "instance", thread_id: "thread", project_id: null },
      },
    ],
  },
};
const lostLinks: VoiceReviewRecentEntry = {
  ...linked,
  queue_delivery_links: {
    status: "unavailable",
    reason: "source_unavailable",
    deliveries: [],
  },
};

/** Builds one sample with the session memory and returns the result with the next memory. */
function sample(memory: PromptStageMemory, input: Omit<PromptItemsInput, "drafts" | "memory">) {
  const full = { ...input, drafts: [], memory };
  const result = buildPromptItems(full);
  return { result, memory: rememberPromptStages(memory, full, result) };
}

describe("prompt stage memory", () => {
  it("keeps a proved Sent voice row when a later read loses links", () => {
    const queue = snapshot([queueItem()]);
    const first = sample(emptyPromptStageMemory, {
      recent: [linked],
      snapshot: queue,
      nativeEnvironmentId: "native-env",
    });
    expect(first.result.sent.map((item) => item.key)).toEqual(["voice:released-1"]);
    for (const entry of [lostLinks, { ...linked, queue_delivery_links: null }]) {
      const second = sample(first.memory, {
        recent: [entry],
        snapshot: queue,
        previousSnapshot: queue,
        nativeEnvironmentId: "native-env",
      });
      expect(second.result.queued).toEqual([]);
      expect(second.result.sent).toHaveLength(1);
      expect(second.result.sent[0]).toMatchObject({
        key: "voice:released-1",
        origin: "voice",
        text: { kind: "available", text: "Released prompt" },
      });
      expect(second.result.sent[0]!.destinations[0]).toMatchObject({
        deliveryId: "delivery",
        queueRequestId: "request",
        threadId: "thread",
        backend: "t3",
      });
      // The pairing survives a second read without links, still under current confirmation.
      const third = sample(second.memory, {
        recent: [entry],
        snapshot: queue,
        previousSnapshot: queue,
        nativeEnvironmentId: "native-env",
      });
      expect(third.result.sent.map((item) => item.key)).toEqual(["voice:released-1"]);
    }
  });

  it("forgets the pairing when text is no longer available", () => {
    const queue = snapshot([queueItem()]);
    const first = sample(emptyPromptStageMemory, {
      recent: [linked],
      snapshot: queue,
      nativeEnvironmentId: "native-env",
    });
    const unavailable = sample(first.memory, {
      recent: [{ ...lostLinks, text: null, text_state: "unavailable" }],
      snapshot: queue,
      nativeEnvironmentId: "native-env",
    });
    expect(unavailable.memory.prompts.size).toBe(0);
    expect(unavailable.result.sent.map((item) => item.key)).toEqual([queueItemKey("request")]);
    // Text returning later does not revive a forgotten pairing.
    const returned = sample(unavailable.memory, {
      recent: [lostLinks],
      snapshot: queue,
      nativeEnvironmentId: "native-env",
    });
    expect(returned.result.sent.map((item) => item.key)).toEqual([queueItemKey("request")]);
    expect(returned.result.queued.map((item) => item.key)).toEqual(["voice:released-1"]);

    const left = sample(first.memory, {
      recent: [],
      snapshot: queue,
      nativeEnvironmentId: "native-env",
    });
    expect(left.memory.prompts.size).toBe(0);
    const otherSource = sample(first.memory, {
      recent: [lostLinks],
      snapshot: snapshot([queueItem()], "other-queue"),
      nativeEnvironmentId: "native-env",
    });
    expect(otherSource.memory.prompts.size).toBe(0);
    expect(otherSource.result.sent.map((item) => item.key)).toEqual([queueItemKey("request")]);
  });

  /** Proves the pairing on a trusted complete sample, then returns the remembered memory. */
  function proved(entry: VoiceReviewRecentEntry = linked) {
    return sample(emptyPromptStageMemory, {
      recent: [entry],
      snapshot: snapshot([queueItem()]),
      nativeEnvironmentId: "native-env",
      queueSampleTrusted: true,
    });
  }
  const placement = (result: ReturnType<typeof sample>["result"]) => ({
    queued: result.queued.map((item) => item.key),
    sent: result.sent.map((item) => [item.key, item.confirmation]),
  });
  const queuedOnly = { queued: ["voice:released-1"], sent: [] };

  it.each([
    {
      name: "request present, no handoff, trusted",
      queue: snapshot([queueItem({ native_handoff: null })]),
      trusted: true,
    },
    {
      name: "request present on another thread, trusted",
      queue: snapshot([queueItem({ target: { ...queueItem().target!, thread_id: "another" } })]),
      trusted: true,
    },
    { name: "request absent, untrusted sample", queue: snapshot([]), trusted: false },
    { name: "no snapshot", queue: null, trusted: true },
  ])("keeps the strict rule for $name: Queued", ({ queue, trusted }) => {
    const first = proved();
    for (const entry of [lostLinks, linked]) {
      const later = sample(first.memory, {
        recent: [entry],
        snapshot: queue,
        nativeEnvironmentId: "native-env",
        queueSampleTrusted: trusted,
      });
      // A request confirmed on another thread may stand as its own queue row; the voice row
      // never reaches Sent.
      expect(later.result.sent.some((item) => item.key === "voice:released-1")).toBe(false);
      expect(later.result.queued.map((item) => item.key)).toContain("voice:released-1");
    }
  });

  it("keeps a remembered complete pairing in Sent when a trusted sample no longer lists it", () => {
    const first = proved();
    expect(placement(first.result)).toEqual({
      queued: [],
      sent: [["voice:released-1", "current"]],
    });
    for (const entry of [lostLinks, { ...linked, queue_delivery_links: null }]) {
      const later = sample(first.memory, {
        recent: [entry],
        snapshot: snapshot([], "queue", 2001),
        nativeEnvironmentId: "native-env",
        queueSampleTrusted: true,
      });
      expect(placement(later.result)).toEqual({
        queued: [],
        sent: [["voice:released-1", "remembered"]],
      });
      expect(later.result.sent[0]).toMatchObject({
        text: { kind: "available", text: "Released prompt" },
        time: 1500,
        timeKind: "handoff",
      });
    }
  });

  it("covers an entry whose links are still ready", () => {
    const first = proved();
    const later = sample(first.memory, {
      recent: [linked],
      snapshot: snapshot([], "queue", 2001),
      nativeEnvironmentId: "native-env",
      queueSampleTrusted: true,
    });
    expect(placement(later.result)).toEqual({
      queued: [],
      sent: [["voice:released-1", "remembered"]],
    });
    // A ready link the pairing never proved means the remembered pairing is not the whole prompt.
    const extra: VoiceReviewRecentEntry = {
      ...linked,
      queue_delivery_links: {
        status: "ready",
        reason: null,
        unlinked_delivery_count: 0,
        deliveries: [
          ...(linked.queue_delivery_links?.status === "ready"
            ? linked.queue_delivery_links.deliveries
            : []),
          {
            delivery_id: "delivery-2",
            queue_request_id: "request-2",
            payload_sha256: "c".repeat(64),
            destination: {
              backend: "t3",
              instance: "instance",
              thread_id: "thread",
              project_id: null,
            },
          },
        ],
      },
    };
    const unproved = sample(first.memory, {
      recent: [extra],
      snapshot: snapshot([], "queue", 2001),
      nativeEnvironmentId: "native-env",
      queueSampleTrusted: true,
    });
    expect(placement(unproved.result)).toEqual(queuedOnly);
  });

  it("forgets the pairing for another queue source and stays under Queued", () => {
    const first = proved();
    const other = sample(first.memory, {
      recent: [lostLinks],
      snapshot: snapshot([], "other-queue"),
      nativeEnvironmentId: "native-env",
      queueSampleTrusted: true,
    });
    expect(other.memory.prompts.size).toBe(0);
    expect(placement(other.result)).toEqual(queuedOnly);
  });

  it("treats a different exporter as a different source", () => {
    const first = proved();
    const queue = snapshot([], "queue", 2001);
    const later = sample(first.memory, {
      recent: [linked],
      snapshot: { ...queue, source: { ...queue.source, exporter_instance_id: "restarted" } },
      nativeEnvironmentId: "native-env",
      queueSampleTrusted: true,
    });
    expect(placement(later.result)).toEqual(queuedOnly);
    expect(later.memory.prompts.size).toBe(0);
  });

  it("requires an absence sample later than the one that proved the handoff", () => {
    const first = proved();
    for (const observedAt of [1999, 2000]) {
      const later = sample(first.memory, {
        recent: [lostLinks],
        snapshot: snapshot([], "queue", observedAt),
        nativeEnvironmentId: "native-env",
        queueSampleTrusted: true,
      });
      expect(placement(later.result)).toEqual(queuedOnly);
    }
  });

  it("requires the whole remembered delivery tuple when links remain ready", () => {
    const first = proved();
    const links = linked.queue_delivery_links!;
    const delivery = links.deliveries[0]!;
    for (const changed of [
      { ...delivery, queue_request_id: "other-request" },
      { ...delivery, destination: { ...delivery.destination, project_id: "other-project" } },
    ]) {
      const later = sample(first.memory, {
        recent: [{ ...linked, queue_delivery_links: { ...links, deliveries: [changed] } }],
        snapshot: snapshot([], "queue", 2001),
        nativeEnvironmentId: "native-env",
        queueSampleTrusted: true,
      });
      expect(placement(later.result)).toEqual(queuedOnly);
    }
  });

  it("uses a queue-only receipt when lost links cannot be tied to the previous verified request", () => {
    const first = proved();
    const previousSnapshot = snapshot([queueItem()]);
    const next = snapshot([queueItem()], "queue", 2002);
    for (const [previous, current] of [
      [previousSnapshot, snapshot([queueItem({ payload_sha256: "c".repeat(64) })], "queue", 2002)],
      [snapshot([], "queue", 2001), next],
      [null, next],
    ] as const) {
      const later = sample(first.memory, {
        recent: [lostLinks],
        snapshot: current,
        previousSnapshot: previous,
        nativeEnvironmentId: "native-env",
        queueSampleTrusted: true,
      });
      expect(later.result.sent.map(({ key }) => key)).toEqual([queueItemKey("request")]);
      expect(later.memory.prompts.size).toBe(0);
      const restored = sample(later.memory, {
        recent: [lostLinks],
        snapshot: next,
        previousSnapshot: current,
        nativeEnvironmentId: "native-env",
        queueSampleTrusted: true,
      });
      expect(restored.result.sent.map(({ key }) => key)).toEqual([queueItemKey("request")]);
    }
  });

  it("stays under Queued with empty memory, as after a reload", () => {
    const later = sample(emptyPromptStageMemory, {
      recent: [lostLinks],
      snapshot: snapshot([], "queue", 2001),
      nativeEnvironmentId: "native-env",
      queueSampleTrusted: true,
    });
    expect(placement(later.result)).toEqual(queuedOnly);
  });

  it("stays under Queued when the remembered pairing was incomplete", () => {
    const first = proved({
      ...linked,
      queue_delivery_links: {
        status: "ready",
        reason: null,
        deliveries:
          linked.queue_delivery_links?.status === "ready"
            ? linked.queue_delivery_links.deliveries
            : [],
        unlinked_delivery_count: 1,
      },
    });
    expect(first.memory.prompts.get("released-1")?.complete).toBe(false);
    const later = sample(first.memory, {
      recent: [lostLinks],
      snapshot: snapshot([], "queue", 2001),
      nativeEnvironmentId: "native-env",
      queueSampleTrusted: true,
    });
    expect(placement(later.result)).toEqual(queuedOnly);
  });

  it("never keeps a remembered row once its text is past retention", () => {
    const first = proved();
    for (const entry of [
      { ...lostLinks, text: null, text_state: "unavailable" as const },
      { ...lostLinks, text: null, text_state: "expired" as const },
      { ...lostLinks, draft: { ...lostLinks.draft, state: "deleted" as const } },
    ]) {
      const later = sample(first.memory, {
        recent: [entry],
        snapshot: snapshot([], "queue", 2001),
        nativeEnvironmentId: "native-env",
        queueSampleTrusted: true,
      });
      expect(later.result.sent).toEqual([]);
      expect(later.memory.prompts.size).toBe(0);
    }
  });

  it("a remembered row carries no receipt and never upgrades itself to current", () => {
    const first = proved();
    const record = first.memory.prompts.get("released-1")!;
    expect(record.deliveries[0]!.sentAt).toBe(1500);
    let memory = first.memory;
    for (const entry of [linked, lostLinks, linked]) {
      const later = sample(memory, {
        recent: [entry],
        snapshot: snapshot([], "queue", 2001),
        nativeEnvironmentId: "native-env",
        queueSampleTrusted: true,
      });
      const row = later.result.sent[0]!;
      expect(row.confirmation).toBe("remembered");
      expect(later.result.sentOmitted).toBe(false);
      expect(row.destinations).toHaveLength(1);
      for (const destination of row.destinations) {
        expect(destination.handoff).toBeNull();
        expect(destination.queueItem).toBeNull();
        // Each destination keeps the time its own handoff was confirmed.
        expect(destination.rememberedSentAt).toBe(1500);
      }
      expect(later.result.confirmedRequests.size).toBe(0);
      // The record is carried forward unchanged, never rebuilt from its own Sent row.
      expect(later.memory.prompts.get("released-1")).toBe(record);
      memory = later.memory;
    }
  });
});
