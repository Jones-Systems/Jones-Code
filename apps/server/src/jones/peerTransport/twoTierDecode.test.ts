import { DegradedDecodeItem, literalsWithFallback } from "@t3tools/contracts/jones/fallback";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  PeerEnvelopeDecodeError,
  collectDegraded,
  decodeOptionalField,
  decodePeerEnvelope,
  decodePeerList,
  negotiateCapabilityFields,
  summarizeVersionSkew,
  type CapabilityNegotiation,
  type LenientDecodeOptions,
  type OptionalFieldDecode,
  type PeerEnvelopeDecodeReason,
  type PeerListDecode,
  type PeerVersionRelation,
} from "./twoTierDecode.ts";

const Status = literalsWithFallback(["running", "idle", "waiting"], "unknown");
const Row = Schema.Struct({ kind: Schema.Literal("thread"), id: Schema.String, status: Status });
type Row = typeof Row.Type;
const decodeRow = Schema.decodeUnknownSync(Row);
const encodeRow = Schema.encodeSync(Row);
const Usage = Schema.Struct({ usedPercent: Schema.Number, window: Schema.String });
const Frame = Schema.Struct({ rows: Schema.Array(Schema.Unknown) });

const row = (index: number, status = "running") => ({ kind: "thread", id: `t-${index}`, status });
// Shapes a newer peer might send that this build's Row cannot read.
const NEWER_ROWS: ReadonlyArray<unknown> = [
  { kind: "group", id: "g-1", members: ["t-1"] },
  { kind: "thread", id: { scope: "lane", value: "t-9" }, status: "idle" },
  { kind: "thread", id: "t-9", status: { phase: "running" } },
  { kind: "thread", status: "idle" },
  null,
  "t-9",
  42,
];

const isDegradedItem = Schema.is(DegradedDecodeItem);
// Has every envelope field, but as a class instance rather than plain JSON.
class EnvelopeLike {
  readonly ok = true;
  readonly schemaVersion = 1;
  readonly payload = {};
}
const success = (payload: unknown, schemaVersion = 2) => ({ ok: true, schemaVersion, payload });

// Fixed runs and seed keep these properties deterministic and fast in PR CI.
const CHECK = { runs: 300, seed: 20261211, maxShrinks: 40 } as const;

/** Positions of `count` distinct items among `size`, from a fixed-seed generator. */
const seededPositions = (size: number, count: number, seed: number): ReadonlyArray<number> => {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
  const indices = Array.from({ length: size }, (_, index) => index);
  for (let index = size - 1; index > 0; index -= 1) {
    const swap = Math.floor(next() * (index + 1));
    [indices[index], indices[swap]] = [indices[swap]!, indices[index]!];
  }
  return indices.slice(0, count).toSorted((left, right) => left - right);
};

