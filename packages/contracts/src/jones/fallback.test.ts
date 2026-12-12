import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  CapabilityGate,
  ConservativeFallback,
  DegradedDecodeItem,
  PeerSchemaDescriptor,
  knownLiteral,
  literalsWithFallback,
  peerMeetsCapabilityGate,
} from "./fallback.ts";

const KNOWN = ["running", "idle", "waiting"] as const;
const Status = literalsWithFallback(KNOWN, "unknown");
const decode = Schema.decodeUnknownResult(Status);
const encodeRelay = Schema.encodeUnknownResult(Status);
const encodeOrigin = Schema.encodeUnknownResult(
  literalsWithFallback(KNOWN, "unknown", { encode: "origin" }),
);

// Fixed runs and seed keep these properties deterministic and fast in PR CI.
const CHECK = { runs: 400, seed: 20261211 } as const;
const expectPasses = <A>(arbitrary: Arbitrary.Arbitrary<A>, property: (value: A) => boolean) =>
  Effect.map(Arbitrary.checkEffect(arbitrary, property, CHECK), (result) =>
    expect(Arbitrary.formatCheckFailure(result)).toBeUndefined(),
  );
const isDegradedItem = Schema.is(DegradedDecodeItem);
const isCapabilityGate = Schema.is(CapabilityGate);
const isPeerSchemaDescriptor = Schema.is(PeerSchemaDescriptor);
const decodeCapabilityGate = Schema.decodeSync(CapabilityGate);
const decodePeerSchemaDescriptor = Schema.decodeSync(PeerSchemaDescriptor);

describe("literalsWithFallback decoding", () => {
  it("decodes each known value to itself", () => {
    for (const value of KNOWN) {
      expect(Result.getOrThrow(decode(value))).toEqual({ value, raw: value, isFallback: false });
    }
  });

  it("decodes a value it does not know to the fallback and keeps the peer's string", () => {
    for (const raw of ["paused", "", " running", "RUNNING", "running\n", "attente ⏳", "unknown"]) {
      expect(Result.getOrThrow(decode(raw))).toEqual({ value: "unknown", raw, isFallback: true });
    }
  });

  it("treats a fallback that is also known as known", () => {
    const decodeWithUnknown = Schema.decodeUnknownSync(
      literalsWithFallback(["running", "unknown"], "unknown"),
    );
    expect(decodeWithUnknown("unknown")).toEqual({
      value: "unknown",
      raw: "unknown",
      isFallback: false,
    });
    expect(decodeWithUnknown("paused")).toEqual({
      value: "unknown",
      raw: "paused",
      isFallback: true,
    });
  });

  it("fails closed on anything that is not a string and never substitutes the fallback", () => {
    const notStrings = [
      0,
      1,
      Number.NaN,
      true,
      false,
      null,
      undefined,
      [],
      ["running"],
      {},
      { value: "running" },
      { value: "unknown", raw: "paused", isFallback: true },
      Symbol.for("running"),
      10n,
    ];
    for (const input of notStrings) {
      expect(Result.isFailure(decode(input))).toBe(true);
    }
  });

  it("makes a malformed field fail its whole struct", () => {
    const Row = Schema.Struct({ id: Schema.String, status: Status });
    const decodeRow = Schema.decodeUnknownResult(Row);
    expect(Result.getOrThrow(decodeRow({ id: "a", status: "paused", extra: 1 }))).toEqual({
      id: "a",
      status: { value: "unknown", raw: "paused", isFallback: true },
    });
    expect(Result.isFailure(decodeRow({ id: "a", status: 7 }))).toBe(true);
    expect(Result.isFailure(decodeRow({ id: "a" }))).toBe(true);
  });

  it("only offers conservative fallbacks", () => {
    expect(ConservativeFallback.literals).toEqual([
      "unknown",
      "reconciling",
      "unobservable",
      "legacy_client",
    ]);
    for (const calm of ["idle", "ok", "passed", "running", "complete"]) {
      expect(() => literalsWithFallback(KNOWN, calm as "unknown")).toThrow(/cannot fall back/u);
    }
    expect(() => literalsWithFallback([] as unknown as ["x"], "unknown")).toThrow(
      /at least one known value/u,
    );
  });

  it.effect("holds for any string under a fixed seed", () => {
    const anyString = Arbitrary.schema(Schema.String);
    const mostlyKnown = Arbitrary.flatMap(
      Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 }))),
      (index) => (index < KNOWN.length ? Arbitrary.Constant<string>(KNOWN[index]!) : anyString),
    );
    return expectPasses(mostlyKnown, (raw) => {
      const decoded = Result.getOrThrow(decode(raw));
      const isKnown = (KNOWN as ReadonlyArray<string>).includes(raw);
      return (
        decoded.raw === raw &&
        decoded.isFallback === !isKnown &&
        decoded.value === (isKnown ? raw : "unknown") &&
        Result.getOrThrow(encodeRelay(decoded)) === raw
      );
    });
  });

  it.effect("never decodes a generated non-string", () => {
    const notString = Arbitrary.schema(
      Schema.Union([
        Schema.Number,
        Schema.Boolean,
        Schema.Null,
        Schema.Array(Schema.String),
        Schema.Record(Schema.String, Schema.String),
      ]),
    );
    return expectPasses(notString, (input) => Result.isFailure(decode(input)));
  });
});

