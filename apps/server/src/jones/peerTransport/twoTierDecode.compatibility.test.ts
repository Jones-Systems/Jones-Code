import {
  literalsWithFallback,
  type CapabilityGate,
  type DegradedDecodeItem,
  type PeerSchemaDescriptor,
} from "@t3tools/contracts/jones/fallback";
import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  collectDegraded,
  decodeOptionalField,
  decodePeerEnvelope,
  decodePeerList,
  negotiateCapabilityFields,
  summarizeVersionSkew,
  type PeerEnvelopeDecodeReason,
  type PeerVersionRelation,
} from "./twoTierDecode.ts";

/*
 * A synthetic roster read checked in both directions between peer schemas 1 and 2. Schema 2 adds
 * a paused status, group rows, an optional usage object and the includeArchived request field.
 */
interface RosterVersion {
  readonly local: PeerSchemaDescriptor;
  readonly Row: Schema.Decoder<unknown>;
  readonly readsUsage: boolean;
  readonly gates: Readonly<Record<string, CapabilityGate>>;
  readonly decodeErrorCode: (code: string) => unknown;
}

const Frame = Schema.Struct({ rows: Schema.Array(Schema.Unknown) });
const Usage = Schema.Struct({ usedPercent: Schema.Number });

const V1Row = Schema.Struct({
  kind: Schema.Literal("thread"),
  id: Schema.String,
  status: literalsWithFallback(["running", "idle"], "unknown"),
});

const encodeV1Row = Schema.encodeSync(V1Row);

const V1: RosterVersion = {
  local: { schemaVersion: 1 },
  Row: V1Row,
  readsUsage: false,
  gates: {},
  decodeErrorCode: Schema.decodeSync(literalsWithFallback(["not_found"], "unknown")),
};

const V2: RosterVersion = {
  local: { schemaVersion: 2 },
  Row: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("thread"),
      id: Schema.String,
      status: literalsWithFallback(["running", "idle", "paused"], "unknown"),
    }),
    Schema.Struct({
      kind: Schema.Literal("group"),
      id: Schema.String,
      members: Schema.Array(Schema.String),
    }),
  ]),
  readsUsage: true,
  gates: { includeArchived: { schemaVersion: 2 } },
  decodeErrorCode: Schema.decodeSync(
    literalsWithFallback(["not_found", "thread_archived"], "unknown"),
  ),
};

// Pinned wire answers, as each peer version sends them.
const ANSWER = {
  v1: '{"ok":true,"schemaVersion":1,"payload":{"rows":[{"kind":"thread","id":"t-1","status":"running"},{"kind":"thread","id":"t-2","status":"idle"}]}}',
  v2: '{"ok":true,"schemaVersion":2,"payload":{"rows":[{"kind":"thread","id":"t-1","status":"running"},{"kind":"thread","id":"t-3","status":"paused","pinned":true},{"kind":"group","id":"g-1","members":["t-1","t-3"]}],"usage":{"usedPercent":42}}}',
  v2BadUsage:
    '{"ok":true,"schemaVersion":2,"payload":{"rows":[{"kind":"thread","id":"t-1","status":"idle"}],"usage":"42%"}}',
  v2Refusal:
    '{"ok":false,"schemaVersion":2,"error":{"code":"thread_archived","message":"The thread is archived.","retryAfterMs":0}}',
  v3NewFrame:
    '{"ok":true,"schemaVersion":3,"result":{"rows":[{"kind":"thread","id":"t-1","status":"running"}]}}',
  v3NoPayload: '{"ok":true,"schemaVersion":3,"payloads":[{"rows":[]}]}',
} as const;

type RosterRead =
  | {
      readonly kind: "rows";
      readonly relation: PeerVersionRelation;
      readonly rows: ReadonlyArray<unknown>;
      readonly usage?: unknown;
      readonly degraded: ReadonlyArray<DegradedDecodeItem>;
    }
  | {
      readonly kind: "refused";
      readonly relation: PeerVersionRelation;
      readonly code: unknown;
      readonly message: string;
    }
  | { readonly kind: "unreadable"; readonly reason: PeerEnvelopeDecodeReason };

const readRoster = (caller: RosterVersion, wire: string): RosterRead => {
  const envelope = decodePeerEnvelope(JSON.parse(wire), Frame);
  if (Result.isFailure(envelope)) return { kind: "unreadable", reason: envelope.failure.reason };
  const { relation } = summarizeVersionSkew(caller.local, {
    schemaVersion: envelope.success.schemaVersion,
  });
  if (!envelope.success.ok) {
    return {
      kind: "refused",
      relation,
      code: caller.decodeErrorCode(envelope.success.error.code),
      message: envelope.success.error.message,
    };
  }
  const rows = decodePeerList(envelope.success.payload.rows, caller.Row, "rows", {
    peerRelation: relation,
  });
  if (!caller.readsUsage) {
    return { kind: "rows", relation, rows: rows.items, degraded: rows.degraded };
  }
  // The frame keeps only declared keys, so optional fields are read from the raw payload.
  const payload = (JSON.parse(wire) as { payload: Record<string, unknown> }).payload;
  const usage = decodeOptionalField(payload, "usage", Usage, "", { peerRelation: relation });
  return {
    kind: "rows",
    relation,
    rows: rows.items,
    ...(usage.status === "decoded" ? { usage: usage.value } : {}),
    degraded: collectDegraded(rows, usage),
  };
};

const status = (raw: string, known: ReadonlyArray<string>) =>
  known.includes(raw)
    ? { value: raw, raw, isFallback: false }
    : { value: "unknown", raw, isFallback: true };