describe("tier 1: the envelope decodes strictly", () => {
  it("decodes a successful answer and its payload frame", () => {
    const decoded = decodePeerEnvelope(success({ rows: [row(1)], cursor: "c-2" }, 3), Frame);
    expect(Result.getOrThrow(decoded)).toEqual({
      ok: true,
      schemaVersion: 3,
      payload: { rows: [row(1)] },
    });
  });

  it("decodes any plain-object payload with the default frame", () => {
    const decoded = decodePeerEnvelope(success({ rows: [], extra: { deep: true } }));
    expect(Result.getOrThrow(decoded)).toEqual(success({ rows: [], extra: { deep: true } }));
  });

  it("decodes a failed answer, trimming its code and ignoring extra error detail", () => {
    const decoded = decodePeerEnvelope({
      ok: false,
      schemaVersion: 2,
      error: { code: " thread_archived ", message: "Archived.", retryAfterMs: 500 },
    });
    expect(Result.getOrThrow(decoded)).toEqual({
      ok: false,
      schemaVersion: 2,
      error: { code: "thread_archived", message: "Archived." },
    });
  });

  const MALFORMED: ReadonlyArray<
    readonly [string, unknown, PeerEnvelopeDecodeReason, string | undefined]
  > = [
    ["null", null, "not_an_object", undefined],
    ["an array", [success({})], "not_an_object", undefined],
    ["a string", '{"ok":true}', "not_an_object", undefined],
    ["a number", 1, "not_an_object", undefined],
    ["undefined", undefined, "not_an_object", undefined],
    ["a Map", new Map([["ok", true]]), "not_an_object", undefined],
    ["a class instance", new EnvelopeLike(), "not_an_object", undefined],
    [
      "success instead of ok",
      { success: true, schemaVersion: 1, payload: {} },
      "unexpected_key",
      "success",
    ],
    ["an extra top-level key", { ...success({}), data: {} }, "unexpected_key", "data"],
    ["no ok", { schemaVersion: 1, payload: {} }, "invalid_outcome", "ok"],
    ["ok as a string", { ...success({}), ok: "true" }, "invalid_outcome", "ok"],
    ["ok as a number", { ...success({}), ok: 1 }, "invalid_outcome", "ok"],
    ["no schemaVersion", { ok: true, payload: {} }, "invalid_schema_version", "schemaVersion"],
    ["schemaVersion 0", success({}, 0), "invalid_schema_version", "schemaVersion"],
    ["a negative schemaVersion", success({}, -1), "invalid_schema_version", "schemaVersion"],
    ["a fractional schemaVersion", success({}, 1.5), "invalid_schema_version", "schemaVersion"],
    [
      "schemaVersion as a string",
      { ...success({}), schemaVersion: "2" },
      "invalid_schema_version",
      "schemaVersion",
    ],
    ["schemaVersion NaN", success({}, Number.NaN), "invalid_schema_version", "schemaVersion"],
    [
      "success with an error",
      { ...success({}), error: { code: "x", message: "" } },
      "incoherent_outcome",
      "error",
    ],
    ["success without a payload", { ok: true, schemaVersion: 1 }, "incoherent_outcome", "payload"],
    [
      "failure with a payload",
      { ok: false, schemaVersion: 1, payload: {}, error: { code: "x", message: "" } },
      "incoherent_outcome",
      "payload",
    ],
    ["failure without an error", { ok: false, schemaVersion: 1 }, "incoherent_outcome", "error"],
    ["an error string", { ok: false, schemaVersion: 1, error: "boom" }, "invalid_error", "error"],
    [
      "a blank error code",
      { ok: false, schemaVersion: 1, error: { code: "  ", message: "m" } },
      "invalid_error",
      "error.code",
    ],
    [
      "a numeric error code",
      { ok: false, schemaVersion: 1, error: { code: 500, message: "m" } },
      "invalid_error",
      "error.code",
    ],
    [
      "no error message",
      { ok: false, schemaVersion: 1, error: { code: "x" } },
      "invalid_error",
      "error.message",
    ],
    ["a null payload", success(null), "invalid_payload_frame", "payload"],
    ["an array payload", success([row(1)]), "invalid_payload_frame", "payload"],
    ["a string payload", success("rows"), "invalid_payload_frame", "payload"],
  ];

  it.each(MALFORMED)("fails closed on %s", (_name, raw, reason, path) => {
    const decoded = decodePeerEnvelope(raw);
    expect(Result.isFailure(decoded)).toBe(true);
    const failure = Result.isFailure(decoded) ? decoded.failure : undefined;
    expect(failure).toBeInstanceOf(PeerEnvelopeDecodeError);
    expect(failure?._tag).toBe("PeerEnvelopeDecodeError");
    expect(failure?.reason).toBe(reason);
    expect(failure?.path).toBe(path);
  });

  it("fails closed when the payload's declared container is missing or mistyped", () => {
    for (const payload of [{}, { rows: "t-1" }, { rows: { 0: row(1) } }, { rows: null }]) {
      const decoded = decodePeerEnvelope(success(payload), Frame);
      expect(Result.isFailure(decoded) && decoded.failure.reason).toBe("invalid_payload_frame");
    }
  });
});

