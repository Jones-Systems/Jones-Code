import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";

/**
 * Decodes a value `known` accepts, and anything else to `fallback`.
 *
 * Encoding accepts only values `known` encodes. A fallback outside `known`, such as `"unknown"`,
 * is therefore decode-only: a server can receive it but can never send it.
 */
export const knownOr = <Known extends Schema.Top, const Fallback extends string | Known["Type"]>(
  known: Known,
  fallback: Fallback,
) => {
  const decodeKnown = Schema.decodeUnknownOption(known as never) as (
    input: unknown,
  ) => Option.Option<Known["Type"]>;
  const encodeKnown = Schema.encodeUnknownOption(known as never) as (
    input: unknown,
  ) => Option.Option<Known["Encoded"]>;
  const isKnown = Schema.is(Schema.toType(known) as never) as (input: unknown) => boolean;
  const fallbackJson = JSON.stringify(fallback);
  const isEqualFallback = (input: unknown) =>
    typeof input === "object" && input !== null && JSON.stringify(input) === fallbackJson;
  return Schema.Unknown.pipe(
    Schema.decodeTo(
      Schema.declare(
        (input): input is Known["Type"] | Fallback =>
          input === fallback || isKnown(input) || isEqualFallback(input),
      ),
      {
        // A fresh copy per decode, so no caller can change another caller's fallback.
        decode: SchemaGetter.transform((raw) =>
          Option.getOrElse(decodeKnown(raw), () => structuredClone(fallback)),
        ),
        encode: SchemaGetter.transformEffect((value) =>
          Effect.fromOption(encodeKnown(value)).pipe(
            Effect.mapError(
              () =>
                // oxlint-disable-next-line t3code/require-error-cause -- The only failure is an absent Option; there is no cause to preserve.
                new SchemaIssue.Forbidden(
                  { message: "A decode-only fallback is never sent." },
                  value,
                ),
            ),
          ),
        ),
      },
    ),
  ) as unknown as Schema.Codec<
    Known["Type"] | (Fallback extends Known["Type"] ? never : Fallback),
    unknown
  >;
};
