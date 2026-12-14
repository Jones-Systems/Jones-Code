// oxlint-disable effecttsgo/node-builtin-import -- Pin the producer fixture bytes with SHA-256.
import * as NodeCrypto from "node:crypto";
import producerV4Raw from "./fixtures/work_queue_metadata_v4.json.fixture?raw";
import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import producerRaw from "./fixtures/work_queue_metadata_v1.json.fixture?raw";
import {
  WorkQueueMetadata,
  WorkQueueMetadataV1,
  WorkQueueMetadataV2,
  WorkQueueMetadataResult,
} from "./workQueueMetadata.ts";

const item = {
  request_id: "request-1",
  workstream_id: "canonical-id",
  canonical_binding: null,
  entry_kind: "ordinary",
  request_kind: "initial",
  lane: "normal",
  queue_state: "unknown",
  submitted_at_ms: null,
  target: null,
  dispatch_status: null,
  native_command_status: null,
  finish_line: "not_tracked",
};
const fixture = {
  schema: "codex.t3-work-queue-metadata/v1",
  source: {
    queue_id: "queue",
    host_id: "host",
    environment_ref: "environment",
    exporter_instance_id: "exporter",
  },
  observed_at_ms: 1_000,
  snapshot_token: "a".repeat(64),
  coverage: "complete",
  items: [item],
  authority_effect: "none",
};
const decode = Schema.decodeUnknownSync(WorkQueueMetadata);
const decodeResult = Schema.decodeUnknownSync(WorkQueueMetadataResult);

describe("work queue metadata contract", () => {
  it("decodes the exact Python producer golden artifact without changing its identity", () => {
    const bytes = new TextEncoder().encode(producerRaw);
    expect(bytes.byteLength).toBe(923);
    expect(bytes[bytes.length - 1]).toBe(125);
    const parsed = JSON.parse(producerRaw);
    const snapshot = decode(parsed);
    expect(snapshot).toEqual(parsed);
    expect(snapshot.snapshot_token).toBe(
      "5a648884903f4aa9d8932802522ff8735c2d2b040c5ec32ede1235001a8015fb",
    );
    expect(snapshot.items[0]).toMatchObject({
      workstream_id: "canonical-work",
      canonical_binding: {
        membership_id: "membership",
        native_reference_id: "native-ref",
        native_thread_id: "thread",
      },
      finish_line: "not_tracked",
    });
  });
  it("preserves raw identity and unknown state without synthesizing completion", () => {
    expect(decode(fixture)).toEqual(fixture);
    expect(() => decode({ ...fixture, items: [{ ...item, finish_line: "completed" }] })).toThrow();
  });
  it("rejects private and unknown fields at every object boundary with default decoding", () => {
    const variants = [
      { ...fixture, prompt: "private" },
      { ...fixture, source: { ...fixture.source, path: "/private" } },
      { ...fixture, items: [{ ...item, body: "private" }] },
      {
        ...fixture,
        items: [
          {
            ...item,
            target: {
              host_id: "host",
              environment_ref: "env",
              thread_id: "thread",
              account: "private",
            },
          },
        ],
      },
    ];
    for (const value of variants) expect(() => decode(value)).toThrow();
    expect(
      decodeResult({
        status: "unavailable",
        reason: "source_unavailable",
        error: "private",
      }),
    ).toEqual({ status: "unavailable", reason: "invalid_artifact" });
  });
  it("rejects unsafe times, excessive items, duplicate requests and invalid discriminants", () => {
    for (const value of [
      { ...fixture, observed_at_ms: Number.MAX_SAFE_INTEGER + 1 },
      { ...fixture, observed_at_ms: -1 },
      { ...fixture, observed_at_ms: 1.5 },
      { ...fixture, schema: "other" },
      {
        ...fixture,
        items: Array.from({ length: 1001 }, (_, index) => ({ ...item, request_id: `r${index}` })),
      },
      { ...fixture, items: [item, item] },
      { ...fixture, items: [{ ...item, queue_state: "success" }] },
      { ...fixture, items: [{ ...item, submitted_at_ms: 1_001 }] },
    ])
      expect(() => decode(value)).toThrow();
  });
  it("accepts only bounded, current-at-sample, exact-thread canonical bindings", () => {
    const binding = {
      owner_id: "owner",
      server_generation: 1,
      registry_version: 0,
      membership_id: "member",
      native_reference_id: "ref",
      source_instance_id: "source",
      native_thread_id: "thread",
      authority_namespace: "namespace",
      store_generation: 1,
      expires_at: "2026-10-04T12:00:00.123456Z",
    };
    const bound = {
      ...item,
      canonical_binding: binding,
      target: { host_id: "host", environment_ref: "environment", thread_id: "thread" },
    };
    expect(decode({ ...fixture, items: [bound] }).items[0]?.canonical_binding).toEqual(binding);
    for (const change of [
      { expires_at: "1970-01-01T00:00:00Z" },
      { expires_at: "2026-02-30T12:00:00Z" },
      { native_thread_id: "other" },
      { store_generation: 0 },
      { private_evidence: "secret" },
    ]) {
      expect(() =>
        decode({ ...fixture, items: [{ ...bound, canonical_binding: { ...binding, ...change } }] }),
      ).toThrow();
    }
  });
});

