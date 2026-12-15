import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  VoiceReviewDiagnostics,
  VoiceReviewDraft,
  VoiceReviewDraftList,
  VoiceReviewQueueDeliveryLinks,
  VoiceReviewRecentEntry,
  VoiceReviewSendReviewedResult,
  VoiceReviewRevisionPayload,
  VoiceReviewEditSavePayload,
  VoiceReviewEditCancelPayload,
  VoiceReviewSendOptions,
  VoiceReviewSendReviewedPayload,
} from "./voiceReview.ts";

const draft = {
  id: "capture",
  source_id: "microphone",
  state: "released",
  revision: 2,
  text: "literal transcript",
  transcript_provider: "fixture",
  language: null,
  edited: false,
  created_at: "2026-10-02T00:00:00Z",
  updated_at: "2026-10-02T00:00:00Z",
  due_at: null,
  remaining_ms: null,
  expires_at: "2026-10-03T00:00:00Z",
  command_id: "capture",
  command_status: null,
  reason: null,
  server_now: "2026-10-02T00:00:00Z",
} as const;
const decodeRevision = Schema.decodeUnknownSync(VoiceReviewRevisionPayload);
const decodeEditSave = Schema.decodeUnknownSync(VoiceReviewEditSavePayload);
const decodeEditCancel = Schema.decodeUnknownSync(VoiceReviewEditCancelPayload);

it("decodes broker dependency objects and still emits draft IDs for existing clients", () => {
  const shape = Schema.Struct({ dependencies: VoiceReviewDraft.fields.dependencies });
  const decode = Schema.decodeUnknownSync(shape);
  const encode = Schema.encodeSync(shape);
  const dependency = { draft_id: "prior-capture", revision: 2, kind: "follows" };
  const result = decode({ dependencies: ["legacy-id", dependency] });
  expect(result).toEqual({ dependencies: ["legacy-id", "prior-capture"] });
  expect(encode(result)).toEqual(result);
  expect(decode({})).toEqual({});
  expect(() => decode({ dependencies: [{ ...dependency, revision: 0 }] })).toThrow();
});

describe("voice review mutation wire contract", () => {
  it("rejects coercion, nonpositive revisions, and extra fields", () => {
    const decode = decodeRevision;
    expect(decode({ expected_revision: 1 })).toEqual({ expected_revision: 1 });
    for (const value of [true, false, "1", 0, -1, 1.5, null]) {
      expect(() => decode({ expected_revision: value })).toThrow();
    }
    expect(() => decode({ expected_revision: 1, source_id: "other" })).toThrow();
    expect(() => decode({ expected_revision: 1, edit_handle: "secret" })).toThrow();
  });
  it("requires an edit handle and preserves literal text with the 100000 character ceiling", () => {
    const decode = decodeEditSave;
    const valid = {
      expected_revision: 2,
      edit_handle: "opaque",
      text: " <script>literal</script> ",
    };
    expect(decode(valid)).toEqual(valid);
    expect(() => decode({ ...valid, text: " \n " })).toThrow();
    expect(() => decode({ ...valid, text: "a".repeat(100_001) })).toThrow();
    expect(() => decode({ ...valid, edit_handle: "" })).toThrow();
    expect(() => decodeEditCancel({ expected_revision: 1 })).toThrow();
  });
});

