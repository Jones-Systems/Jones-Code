import * as Schema from "effect/Schema";
import { ThreadId } from "../baseSchemas.ts";

export const SettlementProjectRemaining = Schema.Array(
  Schema.String.check(
    Schema.makeFilter(
      (item) =>
        item.trim().length > 0 &&
        !/[\p{C}\u2028\u2029]/u.test(item) &&
        new TextEncoder().encode(item).length <= 2048,
    ),
  ),
).check(Schema.isMaxLength(64));

/**
 * Markdown the owner asked for, kept in their notice after the thread settles. The description
 * sits before the check because JSON Schema output drops an annotation placed after it.
 */
export const SettlementAnswer = Schema.String.annotate({
  description:
    "Complete, self-contained Markdown answer to the owner's question, at most 8192 UTF-8 bytes.",
}).check(
  Schema.makeFilter(
    (answer) =>
      answer.trim().length > 0 &&
      !/[^\P{Cc}\t\n\r]/u.test(answer) &&
      new TextEncoder().encode(answer).length <= 8192,
  ),
);

export const SETTLEMENT_ORIGINS_CAPABILITY = {
  schemaVersion: "jones.settlement-origins/v1",
} as const;
export const SettlementOriginsCapability = Schema.Struct({
  schemaVersion: Schema.Literal(SETTLEMENT_ORIGINS_CAPABILITY.schemaVersion),
});
export type SettlementOriginsCapability = typeof SettlementOriginsCapability.Type;

export const SettlementOrigin = Schema.Literals(["client", "other", "unknown"]);
export type SettlementOrigin = typeof SettlementOrigin.Type;

export const SettlementOriginQuery = Schema.Struct({
  threadId: ThreadId,
  settledAtMs: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  ),
});
export type SettlementOriginQuery = typeof SettlementOriginQuery.Type;

export const SettlementOriginsRequest = Schema.Struct({
  items: Schema.Array(SettlementOriginQuery).check(Schema.isMaxLength(100)),
});
export type SettlementOriginsRequest = typeof SettlementOriginsRequest.Type;

export const SettlementOriginsResult = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      ...SettlementOriginQuery.fields,
      origin: SettlementOrigin,
      projectRemaining: Schema.optional(SettlementProjectRemaining),
      answer: Schema.optional(SettlementAnswer),
    }),
  ).check(Schema.isMaxLength(100)),
});
export type SettlementOriginsResult = typeof SettlementOriginsResult.Type;