describe("tier 2: list items decode one at a time", () => {
  it.each([1, 5, 100])(
    "keeps the readable rows of 100 when %i come from a newer peer",
    (newerCount) => {
      const newer = new Set(seededPositions(100, newerCount, 20261211 + newerCount));
      const raw = Array.from({ length: 100 }, (_, index) =>
        newer.has(index) ? NEWER_ROWS[index % NEWER_ROWS.length] : row(index),
      );
      const decoded = decodePeerList(raw, Row, "threads");
      expect(decoded.items).toEqual(
        raw.flatMap((item, index) => (newer.has(index) ? [] : [decodeRow(item)])),
      );
      expect(decoded.items).toHaveLength(100 - newerCount);
      expect(decoded.degraded).toEqual(
        [...newer].map((index) => ({ path: `threads[${index}]`, reason: "newer_peer" })),
      );
      expect(decoded.degraded.every(isDegradedItem)).toBe(true);
    },
  );

  it("returns an empty list with nothing degraded for no rows", () => {
    expect(decodePeerList([], Row, "threads")).toEqual({ items: [], degraded: [] });
  });

  it("keeps a row with an unknown status, falling back and keeping the peer's value", () => {
    const decoded = decodePeerList([row(1, "paused"), row(2, "idle")], Row, "threads");
    expect(decoded.degraded).toEqual([]);
    expect(decoded.items[0]?.status).toEqual({ value: "unknown", raw: "paused", isFallback: true });
    expect(encodeRow(decoded.items[0]!)).toEqual(row(1, "paused"));
  });

  it("names the reason from what is known about the peer's version", () => {
    const raw = [row(0), NEWER_ROWS[0]];
    const reasonFor = (peerRelation?: PeerVersionRelation) =>
      decodePeerList(raw, Row, "rows", peerRelation ? { peerRelation } : {}).degraded[0]?.reason;
    expect(reasonFor()).toBe("newer_peer");
    expect(reasonFor("unknown")).toBe("newer_peer");
    expect(reasonFor("peer_newer")).toBe("newer_peer");
    expect(reasonFor("same")).toBe("invalid_list_item");
    expect(reasonFor("peer_older")).toBe("invalid_list_item");
  });

  it("reads every slot of a sparse array", () => {
    const raw: Array<unknown> = [];
    raw[0] = row(0);
    raw[2] = row(2);
    const decoded = decodePeerList(raw, Row, "rows");
    expect(decoded.items).toHaveLength(2);
    expect(decoded.degraded).toEqual([{ path: "rows[1]", reason: "newer_peer" }]);
  });
});

describe("tier 2: optional fields decode on their own", () => {
  const options: ReadonlyArray<LenientDecodeOptions> = [{}, { peerRelation: "same" }];

  it("keeps a missing field absent with nothing degraded", () => {
    for (const record of [{}, { usage: undefined }, { other: 1 }]) {
      expect(decodeOptionalField(record, "usage", Usage, "summary")).toEqual({
        status: "absent",
        value: undefined,
        degraded: [],
      });
    }
  });

  it("decodes a readable field", () => {
    const usage = { usedPercent: 42, window: "weekly" };
    expect(decodeOptionalField({ usage }, "usage", Usage, "summary")).toEqual({
      status: "decoded",
      value: usage,
      degraded: [],
    });
  });

  it("turns an unreadable field into undefined and one degraded entry", () => {
    for (const value of [null, "42%", 42, [], { usedPercent: "42" }, { window: "weekly" }]) {
      for (const option of options) {
        expect(decodeOptionalField({ usage: value }, "usage", Usage, "summary", option)).toEqual({
          status: "degraded",
          value: undefined,
          degraded: [{ path: "summary.usage", reason: "invalid_optional_field" }],
        });
      }
    }
  });

  it("blames a newer peer only when the peer is known to be newer", () => {
    const decoded = decodeOptionalField({ usage: "42%" }, "usage", Usage, "summary", {
      peerRelation: "peer_newer",
    });
    expect(decoded.degraded).toEqual([{ path: "summary.usage", reason: "newer_peer" }]);
  });

  it("reads only the record's own keys", () => {
    const inherited = Object.create({ usage: { usedPercent: 1, window: "w" } }) as Record<
      string,
      unknown
    >;
    expect(decodeOptionalField(inherited, "usage", Usage, "summary").status).toBe("absent");
    expect(decodeOptionalField({}, "toString", Schema.String, "summary").status).toBe("absent");
  });

  it("writes unambiguous paths", () => {
    const at = (key: string, basePath: string) =>
      decodeOptionalField({ [key]: 1 }, key, Schema.String, basePath).degraded[0]?.path;
    expect(at("usage", "")).toBe("usage");
    expect(at("usage", "rows[3]")).toBe("rows[3].usage");
    expect(at("used percent", "summary")).toBe('summary["used percent"]');
    expect(at("", "summary")).toBe('summary[""]');
    expect(at("a.b", "")).toBe('["a.b"]');
  });

  it("collects degraded entries from several reads in order", () => {
    const list = decodePeerList([NEWER_ROWS[0], row(1)], Row, "rows");
    const usage = decodeOptionalField({ usage: 1 }, "usage", Usage, "");
    const absent = decodeOptionalField({}, "cursor", Schema.String, "");
    expect(collectDegraded(list, usage, absent)).toEqual([
      { path: "rows[0]", reason: "newer_peer" },
      { path: "usage", reason: "invalid_optional_field" },
    ]);
  });
});

