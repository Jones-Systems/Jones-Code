import {
  LinkedSendReceiptInput,
  LinkedSendReceiptResult,
} from "@t3tools/contracts/jones/linkedSendReceipt";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import * as Access from "../../mcp/McpToolAccess.ts";
import * as Forwarding from "../../peer/PeerForwarding.ts";

export const LinkedSendReceiptTool = Tool.make("t3_thread_send_receipt", {
  description:
    "Read a lost linked t3_thread_send receipt as the original caller with the same environmentId, threadId and clientRequestId. Accepted gives the original message and run. Rejected proves only this message was never delivered. Workspace or other work may have occurred. Do not resend on rejected or unknown.",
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
