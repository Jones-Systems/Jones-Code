import * as Schema from "effect/Schema";
import { EnvironmentId, ThreadId } from "../baseSchemas.ts";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpThreadSendResult,
} from "../orchestratorMcp.ts";

// This selector is local to the sender. Never route it through the generic peer proxy.
const selectors = {
  environmentId: EnvironmentId,
  threadId: ThreadId,
  clientRequestId: OrchestratorMcpClientRequestId,
};
export const LinkedSendReceiptInput = Schema.flip(
  Schema.flip(Schema.Struct(selectors)).check(
    Schema.makeFilter((value) =>
      Reflect.ownKeys(value).every((key) => Object.hasOwn(selectors, key)),
    ),
  ),
);
export type LinkedSendReceiptInput = typeof LinkedSendReceiptInput.Type;

const { messageId, runId, status, delivery } = OrchestratorMcpThreadSendResult.fields;
export const LINKED_SEND_REJECTION_NOTICE =
  "This message was permanently rejected and was never delivered. Workspace changes or other work may have occurred. Do not resend.";
export const LinkedSendReceiptResult = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("accepted"),
    sent: Schema.Struct({ messageId, runId, status, delivery }),
  }),
  Schema.Struct({
    outcome: Schema.Literal("rejected"),
    sent: Schema.Null,
    notice: Schema.Literal(LINKED_SEND_REJECTION_NOTICE),
  }),
  Schema.Struct({ outcome: Schema.Literal("unknown"), sent: Schema.Null }),
]);
export type LinkedSendReceiptResult = typeof LinkedSendReceiptResult.Type;