describe("capability negotiation", () => {
  const gates = { includeArchived: { schemaVersion: 2 }, sort: { schemaVersion: 3 } } as const;
  const request = { threadId: "t-1", includeArchived: true, sort: "recent" };

  it("leaves out each field the peer's version does not reach", () => {
    const negotiated = negotiateCapabilityFields({ schemaVersion: 2 }, gates, request, {
      schemaVersion: 3,
    });
    expect(negotiated.fields).toEqual({ threadId: "t-1", includeArchived: true });
    expect(negotiated.omitted).toEqual([{ field: "sort", requiredSchemaVersion: 3 }]);
    expect(negotiated.skew.relation).toBe("peer_older");
  });

  it("sends every field to a peer that reaches every gate", () => {
    const negotiated = negotiateCapabilityFields({ schemaVersion: 3 }, gates, request, {
      schemaVersion: 3,
    });
    expect(negotiated.fields).toEqual(request);
    expect(negotiated.omitted).toEqual([]);
    expect(negotiated.skew.relation).toBe("same");
  });

  it("sends no gated field to a peer without a readable descriptor", () => {
    for (const peer of [undefined, null, {}, { schemaVersion: 0 }, { schemaVersion: "3" }]) {
      const negotiated = negotiateCapabilityFields(peer, gates, request, { schemaVersion: 3 });
      expect(negotiated.fields).toEqual({ threadId: "t-1" });
      expect(negotiated.omitted.map(({ field }) => field)).toEqual(["includeArchived", "sort"]);
      expect(negotiated.skew.relation).toBe("unknown");
    }
  });

  it("lists only gated fields that had a value, and leaves the request unchanged", () => {
    const sparse = { threadId: "t-1", includeArchived: undefined, sort: "recent" };
    const before = structuredClone(sparse);
    const negotiated = negotiateCapabilityFields({ schemaVersion: 1 }, gates, sparse);
    expect(negotiated.fields).toEqual({ threadId: "t-1" });
    expect("includeArchived" in negotiated.fields).toBe(false);
    expect(negotiated.omitted).toEqual([{ field: "sort", requiredSchemaVersion: 3 }]);
    expect(sparse).toEqual(before);
  });

  it("summarizes version skew calmly", () => {
    const cases = [
      [{ schemaVersion: 2 }, { schemaVersion: 2 }, "same"],
      [{ schemaVersion: 2 }, { schemaVersion: 3 }, "peer_newer"],
      [{ schemaVersion: 3 }, { schemaVersion: 2 }, "peer_older"],
      [{ schemaVersion: 3 }, undefined, "unknown"],
      [undefined, { schemaVersion: 2 }, "unknown"],
    ] as const;
    for (const [local, peer, relation] of cases) {
      const skew = summarizeVersionSkew(local, peer);
      expect(skew.relation).toBe(relation);
      expect(skew.localSchemaVersion).toBe(local?.schemaVersion ?? null);
      expect(skew.peerSchemaVersion).toBe(peer?.schemaVersion ?? null);
      expect(skew.summary.length).toBeGreaterThan(0);
      expect(skew.summary).not.toMatch(/!|error|fail|broken|incompatib|unsafe|danger/iu);
    }
  });
});

