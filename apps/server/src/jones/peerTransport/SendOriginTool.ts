import {
  LinkedSendReceiptInput,
  LinkedSendReceiptResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import * as Access from "../../mcp/McpToolAccess.ts";
import * as Forwarding from "../../peer/PeerForwarding.ts";

export const LinkedSendReceiptTool = Tool.make("t3_thread_send_receipt", {
  description:
    "Recover an ordinary linked t3_thread_send after a lost response. Use the original caller, destination environmentId, threadId and clientRequestId. Reads only. Accepted reports the original message and run at acceptance. Rejected requires a terminal pre-dispatch refusal. Unknown includes missing evidence, pending admission and a changed link. Do not resend on unknown.",
  parameters: LinkedSendReceiptInput,
  success: LinkedSendReceiptResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [Invocation.McpInvocationContext, Forwarding.PeerForwarding],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, Invocation.hiddenWhileLinksOff);

export const linkedSendReceiptHandler = Access.reads((input: LinkedSendReceiptInput) =>
  Effect.gen(function* () {
    const scope = yield* Invocation.McpInvocationContext;
    const forwarding = yield* Forwarding.PeerForwarding;
    return yield* forwarding.lookupSendReceipt(scope, input);
  }),
);
