import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";

import { PositiveInt, TrimmedNonEmptyString } from "../baseSchemas.ts";

/**
 * Fleet version skew (W18 §7.4): a peer may send values this build does not know. Keep its exact
 * value for relay, act locally on a conservative stand-in, and name what could not be read.
 */

/**
 * Stand-ins for a value this build cannot read. Each one says "not known here"; none of them
 * claims a calm, idle, finished or passing state.
 */
export const ConservativeFallback = Schema.Literals([
  "unknown",
  "reconciling",
  "unobservable",
  "legacy_client",
]);
export type ConservativeFallback = typeof ConservativeFallback.Type;

/**
 * One decoded string from a peer. `value` is what local logic acts on; `raw` is exactly what the
 * peer sent, kept so a relay forwards it unchanged.
 */
export type LiteralWithFallback<Known extends string, Fallback extends ConservativeFallback> =
  | { readonly value: Known; readonly raw: Known; readonly isFallback: false }
  | { readonly value: Fallback; readonly raw: string; readonly isFallback: true };

/** A value this environment originates: it knows the value, so there is no fallback. */
export const knownLiteral = <const Known extends string>(
  value: Known,
): { readonly value: Known; readonly raw: Known; readonly isFallback: false } => ({
  value,
  raw: value,
  isFallback: false,
});

export interface LiteralsWithFallbackOptions {
  /**
   * `relay` (the default) encodes `raw`, so a value from a newer peer passes through a host that
   * cannot read it. `origin` refuses to encode a fallback: an environment never sends a value it
   * only received as unreadable as though it were its own.
   */
  readonly encode?: "relay" | "origin";
}

const isConservativeFallback = Schema.is(ConservativeFallback);

/**
 * Decodes any string. A string in `known` decodes to itself; any other string decodes to
 * `fallback` with the original kept in `raw`. Anything that is not a string fails, so a
 * malformed field is never mistaken for a value from a newer peer.
 */
export const literalsWithFallback = <
  const Known extends readonly [string, ...Array<string>],
  const Fallback extends ConservativeFallback,
>(
  known: Known,
  fallback: Fallback,
  options: LiteralsWithFallbackOptions = {},
): Schema.Codec<LiteralWithFallback<Known[number], Fallback>, string> => {
  if (known.length === 0) throw new Error("literalsWithFallback needs at least one known value.");
  // Callers outside TypeScript could pass any string; a calm fallback would hide skew.
  if (!isConservativeFallback(fallback)) {
    throw new Error(`literalsWithFallback cannot fall back to "${String(fallback)}".`);
  }
  const knownValues = new Set<string>(known);
  const KnownValue = Schema.Literals(known);
  const Decoded = Schema.Union([
    Schema.Struct({ value: KnownValue, raw: KnownValue, isFallback: Schema.Literal(false) }).check(
      Schema.makeFilter(({ value, raw }) =>
        value === raw ? true : "A known value is its own raw value.",
      ),
    ),
    Schema.Struct({
      value: Schema.Literal(fallback),
      raw: Schema.String,
      isFallback: Schema.Literal(true),
    }).check(
      Schema.makeFilter(({ raw }) =>
        knownValues.has(raw) ? "A known raw value is never a fallback." : true,
      ),
    ),
  ]);
  type Decoded = LiteralWithFallback<Known[number], Fallback>;
  const encode =
    options.encode === "origin"
      ? SchemaGetter.transformEffect<string, Decoded>((decoded) =>
          decoded.isFallback
            ? Effect.fail(
                new SchemaIssue.Forbidden(
                  {
                    message: `"${decoded.raw}" was received as unreadable, so this environment never sends it as its own.`,
                  },
                  decoded,
                ),
              )
            : Effect.succeed(decoded.raw),
        )
      : SchemaGetter.transform<string, Decoded>((decoded) => decoded.raw);
  return Schema.String.pipe(
    Schema.decodeTo(Decoded, {
      decode: SchemaGetter.transform((raw: string): Decoded =>
        knownValues.has(raw)
          ? { value: raw as Known[number], raw: raw as Known[number], isFallback: false }
          : { value: fallback, raw, isFallback: true },
      ),
      encode,
    }),
  ) as unknown as Schema.Codec<Decoded, string>;
};

/**
 * Why part of a peer's answer could not be read. `newer_peer` says the peer is, or is presumed
 * to be, newer than this build; the other two make no claim about the peer's version.
 */
export const DegradedDecodeReason = Schema.Literals([
  "newer_peer",
  "invalid_optional_field",
  "invalid_list_item",
]);
export type DegradedDecodeReason = typeof DegradedDecodeReason.Type;

/** One unreadable part of a peer's answer, by its path in the payload, such as `threads[4]`. */
export const DegradedDecodeItem = Schema.Struct({
  path: TrimmedNonEmptyString,
  reason: DegradedDecodeReason,
});
export type DegradedDecodeItem = typeof DegradedDecodeItem.Type;

/** The schema version a linked environment advertises for its peer surface. */
export const PeerSchemaDescriptor = Schema.Struct({ schemaVersion: PositiveInt });
export type PeerSchemaDescriptor = typeof PeerSchemaDescriptor.Type;

/** A request field that only peers at or above `schemaVersion` understand. */
export const CapabilityGate = Schema.Struct({ schemaVersion: PositiveInt });
export type CapabilityGate = typeof CapabilityGate.Type;

const isPeerSchemaDescriptor = Schema.is(PeerSchemaDescriptor);

/**
 * Whether a peer can be sent a field behind `gate`. A peer that advertised no readable
 * descriptor is never assumed to support it.
 */
export const peerMeetsCapabilityGate = (peer: unknown, gate: CapabilityGate): boolean =>
  isPeerSchemaDescriptor(peer) && peer.schemaVersion >= gate.schemaVersion;