// The properties run against a system so that planted faults can show each one has teeth.
interface TwoTierSystem {
  readonly envelope: (raw: unknown) => Result.Result<unknown, PeerEnvelopeDecodeError>;
  readonly list: (
    raw: ReadonlyArray<unknown>,
    basePath: string,
    options: LenientDecodeOptions,
  ) => PeerListDecode<Row>;
  readonly optional: (
    record: Readonly<Record<string, unknown>>,
    basePath: string,
  ) => OptionalFieldDecode<typeof Usage.Type>;
  readonly negotiate: (
    peer: unknown,
    request: Readonly<Record<string, unknown>>,
  ) => CapabilityNegotiation<Readonly<Record<string, unknown>>>;
}

const GATES = { includeArchived: { schemaVersion: 2 }, sort: { schemaVersion: 3 } } as const;

const realSystem: TwoTierSystem = {
  envelope: (raw) => decodePeerEnvelope(raw, Frame),
  list: (raw, basePath, options) => decodePeerList(raw, Row, basePath, options),
  optional: (record, basePath) => decodeOptionalField(record, "usage", Usage, basePath),
  negotiate: (peer, request) => negotiateCapabilityFields(peer, GATES, request),
};

const PLANTED_FAULTS = {
  envelopeDegradesToEmptySuccess: (system: TwoTierSystem): TwoTierSystem => ({
    ...system,
    envelope: (raw) => {
      const decoded = system.envelope(raw);
      return Result.isFailure(decoded) ? Result.succeed(success({ rows: [] }, 1)) : decoded;
    },
  }),
  envelopeIgnoresUnexpectedKeys: (system: TwoTierSystem): TwoTierSystem => ({
    ...system,
    envelope: (raw) => {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw))
        return system.envelope(raw);
      const known = ["ok", "schemaVersion", "payload", "error"];
      return system.envelope(
        Object.fromEntries(Object.entries(raw).filter(([key]) => known.includes(key))),
      );
    },
  }),
  envelopeAcceptsIncoherentOutcome: (system: TwoTierSystem): TwoTierSystem => ({
    ...system,
    envelope: (raw) => {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw))
        return system.envelope(raw);
      const { error: _error, ...rest } = raw as Record<string, unknown>;
      return (raw as Record<string, unknown>).ok === true
        ? system.envelope(rest)
        : system.envelope(raw);
    },
  }),
  listDropsDegraded: (system: TwoTierSystem): TwoTierSystem => ({
    ...system,
    list: (...args) => ({ ...system.list(...args), degraded: [] }),
  }),
  listFailsWholeRead: (system: TwoTierSystem): TwoTierSystem => ({
    ...system,
    list: (...args) => {
      const decoded = system.list(...args);
      return decoded.degraded.length > 0 ? { items: [], degraded: decoded.degraded } : decoded;
    },
  }),
  listMisnumbersPaths: (system: TwoTierSystem): TwoTierSystem => ({
    ...system,
    list: (raw, basePath, options) => {
      const decoded = system.list(raw, basePath, options);
      return {
        ...decoded,
        degraded: decoded.degraded.map((item, position) => ({
          ...item,
          path: `${basePath}[${position}]`,
        })),
      };
    },
  }),
  listAlwaysBlamesNewerPeer: (system: TwoTierSystem): TwoTierSystem => ({
    ...system,
    list: (...args) => {
      const decoded = system.list(...args);
      return {
        ...decoded,
        degraded: decoded.degraded.map((item) => ({ ...item, reason: "newer_peer" as const })),
      };
    },
  }),
  optionalHidesDegraded: (system: TwoTierSystem): TwoTierSystem => ({
    ...system,
    optional: (...args) => {
      const decoded = system.optional(...args);
      return decoded.status === "degraded"
        ? { status: "absent", value: undefined, degraded: [] }
        : decoded;
    },
  }),
  optionalDegradesAbsent: (system: TwoTierSystem): TwoTierSystem => ({
    ...system,
    optional: (record, basePath) => {
      const decoded = system.optional(record, basePath);
      return decoded.status === "absent"
        ? {
            status: "degraded",
            value: undefined,
            degraded: [{ path: `${basePath}.usage`, reason: "invalid_optional_field" }],
          }
        : decoded;
    },
  }),
  negotiationSendsGatedFields: (system: TwoTierSystem): TwoTierSystem => ({
    ...system,
    negotiate: (peer, request) => ({ ...system.negotiate(peer, request), fields: request }),
  }),
  negotiationHidesOmitted: (system: TwoTierSystem): TwoTierSystem => ({
    ...system,
    negotiate: (peer, request) => ({ ...system.negotiate(peer, request), omitted: [] }),
  }),
} as const;

