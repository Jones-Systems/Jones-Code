import * as Schema from "effect/Schema";
import { MessageId, RunId, RuntimeRequestId } from "../baseSchemas.ts";

// Send only to environments advertising checkoutRecreation. Receipt binding prevents queued requests selecting a newer retirement.
export const CheckoutRecreationRequest = Schema.Struct({
  receiptId: Schema.NonEmptyString,
  mode: Schema.Literal("detached"),
});

const CheckoutRecoveryChoice = Schema.Literals(["conversation", "branch", "default"]);
export const CheckoutRecoveryAnswer = Schema.Struct({
  requestId: RuntimeRequestId,
  choice: CheckoutRecoveryChoice,
});
/**
 * Marks the message that carries the owner's own answer to a deferred question. Only the server
 * sets it, so that answer may be asked how to recover a missing checkout like a typed message.
 */
export const OwnerQuestionAnswer = Schema.Struct({ requestId: RuntimeRequestId });
export const CheckoutRecoveryOffer = Schema.Struct({
  worktreePath: Schema.NonEmptyString,
  branch: Schema.NullOr(Schema.NonEmptyString),
  resumeBranch: Schema.optional(Schema.NonEmptyString),
  previousHead: Schema.optional(Schema.NonEmptyString),
  messageId: MessageId,
  applied: Schema.optional(
    Schema.Struct({
      runId: RunId,
      path: Schema.NullOr(Schema.NonEmptyString),
      branch: Schema.NullOr(Schema.NonEmptyString),
    }),
  ),
});