describe("literalsWithFallback encoding", () => {
  it("relays exactly what the peer sent, including values it cannot read", () => {
    for (const raw of ["running", "paused", "", "Waiting"]) {
      const decoded = Result.getOrThrow(decode(raw));
      expect(Result.getOrThrow(encodeRelay(decoded))).toBe(raw);
    }
  });

  it("lets an origin send only values it knows", () => {
    expect(Result.getOrThrow(encodeOrigin(knownLiteral("idle")))).toBe("idle");
    const received = Result.getOrThrow(decode("paused"));
    const refused = encodeOrigin(received);
    expect(Result.isFailure(refused)).toBe(true);
    expect(String(Result.isFailure(refused) && refused.failure.message)).toContain(
      "never sends it as its own",
    );
  });

  it("decodes the same way whichever encoding is chosen", () => {
    const decodeOrigin = Schema.decodeUnknownSync(
      literalsWithFallback(KNOWN, "unknown", { encode: "origin" }),
    );
    for (const raw of ["running", "paused"]) {
      expect(decodeOrigin(raw)).toEqual(Result.getOrThrow(decode(raw)));
    }
  });

  it("refuses to encode a value whose parts disagree", () => {
    const inconsistent = [
      { value: "running", raw: "idle", isFallback: false },
      { value: "running", raw: "paused", isFallback: false },
      { value: "unknown", raw: "running", isFallback: true },
      { value: "running", raw: "paused", isFallback: true },
      { value: "reconciling", raw: "paused", isFallback: true },
      { value: "paused", raw: "paused", isFallback: false },
      { value: "running", raw: "running" },
      "running",
      null,
    ];
    for (const value of inconsistent) {
      expect(Result.isFailure(encodeRelay(value))).toBe(true);
      expect(Result.isFailure(encodeOrigin(value))).toBe(true);
    }
  });
});

describe("degraded items and capability gates", () => {
  it("describes an unreadable part by a path and a closed reason", () => {
    expect(isDegradedItem({ path: "threads[4]", reason: "newer_peer" })).toBe(true);
    expect(isDegradedItem({ path: "summary.usage", reason: "invalid_optional_field" })).toBe(true);
    expect(isDegradedItem({ path: "rows[0]", reason: "invalid_list_item" })).toBe(true);
    expect(isDegradedItem({ path: "  ", reason: "newer_peer" })).toBe(false);
    expect(isDegradedItem({ path: "rows[0]", reason: "dropped" })).toBe(false);
    expect(isDegradedItem({ path: "rows[0]" })).toBe(false);
  });

  it("sends a gated field only to a peer that advertised a high enough version", () => {
    const gate = decodeCapabilityGate({ schemaVersion: 3 });
    const peer = (schemaVersion: number) => decodePeerSchemaDescriptor({ schemaVersion });
    expect(peerMeetsCapabilityGate(peer(2), gate)).toBe(false);
    expect(peerMeetsCapabilityGate(peer(3), gate)).toBe(true);
    expect(peerMeetsCapabilityGate(peer(9), gate)).toBe(true);
  });

  it("never assumes support from a missing or unreadable descriptor", () => {
    const gate = { schemaVersion: 1 };
    for (const descriptor of [
      undefined,
      null,
      {},
      { schemaVersion: 0 },
      { schemaVersion: -1 },
      { schemaVersion: 1.5 },
      { schemaVersion: "3" },
      { schemaVersion: Number.NaN },
      { schemaVersion: Number.POSITIVE_INFINITY },
      [3],
    ]) {
      expect(peerMeetsCapabilityGate(descriptor, gate)).toBe(false);
    }
  });

  it("rejects gates and descriptors that are not positive integers", () => {
    for (const schemaVersion of [0, -2, 1.5, Number.NaN]) {
      expect(isCapabilityGate({ schemaVersion })).toBe(false);
      expect(isPeerSchemaDescriptor({ schemaVersion })).toBe(false);
    }
  });
});
