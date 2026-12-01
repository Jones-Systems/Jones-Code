import { describe, expect, it } from "vite-plus/test";
import type { VoiceReviewRecentEntry, WorkQueueMetadata } from "@t3tools/contracts";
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
const snapshot = (items: Item[], queueId = "queue"): WorkQueueMetadata => ({
  schema: "codex.t3-work-queue-metadata/v2",
  source: {
    queue_id: queueId,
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

  it("never places a row in Sent without current confirmation", () => {
    const first = sample(emptyPromptStageMemory, {
      recent: [linked],
      snapshot: snapshot([queueItem()]),
      nativeEnvironmentId: "native-env",
    });
    for (const queue of [
      snapshot([queueItem({ native_handoff: null })]),
      snapshot([]),
      snapshot([queueItem({ target: { ...queueItem().target!, thread_id: "another" } })]),
      null,
    ]) {
      const later = sample(first.memory, {
        recent: [lostLinks],
        snapshot: queue,
        nativeEnvironmentId: "native-env",
      });
      expect(later.result.sent.some((item) => item.key === "voice:released-1")).toBe(false);
      expect(later.result.queued.map((item) => item.key)).toContain("voice:released-1");
    }
  });
});