const thread = (id: string, raw: string, known: ReadonlyArray<string>) => ({
  kind: "thread",
  id,
  status: status(raw, known),
});
const V1_STATUS = ["running", "idle"];
const V2_STATUS = ["running", "idle", "paused"];

describe("cross-version reads", () => {
  it("an old caller reads an old peer exactly", () => {
    expect(readRoster(V1, ANSWER.v1)).toEqual({
      kind: "rows",
      relation: "same",
      rows: [thread("t-1", "running", V1_STATUS), thread("t-2", "idle", V1_STATUS)],
      degraded: [],
    });
  });

  it("a new caller reads an old peer, with the field the old peer lacks cleanly absent", () => {
    expect(readRoster(V2, ANSWER.v1)).toEqual({
      kind: "rows",
      relation: "peer_older",
      rows: [thread("t-1", "running", V2_STATUS), thread("t-2", "idle", V2_STATUS)],
      degraded: [],
    });
  });

  it("an old caller reads a new peer, keeping what it can and listing the rest", () => {
    const read = readRoster(V1, ANSWER.v2);
    expect(read).toEqual({
      kind: "rows",
      relation: "peer_newer",
      rows: [thread("t-1", "running", V1_STATUS), thread("t-3", "paused", V1_STATUS)],
      degraded: [{ path: "rows[2]", reason: "newer_peer" }],
    });
    // A relay on the old version forwards the paused status exactly as the new peer sent it.
    const relayed =
      read.kind === "rows" ? encodeV1Row(read.rows[1] as typeof V1Row.Type) : undefined;
    expect(relayed).toEqual({ kind: "thread", id: "t-3", status: "paused" });
  });

  it("a new caller reads a new peer exactly", () => {
    expect(readRoster(V2, ANSWER.v2)).toEqual({
      kind: "rows",
      relation: "same",
      rows: [
        thread("t-1", "running", V2_STATUS),
        thread("t-3", "paused", V2_STATUS),
        { kind: "group", id: "g-1", members: ["t-1", "t-3"] },
      ],
      usage: { usedPercent: 42 },
      degraded: [],
    });
  });

  it("names an unreadable optional field without failing the rows", () => {
    expect(readRoster(V2, ANSWER.v2BadUsage)).toEqual({
      kind: "rows",
      relation: "same",
      rows: [thread("t-1", "idle", V2_STATUS)],
      degraded: [{ path: "usage", reason: "invalid_optional_field" }],
    });
  });

  it("reads a refusal on both versions, falling back on a code it does not know", () => {
    expect(readRoster(V2, ANSWER.v2Refusal)).toEqual({
      kind: "refused",
      relation: "same",
      code: { value: "thread_archived", raw: "thread_archived", isFallback: false },
      message: "The thread is archived.",
    });
    expect(readRoster(V1, ANSWER.v2Refusal)).toEqual({
      kind: "refused",
      relation: "peer_newer",
      code: { value: "unknown", raw: "thread_archived", isFallback: true },
      message: "The thread is archived.",
    });
  });

  it("fails closed on both versions when a future peer changes the envelope", () => {
    for (const caller of [V1, V2]) {
      expect(readRoster(caller, ANSWER.v3NewFrame)).toEqual({
        kind: "unreadable",
        reason: "unexpected_key",
      });
      expect(readRoster(caller, ANSWER.v3NoPayload)).toEqual({
        kind: "unreadable",
        reason: "unexpected_key",
      });
    }
  });
});

describe("cross-version requests", () => {
  const request = { threadId: "t-1", includeArchived: true };
  // An old caller does not know includeArchived, so it never sends it.
  const OLD_REQUEST = { threadId: "t-1" };

  const negotiate = (
    caller: RosterVersion,
    peer: PeerSchemaDescriptor | undefined,
    fields: Readonly<Record<string, unknown>>,
  ) => negotiateCapabilityFields(peer, caller.gates, fields, caller.local);

  it("a new caller leaves out a field an old peer does not support", () => {
    const negotiated = negotiate(V2, V1.local, request);
    expect(negotiated.fields).toEqual({ threadId: "t-1" });
    expect(negotiated.omitted).toEqual([{ field: "includeArchived", requiredSchemaVersion: 2 }]);
    expect(negotiated.skew).toEqual({
      relation: "peer_older",
      localSchemaVersion: 2,
      peerSchemaVersion: 1,
      summary:
        "The linked environment uses an older peer schema (1; this one uses 2). Newer request fields are left out.",
    });
  });

  it("a new caller sends the field to a new peer", () => {
    const negotiated = negotiate(V2, V2.local, request);
    expect(negotiated.fields).toEqual(request);
    expect(negotiated.omitted).toEqual([]);
    expect(negotiated.skew.relation).toBe("same");
  });

  it("an old caller sends its own request unchanged to either peer", () => {
    for (const [peer, relation] of [
      [V1.local, "same"],
      [V2.local, "peer_newer"],
    ] as const) {
      const negotiated = negotiate(V1, peer, OLD_REQUEST);
      expect(negotiated.fields).toEqual(OLD_REQUEST);
      expect(negotiated.omitted).toEqual([]);
      expect(negotiated.skew.relation).toBe(relation);
    }
  });

  it("a new caller sends no gated field to a peer whose version is unknown", () => {
    const negotiated = negotiate(V2, undefined, request);
    expect(negotiated.fields).toEqual({ threadId: "t-1" });
    expect(negotiated.skew.relation).toBe("unknown");
  });
});
