import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Invocation from "../../../mcp/McpInvocationContext.ts";
import * as Access from "../../../mcp/McpToolAccess.ts";
import * as Threads from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Cleanup from "../../../storageCleanup.ts";
import * as Agent from "../../workspaceRetirement/AgentProposal.ts";

export const toolkit = Toolkit.make(
  Tool.make("t3_worktree_retirement", {
    description:
      "Propose one other managed checkout in this project by exact threadId, worktreePath and stable clientRequestId. Shows the owner the risk and asks for one confirmation. Only after owner approval, retire with the same inputs plus proposalId and expectedFingerprint. No force, push, branch deletion or cleanup sweep. After a lost reply use receipt with the original target and key. Never retry retirement on unknown.",
    parameters: Agent.Input,
    success: Agent.Output,
    failure: Schema.Union([McpCapabilityUnavailableError, OrchestratorMcpFailure]),
    failureMode: "return",
    dependencies: [
      Invocation.McpInvocationContext,
      Threads.ThreadManagementService,
      Cleanup.StorageCleanup,
    ],
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, Invocation.hiddenFromOutsideClients),
);

export const handlers = Access.toLayer(toolkit, {
  t3_worktree_retirement: Access.writesOwnerWork("request checkout retirement", (input) =>
    Effect.gen(function* () {
      const caller = yield* Invocation.requireMcpCapability("worktree");
      const scope = yield* Invocation.requireThreadScope(caller, "t3_worktree_retirement");
      const cleanup = yield* Cleanup.StorageCleanup;
      if (!cleanup.agentRetirement)
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Checkout retirement is unavailable.",
        });
      return yield* cleanup.agentRetirement.request(scope, input);
    }),
  ),
});