const handoff = {
  command_id: "native-command",
  message_id: "native-message",
  command_status: "accepted",
  correlation_status: "exact",
  receipt_sequence: 0,
  turn_id: "native-turn",
  turn_state: "pending",
  observed_at_ms: 1_000,
};
const v2Item = {
  ...item,
  target: { host_id: "host", environment_ref: "environment", thread_id: "thread" },
  payload_sha256: "b".repeat(64),
  native_handoff: handoff,
};
const v2 = { ...fixture, schema: "codex.t3-work-queue-metadata/v2", items: [v2Item] };

const compiledEncodeSync1 = Schema.encodeSync(WorkQueueMetadata);
const compiledDecodeUnknownSync2 = Schema.decodeUnknownSync(WorkQueueMetadataV1);
const compiledDecodeUnknownSync3 = Schema.decodeUnknownSync(WorkQueueMetadataV2);

describe("v2 native handoff metadata", () => {
  it("round trips v1 unchanged and accepts nullable v2 evidence without manufacturing proof", () => {
    expect(compiledEncodeSync1(decode(fixture))).toEqual(fixture);
    expect(compiledDecodeUnknownSync2(fixture)).toEqual(fixture);
    expect(compiledDecodeUnknownSync3(v2)).toEqual(v2);
    expect(decode(v2)).toEqual(v2);
    const unconfirmed = { ...v2, items: [{ ...item, payload_sha256: null, native_handoff: null }] };
    expect(decode(unconfirmed)).toEqual(unconfirmed);
    expect(() => decode({ ...fixture, items: [v2Item] })).toThrow();
  });
  it("rejects absent, partial, unknown, unsafe, or unbound proof", () => {
    const { turn_id: _turn, ...partial } = handoff;
    for (const change of [
      { native_handoff: partial },
      { native_handoff: { ...handoff, receipt_sequence: Number.MAX_SAFE_INTEGER + 1 } },
      { native_handoff: { ...handoff, receipt_sequence: -1 } },
      { native_handoff: { ...handoff, observed_at_ms: 0.5 } },
      { native_handoff: { ...handoff, command_status: "rejected" } },
      { native_handoff: { ...handoff, correlation_status: "inferred" } },
      { native_handoff: { ...handoff, turn_state: "success" } },
      { native_handoff: { ...handoff, text: "private" } },
      { native_handoff: { ...handoff, command_id: "x".repeat(513) } },
      { payload_sha256: "A".repeat(64) },
      { payload_sha256: null },
      { target: null },
    ])
      expect(() => decode({ ...v2, items: [{ ...v2Item, ...change }] })).toThrow();
    expect(() => decode({ ...v2, items: [item] })).toThrow();
    for (const turn_state of ["pending", "running", "completed", "interrupted", "error"]) {
      expect(
        decode({ ...v2, items: [{ ...v2Item, native_handoff: { ...handoff, turn_state } }] }),
      ).toMatchObject({ items: [{ native_handoff: { turn_state } }] });
    }
  });
});

const pendingHandoff = { ...handoff, correlation_status: "pending", turn_id: null };
const v3 = {
  ...v2,
  schema: "codex.t3-work-queue-metadata/v3",
  items: [{ ...v2Item, native_handoff: pendingHandoff }],
};