const integer = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));
const pick = <A>(table: ReadonlyArray<A>) =>
  Arbitrary.map(integer(0, table.length - 1), (index) => table[index]!);
const boolean = pick([true, false]);

// Envelope cases: a well-formed envelope and what it decodes to, or one strictness break.
type EnvelopeCase =
  | { readonly raw: unknown; readonly wellFormed: true; readonly expected: unknown }
  | { readonly raw: unknown; readonly wellFormed: false };
type ValueOf<A> = A extends Arbitrary.Arbitrary<infer Value> ? Value : never;
const BREAKS: ReadonlyArray<(envelope: Record<string, unknown>) => unknown> = [
  (envelope) => ({ ...envelope, success: envelope.ok }),
  (envelope) => ({ ...envelope, data: {} }),
  (envelope) => ({ ...envelope, ok: String(envelope.ok) }),
  ({ ok: _ok, ...envelope }) => envelope,
  ({ schemaVersion: _version, ...envelope }) => envelope,
  (envelope) => ({ ...envelope, schemaVersion: 0 }),
  (envelope) => ({ ...envelope, schemaVersion: 2.5 }),
  (envelope) => ({ ...envelope, schemaVersion: "2" }),
  (envelope) =>
    envelope.ok === true
      ? { ...envelope, error: { code: "x", message: "" } }
      : { ...envelope, payload: { rows: [] } },
  ({ payload: _payload, error: _error, ...envelope }) => envelope,
  (envelope) =>
    envelope.ok === true
      ? { ...envelope, payload: { rows: "none" } }
      : { ...envelope, error: { code: " ", message: "m" } },
  (envelope) => (envelope.ok === true ? { ...envelope, payload: [] } : { ...envelope, error: 1 }),
  (envelope) => [envelope],
  () => null,
];
const envelopeCase: Arbitrary.Arbitrary<EnvelopeCase> = Arbitrary.map(
  Arbitrary.all({
    ok: boolean,
    schemaVersion: integer(1, 5),
    rows: integer(0, 3),
    extraPayload: boolean,
    breakIndex: integer(-BREAKS.length, BREAKS.length - 1),
  }),
  ({ ok, schemaVersion, rows, extraPayload, breakIndex }) => {
    const payload = {
      rows: Array.from({ length: rows }, (_, index) => row(index)),
      ...(extraPayload ? { cursor: "c-1" } : {}),
    };
    const envelope: Record<string, unknown> = ok
      ? { ok, schemaVersion, payload }
      : { ok, schemaVersion, error: { code: "denied", message: "No." } };
    // The frame declares only rows, so an extra payload key is read past, not kept.
    const expected = ok ? { ok, schemaVersion, payload: { rows: payload.rows } } : envelope;
    // Negative indices leave the envelope well-formed, so about half the cases are valid.
    return breakIndex < 0
      ? { raw: envelope, wellFormed: true, expected }
      : { raw: BREAKS[breakIndex]!(envelope), wellFormed: false };
  },
);

const RELATIONS: ReadonlyArray<PeerVersionRelation | undefined> = [
  undefined,
  "unknown",
  "same",
  "peer_newer",
  "peer_older",
];
const listCase = Arbitrary.all({
  newer: Arbitrary.array(boolean, { maxLength: 40 }),
  shape: integer(0, NEWER_ROWS.length - 1),
  status: pick(["running", "idle", "paused", "archived"]),
  relation: pick(RELATIONS),
});

const USAGE_VALUES = [
  { usedPercent: 3, window: "session" },
  { usedPercent: 97.5, window: "weekly" },
] as const;
const optionalCase = Arbitrary.all({
  state: pick(["absent", "undefined", "valid", "invalid"] as const),
  value: pick(USAGE_VALUES),
  invalid: pick<unknown>([null, "97%", 97, [], { usedPercent: 1 }, { window: "weekly" }]),
  basePath: pick(["summary", "rows[3]", "a.b"]),
});