describe("versioned reviewed send wires", () => {
  it("requires a v1 options response with explicit availability and strips unknown keys", () => {
    const decode = Schema.decodeUnknownSync(VoiceReviewSendOptions);
    const empty = {
      schema: "voice.reviewed-send/v1",
      workstream_ids: [],
      can_send_without_workstream: false,
    };
    expect(decode(empty)).toEqual(empty);
    expect(decode({ ...empty, workstream_ids: ["workstream:fixture"] }).workstream_ids).toEqual([
      "workstream:fixture",
    ]);
    for (const value of [
      null,
      { ...empty, schema: "voice.reviewed-send/v2" },
      { ...empty, workstream_ids: [null] },
      { ...empty, workstream_ids: [" "] },
      { ...empty, can_send_without_workstream: "false" },
      { schema: empty.schema, workstream_ids: [] },
    ]) {
      expect(() => decode(value)).toThrow();
    }
    expect(decode({ ...empty, expected_revision: 1 })).toEqual(empty);
  });

  it("strips unknown keys from a reviewed-send result", () => {
    const decode = Schema.decodeUnknownSync(VoiceReviewSendReviewedResult);
    const result = { draft, edit_handle: null };
    expect(decode({ ...result, receipt: "private" })).toEqual(result);
    expect(() => decode({ ...result, edit_handle: "opaque" })).toThrow();
  });

  it("requires a nullable choice and keeps omitted fields distinct from null", () => {
    const decode = Schema.decodeUnknownSync(VoiceReviewSendReviewedPayload);
    const unassigned = { expected_revision: 1, workstream_id: null };
    const named = {
      ...unassigned,
      workstream_id: "workstream:fixture",
      text: " <script>literal</script> ",
      additional_instructions: "Keep formatting.",
      edit_handle: "opaque",
    };
    expect(decode(unassigned)).toEqual(unassigned);
    expect(decode({ ...unassigned, text: " \n " })).toEqual({ ...unassigned, text: " \n " });
    expect(decode(named)).toEqual(named);
    for (const value of [
      { expected_revision: 1 },
      { ...unassigned, expected_revision: "1" },
      { ...unassigned, workstream_id: undefined },
      { ...unassigned, workstream_id: "" },
      { ...unassigned, workstream_id: false },
      { ...unassigned, text: null },
      { ...unassigned, text: undefined },
      { ...unassigned, text: "a".repeat(100_001) },
      { ...unassigned, additional_instructions: null },
      { ...unassigned, additional_instructions: " \n " },
      { ...unassigned, edit_handle: null },
      { ...unassigned, edit_handle: "" },
      { ...unassigned, source_id: "another-source" },
    ]) {
      expect(() => decode(value)).toThrow();
    }
    expect(() => decodeRevision(unassigned)).toThrow();
  });

  it("accepts a reviewed-send edit handle up to the 4096-character mutation limit", () => {
    const decode = Schema.decodeUnknownSync(VoiceReviewSendReviewedPayload);
    const longest = { expected_revision: 1, workstream_id: null, edit_handle: "h".repeat(4096) };
    expect(decode(longest)).toEqual(longest);
    expect(() => decode({ ...longest, edit_handle: "h".repeat(4097) })).toThrow();
  });
});

describe("voice queue delivery links", () => {
  const delivery = {
    delivery_id: "delivery",
    queue_request_id: "request",
    payload_sha256: "a".repeat(64),
    destination: { backend: "codex", instance: "worker", thread_id: "thread", project_id: null },
  };
  const decode = Schema.decodeUnknownSync(VoiceReviewQueueDeliveryLinks);
  it("accepts bounded ready receipts and explicit unavailable outcomes", () => {
    expect(decode({ status: "ready", reason: null, deliveries: [delivery] }).deliveries).toEqual([
      delivery,
    ]);
    for (const unlinked_delivery_count of [0, 1, 199]) {
      expect(
        decode({ status: "ready", reason: null, deliveries: [delivery], unlinked_delivery_count })
          .unlinked_delivery_count,
      ).toBe(unlinked_delivery_count);
    }
    for (const reason of ["forbidden", "source_unavailable", "invalid_receipt", "limit"]) {
      expect(decode({ status: "unavailable", reason, deliveries: [] }).reason).toBe(reason);
    }
  });
  it("rejects contradictory, malformed and oversized receipt projections", () => {
    for (const value of [
      { status: "ready", reason: "forbidden", deliveries: [] },
      { status: "unavailable", reason: null, deliveries: [] },
      { status: "unavailable", reason: "forbidden", deliveries: [delivery] },
      { status: "ready", reason: null, deliveries: Array.from({ length: 201 }, () => delivery) },
      { status: "ready", reason: null, deliveries: [{ ...delivery, payload_sha256: "invalid" }] },
      { status: "later", reason: null, deliveries: [] },
      { status: "unavailable", reason: "later", deliveries: [] },
      { status: "ready", reason: null, deliveries: [delivery], unlinked_delivery_count: 200 },
      { status: "unavailable", reason: "forbidden", deliveries: [], unlinked_delivery_count: 1 },
    ])
      expect(() => decode(value)).toThrow();
  });
  it("strips unknown keys from links, deliveries and destinations", () => {
    const ready = { status: "ready", reason: null, deliveries: [delivery] };
    for (const value of [
      { ...ready, deliveries: [{ ...delivery, prompt: "private" }] },
      {
        ...ready,
        deliveries: [{ ...delivery, destination: { ...delivery.destination, secret: "private" } }],
      },
      { ...ready, detail: "private" },
    ]) {
      const decoded = decode(value);
      expect(decoded).toEqual(ready);
      expect(JSON.stringify(decoded)).not.toContain("private");
    }
  });
  it("rejects invalid unlinked counts without coercion", () => {
    for (const unlinked_delivery_count of [-1, 0.5, 201, "1", true, null]) {
      expect(() =>
        decode({ status: "ready", reason: null, deliveries: [], unlinked_delivery_count }),
      ).toThrow();
    }
    expect(
      decode({ status: "ready", reason: null, deliveries: [], unlinked_delivery_count: 200 })
        .unlinked_delivery_count,
    ).toBe(200);
  });
});

