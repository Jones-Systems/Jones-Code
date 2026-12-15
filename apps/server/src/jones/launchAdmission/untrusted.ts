/**
 * Reads untrusted values for the launch-admission evaluator. Even reading a property can
 * throw (a getter, a proxy), and that must become a refusal like any other malformed input
 * instead of escaping as an exception.
 */
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

/** The decoded value, or `null` when the value is malformed or cannot be read at all. */
export function decodeUntrusted<Decoded>(
  decode: (value: unknown) => Option.Option<Decoded>,
  value: unknown,
): Decoded | null {
  try {
    return Option.getOrNull(decode(value));
  } catch {
    return null;
  }
}

/** The named fields of an object, or none of them when any one cannot be read. */
export function readUntrustedFields<Key extends string>(
  value: unknown,
  keys: ReadonlyArray<Key>,
): { readonly [Field in Key]?: unknown } {
  try {
    if (!Predicate.isReadonlyObject(value)) return {};
    return Object.fromEntries(keys.map((key) => [key, value[key]])) as {
      readonly [Field in Key]?: unknown;
    };
  } catch {
    return {};
  }
}