const negotiationCase = Arbitrary.all({
  peer: pick<unknown>([
    { schemaVersion: 1 },
    { schemaVersion: 2 },
    { schemaVersion: 3 },
    { schemaVersion: 4 },
    undefined,
    { schemaVersion: 0 },
    { schemaVersion: "3" },
  ]),
  includeArchived: pick<boolean | undefined>([true, false, undefined]),
  sort: pick<string | undefined>(["recent", undefined]),
});

const INVARIANTS = {
  "a malformed envelope never decodes and a well-formed one always does": [
    envelopeCase,
    (system: TwoTierSystem) => (envelope: EnvelopeCase) => {
      const decoded = system.envelope(envelope.raw);
      if (!envelope.wellFormed) {
        return Result.isFailure(decoded) && decoded.failure instanceof PeerEnvelopeDecodeError;
      }
      return (
        Result.isSuccess(decoded) &&
        JSON.stringify(decoded.success) === JSON.stringify(envelope.expected)
      );
    },
  ],
  "every list item is kept in order or named at its own path": [
    listCase,
    (system: TwoTierSystem) =>
      ({ newer, shape, status, relation }: ValueOf<typeof listCase>) => {
        const raw = newer.map((isNewer, index) =>
          isNewer ? NEWER_ROWS[(shape + index) % NEWER_ROWS.length] : row(index, status),
        );
        const decoded = system.list(raw, "rows", relation ? { peerRelation: relation } : {});
        const reason =
          relation === "same" || relation === "peer_older" ? "invalid_list_item" : "newer_peer";
        return (
          JSON.stringify(decoded.items) ===
            JSON.stringify(
              raw.filter((_, index) => !newer[index]).map((item) => decodeRow(item)),
            ) &&
          JSON.stringify(decoded.degraded) ===
            JSON.stringify(
              newer.flatMap((isNewer, index) =>
                isNewer ? [{ path: `rows[${index}]`, reason }] : [],
              ),
            ) &&
          decoded.items.length + decoded.degraded.length === raw.length &&
          decoded.degraded.every(isDegradedItem)
        );
      },
  ],
  "absent, readable and unreadable optional fields stay distinct": [
    optionalCase,
    (system: TwoTierSystem) =>
      ({ state, value, invalid, basePath }: ValueOf<typeof optionalCase>) => {
        const record =
          state === "absent"
            ? { other: 1 }
            : { usage: state === "undefined" ? undefined : state === "valid" ? value : invalid };
        const decoded = system.optional(record, basePath);
        switch (state) {
          case "absent":
          case "undefined":
            return decoded.status === "absent" && decoded.degraded.length === 0;
          case "valid":
            return (
              decoded.status === "decoded" &&
              JSON.stringify(decoded.value) === JSON.stringify(value) &&
              decoded.degraded.length === 0
            );
          case "invalid":
            return (
              decoded.status === "degraded" &&
              decoded.value === undefined &&
              JSON.stringify(decoded.degraded) ===
                JSON.stringify([{ path: `${basePath}.usage`, reason: "invalid_optional_field" }])
            );
        }
      },
  ],
  "a gated field reaches only peers that support it, and every omission is listed": [
    negotiationCase,
    (system: TwoTierSystem) =>
      ({ peer, includeArchived, sort }: ValueOf<typeof negotiationCase>) => {
        const request = { threadId: "t-1", includeArchived, sort };
        const negotiated = system.negotiate(peer, request);
        const version =
          typeof peer === "object" &&
          peer !== null &&
          typeof (peer as { schemaVersion?: unknown }).schemaVersion === "number" &&
          (peer as { schemaVersion: number }).schemaVersion >= 1
            ? (peer as { schemaVersion: number }).schemaVersion
            : 0;
        const expectedFields = {
          threadId: "t-1",
          ...(version >= 2 ? { includeArchived } : {}),
          ...(version >= 3 ? { sort } : {}),
        };
        const expectedOmitted = [
          ...(version < 2 && includeArchived !== undefined
            ? [{ field: "includeArchived", requiredSchemaVersion: 2 }]
            : []),
          ...(version < 3 && sort !== undefined
            ? [{ field: "sort", requiredSchemaVersion: 3 }]
            : []),
        ];
        return (
          Object.keys(negotiated.fields).toSorted().join() ===
            Object.keys(expectedFields).toSorted().join() &&
          Object.entries(expectedFields).every(
            ([key, value]) => negotiated.fields[key] === value,
          ) &&
          JSON.stringify(negotiated.omitted) === JSON.stringify(expectedOmitted)
        );
      },
  ],
} as const;

