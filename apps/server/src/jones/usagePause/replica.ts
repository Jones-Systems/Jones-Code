import { PauseCopy, PauseReceipt } from "@t3tools/contracts/jones/usagePause";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import * as Access from "../../mcp/McpToolAccess.ts";
import { assertFullAccess, readCaller } from "../../mcp/threadAccess.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Rules from "./PauseRules.ts";

export const replicaTool = Tool.make("t3_pause_replica", {
  parameters: PauseCopy,
  success: PauseReceipt,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [Invocation.McpInvocationContext, Threads.ThreadManagementService],
  description: "Internal full-access replication and readback of owner-approved usage pause rules.",
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, Invocation.linkedCallersOnly);

export const replicaHandler = Access.writesOwnerWork("copy usage pause rules", (copy: PauseCopy) =>
  Effect.gen(function* () {
    const caller = yield* readCaller();
    yield* assertFullAccess(caller, "Copying pause rules requires a full-access link.");
    const service = yield* Effect.serviceOption(Rules.PauseRules);
    const { client, linkedEnvironments, runtimeModeCeiling } = caller.scope;
    if (
      Option.isNone(service) ||
      client?.linked !== true ||
      client.remoteOrigin?.environmentId !== copy.origin ||
      client.remoteOrigin.linkSessionId !== client.sessionId ||
      client.remoteOrigin.thread ||
      client.senderThread ||
      linkedEnvironments === false ||
      (runtimeModeCeiling ?? "full-access") !== "full-access"
    )
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "A full-access link from the rule's machine is required.",
      });
    return yield* service.value.receive(copy, client.sessionId);
  }),
);