describe("tolerant voice review response fallbacks", () => {
  const decodeDraft = Schema.decodeUnknownSync(VoiceReviewDraft);
  const encodeDraft = Schema.encodeSync(VoiceReviewDraft);
  const decodeEntry = Schema.decodeUnknownSync(VoiceReviewRecentEntry);
  const encodeEntry = Schema.encodeUnknownSync(VoiceReviewRecentEntry);
  const entry = {
    draft,
    text: "literal transcript",
    text_state: "available",
    text_origin: "draft",
    original_source_text: null,
    command_id: "capture",
    workstream_refs: ["native:voice"],
  } as const;

  it("decodes an unknown reason to null and an unknown routing state as absent", () => {
    const decoded = decodeDraft({ ...draft, reason: "rate_limited", routing_state: "superseded" });
    expect(decoded.reason).toBeNull();
    expect("routing_state" in decoded).toBe(false);
    expect(decodeDraft({ ...draft, reason: "capacity", routing_state: "frozen" })).toMatchObject({
      reason: "capacity",
      routing_state: "frozen",
    });
    expect(() => encodeDraft({ ...draft, reason: "rate_limited" } as never)).toThrow();
  });

  it("accepts any dependency kind and still emits draft IDs", () => {
    expect(
      decodeDraft({
        ...draft,
        dependencies: [{ draft_id: "prior", revision: 1, kind: "supersedes" }],
      }).dependencies,
    ).toEqual(["prior"]);
  });

  it("keeps an unknown draft state fatal for that draft", () => {
    expect(() => decodeDraft({ ...draft, state: "archived" })).toThrow();
  });

  it("decodes unknown entry literals to their documented fallbacks", () => {
    const decoded = decodeEntry({
      ...entry,
      text_state: "redacted",
      text_origin: "summary",
      workstream_refs: ["native:voice", "future:voice", 3],
      associations: [{ unknown: true }],
    });
    expect(decoded).toMatchObject({
      text_state: "unavailable",
      text_origin: null,
      workstream_refs: ["native:voice"],
      associations: [],
    });
  });

  it("decodes unreadable queue delivery links as unavailable invalid_receipt", () => {
    for (const links of [
      { status: "superseded", reason: null, deliveries: [] },
      { status: "unavailable", reason: "later", deliveries: [] },
      { status: "ready", reason: null, deliveries: [{ delivery_id: "" }] },
      "ready",
    ]) {
      expect(decodeEntry({ ...entry, queue_delivery_links: links }).queue_delivery_links).toEqual({
        status: "unavailable",
        reason: "invalid_receipt",
        deliveries: [],
      });
    }
    expect(decodeEntry({ ...entry, queue_delivery_links: null }).queue_delivery_links).toBeNull();
    expect("queue_delivery_links" in decodeEntry(entry)).toBe(false);
  });

  it("decodes the omission reason, with a decode-only unknown fallback", () => {
    for (const omission of ["none", "no_command", "text_retention"] as const) {
      const decoded = decodeEntry({ ...entry, queue_delivery_omission: omission });
      expect(decoded.queue_delivery_omission).toBe(omission);
      expect(encodeEntry(decoded)).toMatchObject({ queue_delivery_omission: omission });
    }
    const unknown = decodeEntry({ ...entry, queue_delivery_omission: "policy" });
    expect(unknown.queue_delivery_omission).toBe("unknown");
    expect(() => encodeEntry(unknown)).toThrow();
    expect(decodeEntry(entry).queue_delivery_omission).toBeUndefined();
  });

  it("adds optional list and diagnostics counters that older servers omit", () => {
    const decodeList = Schema.decodeUnknownSync(VoiceReviewDraftList);
    const list = { server_now: draft.server_now, drafts: [draft] };
    expect(decodeList(list).omitted_draft_count).toBeUndefined();
    expect(decodeList({ ...list, omitted_draft_count: 2 }).omitted_draft_count).toBe(2);
    const decodeDiagnostics = Schema.decodeUnknownSync(VoiceReviewDiagnostics);
    const diagnostics = {
      schema: "voice.routing-diagnostics/v1",
      draft_id: draft.id,
      source_id: draft.source_id,
      draft_revision: 1,
      routing_state: "proposed",
      jobs: [],
      unavailable: [],
    };
    expect(decodeDiagnostics(diagnostics).current_draft_revision).toBeUndefined();
    expect(
      decodeDiagnostics({ ...diagnostics, current_draft_revision: 3 }).current_draft_revision,
    ).toBe(3);
  });
});