type InvariantName = keyof typeof INVARIANTS;
const run = (name: InvariantName, system: TwoTierSystem) => {
  const [arbitrary, property] = INVARIANTS[name] as unknown as readonly [
    Arbitrary.Arbitrary<unknown>,
    (system: TwoTierSystem) => (value: unknown) => boolean,
  ];
  return Arbitrary.checkEffect(
    arbitrary,
    (value) => {
      try {
        return property(system)(value);
      } catch {
        return false;
      }
    },
    CHECK,
  );
};
const INVARIANT_CASES = (Object.keys(INVARIANTS) as Array<InvariantName>).map((name) => ({ name }));

describe("two-tier decoding invariants (fixed seed)", () => {
  it.effect.each(INVARIANT_CASES)("$name", ({ name }) =>
    Effect.map(run(name, realSystem), (result) => {
      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
      expect(result._tag).toBe("Passed");
    }),
  );

  it.effect("generates both well-formed and malformed envelopes of both outcomes", () => {
    const seen = new Set<string>();
    return Effect.map(
      Arbitrary.checkEffect(
        envelopeCase,
        ({ raw, wellFormed }) => {
          const ok =
            typeof raw === "object" && raw !== null && "ok" in raw ? String(raw.ok) : "none";
          seen.add(`${wellFormed}:${ok}`);
          return true;
        },
        CHECK,
      ),
      () =>
        expect([...seen]).toEqual(
          expect.arrayContaining(["true:true", "true:false", "false:true", "false:false"]),
        ),
    );
  });
});

// Each invariant must be falsified by at least one plausible regression it exists to catch.
const CAUGHT_BY: ReadonlyArray<{
  readonly name: InvariantName;
  readonly fault: keyof typeof PLANTED_FAULTS;
}> = [
  {
    name: "a malformed envelope never decodes and a well-formed one always does",
    fault: "envelopeDegradesToEmptySuccess",
  },
  {
    name: "a malformed envelope never decodes and a well-formed one always does",
    fault: "envelopeIgnoresUnexpectedKeys",
  },
  {
    name: "a malformed envelope never decodes and a well-formed one always does",
    fault: "envelopeAcceptsIncoherentOutcome",
  },
  { name: "every list item is kept in order or named at its own path", fault: "listDropsDegraded" },
  {
    name: "every list item is kept in order or named at its own path",
    fault: "listFailsWholeRead",
  },
  {
    name: "every list item is kept in order or named at its own path",
    fault: "listMisnumbersPaths",
  },
  {
    name: "every list item is kept in order or named at its own path",
    fault: "listAlwaysBlamesNewerPeer",
  },
  {
    name: "absent, readable and unreadable optional fields stay distinct",
    fault: "optionalHidesDegraded",
  },
  {
    name: "absent, readable and unreadable optional fields stay distinct",
    fault: "optionalDegradesAbsent",
  },
  {
    name: "a gated field reaches only peers that support it, and every omission is listed",
    fault: "negotiationSendsGatedFields",
  },
  {
    name: "a gated field reaches only peers that support it, and every omission is listed",
    fault: "negotiationHidesOmitted",
  },
];

describe("two-tier decoding invariants catch planted faults", () => {
  it.effect.each(CAUGHT_BY)("$name catches $fault", ({ name, fault }) =>
    Effect.map(run(name, PLANTED_FAULTS[fault](realSystem)), (result) =>
      expect(result._tag).toBe("Falsified"),
    ),
  );

  it("covers every invariant and uses every planted fault", () => {
    expect(new Set(CAUGHT_BY.map(({ name }) => name))).toEqual(new Set(Object.keys(INVARIANTS)));
    expect(new Set(CAUGHT_BY.map(({ fault }) => fault))).toEqual(
      new Set(Object.keys(PLANTED_FAULTS)),
    );
  });
});