describe("v3 recorded handoff metadata", () => {
  it("preserves accepted pre-start evidence without inventing an exact turn", () => {
    expect(decode(v3)).toEqual(v3);
    expect(compiledEncodeSync1(decode(v3))).toEqual(v3);
    expect(decode({ ...v3, items: [v2Item] })).toEqual({ ...v3, items: [v2Item] });
    const unconfirmed = { ...v3, items: [{ ...v2Item, native_handoff: null }] };
    expect(decode(unconfirmed)).toEqual(unconfirmed);
    expect(() => decode({ ...v3, schema: v2.schema })).toThrow();
  });
  it.each(["error", "interrupted"])(
    "preserves the same recorded receipt when a pre-start handoff becomes %s",
    (terminalState) => {
      for (const turn_state of ["pending", terminalState]) {
        const native_handoff = { ...pendingHandoff, turn_state };
        const sample = { ...v3, items: [{ ...v2Item, native_handoff }] };
        expect(decode(sample)).toEqual(sample);
        expect(compiledEncodeSync1(decode(sample))).toEqual(sample);
        expect(() => decode({ ...sample, schema: v2.schema })).toThrow();
      }
    },
  );
  it("rejects contradictory, incomplete, unbound and private v3 proof", () => {
    const { turn_state: _state, ...missingState } = pendingHandoff;
    const { turn_id: _turnId, ...missingTurn } = pendingHandoff;
    for (const native_handoff of [
      { ...pendingHandoff, turn_id: "invented-turn" },
      { ...pendingHandoff, turn_state: "running" },
      { ...pendingHandoff, turn_state: "completed" },
      { ...pendingHandoff, turn_state: null },
      { ...pendingHandoff, correlation_status: "exact" },
      { ...pendingHandoff, correlation_status: "inferred" },
      { ...pendingHandoff, command_status: "rejected" },
      { ...pendingHandoff, receipt_sequence: 0.5 },
      { ...pendingHandoff, text: "private" },
      missingState,
      missingTurn,
    ]) {
      expect(() => decode({ ...v3, items: [{ ...v2Item, native_handoff }] })).toThrow();
    }
    for (const change of [{ target: null }, { payload_sha256: null }, { text: "private" }]) {
      expect(() => decode({ ...v3, items: [{ ...v3.items[0], ...change }] })).toThrow();
    }
    expect(() => decode({ ...v3, text: "private" })).toThrow();
  });
});

const v4 = JSON.parse(producerV4Raw);
describe("v4 assignment metadata", () => {
  it("mirrors the frozen producer bytes and preserves all states and absent intents", () => {
    expect(new TextEncoder().encode(producerV4Raw).byteLength).toBe(7483);
    expect(NodeCrypto.createHash("sha256").update(producerV4Raw).digest("hex")).toBe(
      "17ae0653442857991848476847676481fee5c593f88a1056a4ff3f275cbbac1b",
    );
    expect(decode(v4)).toEqual(v4);
    expect(compiledEncodeSync1(decode(v4))).toEqual(v4);
    expect(
      v4.items
        .map((row: { assignment: { state: string } | null }) => row.assignment?.state ?? null)
        .sort(),
    ).toEqual(
      [
        null,
        "issued",
        "pending",
        "satisfied",
        "conflict",
        "rejected",
        "unavailable",
        "unsupported",
        "permanent",
        "excluded",
        "cancelled",
      ].sort(),
    );
  });
  it("preserves old versions and rejects v4 fields on their closed items", () => {
    for (const old of [fixture, v2, v3]) {
      expect(compiledEncodeSync1(decode(old))).toEqual(old);
      expect(() =>
        decode({ ...old, items: old.items.map((row) => ({ ...row, assignment: null })) }),
      ).toThrow();
    }
  });
  it("rejects missing, private, unsafe and future assignment data", () => {
    const row = v4.items.find((value: { assignment: unknown }) => value.assignment !== null);
    const assignment = row.assignment;
    const withAssignment = (value: unknown) => ({ ...v4, items: [{ ...row, assignment: value }] });
    for (const change of [
      { name: "private" },
      { prompt: "private" },
      { state: "committed" },
      { reason: "assignment_rejected:arbitrary detail" },
      { reason: "assignment_unavailable:unknown" },
      { workstream_id: "unsafe name" },
      { workstream_id: null },
      { observed_workstream_id: "bad\nvalue" },
      { operation_id: "x".repeat(129) },
      { updated_at: -1 },
      { updated_at: 0.5 },
      { updated_at: "1970-01-01T00:00:00Z" },
      { updated_at: v4.observed_at_ms + 1 },
      { updated_at: Number.MAX_SAFE_INTEGER + 1 },
    ])
      expect(() => decode(withAssignment({ ...assignment, ...change }))).toThrow();
    for (const key of Object.keys(assignment)) {
      const incomplete = { ...assignment };
      delete incomplete[key];
      expect(() => decode(withAssignment(incomplete))).toThrow();
    }
    const { assignment: _assignment, ...missing } = row;
    expect(() => decode({ ...v4, items: [missing] })).toThrow();
    expect(() => decode({ ...v4, private: "secret" })).toThrow();
    expect(decode(withAssignment(null))).toMatchObject({ items: [{ assignment: null }] });
    for (const updated_at of [null, 0, v4.observed_at_ms]) {
      expect(decode(withAssignment({ ...assignment, updated_at }))).toMatchObject({
        items: [{ assignment: { updated_at } }],
      });
    }
  });
});
